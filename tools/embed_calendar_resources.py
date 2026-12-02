#!/usr/bin/env python3
"""Generate the lite build-time calendar resources.

Outputs:
  GUI/builtin_calendar_resources.h : provenance, sizes, format versions, year
                                     range and accessor declarations.
  GUI/builtin_calendar_resources.c : CAL1 payload, filtered const
                                     ui_component_t table and the data blob its
                                     params/text offsets point into.

Data sources (all in the repository, no device or network access):
  * CAL1 is assembled by tools/resource_pack.py:calendar_payload() from the
    canonical source files in tools/dist (names/festivals) and the calculation
    tables in tools/lite-calendar-window.json.  The lite window is
    year_min..year_max = 2026..2029, holiday_year = 2026; the calculation tables
    use the 2025..2029 rows from tools/dist. The web/factory default package
    uses 2025..2027. Tests verify that the calculation data agrees where the
    ranges overlap. --calendar-data can override the window and tables.
  * The fixed component table is filtered from resources/ui-layout.json with
    modes & (1U << (mode - 1)) for calendar mode 1, i.e. `modes & 1`.  The
    filtered UIR2 payload is produced by tools/ui_resource_codec.py, so the
    component records keep the exact flags/fonts/geometry/params/text of the
    full layout.  The SYNC overlay components 42/43/44 are part of mode 1
    (modes=5, flags=UI_FLAG_SYNC_ONLY) and therefore stay in the table.

The generated C depends only on standard C plus UI types from
GUI/ui_resources.h; it never parses external flash or the generic UIR2 wire
format at runtime.  Output is deterministic: no timestamps, no absolute paths,
sorted component ids and fixed formatting.  `--check` regenerates in memory and
compares with the committed files; a mismatch returns non-zero.

Usage:
  python tools/embed_calendar_resources.py
  python tools/embed_calendar_resources.py --check
  python tools/embed_calendar_resources.py --calendar-data annual.json
"""
import argparse
import base64
import hashlib
import importlib.util
import json
from dataclasses import dataclass, field
from pathlib import Path
import struct
import sys

ROOT = Path(__file__).resolve().parents[1]
TOOLS_DIR = ROOT / 'tools'
GUI_DIR = ROOT / 'GUI'

HEADER_NAME = 'builtin_calendar_resources.h'
SOURCE_NAME = 'builtin_calendar_resources.c'
HEADER_PATH = GUI_DIR / HEADER_NAME
SOURCE_PATH = GUI_DIR / SOURCE_NAME

GENERATOR_VERSION = '1.2.0'
GENERATED_FORMAT_VERSION = 1
GENERATOR_COMMAND = 'python tools/embed_calendar_resources.py'

UI_SCHEMA_PATH = ROOT / 'resources/ui-schema.json'
UI_LAYOUT_PATH = ROOT / 'resources/ui-layout.json'
CALENDAR_DIR = TOOLS_DIR / 'dist'
LITE_CALENDAR_WINDOW_PATH = TOOLS_DIR / 'lite-calendar-window.json'
DEFAULT_PROJECT_PATH = ROOT / 'html/resources/default-project.json'
RESOURCE_PACK_PATH = TOOLS_DIR / 'resource_pack.py'
UI_CODEC_PATH = TOOLS_DIR / 'ui_resource_codec.py'

# CAL1 contract mirrored from GUI/calendar_resources.c (kept in sync by the
# tests; the generator must not emit a blob that the firmware parser rejects).
CAL1_MAGIC = 0x314C4143  # 'CAL1'
CAL1_FORMAT_VERSION = 1
CAL1_SECTION_COUNT = 16
CAL1_HEADER_SIZE = 16
CAL1_ENTRY_SIZE = 16
CAL1_HEADER_BYTES = CAL1_HEADER_SIZE + CAL1_SECTION_COUNT * CAL1_ENTRY_SIZE  # 272
CAL1_ITEM_SIZES = (7, 4, 7, 4, 4, 4, 4, 7, 4, 4, 1, 1, 12, 12, 2, 10)
CAL1_FIXED_COUNTS = (13, 2, 31, 7, 12, 10, 12, 24, 0, 0, 0, 24, 0, 0, 0, 5)
CAL1_SECTION_NAMES = (
    'month_names', 'leap_names', 'date_names', 'weekday_names', 'zodiac_names',
    'stem_names', 'branch_names', 'jieqi_names', 'lunar_month_days',
    'solar_new_year', 'jieqi_year_bits', 'jieqi_base_days', 'solar_festivals',
    'lunar_festivals', 'holidays', 'special_festival_names',
)
CAL1_YEAR_MIN_FLOOR = 1584
CAL1_YEAR_MAX_CEIL = 4095
CAL1_HOLIDAY_YEAR_FLOOR = 1583

