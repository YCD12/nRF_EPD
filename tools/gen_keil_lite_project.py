"""Generate the standalone Keil lite project from the full single-target template.

The lite firmware must be built from its own uVision project.  Keeping one
project with two product targets is explicitly forbidden: an old uVision
session once merged both targets' file lists back together, which duplicated
startup/observers objects and produced AC6 errors and L6235E (see
docs/lite-implementation-plan-20261111.md section 5, principle 7).

For P1 the lite project mirrors the full project's groups and file list except
for the product macro, output paths and the After Make hook. Since the lite
backend split, the source list is also derived from the full template: the
libraries that are replaced by lite-only backends are removed and the new files
are appended to the EPD/GUI groups.

Transformations applied to Keil/EPD-nRF52.uvprojx:
  * target renamed from nRF52811_xxAA to nRF52811_xxAA_lite (single target);
  * C and assembler defines gain EPD_PROFILE_LITE=1 (and never carry
    EPD_PROFILE_FULL; EPD/app/epd_features.h makes the two mutually
    exclusive);
  * output directory/output name/listings moved to lite-only paths so a lite
    build cannot overwrite full artifacts (a lite/ subdirectory of the ignored
    Keil/_build_nRF52 and Keil/Listings folders, plus the -lite output name);
  * the After Make hook is emptied: the lite build must not call
    tools/keil-postbuild.bat, which produces the full merged HEX and OTA ZIP;
  * the RTE package block only pins the lite target.

Usage:
    python tools/gen_keil_lite_project.py           # (re)write the project
    python tools/gen_keil_lite_project.py --check   # exit 1 if out of date
"""
from __future__ import annotations

import argparse
import difflib
from pathlib import Path
import re
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / 'Keil/EPD-nRF52.uvprojx'
OUTPUT = ROOT / 'Keil/EPD-nRF52-lite.uvprojx'

# Sources that the GCC lite profile removes via PROFILE_EXCLUDE_SRC_FILES.
# Keep this list in step with config/profiles/lite.mk; the parity test checks
# the resulting Keil source set against the GCC profile.
LITE_REMOVE_SOURCES = (
    'calendar_annotations.c',
    'calendar_annotations_store.c',
    'epd_clock_refresh.c',
    'todo_items.c',
    'EPD_config.c',
    'fm25q04b.c',
    'resource_store.c',
    'resource_crc_flash.c',
    'font_store.c',
    'resource_protocol.c',
    'ui_resources.c',
)
# Files added by config/profiles/lite.mk, grouped like the full project.
LITE_ADD_SOURCES = (
    ('EPD', 'lite_holiday.c', r'..\EPD\app\lite_holiday.c'),
    ('EPD', 'lite_holiday_transfer.c', r'..\EPD\service\lite_holiday_transfer.c'),
    ('GUI', 'calendar_annotations_lite.c', r'..\GUI\calendar_annotations_lite.c'),
    ('EPD', 'lite_broadcast.c', r'..\EPD\app\lite_broadcast.c'),
    ('EPD', 'lite_time.c', r'..\EPD\app\lite_time.c'),
    ('EPD', 'lite_personal.c', r'..\EPD\app\lite_personal.c'),
    ('EPD', 'EPD_config_lite.c', r'..\EPD\board\EPD_config_lite.c'),
    ('EPD', 'lite_store.c', r'..\EPD\storage\lite_store.c'),
    ('EPD', 'lite_nvm.c', r'..\EPD\storage\lite_nvm.c'),
    ('EPD', 'resource_store_lite.c', r'..\EPD\storage\resource_store_lite.c'),
    ('EPD', 'resource_protocol_lite.c', r'..\EPD\service\resource_protocol_lite.c'),
    ('GUI', 'ui_resources_lite.c', r'..\GUI\ui_resources_lite.c'),
    ('GUI', 'builtin_calendar_resources.c', r'..\GUI\builtin_calendar_resources.c'),
)

