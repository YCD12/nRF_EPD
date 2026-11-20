"""Contract tests for the lite built-in calendar resource generator.

These checks are static/hermetic: they never build firmware and never touch
external flash.  They guard the generated GUI/builtin_calendar_resources.{h,c}
artifacts against the real CAL1 parser (GUI/calendar_resources.c), the real
UIR2 layout (resources/ui-layout.json) and the web default project.
"""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib

ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / 'tools/embed_calendar_resources.py'
HEADER_PATH = ROOT / 'GUI/builtin_calendar_resources.h'
SOURCE_PATH = ROOT / 'GUI/builtin_calendar_resources.c'
CALENDAR_C_PATH = ROOT / 'GUI/calendar_resources.c'
UI_LAYOUT_PATH = ROOT / 'resources/ui-layout.json'
UI_SCHEMA_PATH = ROOT / 'resources/ui-schema.json'
DEFAULT_PROJECT_PATH = ROOT / 'html/resources/default-project.json'

_SPEC = importlib.util.spec_from_file_location('embed_calendar_resources', TOOL)
gen = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(gen)


def read_text(path):
    return Path(path).read_text(encoding='utf-8')


def run_tool(*args, env_extra=None):
    env = os.environ.copy()
    env.update(env_extra or {})
    return subprocess.run([sys.executable, str(TOOL), *args], cwd=str(ROOT),
                          capture_output=True, text=True, env=env)


def macro_value(text, name):
    match = re.search(r'^#define\s+' + re.escape(name) + r'\s+(.+)$', text, re.M)
    if not match:
        raise AssertionError(f'missing macro {name}')
    return match.group(1).strip()


def macro_int(text, name):
    value = macro_value(text, name)
    if value.endswith('UL'):
        value = value[:-2]
    elif value.endswith('U'):
        value = value[:-1]
    return int(value, 0)


def macro_string(text, name):
    value = macro_value(text, name)
    if not (value.startswith('"') and value.endswith('"')):
        raise AssertionError(f'{name} is not a string literal')
    return value[1:-1]


def c_byte_array(source, symbol):
    match = re.search(r'const\s+uint8_t\s+' + re.escape(symbol) +
                      r'\s*\[[^\]]*\]\s*=\s*\{(.*?)\n\};', source, re.S)
    if not match:
        raise AssertionError(f'generated source has no {symbol} array')
    return bytes(int(value, 16) for value in re.findall(r'0x([0-9A-Fa-f]{2})',
                                                        match.group(1)))


def c_component_rows(source):
    match = re.search(r'const\s+ui_component_t\s+builtin_calendar_components'
                      r'\s*\[[^\]]*\]\s*=\s*\{(.*?)\n\};', source, re.S)
    if not match:
        raise AssertionError('generated source has no component table')
    body = re.sub(r'/\*.*?\*/', '', match.group(1), flags=re.S)
    return [tuple(int(value) for value in row.split(','))
            for row in re.findall(r'\{([^{}]*)\}', body)]


class EmbedCalendarResourcesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.result = gen.build()
        cls.metadata = cls.result.metadata
        cls.cal1 = cls.result.cal1_blob
        cls.ui_data = cls.result.ui_data
        cls.components = cls.result.components
        cls.model = json.loads(read_text(UI_LAYOUT_PATH))
        cls.schema = json.loads(read_text(UI_SCHEMA_PATH))
        cls.header = read_text(HEADER_PATH)
        cls.source = read_text(SOURCE_PATH)

    # -- generated artifacts -------------------------------------------------

    def test_compact_lite_data_and_index_match_validated_cal1(self):
        self.assertEqual(c_byte_array(self.source, 'builtin_calendar_data'),
                         self.cal1[gen.CAL1_HEADER_BYTES:])
        match = re.search(r'builtin_calendar_sections\[[^\]]*\]\s*=\s*\{(.*?)\n\};',
                          self.source, re.S)
        self.assertIsNotNone(match)
        rows = [tuple(map(int, row.split(',')))
                for row in re.findall(r'\{([^{}]*)\}', match.group(1))]
        self.assertEqual(rows, [(r['offset']-gen.CAL1_HEADER_BYTES, r['item_size'], r['count'])
                                for r in self.metadata['cal1']['section_records']])
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_DATA_BYTES'),
                         len(self.cal1)-gen.CAL1_HEADER_BYTES)

    def test_committed_artifacts_are_current(self):
        process = run_tool('--check')
        self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
        self.assertIn('up to date', process.stdout)
        self.assertEqual(gen.check_outputs(self.result, ROOT / 'GUI'), [])

    def test_build_is_deterministic_across_processes(self):
        with tempfile.TemporaryDirectory() as first, \
                tempfile.TemporaryDirectory() as second:
            for directory, seed in ((first, '1'), (second, '424242')):
                process = run_tool('--output-dir', directory,
                                   env_extra={'PYTHONHASHSEED': seed})
                self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
            for name in (gen.HEADER_NAME, gen.SOURCE_NAME):
                first_bytes = (Path(first) / name).read_bytes()
                self.assertEqual(first_bytes, (Path(second) / name).read_bytes())
                expected = self.result.header if name == gen.HEADER_NAME \
                    else self.result.source
                self.assertEqual(first_bytes, expected.encode('utf-8'))
            # No timestamps or absolute workspace paths may leak into generated data.
            for name in (gen.HEADER_NAME, gen.SOURCE_NAME):
                content = (Path(first) / name).read_text(encoding='utf-8')
                self.assertNotIn(str(ROOT), content)
                self.assertNotIn('2026-11-11', content)

    def test_check_mode_detects_stale_and_missing_files(self):
        with tempfile.TemporaryDirectory() as directory:
            process = run_tool('--output-dir', directory)
            self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
            process = run_tool('--check', '--output-dir', directory)
            self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
            with (Path(directory) / gen.SOURCE_NAME).open('a', encoding='utf-8') as stream:
                stream.write('\n/* stale */\n')
            process = run_tool('--check', '--output-dir', directory)
            self.assertNotEqual(process.returncode, 0)
            self.assertIn('stale', process.stderr)
            process = run_tool('--output-dir', directory)
            self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
            (Path(directory) / gen.HEADER_NAME).unlink()
            process = run_tool('--check', '--output-dir', directory)
            self.assertNotEqual(process.returncode, 0)
            self.assertIn('missing', process.stderr)

    # -- component filtering -------------------------------------------------

    def test_calendar_mode_filter_is_stable_and_complete(self):
        expected = sorted(component['id'] for component in self.model['components']
                          if component['modes'] & gen.UI_MODE_CALENDAR_MASK)
        self.assertEqual(self.metadata['ui']['component_ids'], expected)
        self.assertEqual([component.id for component in self.components], expected)
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_COMPONENT_COUNT'),
                         len(expected))
        self.assertEqual(macro_string(self.header, 'BUILTIN_CALENDAR_COMPONENT_IDS'),
                         ','.join(str(component_id) for component_id in expected))
        # The full layout does contain clock/todo widgets; the lite table must not.
        self.assertTrue(any(component['kind'] == gen.UI_KIND_CLOCK
                            for component in self.model['components']))
        self.assertTrue(any(component['kind'] == gen.UI_KIND_TODO
                            for component in self.model['components']))
        for component in self.components:
            self.assertNotEqual(component.kind, gen.UI_KIND_CLOCK)
            self.assertNotEqual(component.kind, gen.UI_KIND_TODO)
            self.assertTrue(component.modes & gen.UI_MODE_CALENDAR_MASK)
            for text in component.json_component['text']:
                self.assertNotIn('{todo', text)
            self.assertNotIn('{clock', text)
        # The shared SYNC overlay/URL keeps the full-layout modes and flags.
        for component_id in gen.REQUIRED_SYNC_COMPONENT_IDS:
            component = next(item for item in self.components if item.id == component_id)
            self.assertEqual(component.modes, gen.SYNC_COMPONENT_MODES)
            self.assertEqual(component.flags, gen.UI_FLAG_SYNC_ONLY)
            self.assertEqual(component.record[0], gen.SYNC_COMPONENT_MODES)
            self.assertEqual(component.record[3], gen.UI_FLAG_SYNC_ONLY)

    def test_component_records_satisfy_ui_resources_contract(self):
        # Mirrors the checks in GUI/ui_resources.c:ui_resources_init().
        for component in self.components:
            record = component.record
            self.assertIn(component.kind, range(1, 7))
            self.assertTrue(1 <= record[0] <= 31)
            self.assertTrue(1 <= record[1] <= 255)
            self.assertTrue(0 <= record[3] <= 15)
            self.assertNotEqual(record[3] & 12, 12)
            for font in record[4:7]:
                self.assertTrue(font == 255 or font <= 3)
            self.assertTrue(0 <= record[7] <= 2)
            self.assertEqual(record[17], 0)
            self.assertTrue(record[14] <= 2 and record[15] <= 2 and record[16] <= 2)
            self.assertGreaterEqual(record[8], 0)
            self.assertGreaterEqual(record[9], 0)
            self.assertGreaterEqual(record[10], 1)
            self.assertGreaterEqual(record[11], 1)
            self.assertLessEqual(record[8] + record[10], 800)
            self.assertLessEqual(record[9] + record[11], 480)
            expected_texts = (1 if component.kind == 1
                              else 2 if component.kind == 3
                              else 3 if component.kind == 6 else 0)
            self.assertEqual(record[20], expected_texts)
            if component.kind != 1:
                self.assertEqual(record[7], 0)
            if component.kind != 4:
                self.assertEqual((record[12], record[13]), (0, 0))

    def test_component_offsets_params_text_and_url_are_preserved(self):
        schema = self.schema
        codec = gen.ui_codec()
        layout = {component['id']: component for component in self.model['components']}
        cursor = 0
        for component in self.components:
            source = layout[component.id]
            record = component.record
            self.assertEqual(record[0], source['modes'])
            self.assertEqual(record[1], source['id'])
            self.assertEqual(record[2], source['kind'])
            self.assertEqual(record[3], source['flags'])
            self.assertEqual(record[4:7], tuple(source['fonts']))
            self.assertEqual(record[7], source['align'])
            self.assertEqual(record[8:14], (source['x'], source['y'], source['width'],
                                            source['height'], source['value0'],
                                            source['value1']))
            self.assertEqual(record[14:17], (source['foreground'], source['background'],
                                             source['accent']))
            # Offsets are canonical: params then text, contiguous ascending id.
            self.assertEqual(record[18], cursor)
            params = record[19] * 2
            self.assertEqual(record[21], record[18] + params)
            self.assertEqual(record[22], len(component.text))
            cursor = record[21] + record[22]
            self.assertLessEqual(cursor, len(self.ui_data))
            # Style params decode to the JSON style values in schema order.
            fields = schema['styles'][str(source['kind'])]
            expected_params = struct.pack(
                '<' + 'h' * len(fields),
                *[source['style'][key] for key, _low, _high, _default in fields])
            self.assertEqual(self.ui_data[record[18]:record[18] + params],
                             expected_params)
            self.assertEqual(record[19], len(fields))
            # Text streams are the codec templates for the source layout texts.
            expected_text = b''.join(codec.template(text) for text in source['text'])
            self.assertEqual(self.ui_data[record[21]:record[21] + record[22]],
                             expected_text)
        self.assertEqual(cursor, len(self.ui_data))
        url = next(component for component in self.components if component.id == 44)
        self.assertEqual(url.text, gen.PUBLIC_URL.encode('utf-8') + b'\x00')
        sync_text = next(component for component in self.components
                         if component.id == 43)
        self.assertEqual(sync_text.text, b'SYNC TIME!\x00')

    def test_emitted_c_arrays_match_in_memory_generation(self):
        self.assertEqual(c_byte_array(self.source, 'builtin_calendar_cal1_blob'),
                         self.cal1)
        self.assertEqual(c_byte_array(self.source, 'builtin_calendar_ui_data'),
                         self.ui_data)
        rows = c_component_rows(self.source)
        self.assertEqual(rows, [component.record for component in self.components])

    def test_token_mask_tracks_actual_templates_and_layout_edits(self):
        schema = json.loads(read_text(UI_SCHEMA_PATH))
        tokens = schema['tokens']
        expected = {'year', 'month', 'stem', 'branch', 'zodiac', 'lunar_month',
                    'lunar_day', 'week', 'voltage', 'ssid'}
        mask = sum(1 << (tokens.index(name) + 1) for name in expected)
        self.assertEqual(self.metadata['ui']['token_mask'], mask)
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_TOKEN_MASK'), mask)
        # Adding a token to the layout brings its implementation back without
        # maintaining a second firmware whitelist. Font/color operands do not.
        model = json.loads(read_text(UI_LAYOUT_PATH))
        model['components'][0]['text'][0] += '{day}{f2}{c1}'
        with tempfile.TemporaryDirectory() as directory:
            layout = Path(directory) / 'layout.json'
            layout.write_text(json.dumps(model), encoding='utf-8')
            result = gen.build(layout_path=layout)
        self.assertEqual(result.metadata['ui']['token_mask'],
                         mask | (1 << (tokens.index('day') + 1)))

    # -- CAL1 ---------------------------------------------------------------

    def test_cal1_matches_firmware_parser_contract(self):
        parser_source = read_text(CALENDAR_C_PATH)

        def number(pattern):
            return int(re.search(pattern, parser_source).group(1), 0)

        magic = number(r'#define CAL_MAGIC\s+(0x[0-9A-Fa-f]+)UL')
        version = number(r'#define CAL_VERSION\s+(\d+)U')
        header_size = number(r'#define CAL_HEADER_SIZE\s+(\d+)U')
        entry_size = number(r'#define CAL_ENTRY_SIZE\s+(\d+)U')
        sections = number(r'#define CAL_SECTIONS\s+(\d+)U')
        sizes = [int(value) for value in re.search(
            r'sizes\[CAL_SECTIONS\]\s*=\s*\{([^}]*)\}', parser_source).group(1).split(',')]
        counts = [int(value) for value in re.search(
            r'counts\[CAL_SECTIONS\]\s*=\s*\{([^}]*)\}', parser_source).group(1).split(',')]
        self.assertEqual(len(sizes), sections)
        self.assertEqual(len(counts), sections)

        blob = self.cal1
        blob_magic, blob_version, blob_sections, year_min, year_max, holiday_year, \
            reserved = struct.unpack_from('<I6H', blob, 0)
        self.assertEqual(blob_magic, magic)
        self.assertEqual(blob_version, version)
        self.assertEqual(blob_sections, sections)
        self.assertEqual(reserved, 0)
        # Bounds enforced by calendar_resources.c.
        self.assertTrue(1584 <= year_min <= year_max <= 4095)
        self.assertTrue(1583 <= holiday_year <= 4095)
        self.assertTrue(year_min <= holiday_year <= year_max)
        # Lite embeds the product year window (not the wider web/factory window).
        self.assertEqual((year_min, year_max, holiday_year), (2026, 2027, 2026))
        years = year_max - year_min + 1
        end = header_size + sections * entry_size
        base_offsets = {}
        section_counts = {}
        for index in range(sections):
            section_id, item_size, count, section_reserved, offset, length = \
                struct.unpack_from('<4H2I', blob, header_size + index * entry_size)
            self.assertEqual(section_id, index + 1)
            self.assertEqual(section_reserved, 0)
            self.assertEqual(item_size, sizes[index])
            if counts[index]:
                self.assertEqual(count, counts[index])
            self.assertEqual(length, item_size * count)
            self.assertEqual(offset, end)
            self.assertLessEqual(offset + length, len(blob))
            end = offset + length
            base_offsets[section_id] = offset
            section_counts[section_id] = count
        self.assertEqual(end, len(blob))
        self.assertEqual(len(blob), self.metadata['cal1']['bytes'])
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_CAL1_BYTES'),
                         len(blob))
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_YEAR_MIN'),
                         year_min)
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_YEAR_MAX'),
                         year_max)
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_HOLIDAY_YEAR'),
                         holiday_year)
        # Year-dependent table shapes from calendar_resources.c.
        self.assertEqual(section_counts[9], years + 2)
        self.assertEqual(section_counts[10], years + 2)
        self.assertEqual(section_counts[11], (years + 1) * 3)
        self.assertGreater(section_counts[15], 0)
        for section_id in (9, 10):
            self.assertEqual(struct.unpack_from('<I', blob, base_offsets[section_id])[0],
                             year_min - 1)
        self.assertEqual(hashlib.sha256(blob).hexdigest(),
                         self.metadata['cal1']['sha256'])

    def test_cal1_is_derived_from_web_default_project_tables(self):
        """Lite 2026..2027 is a valid slice of the web/full 2025..2027 package."""
        project = json.loads(read_text(DEFAULT_PROJECT_PATH))
        self.assertEqual(project['format'], 'EPD-RESOURCE-PROJECT-1')
        files = {row['name']: base64.b64decode(row['base64'])
                 for row in project['files']}
        package = files['calendar.ers']
        self.assertEqual(len(package), 32 + 1436 + 12)
        self.assertEqual(struct.unpack_from('<I', package, 12)[0], 1436)
        web_payload = package[32:-12]
        self.assertEqual(zlib.crc32(web_payload), struct.unpack_from('<I', package, 16)[0])

        def parse(blob):
            magic, version, sections, year_min, year_max, holiday_year, reserved = \
                struct.unpack_from('<I6H', blob, 0)
            self.assertEqual((magic, version, sections, reserved),
                             (gen.CAL1_MAGIC, gen.CAL1_FORMAT_VERSION,
                              gen.CAL1_SECTION_COUNT, 0))
            meta = {'year_min': year_min, 'year_max': year_max,
                    'holiday_year': holiday_year, 'sections': {}}
            end = gen.CAL1_HEADER_BYTES
            for index in range(sections):
                _, item_size, count, _, offset, length = struct.unpack_from(
                    '<4H2I', blob, gen.CAL1_HEADER_SIZE + index * gen.CAL1_ENTRY_SIZE)
                self.assertEqual(offset, end)
                self.assertEqual(length, item_size * count)
                end = offset + length
                meta['sections'][gen.CAL1_SECTION_NAMES[index]] = blob[offset:end]
            self.assertEqual(end, len(blob))
            return meta

        web = parse(web_payload)
        lite = parse(self.cal1)
        self.assertEqual((web['year_min'], web['year_max'], web['holiday_year']),
                         (2025, 2027, 2026))
        self.assertEqual((lite['year_min'], lite['year_max'], lite['holiday_year']),
                         (2026, 2027, 2026))
        # Fixed name/festival tables must be byte-identical.
        for name in gen.CAL1_SECTION_NAMES:
            if name in ('lunar_month_days', 'solar_new_year', 'jieqi_year_bits'):
                continue
            self.assertEqual(lite['sections'][name], web['sections'][name], name)
        # Calculation tables: base-2025 header plus the 2025..2027 rows.
        lite_month = struct.unpack('<%dI' % (len(lite['sections']['lunar_month_days']) // 4),
                                   lite['sections']['lunar_month_days'])
        web_month = struct.unpack('<%dI' % (len(web['sections']['lunar_month_days']) // 4),
                                  web['sections']['lunar_month_days'])
        self.assertEqual(lite_month, (2025,) + web_month[2:5])
        lite_solar = struct.unpack('<%dI' % (len(lite['sections']['solar_new_year']) // 4),
                                   lite['sections']['solar_new_year'])
        web_solar = struct.unpack('<%dI' % (len(web['sections']['solar_new_year']) // 4),
                                  web['sections']['solar_new_year'])
        self.assertEqual(lite_solar, (2025,) + web_solar[2:5])
        # jieqi rows for 2025..2027 are web rows 1..3.
        self.assertEqual(lite['sections']['jieqi_year_bits'],
                         web['sections']['jieqi_year_bits'][3:12])

    def test_default_window_override_is_committed(self):
        self.assertTrue(gen.LITE_CALENDAR_WINDOW_PATH.is_file())
        window = json.loads(read_text(gen.LITE_CALENDAR_WINDOW_PATH))
        self.assertEqual((window['year_min'], window['year_max'],
                          window['holiday_year']), (2026, 2027, 2026))
        self.assertEqual(len(window['lunar_month_days']), 4)
        self.assertEqual(len(window['solar_new_year']), 4)
        self.assertEqual(len(window['jieqi_year_bits']), 9)

    def test_calendar_data_override_updates_metadata(self):
        override = {'holiday_year': 2027, 'holidays': [0x0101, 0x1102]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'calendar.json'
            path.write_text(json.dumps(override), encoding='utf-8')
            result = gen.build(calendar_data=path)
        blob = result.cal1_blob
        self.assertEqual(struct.unpack_from('<H', blob, 12)[0], 2027)
        self.assertEqual(macro_int(result.header, 'BUILTIN_CALENDAR_HOLIDAY_YEAR'),
                         2027)
        self.assertNotEqual(blob, self.cal1)
        self.assertNotEqual(result.metadata['input_sha256'],
                            self.metadata['input_sha256'])
        holidays_record = next(record for record in result.cal1_records
                               if record['name'] == 'holidays')
        self.assertEqual(holidays_record['count'], 2)

    # -- metadata / provenance ----------------------------------------------

    def test_header_metadata_matches_inputs(self):
        self.assertEqual(macro_string(self.header, 'BUILTIN_CALENDAR_GENERATOR_VERSION'),
                         gen.GENERATOR_VERSION)
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_FORMAT_VERSION'),
                         gen.GENERATED_FORMAT_VERSION)
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_COMPONENT_COUNT'),
                         len(self.components))
        self.assertEqual(macro_int(self.header, 'BUILTIN_CALENDAR_UI_DATA_BYTES'),
                         len(self.ui_data))
        self.assertEqual(macro_string(self.header, 'BUILTIN_CALENDAR_INPUT_SHA256'),
                         gen.input_sha256())
        self.assertEqual(self.metadata['input_sha256'], gen.input_sha256())
        self.assertEqual(macro_string(self.header, 'BUILTIN_CALENDAR_CAL1_SHA256'),
                         hashlib.sha256(self.cal1).hexdigest())
        self.assertEqual(macro_string(self.header, 'BUILTIN_CALENDAR_UI_SHA256'),
                         hashlib.sha256(self.ui_data).hexdigest())
        expected_payload = len(self.cal1) + len(self.ui_data) + 32 * len(self.components)
        self.assertEqual(self.metadata['payload_bytes'], expected_payload)
        self.assertLess(expected_payload, 4096)  # lite rodata budget guard
        self.assertIn('#include "ui_resources.h"', self.header)
        self.assertIn('builtin_calendar_ui_params', self.source)
        self.assertIn('builtin_calendar_ui_text', self.source)
        self.assertIn('builtin_calendar_cal1_blob', self.source)
        self.assertIn('builtin_calendar_components', self.source)

    def test_input_hash_tracks_layout_changes(self):
        model = json.loads(read_text(UI_LAYOUT_PATH))
        label = next(component for component in model['components']
                     if component['id'] == 26)
        label['x'] -= 1
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ui-layout.json'
            path.write_text(json.dumps(model), encoding='utf-8')
            result = gen.build(layout_path=path)
        self.assertNotEqual(result.metadata['input_sha256'],
                            self.metadata['input_sha256'])
        self.assertEqual(result.cal1_blob, self.cal1)
        # The changed geometry lives in the component table, not in the blob.
        self.assertEqual(result.ui_data, self.ui_data)
        self.assertNotEqual(result.header, self.header)
        regenerated = next(component for component in result.components
                           if component.id == 26)
        self.assertEqual(regenerated.record[8], 609)

    def test_generator_rejects_changed_sync_url(self):
        model = json.loads(read_text(UI_LAYOUT_PATH))
        url = next(component for component in model['components']
                   if component['id'] == 44)
        url['text'] = ['https://example.invalid/']
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ui-layout.json'
            path.write_text(json.dumps(model), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'release URL'):
                gen.build(layout_path=path)

    def test_generator_rejects_clock_or_todo_in_calendar_mode(self):
        model = json.loads(read_text(UI_LAYOUT_PATH))
        clock = next(component for component in model['components']
                     if component['id'] == 12)
        clock['modes'] = 1 | clock['modes']
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ui-layout.json'
            path.write_text(json.dumps(model), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'clock'):
                gen.build(layout_path=path)


if __name__ == '__main__':
    unittest.main()