# CAL1 sections whose payload comes from tools/dist/*.bin (the calculation and
# holiday tables are defaults inside tools/resource_pack.py).
CAL1_SOURCE_FILES = (
    ('month_names', 'lunar_month_names.bin'),
    ('leap_names', 'lunar_leap_names.bin'),
    ('date_names', 'lunar_date_names.bin'),
    ('weekday_names', 'lunar_day_names.bin'),
    ('zodiac_names', 'lunar_zodiac_names.bin'),
    ('stem_names', 'lunar_stem_names.bin'),
    ('branch_names', 'lunar_branch_names.bin'),
    ('jieqi_names', 'lunar_jieqi_names.bin'),
    ('jieqi_base_days', 'lunar_jieqi_base_days.bin'),
    ('solar_festivals', 'solar_festivals.bin'),
    ('lunar_festivals', 'lunar_festivals.bin'),
)

# UIR2 record / ui_component_t constants.
UIR2_MAGIC = 0x32524955
UIR2_VERSION = 2
UIR2_RECORD_SIZE = 32
UIR2_RECORD = struct.Struct('<8B6h4BHBBHH')
UI_MODE_CALENDAR_MASK = 1  # mode 1 == calendar: modes & (1U << (mode - 1))
UI_FLAG_SYNC_ONLY = 2
UI_KIND_CLOCK = 4
UI_KIND_TODO = 6
REQUIRED_SYNC_COMPONENT_IDS = (42, 43, 44)
SYNC_COMPONENT_MODES = 5  # mode 1 + mode 3 share the overlay in the full layout
SYNC_COMPONENT_FLAGS = UI_FLAG_SYNC_ONLY
# Release URL shared with the web console; component 44 shows it (plan 6.2).
PUBLIC_URL = 'https://ycd12.github.io/EPD-nRF5_DYC/'

_MODULES = {}


def _load_module(name, path):
    """Import a tools/ helper without requiring it to be a package."""
    key = (name, str(path))
    if key not in _MODULES:
        spec = importlib.util.spec_from_file_location(name, path)
        if spec is None or spec.loader is None:
            raise ValueError(f'cannot load module {name} from {path}')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _MODULES[key] = module
    return _MODULES[key]


def ui_codec():
    return _load_module('ui_resource_codec', UI_CODEC_PATH)


def resource_pack():
    return _load_module('resource_pack', RESOURCE_PACK_PATH)


@dataclass
class UiComponent:
    """One filtered component plus its bytes in the generated data blob."""
    id: int
    kind: int
    modes: int
    flags: int
    json_component: dict
    record: tuple  # 23 wire fields, params/text offsets relative to the data blob
    params: bytes
    text: bytes


@dataclass
class GeneratedResources:
    header: str
    source: str
    cal1_blob: bytes
    cal1_records: list
    ui_data: bytes
    components: list = field(default_factory=list)
    metadata: dict = field(default_factory=dict)


# ---------------------------------------------------------------------------
# Input hashing / provenance
# ---------------------------------------------------------------------------

# Text inputs are hashed in canonical LF form so the provenance digest does not
# depend on the checkout's line-ending settings (core.autocrlf, .gitattributes).
# Binary tables are hashed byte-for-byte.
_TEXT_INPUT_SUFFIXES = frozenset({'.json', '.py'})


def _input_entries(layout_path=UI_LAYOUT_PATH, calendar_data=None):
    entries = [
        ('ui-schema', UI_SCHEMA_PATH),
        ('ui-layout', layout_path),
        ('web-default-project', DEFAULT_PROJECT_PATH),
    ]
    for section, filename in CAL1_SOURCE_FILES:
        entries.append((f'cal1-{section}', CALENDAR_DIR / filename))
    entries.append(('codec-resource-pack', RESOURCE_PACK_PATH))
    entries.append(('codec-ui-resource', UI_CODEC_PATH))
    if calendar_data is not None:
        entries.append(('calendar-data', calendar_data))
    data = []
    for label, path in entries:
        try:
            payload = Path(path).read_bytes()
        except OSError as error:
            raise ValueError(f'cannot read input {label} ({path}): {error}') from error
        if Path(path).suffix.lower() in _TEXT_INPUT_SUFFIXES:
            payload = payload.replace(b'\r\n', b'\n').replace(b'\r', b'\n')
        data.append((label, payload))
    return data


def input_sha256(layout_path=UI_LAYOUT_PATH, calendar_data=None):
    """SHA-256 over every data/codec input used by the generated artifacts.

    Text inputs are canonicalized to LF first, so the digest is stable across
    Windows and Linux checkouts; binary tables are hashed byte-for-byte.
    """
    calendar_data = _resolve_calendar_data(calendar_data)
    digest = hashlib.sha256()
    for label, payload in _input_entries(layout_path, calendar_data):
        digest.update(label.encode('ascii'))
        digest.update(b'\0')
        digest.update(hashlib.sha256(payload).digest())
    return digest.hexdigest()


# ---------------------------------------------------------------------------
# CAL1
# ---------------------------------------------------------------------------