LITE_TARGET = 'nRF52811_xxAA_lite'
FULL_TARGET = 'nRF52811_xxAA'
# The real full project writes to Keil/_build_nRF52 with Listings/.  The lite
# artifacts go to a "lite" subdirectory (and a distinct output name) so they can
# never collide with full artifacts.  The subdirectory is already covered by the
# repository's /Keil/_build_nRF52/ and /Keil/Listings/ ignore rules; the Keil
# output paths stay inside Keil/ like the full project.
FULL_OUTPUT_DIR = r'.\_build_nRF52'
LITE_OUTPUT_DIR = FULL_OUTPUT_DIR + r'\lite'
FULL_OUTPUT_NAME = 'EPD-nRF52'
LITE_OUTPUT_NAME = 'EPD-nRF52-lite'
FULL_LISTING_DIR = r'.\Listings'
LITE_LISTING_DIR = FULL_LISTING_DIR + r'\lite'
PROFILE_DEFINE = 'EPD_PROFILE_LITE=1'
# GCC's lite profile forces the built-in fonts (GUI_USE_EXTERNAL_FONTS=0,
# GUI_INCLUDE_INTERNAL_FONTS=1); the Keil full project relies on the header
# defaults (external fonts), so the lite project must pass them explicitly.
LITE_DEFINES = (
    PROFILE_DEFINE,
    'GUI_USE_EXTERNAL_FONTS=0',
    'GUI_INCLUDE_INTERNAL_FONTS=1',
)
# The full After Make hook generates the production HEX/OTA package.  Lite keeps
# the object file and the plain application HEX only, so every hook is disabled.
# The leading indentation of every replacement block is owned by the template
# text in front of the opening tag (the scripts replace from "<tag>" onwards).
AFTER_MAKE = (
    '<AfterMake>\n'
    '            <RunUserProg1>0</RunUserProg1>\n'
    '            <RunUserProg2>0</RunUserProg2>\n'
    '            <UserProg1Name></UserProg1Name>\n'
    '            <UserProg2Name></UserProg2Name>\n'
    '            <UserProg1Dos16Mode>0</UserProg1Dos16Mode>\n'
    '            <UserProg2Dos16Mode>0</UserProg2Dos16Mode>\n'
    '            <nStopA1X>0</nStopA1X>\n'
    '            <nStopA2X>0</nStopA2X>\n'
    '          </AfterMake>'
)


def _replace_once(text: str, pattern: str, replacement: str, label: str,
                  expected: str | None = None) -> str:
    """Replace exactly one match and return the new text.

    ``pattern`` must capture the current value as group 1 so a changed template
    is reported by ``label``/``expected`` instead of being copied silently.
    """
    # A callable replacement keeps literal Windows backslashes out of the
    # template parser (``.\Listings`` must not be read as a group escape).
    new_text, count = re.subn(pattern, lambda _match: replacement, text, count=0,
                              flags=re.DOTALL)
    if count != 1:
        raise SystemExit(
            f'gen_keil_lite_project: expected exactly one {label} in '
            f'{TEMPLATE.name}, found {count}; the template changed, update the generator')
    if expected is not None:
        match = re.search(pattern, text, flags=re.DOTALL)
        if match is None or match.group(1) != expected:
            raise SystemExit(
                f'gen_keil_lite_project: {label} is {match.group(1)!r}, '
                f'expected {expected!r}; the template changed, update the generator')
    return new_text


def _element_block(text: str, tag: str) -> tuple[int, int]:
    """Return the [start, end) slice of the first non self-closing <tag> block."""
    start = text.index(f'<{tag}>')
    end = text.index(f'</{tag}>', start) + len(f'</{tag}>')
    return start, end


def _replace_element(text: str, tag: str, replacement: str) -> str:
    start, end = _element_block(text, tag)
    return text[:start] + replacement + text[end:]


def _append_define(text: str, section: str, define: str) -> str:
    """Append one token to the first <Define> list inside section (Cads/Aads)."""
    start, end = _element_block(text, section)
    block = text[start:end]
    match = re.search(r'<Define>([^<]*)</Define>', block)
    if match is None:
        raise SystemExit(
            f'gen_keil_lite_project: no <Define> in <{section}> of {TEMPLATE.name}')
    tokens = match.group(1).split()
    if define in tokens:
        raise SystemExit(
            f'gen_keil_lite_project: {define} already present in <{section}>')
    new_block = block[:match.start(1)] + ' '.join(tokens + [define]) + block[match.end(1):]
    return text[:start] + new_block + text[end:]