def validate_cal1(blob):
    """Validate a CAL1 payload with the same contract as calendar_resources.c.

    Returns the section metadata derived from the blob; raises ValueError when
    the blob would be rejected by the firmware parser or is not canonical.
    """
    blob = bytes(blob)
    if len(blob) < CAL1_HEADER_BYTES:
        raise ValueError(f'CAL1 payload is too short: {len(blob)} < {CAL1_HEADER_BYTES}')
    magic, version, sections, year_min, year_max, holiday_year, reserved = \
        struct.unpack_from('<I6H', blob, 0)
    if magic != CAL1_MAGIC or version != CAL1_FORMAT_VERSION or sections != CAL1_SECTION_COUNT:
        raise ValueError(f'CAL1 header magic/version/section count mismatch: '
                         f'{magic:#010x} {version} {sections}')
    if reserved:
        raise ValueError('CAL1 header reserved bytes must be zero')
    # calendar_resources.c encodes solar years in 12 bits and includes the
    # preceding lunar year.
    if not CAL1_YEAR_MIN_FLOOR <= year_min <= year_max <= CAL1_YEAR_MAX_CEIL:
        raise ValueError(f'CAL1 year range {year_min}..{year_max} is outside '
                         f'{CAL1_YEAR_MIN_FLOOR}..{CAL1_YEAR_MAX_CEIL}')
    if not CAL1_HOLIDAY_YEAR_FLOOR <= holiday_year <= CAL1_YEAR_MAX_CEIL:
        raise ValueError(f'CAL1 holiday year {holiday_year} is outside '
                         f'{CAL1_HOLIDAY_YEAR_FLOOR}..{CAL1_YEAR_MAX_CEIL}')
    # The lite annual holiday table upload must stay a subset of the built-in
    # range (plan 6.2), so the one embedded holiday year must be in range.
    if not year_min <= holiday_year <= year_max:
        raise ValueError(f'CAL1 holiday year {holiday_year} is outside the '
                         f'built-in year range {year_min}..{year_max}')
    years = year_max - year_min + 1
    end = CAL1_HEADER_BYTES
    records = []
    for index in range(CAL1_SECTION_COUNT):
        section_id, item_size, count, section_reserved, offset, length = \
            struct.unpack_from('<4H2I', blob, CAL1_HEADER_SIZE + index * CAL1_ENTRY_SIZE)
        name = CAL1_SECTION_NAMES[index]
        if section_id != index + 1 or section_reserved != 0:
            raise ValueError(f'CAL1 section {index + 1} header is not canonical')
        if item_size != CAL1_ITEM_SIZES[index]:
            raise ValueError(f'CAL1 section {name} item size {item_size} != '
                             f'{CAL1_ITEM_SIZES[index]}')
        fixed = CAL1_FIXED_COUNTS[index]
        if fixed and count != fixed:
            raise ValueError(f'CAL1 section {name} count {count} != {fixed}')
        if length != item_size * count:
            raise ValueError(f'CAL1 section {name} length {length} != '
                             f'{item_size} * {count}')
        if offset != end or offset + length > len(blob):
            raise ValueError(f'CAL1 section {name} offset/length is not canonical')
        end = offset + length
        records.append({'id': section_id, 'name': name, 'item_size': item_size,
                        'count': count, 'offset': offset, 'length': length})
    if end != len(blob):
        raise ValueError(f'CAL1 payload length {len(blob)} != section end {end}')
    by_name = {record['name']: record for record in records}
    if by_name['lunar_month_days']['count'] != years + 2:
        raise ValueError('CAL1 lunar_month_days count does not match the year range')
    if by_name['solar_new_year']['count'] != years + 2:
        raise ValueError('CAL1 solar_new_year count does not match the year range')
    if by_name['jieqi_year_bits']['count'] != (years + 1) * 3:
        raise ValueError('CAL1 jieqi_year_bits count does not match the year range')
    for name in ('lunar_month_days', 'solar_new_year'):
        base = struct.unpack_from('<I', blob, by_name[name]['offset'])[0]
        if base != year_min - 1:
            raise ValueError(f'CAL1 {name} base year {base} != {year_min - 1}')
    return {'bytes': len(blob), 'magic': magic, 'version': version,
            'sections': sections, 'year_min': year_min, 'year_max': year_max,
            'holiday_year': holiday_year, 'section_records': records}


def _cross_check_web_calendar(payload):
    """Require the generated payload to equal the web default project package.

    Only valid for the historical 2025..2027 window. The Lite window differs
    and is compared against the overlapping rows of this package by
    tests instead of by byte equality.
    """
    try:
        project = json.loads(DEFAULT_PROJECT_PATH.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f'cannot read {DEFAULT_PROJECT_PATH}: {error}') from error
    if not isinstance(project, dict) or project.get('format') != 'EPD-RESOURCE-PROJECT-1':
        raise ValueError('html/resources/default-project.json has an unexpected format')
    files = {row.get('name'): row.get('base64') for row in project.get('files', [])
             if isinstance(row, dict)}
    encoded = files.get('calendar.ers')
    if not isinstance(encoded, str):
        raise ValueError('html/resources/default-project.json has no calendar.ers entry')
    try:
        package = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError) as error:
        raise ValueError(f'calendar.ers base64 is invalid: {error}') from error
    # ERS: 32-byte header + payload + 12-byte builder stamp.
    if len(package) < 32 + 12:
        raise ValueError('calendar.ers package is truncated')
    stored = package[32:-12]
    if stored != payload:
        raise ValueError('generated CAL1 payload differs from the web default '
                         'project calendar.ers; update the web project and/or '
                         'tools/resource_pack.py defaults together')
    return stored


def _resolve_calendar_data(calendar_data):
    """Return the CAL1 override path (lite window by default)."""
    if calendar_data is not None:
        return Path(calendar_data)
    if not LITE_CALENDAR_WINDOW_PATH.is_file():
        raise ValueError(f'lite calendar window file missing: {LITE_CALENDAR_WINDOW_PATH}')
    return LITE_CALENDAR_WINDOW_PATH


def build_cal1(calendar_data=None):
    pack = resource_pack()
    calendar_data = _resolve_calendar_data(calendar_data)
    if not Path(calendar_data).is_file():
        raise ValueError(f'calendar data override not found: {calendar_data}')
    try:
        payload, records = pack.calendar_payload(CALENDAR_DIR, calendar_data)
    except OSError as error:
        raise ValueError(f'cannot assemble CAL1 from {CALENDAR_DIR}: {error}') from error
    metadata = validate_cal1(payload)
    return payload, records, metadata


# ---------------------------------------------------------------------------
# Fixed UI component table (calendar mode 1)
# ---------------------------------------------------------------------------

def load_ui_layout(layout_path=UI_LAYOUT_PATH):
    try:
        model = json.loads(Path(layout_path).read_text(encoding='utf-8'))
    except OSError as error:
        raise ValueError(f'cannot read {layout_path}: {error}') from error
    except json.JSONDecodeError as error:
        raise ValueError(f'{layout_path}: invalid JSON: {error}') from error
    if not isinstance(model, dict) or model.get('version') != UIR2_VERSION or \
            not isinstance(model.get('components'), list):
        raise ValueError(f'{layout_path}: expected a UIR2 version-2 model')
    return model


def _include_component(component):
    modes = component.get('modes') if isinstance(component, dict) else None
    if not isinstance(modes, int) or isinstance(modes, bool):
        return False
    return (modes & UI_MODE_CALENDAR_MASK) != 0


def select_calendar_components(model):
    codec = ui_codec()
    # Reuse the production codec as the canonical validator for the full model,
    # then encode only the calendar-mode subset.
    codec.encode_ui(model)
    selected = [component for component in model['components']
                if _include_component(component)]
    selected.sort(key=lambda component: component['id'])
    if not 1 <= len(selected) <= 64:
        raise ValueError(f'calendar mode 1 has {len(selected)} components; expected 1..64')
    if len({component['id'] for component in selected}) != len(selected):
        raise ValueError('calendar mode 1 component ids are not unique')
    for component in selected:
        if component['kind'] == UI_KIND_CLOCK:
            raise ValueError('calendar mode 1 must not use clock components '
                             '(kind %d); the lite build does not link the clock '
                             'renderer' % component['kind'])
        if component['kind'] == UI_KIND_TODO:
            raise ValueError('calendar mode 1 must not use todo components '
                             '(kind %d); the lite build does not link the todo '
                             'renderer' % component['kind'])
    by_id = {component['id']: component for component in selected}
    for component_id in REQUIRED_SYNC_COMPONENT_IDS:
        component = by_id.get(component_id)
        if component is None:
            raise ValueError(f'calendar mode 1 is missing required SYNC overlay '
                             f'component id {component_id}')
        if component['modes'] != SYNC_COMPONENT_MODES or \
                component['flags'] != SYNC_COMPONENT_FLAGS:
            raise ValueError(f'component id {component_id} must keep modes='
                             f'{SYNC_COMPONENT_MODES}, flags={SYNC_COMPONENT_FLAGS}')
    url_component = by_id[44]
    if list(url_component.get('text', [])) != [PUBLIC_URL]:
        raise ValueError('component id 44 text does not match the shared release '
                         f'URL {PUBLIC_URL}')
    return selected


def build_components(layout_path=UI_LAYOUT_PATH):
    codec = ui_codec()
    model = load_ui_layout(layout_path)
    selected = select_calendar_components(model)
    payload = codec.encode_ui({'version': UIR2_VERSION, 'components': selected})
    magic, version, count, width, height, record_size, reserved = \
        struct.unpack_from('<I6H', payload, 0)
    if (magic, version, count, width, height, record_size, reserved) != \
            (UIR2_MAGIC, UIR2_VERSION, len(selected), 800, 480, UIR2_RECORD_SIZE, 0):
        raise ValueError('filtered UIR2 payload header is not canonical')
    tail = 16 + UIR2_RECORD_SIZE * count
    body = payload[tail:]
    if len(body) > 0xFFFF:
        raise ValueError('filtered UI data blob exceeds the 16-bit offset range')
    schema = json.loads(UI_SCHEMA_PATH.read_text(encoding='utf-8'))
    components = []
    cursor = 0
    for index, source in enumerate(selected):
        record = UIR2_RECORD.unpack_from(payload, 16 + UIR2_RECORD_SIZE * index)
        if record[1] != source['id']:
            raise ValueError('filtered UIR2 component order changed during encoding')
        for expected, actual, label in _component_field_checks(source, record):
            if expected != actual:
                raise ValueError(f'component id {source["id"]} {label} changed '
                                 f'during encoding: {actual!r} != {expected!r}')
        params_offset = record[18] - tail
        text_offset = record[21] - tail
        params_bytes = record[19] * 2
        if params_offset < 0 or text_offset < 0 or \
                params_offset + params_bytes > len(body) or \
                text_offset + record[22] > len(body) or \
                params_offset != cursor:
            raise ValueError(f'component id {source["id"]} has non-canonical '
                             'params/text offsets')
        params = body[params_offset:params_offset + params_bytes]
        text = body[text_offset:text_offset + record[22]]
        if params != _expected_params(source, schema):
            raise ValueError(f'component id {source["id"]} style params are not '
                             'canonical for the current schema')
        if text != _expected_text(codec, source):
            raise ValueError(f'component id {source["id"]} text stream is not '
                             'canonical for the current layout')
        cursor = text_offset + record[22]
        rebased = record[:18] + (params_offset, record[19], record[20],
                                 text_offset, record[22])
        components.append(UiComponent(id=source['id'], kind=source['kind'],
                                      modes=source['modes'], flags=source['flags'],
                                      json_component=source, record=rebased,
                                      params=params, text=text))
    if cursor != len(body):
        raise ValueError('filtered UI data blob has trailing or missing bytes')
    return body, components