def _remove_file_entries(text: str) -> str:
    """Remove the full-only sources that the lite profile replaces."""
    removed: set[str] = set()
    pattern = re.compile(
        r'\n[ \t]*<File>\n(?:(?!</File>).)*?</File>', re.DOTALL)

    def replace(match: re.Match[str]) -> str:
        block = match.group(0)
        name_match = re.search(r'<FileName>\s*([^<]+?)\s*</FileName>', block)
        if name_match is None:
            return block
        name = name_match.group(1)
        if name in LITE_REMOVE_SOURCES:
            removed.add(name)
            return ''
        return block

    text = pattern.sub(replace, text)
    missing = set(LITE_REMOVE_SOURCES) - removed
    if missing:
        raise SystemExit(
            'gen_keil_lite_project: template no longer contains lite-replaced '
            f'sources: {sorted(missing)}; update LITE_REMOVE_SOURCES')
    return text


def _add_file_entries(text: str) -> str:
    """Append the lite-only source files to their matching groups."""
    for group, name, path in LITE_ADD_SOURCES:
        group_tag = f'<GroupName>{group}</GroupName>'
        group_pos = text.find(group_tag)
        if group_pos < 0:
            raise SystemExit(
                f'gen_keil_lite_project: template has no group {group!r}')
        files_pos = text.find('<Files>', group_pos)
        files_end = text.find('</Files>', files_pos)
        if files_pos < 0 or files_end < 0:
            raise SystemExit(
                f'gen_keil_lite_project: group {group!r} has no <Files> block')
        insert_at = text.rfind('\n', files_pos, files_end)
        if insert_at < 0:
            raise SystemExit(
                f'gen_keil_lite_project: malformed <Files> block in group {group!r}')
        block = (
            '\n              <File>'
            f'\n                <FileName>{name}</FileName>'
            '\n                <FileType>1</FileType>'
            f'\n                <FilePath>{path}</FilePath>'
            '\n              </File>'
        )
        text = text[:insert_at] + block + text[insert_at:]
    return text


def generate() -> str:
    """Build the lite project text from the full template (no file writes)."""
    text = TEMPLATE.read_text(encoding='utf-8')

    text = _replace_once(
        text, r'<TargetName>([^<]*)</TargetName>',
        f'<TargetName>{LITE_TARGET}</TargetName>',
        '<TargetName>', FULL_TARGET)
    text = _replace_once(
        text, r'<OutputDirectory>([^<]*)</OutputDirectory>',
        f'<OutputDirectory>{LITE_OUTPUT_DIR}\\</OutputDirectory>',
        '<OutputDirectory>', FULL_OUTPUT_DIR + '\\')
    text = _replace_once(
        text, r'<OutputName>([^<]*)</OutputName>',
        f'<OutputName>{LITE_OUTPUT_NAME}</OutputName>',
        '<OutputName>', FULL_OUTPUT_NAME)
    text = _replace_once(
        text, r'<ListingPath>([^<]*)</ListingPath>',
        f'<ListingPath>{LITE_LISTING_DIR}\\</ListingPath>',
        '<ListingPath>', FULL_LISTING_DIR + '\\')

    text = _append_define(text, 'Cads', PROFILE_DEFINE)
    text = _append_define(text, 'Aads', PROFILE_DEFINE)
    for define in LITE_DEFINES[1:]:
        text = _append_define(text, 'Cads', define)
        text = _append_define(text, 'Aads', define)
    text = _replace_element(text, 'AfterMake', AFTER_MAKE)

    rte_block = (
        '<targetInfos>\n'
        f'          <targetInfo name="{LITE_TARGET}" versionMatchMode="fixed"/>\n'
        '        </targetInfos>'
    )
    rte_start, rte_end = _element_block(text, 'targetInfos')
    old_rte_block = text[rte_start:rte_end]
    if f'name="{FULL_TARGET}"' not in old_rte_block:
        raise SystemExit(
            'gen_keil_lite_project: RTE targetInfos no longer pins '
            f'{FULL_TARGET}; the template changed, update the generator')
    text = text[:rte_start] + rte_block + text[rte_end:]

    text = _remove_file_entries(text)
    text = _add_file_entries(text)
    _validate(text)
    return text