def used_token_mask(components):
    """Collect bindings from the encoded templates, skipping font/color args."""
    token_count = len(json.loads(UI_SCHEMA_PATH.read_text(encoding='utf-8'))['tokens'])
    if token_count > 31:
        raise ValueError('lite token mask requires at most 31 binding tokens')
    mask = 0
    for component in components:
        at = 0
        while at < len(component.text):
            op = component.text[at]
            at += 1
            if op not in (1, 2, 3):
                continue
            if at == len(component.text):
                raise ValueError('truncated UI template operation')
            value = component.text[at]
            at += 1
            if op == 1:
                if not 1 <= value <= token_count:
                    raise ValueError('unknown UI binding token')
                mask |= 1 << value
    return mask


def _component_field_checks(source, record):
    """Yield (layout value, encoded value, field name) for the record fields."""
    return [
        (source['modes'], record[0], 'modes'),
        (source['id'], record[1], 'id'),
        (source['kind'], record[2], 'kind'),
        (source['flags'], record[3], 'flags'),
        (source['fonts'][0], record[4], 'font_primary'),
        (source['fonts'][1], record[5], 'font_secondary'),
        (source['fonts'][2], record[6], 'font_tertiary'),
        (source['align'], record[7], 'align'),
        (source['x'], record[8], 'x'),
        (source['y'], record[9], 'y'),
        (source['width'], record[10], 'width'),
        (source['height'], record[11], 'height'),
        (source['value0'], record[12], 'value0'),
        (source['value1'], record[13], 'value1'),
        (source['foreground'], record[14], 'foreground'),
        (source['background'], record[15], 'background'),
        (source['accent'], record[16], 'accent'),
        (0, record[17], 'reserved'),
        (len(source['style']), record[19], 'params_count'),
        (len(source['text']), record[20], 'text_count'),
    ]


def _expected_params(component, schema):
    fields = schema['styles'][str(component['kind'])]
    values = [component['style'][key] for key, _low, _high, _default in fields]
    if len(values) != len(component['style']):
        raise ValueError(f'component id {component["id"]} style does not match the schema')
    return struct.pack('<' + 'h' * len(values), *values)


def _expected_text(codec, component):
    return b''.join(codec.template(text) for text in component['text'])


# ---------------------------------------------------------------------------
# C rendering
# ---------------------------------------------------------------------------

def _format_bytes(name, size_macro, data):
    lines = [f'const uint8_t {name}[{size_macro}] = {{']
    for offset in range(0, len(data), 16):
        chunk = data[offset:offset + 16]
        lines.append('    ' + ', '.join(f'0x{value:02X}' for value in chunk) + ',')
    lines.append('};')
    return lines


def _format_component_rows(components):
    lines = ['const ui_component_t builtin_calendar_components'
             '[BUILTIN_CALENDAR_COMPONENT_COUNT] = {']
    for component in components:
        values = ', '.join(str(value) for value in component.record)
        lines.append(f'    {{{values}}},  /* id {component.id} */')
    lines.append('};')
    return lines


def _provenance_lines(metadata):
    cal1 = metadata['cal1']
    ui = metadata['ui']
    lines = [
        ' * Data sources (input SHA-256 covers every file below):',
        ' *   resources/ui-schema.json          (UIR2 styles/tokens)',
        ' *   resources/ui-layout.json          (filtered by modes & 1, calendar mode)',
        ' *   tools/dist/                      (11 CAL1 text/festival .bin files)',
        ' *   tools/resource_pack.py            (CAL1 assembly + default tables)',
        ' *   tools/ui_resource_codec.py        (UIR2 validation and filtering)',
        ' *   html/resources/default-project.json (calendar.ers cross-check)',
    ]
    if metadata.get('calendar_data_override'):
        lines.append(' *   --calendar-data override          (not cross-checked against web)')
    lines += [
        ' *',
        f' * Generator version : {metadata["generator_version"]}',
        f' * Output format     : {metadata["format_version"]} (generated data layout)',
        f' * Input SHA-256     : {metadata["input_sha256"]}',
        f' * CAL1              : {cal1["bytes"]} B, format {cal1["version"]}, '
        f'years {cal1["year_min"]}..{cal1["year_max"]}, holiday year '
        f'{cal1["holiday_year"]}, SHA-256 {cal1["sha256"]}',
        f' * UI table          : {ui["component_count"]} components '
        f'(ids {_component_ids_from_metadata(ui)}), data {ui["data_bytes"]} B, '
        f'SHA-256 {ui["sha256"]}',
        f' * Read-only payload : {metadata["payload_bytes"]} B',
    ]
    return lines


def _component_ids_from_metadata(ui):
    return ','.join(str(component_id) for component_id in ui['component_ids'])


def render_header(metadata):
    cal1 = metadata['cal1']
    ui = metadata['ui']
    lines = ['/* Generated by tools/embed_calendar_resources.py; do not edit. */',
             '/*',
             ' * lite build-time calendar resources: one CAL1 payload plus the',
             ' * fixed calendar-mode ui_component_t table and its params/text blob.',
             ' *',
             *_provenance_lines(metadata),
             ' */',
             '#ifndef GUI_BUILTIN_CALENDAR_RESOURCES_H',
             '#define GUI_BUILTIN_CALENDAR_RESOURCES_H',
             '',
             '#include "ui_resources.h"',
             '',
             '#include <stdbool.h>',
             '#include <stdint.h>',
             '',
             '#define BUILTIN_CALENDAR_GENERATOR_VERSION "'
             + metadata['generator_version'] + '"',
             f'#define BUILTIN_CALENDAR_FORMAT_VERSION {metadata["format_version"]}U',
             f'#define BUILTIN_CALENDAR_INPUT_SHA256 "{metadata["input_sha256"]}"',
             '',
             f'#define BUILTIN_CALENDAR_CAL1_MAGIC {cal1["magic"]:#010x}UL',
             f'#define BUILTIN_CALENDAR_CAL1_FORMAT_VERSION {cal1["version"]}U',
             f'#define BUILTIN_CALENDAR_CAL1_BYTES {cal1["bytes"]}U',
             f'#define BUILTIN_CALENDAR_YEAR_MIN {cal1["year_min"]}U',
             f'#define BUILTIN_CALENDAR_YEAR_MAX {cal1["year_max"]}U',
             f'#define BUILTIN_CALENDAR_HOLIDAY_YEAR {cal1["holiday_year"]}U',
             f'#define BUILTIN_CALENDAR_CAL1_SHA256 "{cal1["sha256"]}"',
             '',
             f'#define BUILTIN_CALENDAR_COMPONENT_COUNT {ui["component_count"]}U',
             f'#define BUILTIN_CALENDAR_UI_DATA_BYTES {ui["data_bytes"]}U',
             f'#define BUILTIN_CALENDAR_COMPONENT_IDS "{_component_ids_from_metadata(ui)}"',
             f'#define BUILTIN_CALENDAR_UI_SHA256 "{ui["sha256"]}"',
             '/* Binding cases derive from the fixed templates; regenerate after layout edits. */',
             f'#define BUILTIN_CALENDAR_TOKEN_MASK 0x{ui["token_mask"]:08X}UL',
             '',
             '/* CAL1 bytes + component wire bytes (32 B each) + params/text blob. */',
             '#define BUILTIN_CALENDAR_PAYLOAD_BYTES '
             '(BUILTIN_CALENDAR_CAL1_BYTES + BUILTIN_CALENDAR_UI_DATA_BYTES + '
             'BUILTIN_CALENDAR_COMPONENT_COUNT * 32U)',
             '',
             '/* CAL1 payload, byte-compatible with GUI/calendar_resources.c. */',
             'extern const uint8_t builtin_calendar_cal1_blob[BUILTIN_CALENDAR_CAL1_BYTES];',
             '/* Trusted lite data: validated at generation, no runtime CAL1 directory parser. */',
             f'#define BUILTIN_CALENDAR_DATA_BYTES {cal1["bytes"] - CAL1_HEADER_BYTES}U',
             f'#define BUILTIN_CALENDAR_SECTION_COUNT {CAL1_SECTION_COUNT}U',
             'typedef struct { uint16_t offset, item_size, count; } builtin_calendar_section_t;',
             'extern const uint8_t builtin_calendar_data[BUILTIN_CALENDAR_DATA_BYTES];',
             'extern const builtin_calendar_section_t builtin_calendar_sections[BUILTIN_CALENDAR_SECTION_COUNT];',
             '',
             '/* Filtered UIR2 body for calendar mode 1: params then text per',
             ' * component in ascending id order.  Component params_offset/text_offset',
             ' * point into this blob; no runtime UIR2 parser is needed. */',
             'extern const uint8_t builtin_calendar_ui_data[BUILTIN_CALENDAR_UI_DATA_BYTES];',
             '',
             '/* Fixed component table; same wire struct as GUI/ui_resources.h. */',
             'extern const ui_component_t '
             'builtin_calendar_components[BUILTIN_CALENDAR_COMPONENT_COUNT];',
             '',
             '/* Direct readers for the generated table (little-endian target).',
             ' * They return false instead of reading out of bounds. */',
             'bool builtin_calendar_ui_params(const ui_component_t *component, '
             'int16_t *values);',
             'bool builtin_calendar_ui_text(const ui_component_t *component, '
             'uint8_t index, char *text, uint16_t size);',
             '',
             '#endif',
             '']
    return '\n'.join(lines)