def _validate(text: str) -> None:
    """Fail fast if the generated project does not have the required shape."""
    root = ET.fromstring(text)
    targets = root.findall('./Targets/Target')
    if len(targets) != 1:
        raise SystemExit(
            f'gen_keil_lite_project: lite project must have exactly one target, '
            f'got {len(targets)}')
    target = targets[0]
    if target.findtext('./TargetName') != LITE_TARGET:
        raise SystemExit('gen_keil_lite_project: unexpected target name')
    if target.findtext('./TargetOption/TargetArmAds/Cads/v6Lto') != '1':
        raise SystemExit('gen_keil_lite_project: Cads.v6Lto must stay 1 (AC6 LTO)')
    if target.findtext('./uAC6') != '1':
        raise SystemExit('gen_keil_lite_project: uAC6 must stay 1 (ARM Compiler 6)')
    for section, path in (('Cads', './TargetOption/TargetArmAds/Cads/VariousControls/Define'),
                          ('Aads', './TargetOption/TargetArmAds/Aads/VariousControls/Define')):
        defines = (target.findtext(path) or '').split()
        for define in LITE_DEFINES:
            if define not in defines:
                raise SystemExit(
                    f'gen_keil_lite_project: {section} defines miss {define}')
        if any(token.startswith('EPD_PROFILE_FULL') for token in defines):
            raise SystemExit(
                f'gen_keil_lite_project: {section} defines still enable EPD_PROFILE_FULL')
    common = target.find('./TargetOption/TargetCommonOption')
    if common is None:
        raise SystemExit('gen_keil_lite_project: missing TargetCommonOption')
    if common.findtext('OutputDirectory') != LITE_OUTPUT_DIR + '\\':
        raise SystemExit('gen_keil_lite_project: unexpected OutputDirectory')
    if common.findtext('OutputName') != LITE_OUTPUT_NAME:
        raise SystemExit('gen_keil_lite_project: unexpected OutputName')
    if 'keil-postbuild' in text:
        raise SystemExit(
            'gen_keil_lite_project: lite project must not reference the full '
            'HEX/OTA post-build script')
    after = common.find('AfterMake')
    if (after is None or after.findtext('RunUserProg1') != '0'
            or after.findtext('RunUserProg2') != '0'):
        raise SystemExit('gen_keil_lite_project: lite After Make hook must be disabled')
    rte_targets = [entry.attrib.get('name')
                   for entry in root.findall('./RTE/packages/package/targetInfos/targetInfo')]
    if rte_targets != [LITE_TARGET]:
        raise SystemExit(
            f'gen_keil_lite_project: RTE target pins are {rte_targets}, '
            f'expected [{LITE_TARGET!r}]')
    file_names = [entry.findtext('FileName') or ''
                  for entry in target.findall('./Groups/Group/Files/File')]
    if len(file_names) != len(set(file_names)):
        raise SystemExit('gen_keil_lite_project: duplicate FileName entries')
    missing = {name for _, name, _ in LITE_ADD_SOURCES} - set(file_names)
    if missing:
        raise SystemExit(
            f'gen_keil_lite_project: lite project misses added sources: {sorted(missing)}')
    leftover = set(LITE_REMOVE_SOURCES) & set(file_names)
    if leftover:
        raise SystemExit(
            f'gen_keil_lite_project: lite project still contains full-only sources: '
            f'{sorted(leftover)}')


def _display_path(path: Path) -> str:
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--check', action='store_true',
                        help='only verify the checked-in lite project is current')
    args = parser.parse_args(argv)

    generated = generate()
    if args.check:
        if not OUTPUT.is_file():
            print(f'missing {_display_path(OUTPUT)}; run '
                  f'python {_display_path(Path(__file__))}')
            return 1
        # The project is generated with LF like the full template, but Git may
        # check the file out with CRLF (core.autocrlf); compare logical content.
        current = OUTPUT.read_bytes().decode('utf-8').replace('\r\n', '\n')
        if current != generated:
            print(f'{_display_path(OUTPUT)} is out of date; regenerate with '
                  f'python {_display_path(Path(__file__))}')
            diff = difflib.unified_diff(
                current.splitlines(), generated.splitlines(),
                fromfile=_display_path(OUTPUT), tofile='regenerated', lineterm='')
            for line in list(diff)[:40]:
                print(line)
            return 1
        print(f'{_display_path(OUTPUT)} is up to date')
        return 0

    OUTPUT.write_bytes(generated.encode('utf-8'))
    target = ET.fromstring(generated).find('./Targets/Target')
    common = target.find('./TargetOption/TargetCommonOption')
    groups = target.findall('./Groups/Group')
    files = target.findall('./Groups/Group/Files/File')
    print(f'wrote {_display_path(OUTPUT)}')
    print(f'  target:      {target.findtext("./TargetName")}')
    print(f'  output:      {common.findtext("OutputDirectory")}'
          f'{common.findtext("OutputName")}')
    print(f'  defines:     {" ".join(LITE_DEFINES)}')
    print(f'  groups:      {len(groups)}')
    print(f'  files:       {len(files)}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