def render_source(metadata, cal1_blob, ui_data, components):
    cal1 = metadata['cal1']
    ui = metadata['ui']
    override = [' * CAL1 override     : --calendar-data (not cross-checked against web)'] \
        if metadata.get('calendar_data_override') else []
    lines = ['/* Generated by tools/embed_calendar_resources.py; do not edit. */',
             '/*',
             f' * Generator version : {metadata["generator_version"]}',
             f' * Input SHA-256     : {metadata["input_sha256"]}',
             f' * CAL1              : {cal1["bytes"]} B, years {cal1["year_min"]}..'
             f'{cal1["year_max"]}, holiday year {cal1["holiday_year"]}',
             *override,
             f' * UI table          : {ui["component_count"]} components, data '
             f'{ui["data_bytes"]} B, read-only payload {metadata["payload_bytes"]} B',
             f' * Regenerate with   : {GENERATOR_COMMAND}',
             ' */',
             '#include "builtin_calendar_resources.h"',
             '',
             '#include <string.h>',
             '',
             '#define BUILTIN_CALENDAR_COMPONENT_WIRE_BYTES 32U',
             '',
             'typedef char builtin_calendar_component_wire_size_check[',
             '    (sizeof(ui_component_t) == BUILTIN_CALENDAR_COMPONENT_WIRE_BYTES) ? 1 : -1];',
             'typedef char builtin_calendar_component_count_check[',
             '    (sizeof(builtin_calendar_components) / '
             'sizeof(builtin_calendar_components[0]) ==',
             '     BUILTIN_CALENDAR_COMPONENT_COUNT) ? 1 : -1];',
             'typedef char builtin_calendar_cal1_size_check[',
             '    (sizeof(builtin_calendar_cal1_blob) == '
             'BUILTIN_CALENDAR_CAL1_BYTES) ? 1 : -1];',
             'typedef char builtin_calendar_ui_data_size_check[',
             '    (sizeof(builtin_calendar_ui_data) == '
             'BUILTIN_CALENDAR_UI_DATA_BYTES) ? 1 : -1];',
             '']
    lines += _format_bytes('builtin_calendar_cal1_blob',
                           'BUILTIN_CALENDAR_CAL1_BYTES', cal1_blob)
    lines.append('')
    if len(cal1_blob) - CAL1_HEADER_BYTES > 0xFFFF:
        raise ValueError('lite calendar data exceeds 16-bit section offsets')
    lines += _format_bytes('builtin_calendar_data', 'BUILTIN_CALENDAR_DATA_BYTES',
                           cal1_blob[CAL1_HEADER_BYTES:])
    lines += ['', 'const builtin_calendar_section_t builtin_calendar_sections[BUILTIN_CALENDAR_SECTION_COUNT] = {']
    for record in cal1['section_records']:
        lines.append(f'    {{{record["offset"] - CAL1_HEADER_BYTES}, {record["item_size"]}, {record["count"]}}},')
    lines += ['};', '']
    lines += _format_bytes('builtin_calendar_ui_data',
                           'BUILTIN_CALENDAR_UI_DATA_BYTES', ui_data)
    lines.append('')
    lines += _format_component_rows(components)
    lines += [
        '',
        'bool builtin_calendar_ui_params(const ui_component_t *component, int16_t *values)',
        '{',
        '    uint32_t bytes;',
        '',
        '    if (!component || !values)',
        '        return false;',
        '    bytes = (uint32_t)component->params_count * 2U;',
        '    if ((uint32_t)component->params_offset > BUILTIN_CALENDAR_UI_DATA_BYTES ||',
        '        bytes > BUILTIN_CALENDAR_UI_DATA_BYTES - '
        '(uint32_t)component->params_offset)',
        '        return false;',
        '    memcpy(values, &builtin_calendar_ui_data[component->params_offset], bytes);',
        '    return true;',
        '}',
        '',
        'bool builtin_calendar_ui_text(const ui_component_t *component, uint8_t index,',
        '                              char *text, uint16_t size)',
        '{',
        '    uint32_t at = 0;',
        '    uint32_t length;',
        '    uint32_t count;',
        '',
        '    if (!component || !text || !size || index >= component->text_count)',
        '        return false;',
        '    if ((uint32_t)component->text_offset > BUILTIN_CALENDAR_UI_DATA_BYTES ||',
        '        (uint32_t)component->text_length > BUILTIN_CALENDAR_UI_DATA_BYTES -',
        '                                           (uint32_t)component->text_offset)',
        '        return false;',
        '    length = component->text_length;',
        '    while (index && at < length) {',
        '        if (!builtin_calendar_ui_data[component->text_offset + at])',
        '            --index;',
        '        ++at;',
        '    }',
        '    if (index || at >= length)',
        '        return false;',
        '    count = length - at;',
        '    if (count > size)',
        '        count = size;',
        '    if (!count)',
        '        return false;',
        '    memcpy(text, &builtin_calendar_ui_data[component->text_offset + at], count);',
        '    return memchr(text, 0, count) != NULL;',
        '}',
        '']
    return '\n'.join(lines)


# ---------------------------------------------------------------------------
# Build / write / check
# ---------------------------------------------------------------------------

def build(layout_path=UI_LAYOUT_PATH, calendar_data=None):
    """Build both generated file contents in memory (deterministic)."""
    calendar_data = _resolve_calendar_data(calendar_data)
    cal1_blob, cal1_records, cal1_metadata = build_cal1(calendar_data)
    ui_data, components = build_components(layout_path)
    input_digest = input_sha256(layout_path, calendar_data)
    component_ids = [component.id for component in components]
    metadata = {
        'generator_version': GENERATOR_VERSION,
        'format_version': GENERATED_FORMAT_VERSION,
        'input_sha256': input_digest,
        'cal1': {**cal1_metadata,
                 'sha256': hashlib.sha256(cal1_blob).hexdigest()},
        'ui': {'sha256': hashlib.sha256(ui_data).hexdigest(),
               'data_bytes': len(ui_data),
               'component_count': len(components),
               'component_ids': component_ids,
               'token_mask': used_token_mask(components)},
        'payload_bytes': len(cal1_blob) + len(ui_data) + UIR2_RECORD_SIZE * len(components),
        'calendar_data_override': calendar_data is not None,
    }
    header = render_header(metadata)
    source = render_source(metadata, cal1_blob, ui_data, components)
    return GeneratedResources(header=header, source=source, cal1_blob=cal1_blob,
                              cal1_records=cal1_records, ui_data=ui_data,
                              components=components, metadata=metadata)


def _write_text(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_bytes(text.encode('utf-8'))
    temporary.replace(path)


def write_outputs(result, output_dir=GUI_DIR):
    output_dir = Path(output_dir)
    _write_text(output_dir / HEADER_NAME, result.header)
    _write_text(output_dir / SOURCE_NAME, result.source)


def check_outputs(result, output_dir=GUI_DIR):
    """Return a list of human-readable differences against committed files."""
    output_dir = Path(output_dir)
    problems = []
    for name, expected in ((HEADER_NAME, result.header), (SOURCE_NAME, result.source)):
        path = output_dir / name
        if not path.exists():
            problems.append(f'{path}: missing generated file')
            continue
        try:
            actual = path.read_text(encoding='utf-8')
        except OSError as error:
            problems.append(f'{path}: cannot read: {error}')
            continue
        if actual == expected:
            continue
        first = next((number for number, (left, right) in
                      enumerate(zip(actual.splitlines(), expected.splitlines()), 1)
                      if left != right), None)
        where = f'first difference near line {first}' if first else 'file length differs'
        problems.append(f'{path}: differs from regenerated content ({where})')
    return problems


def _summary(result):
    cal1 = result.metadata['cal1']
    ui = result.metadata['ui']
    return (f'CAL1 {cal1["bytes"]} B (years {cal1["year_min"]}..{cal1["year_max"]}, '
            f'holiday year {cal1["holiday_year"]}), UI {ui["component_count"]} '
            f'components / {ui["data_bytes"]} B data, read-only payload '
            f'{result.metadata["payload_bytes"]} B, input sha256 '
            f'{result.metadata["input_sha256"]}')


def main(argv=None):
    parser = argparse.ArgumentParser(
        description='Generate GUI/builtin_calendar_resources.{h,c} for the lite build.')
    parser.add_argument('--check', action='store_true',
                        help='compare regenerated content with the committed files')
    parser.add_argument('--output-dir', type=Path, default=GUI_DIR,
                        help='output directory (default: GUI/)')
    parser.add_argument('--calendar-data', type=Path,
                        help='optional CAL1 year/table override JSON, same format as '
                             'tools/resource_pack.py --calendar-data')
    args = parser.parse_args(argv)
    try:
        result = build(calendar_data=args.calendar_data)
        if args.check:
            problems = check_outputs(result, args.output_dir)
            if problems:
                for problem in problems:
                    print(f'embed_calendar_resources: {problem}', file=sys.stderr)
                print('embed_calendar_resources: generated files are stale; '
                      f'run: {GENERATOR_COMMAND}', file=sys.stderr)
                return 1
            print(f'embed_calendar_resources: OK, generated files are up to date '
                  f'({_summary(result)})')
            return 0
        write_outputs(result, args.output_dir)
        output_dir = Path(args.output_dir)
        print(f'embed_calendar_resources: wrote {output_dir / HEADER_NAME} and '
              f'{output_dir / SOURCE_NAME}')
        print(f'embed_calendar_resources: {_summary(result)}')
        return 0
    except (OSError, ValueError, ImportError) as error:
        print(f'embed_calendar_resources: error: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
