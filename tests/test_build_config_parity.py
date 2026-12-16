"""Guard production build-configuration parity between the GNU and Keil builds.

Both entry points ship the same 56 KiB nRF52811 application image, so they must
select the same production feature set. Historically the Keil application target
still enabled RTT logging and SystemView (which also changed main.c's idle loop
through USE_SYSVIEW and kept the CPU awake), and both build files defined
DEVELOP_IN_NRF52840 even though production hardware is a custom nRF52811 board,
not an image running on the nRF52840 development kit.

The GNU application requires strong IRQ definitions from the LTO build.
Guard the startup aliases so they cannot hide a missing application handler.

The P1 lite image is built by uVision from its own single-target project
(Keil/EPD-nRF52-lite.uvprojx). Its project file must stay release-equivalent to
the full project (same groups/source list, ARM Compiler 6 + LTO, same scatter
file) and to the GCC lite profile's source set, while only adding
EPD_PROFILE_LITE=1, lite output paths and an After Make hook that cannot
generate the full merged HEX/OTA package.

Run with: python tests/test_build_config_parity.py
"""
from pathlib import Path
import re
import subprocess
import sys
import unittest
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
KEIL = ROOT / 'Keil/EPD-nRF52.uvprojx'
KEIL_FLASH = ROOT / 'Keil/flash_softdevice.uvprojx'
KEIL_LITE = ROOT / 'Keil/EPD-nRF52-lite.uvprojx'
MAKEFILE = ROOT / 'Makefile.nRF52_linux'
STARTUP = ROOT / 'SDK/17.1.0_ddde560/modules/nrfx/mdk/gcc_startup_nrf52811.S'
MAIN_C = ROOT / 'main.c'
GEN_KEIL_LITE = ROOT / 'tools/gen_keil_lite_project.py'

# Toolchain support files are intentionally present on only one side of the
# GCC/armclang comparison:
#   * GCC links its bounded newlib _sbrk shim (gcc_sbrk.c);
#   * armclang needs the GNU-style section boundary aliases (ac6_gnu_symbols.c)
#     and carries the SDK printf backend in its unconditional library list;
#     GCC only compiles nrf_fprintf*.c when USE_RTT=1 (the release build has
#     NRF_LOG_ENABLED=0 and only nrf_log/cli call into it).
GCC_ONLY_C_SOURCES = ('gcc_sbrk.c',)
ARMCC_ONLY_C_SOURCES = ('ac6_gnu_symbols.c', 'nrf_fprintf.c', 'nrf_fprintf_format.c')
# Startup assembler files are toolchain-specific but play the same role.
GCC_STARTUP_ASM = 'gcc_startup_nrf52811.S'
ARMCC_STARTUP_ASM = 'arm_startup_nrf52811.s'



def _parse_keil_targets(path):
    root = ET.parse(path).getroot()
    targets = {}
    for target in root.findall('./Targets/Target'):
        name = target.findtext('./TargetName')
        common = target.find('./TargetOption/TargetCommonOption')
        cads = target.find('./TargetOption/TargetArmAds/Cads/VariousControls')
        aads = target.find('./TargetOption/TargetArmAds/Aads/VariousControls')
        ldads = target.find('./TargetOption/TargetArmAds/LDads')
        after_make = target.find('./TargetOption/TargetCommonOption/AfterMake')
        groups = [g.text for g in target.findall('./Groups/Group/GroupName')]
        files = [f.text for f in target.findall('./Groups/Group/Files/File/FileName')]
        raw_files = [f.text for f in target.findall('./Groups/Group/Files/File/FilePath')]
        file_entries = [
            {
                'name': file_el.findtext('FileName') or '',
                'type': file_el.findtext('FileType') or '',
                'path': file_el.findtext('FilePath') or '',
            }
            for file_el in target.findall('./Groups/Group/Files/File')
        ]
        targets[name] = {
            'define': cads.findtext('Define') or '',
            'cads_misc': cads.findtext('MiscControls') or '',
            'c_include': cads.findtext('IncludePath') or '',
            'asm_define': aads.findtext('Define') or '',
            'asm_misc': aads.findtext('MiscControls') or '',
            'asm_include': aads.findtext('IncludePath') or '',
            'groups': groups,
            'files': files,
            'raw_files': raw_files,
            'file_entries': file_entries,
            'uAC6': target.findtext('./uAC6') or '',
            'pCCUsed': target.findtext('./pCCUsed') or '',
            'v6Lto': target.findtext('./TargetOption/TargetArmAds/Cads/v6Lto') or '',
            'scatter': ldads.findtext('ScatterFile') or '',
            'umfTarg': ldads.findtext('umfTarg') or '',
            'ld_misc': ldads.findtext('Misc') or '',
            'output_dir': common.findtext('OutputDirectory') or '',
            'output_name': common.findtext('OutputName') or '',
            'listing_path': common.findtext('ListingPath') or '',
            'after_run1': after_make.findtext('RunUserProg1') if after_make is not None else '',
            'after_prog1': after_make.findtext('UserProg1Name') if after_make is not None else '',
            'after_run2': after_make.findtext('RunUserProg2') if after_make is not None else '',
            'after_prog2': after_make.findtext('UserProg2Name') if after_make is not None else '',
        }
    return targets


def _parse_keil_rte_targets(path):
    """Target names the RTE package block pins (must match the project targets)."""
    root = ET.parse(path).getroot()
    return [
        entry.get('name')
        for entry in root.findall('./RTE/packages/package/targetInfos/targetInfo')
    ]


def _make_variable_sources(make_text, variable):
    """File paths assigned to one Make variable, following backslash continuations."""
    sources = []
    collecting = False
    for line in make_text.splitlines():
        if collecting:
            body = line
        else:
            match = re.match(rf'^{re.escape(variable)}\s*\+?=\s*(.*)$', line)
            if match is None:
                continue
            collecting = True
            body = match.group(1)
        body = body.rstrip()
        continued = body.endswith('\\')
        if continued:
            body = body[:-1]
        sources.extend(re.findall(r'[\w./$-]+\.(?:c|S|s)\b', body))
        if not continued:
            collecting = False
    return sources


def _gcc_profile_sources(profile):
    """Return the source paths the GCC profile compiles in the release config.

    Conditional RTT/SystemView blocks are excluded: the production default is
    USE_RTT=0 (same reason the Keil release target has no logging sources).
    """
    profile_makefile = ROOT / f'config/profiles/{profile}.mk'
    if not profile_makefile.is_file():
        raise AssertionError(f'missing profile makefile: {profile_makefile}')
    makefile = MAKEFILE.read_text(encoding='utf-8')
    marker = 'ifeq ($(USE_RTT),1)'
    if marker not in makefile:
        raise AssertionError(
            'Makefile.nRF52_linux lost the USE_RTT release/debug split marker')
    release_part = makefile.split(marker, 1)[0]
    sources = (_make_variable_sources(release_part, 'SRC_FILES') +
               _make_variable_sources(profile_makefile.read_text(encoding='utf-8'),
                                      'PROFILE_SRC_FILES'))
    excluded = {Path(path).name for path in _make_variable_sources(
        profile_makefile.read_text(encoding='utf-8'), 'PROFILE_EXCLUDE_SRC_FILES')}
    return [path for path in sources if Path(path).name not in excluded]


def _c_basenames(paths):
    return {Path(path).name for path in paths if path.endswith('.c')}


def _keil_c_basenames(target):
    return {entry['name'] for entry in target['file_entries'] if entry['type'] == '1'}


def _keil_asm_basenames(target):
    return {entry['name'] for entry in target['file_entries'] if entry['type'] == '2'}


def _normalize_keil_path(path):
    """Normalize a uVision relative Windows path for comparisons."""
    return path.replace('\\', '/').strip('./').rstrip('/').lower()


def _define_tokens(text):
    return set(text.split())


def keil_targets():
    """App and SoftDevice targets live in separate single-target projects.

    They were split apart because uVision merged the two targets of the old
    two-target project back into both lists when an old session saved it, which
    produced duplicate _1.o objects and AC6 errors on app_error_handler_keil.c.
    """
    targets = _parse_keil_targets(KEIL)
    if KEIL_FLASH.is_file():
        targets.update(_parse_keil_targets(KEIL_FLASH))
    return targets


class BuildConfigParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.targets = keil_targets()
        cls.makefile = MAKEFILE.read_text(encoding='utf-8')
        cls.main_c = MAIN_C.read_text(encoding='utf-8')

    def test_keil_application_target_uses_release_configuration(self):
        app = self.targets['nRF52811_xxAA']
        for field in ('define', 'asm_define', 'asm_misc'):
            self.assertNotIn('USE_SYSVIEW', app[field], field)
            self.assertNotIn('NRF_LOG_ENABLED=1', app[field], field)
        self.assertIn('NRF_LOG_ENABLED=0', app['define'])
        # The app target is built with ARM Compiler 6, whose assembler options are
        # no longer passed through ARMCC's --cpreproc_opts asm_misc list.  The
        # product defines for the startup assembly live in asm_define instead.
        self.assertIn('NRF_LOG_ENABLED=0', app['asm_define'])
        # Debug-only source groups must not stay in the production app target.
        for name in ('nRF_Log', 'nRF_Segger_RTT', 'SystemView'):
            self.assertNotIn(name, app['groups'])
        for name in ('nrf_log_frontend.c', 'SEGGER_RTT.c', 'SEGGER_SYSVIEW.c'):
            self.assertNotIn(name, app['files'])

    def test_no_develop_in_nrf52840_in_either_build(self):
        for name, target in self.targets.items():
            for field in ('define', 'asm_define', 'asm_misc'):
                self.assertFalse(
                    re.search(r'\bDEVELOP_IN_NRF52840\b', target[field]),
                    f'{name}.{field} still enables DEVELOP_IN_NRF52840')
        # The Makefile mentions the define in explanatory comments; only an
        # actual CFLAGS/ASMFLAGS assignment changes the build.
        self.assertFalse(
            re.search(r'(?m)^(?:CFLAGS|ASMFLAGS) \+= -DDEVELOP_IN_NRF52840\b',
                      self.makefile),
            'Makefile.nRF52_linux still compiles with DEVELOP_IN_NRF52840')

    def test_internal_storage_disabled_in_both_builds(self):
        for name, target in self.targets.items():
            # ARMCC5 carried the asm preprocessor defines in asm_misc, while
            # AC6 uses asm_define; check the union so both target styles work.
            asm_blob = '\n'.join((target['asm_define'], target['asm_misc']))
            for field in ('define', 'asm_define'):
                self.assertIn('FDS_ENABLED=0', target[field], (name, field))
                self.assertIn('NRF_FSTORAGE_ENABLED=0', target[field], (name, field))
            self.assertIn('FDS_ENABLED=0', asm_blob, (name, 'asm'))
            self.assertIn('NRF_FSTORAGE_ENABLED=0', asm_blob, (name, 'asm'))
        self.assertIn('-DFDS_ENABLED=0 -DNRF_FSTORAGE_ENABLED=0', self.makefile)

    def test_keil_targets_have_no_duplicated_groups_or_files(self):
        """Guard against uVision merging both targets back into one file list.

        A corrupted project (historically caused by an old uVision session saving
        the project) makes the app target compile nrf_sdh/startup twice, which
        triggers L6235E and AC6 errors on app_error_handler_keil.c.
        """
        expected_groups = {
            'nRF52811_xxAA': [
                'App', 'EPD', 'GUI', 'nRF_BLE', 'nRF_DFU', 'nRF_Drivers',
                'nRF_Libraries', 'nRF_SoftDevice', 'Startup',
            ],
            'flash_softdevice': ['App'],
        }
        for name, target in self.targets.items():
            self.assertEqual(target['groups'], expected_groups[name], name)
            self.assertEqual(len(target['raw_files']), len(set(target['raw_files'])),
                             f'{name} has duplicated FilePath entries')
            if name == 'nRF52811_xxAA':
                self.assertNotIn('app_error_handler_keil.c',
                                 '\n'.join(target['raw_files']))
            else:
                self.assertNotIn('app_error_handler_gcc.c',
                                 '\n'.join(target['raw_files']))

    def test_keil_projects_are_single_target(self):
        """Split projects prevent uVision from merging target file lists.

        The SoftDevice staging project is optional; when present it must also be
        a single-target project.
        """
        self.assertEqual(len(_parse_keil_targets(KEIL)), 1)
        if KEIL_FLASH.is_file():
            self.assertEqual(len(_parse_keil_targets(KEIL_FLASH)), 1)

    def test_keil_application_target_uses_arm_compiler_6_with_lto(self):
        """The app target no longer fits with ARMCC5 (58.9 KiB > 56 KiB)."""
        app = self.targets['nRF52811_xxAA']
        self.assertEqual(app['uAC6'], '1')
        self.assertIn('V6.11', app['pCCUsed'])
        self.assertEqual(app['v6Lto'], '1')
        self.assertEqual(app['umfTarg'], '0')
        self.assertIn('EPD-nRF52-ac6.sct', app['scatter'])
        self.assertIn('ac6_gnu_symbols.c', app['files'])
        self.assertIn('app_error_handler_gcc.c', app['files'])
        self.assertTrue((ROOT / 'Keil/EPD-nRF52-ac6.sct').is_file())
        self.assertTrue((ROOT / 'Keil/ac6_gnu_symbols.c').is_file())
        # The app project's After Make hook generates the full HEX and OTA ZIP
        # from the Keil application HEX (same artifacts as build.bat build/ota).
        self.assertEqual(app['after_run1'], '1')
        self.assertIn('keil-postbuild.bat', app['after_prog1'])
        self.assertTrue((ROOT / 'tools/keil-postbuild.bat').is_file())
        self.assertTrue((ROOT / 'tools/windows_tools/nrfutil.exe').is_file())
        self.assertTrue((ROOT / 'tools/windows_tools/mergehex.exe').is_file())
        # The SoftDevice staging project is optional: it may be removed when
        # SoftDevice flashing is handled by build.bat flash_softdevice instead.
        if KEIL_FLASH.is_file():
            softdevice = self.targets['flash_softdevice']
            self.assertEqual(softdevice['uAC6'], '0')
            self.assertIn('stage-softdevice-nrf52.bat', softdevice['after_prog1'])

    def test_gcc_lto_requires_strong_application_irq_definitions(self):
        self.assertIn('ASMFLAGS += -DEPD_REQUIRE_APP_IRQ_HANDLERS', self.makefile)
        self.assertIn('--vectors', self.makefile)
        startup = STARTUP.read_text(encoding='utf-8')
        guarded_aliases = startup.split('#ifndef EPD_REQUIRE_APP_IRQ_HANDLERS\n', 1)[1].split('#endif', 1)[0]
        aliases = set(re.findall(r'^\s*IRQ\s+(\w+)', guarded_aliases, re.M))
        forced = set(re.findall(r'-Wl,-u,(\w+_IRQHandler)', self.makefile))
        self.assertEqual(aliases, forced)
        for name in forced:
            self.assertEqual(len(re.findall(rf'^\s*IRQ\s+{name}\b', startup, re.M)), 1)

    def test_direct_main_entry_has_bss_clear_and_no_constructors(self):
        self.assertIn('ASMFLAGS += -D__STARTUP_CLEAR_BSS -D__START=main', self.makefile)
        self.assertIn('LDFLAGS += -nostartfiles', self.makefile)
        script = (ROOT / 'SDK/17.1.0_ddde560/gcc_nrf52.ld').read_text(encoding='utf-8')
        for section in ('preinit', 'init', 'fini'):
            self.assertIn(f'__{section}_array_start == __{section}_array_end', script)
        startup = STARTUP.read_text(encoding='utf-8')
        start = startup.split('Reset_Handler:', 1)[1]
        self.assertLess(start.index('__STARTUP_CLEAR_BSS'), start.index('bl SystemInit'))
        self.assertLess(start.index('bl SystemInit'), start.index('bl __START'))

    def test_compact_vector_table_keeps_the_entire_nrf52811_irq_bank(self):
        self.assertIn('ASMFLAGS += -DEPD_COMPACT_VECTOR_TABLE', self.makefile)
        startup = STARTUP.read_text(encoding='utf-8')
        vectors, padding = startup.split('__isr_vector:\n', 1)[1].split('#ifndef EPD_COMPACT_VECTOR_TABLE\n', 1)
        entries = re.findall(r'^\s*\.long\s+(\w+)', vectors, re.M)
        self.assertEqual(len(entries), 16 + 32)
        self.assertEqual(entries[16 + 29:], ['PDM_IRQHandler', '0', '0'])
        self.assertRegex(padding.split('#endif', 1)[0], r'\.rept 80\s+\.long\s+0\s+\.endr')

    def test_direct_wakeup_gpio_replaces_nrfx_gpiote_driver(self):
        self.assertNotIn('nrfx_gpiote.c', self.makefile)
        self.assertNotIn('nrf_drv_gpiote', self.main_c)
        self.assertIn('GPIOTE_IRQHandler', self.main_c)
        self.assertIn('nrf_gpio_cfg_sense_set', self.main_c)


class LiteBuildConfigParity(unittest.TestCase):
    """P1: standalone lite Keil project mirrors full structure but not its sources.

    The lite image is built from its own single-target uVision project so two
    product targets can never be merged into one file list again. The lite
    project keeps the full groups and toolchain options, but derives its source
    list from the GCC lite profile: full-only backends are replaced by the lite
    storage/resource/time files, and the built-in font macros are passed
    explicitly. Only the product macro, output paths and After Make hook may
    differ beyond that documented split.
    """

    @classmethod
    def setUpClass(cls):
        cls.full = keil_targets()['nRF52811_xxAA']
        cls.lite_targets = _parse_keil_targets(KEIL_LITE) if KEIL_LITE.is_file() else {}

    def _single_lite_target(self):
        self.assertTrue(KEIL_LITE.is_file(),
                        f'missing lite Keil project: {KEIL_LITE.relative_to(ROOT)}')
        self.assertEqual(len(self.lite_targets), 1,
                         'lite project must be a single-target project')
        return next(iter(self.lite_targets.values()))

    def test_keil_lite_project_is_single_target(self):
        self._single_lite_target()
        name = next(iter(self.lite_targets))
        self.assertNotEqual(name, 'nRF52811_xxAA',
                            'lite target must not reuse the full target name')
        self.assertIn('lite', name.lower())
        self.assertEqual(_parse_keil_rte_targets(KEIL_LITE), [name],
                         'RTE package block must only pin the lite target')

    def test_keil_lite_uses_arm_compiler_6_lto_and_same_linker_layout(self):
        lite = self._single_lite_target()
        self.assertEqual(lite['uAC6'], '1', 'lite must use ARM Compiler 6')
        self.assertEqual(lite['v6Lto'], '1', 'lite must keep AC6 LTO')
        for field in ('uAC6', 'pCCUsed', 'v6Lto', 'scatter', 'umfTarg',
                      'ld_misc', 'cads_misc', 'asm_misc', 'c_include', 'asm_include'):
            self.assertEqual(lite[field], self.full[field],
                             f'lite {field} drifted from the full project')
        self.assertIn('EPD-nRF52-ac6.sct', lite['scatter'])
        self.assertTrue((ROOT / 'Keil/EPD-nRF52-ac6.sct').is_file())
        self.assertIn('ac6_gnu_symbols.c', lite['files'])
        self.assertTrue((ROOT / 'Keil/ac6_gnu_symbols.c').is_file())

    def test_keil_lite_define_set_is_full_plus_lite_profile(self):
        lite = self._single_lite_target()
        extra = {'EPD_PROFILE_LITE=1', 'GUI_USE_EXTERNAL_FONTS=0',
                 'GUI_INCLUDE_INTERNAL_FONTS=1'}
        for field in ('define', 'asm_define'):
            lite_defines = _define_tokens(lite[field])
            full_defines = _define_tokens(self.full[field])
            self.assertIn('EPD_PROFILE_LITE=1', lite_defines, field)
            self.assertEqual(lite_defines, full_defines | extra,
                             f'lite {field} is not full defines + {sorted(extra)}')
            self.assertNotRegex(lite[field], r'\bEPD_PROFILE_FULL\b', field)
            for macro in ('NRF_LOG_ENABLED=0', 'FDS_ENABLED=0',
                          'NRF_FSTORAGE_ENABLED=0'):
                self.assertIn(macro, lite_defines, field)
        # The full project must stay untouched: lite-only profile macros may not
        # leak into the production application project.
        for field in ('define', 'asm_define', 'cads_misc', 'asm_misc'):
            self.assertNotRegex(self.full[field], r'\bEPD_PROFILE_LITE\b', field)

    def test_keil_lite_groups_match_full_and_sources_are_split(self):
        lite = self._single_lite_target()
        self.assertEqual(lite['groups'], self.full['groups'])
        full_names = {entry['name'] for entry in self.full['file_entries']}
        lite_names = {entry['name'] for entry in lite['file_entries']}
        replaced = {
            'calendar_annotations.c', 'calendar_annotations_store.c',
            'epd_clock_refresh.c', 'todo_items.c', 'EPD_config.c', 'fm25q04b.c',
            'resource_store.c', 'resource_crc_flash.c', 'font_store.c',
            'resource_protocol.c', 'ui_resources.c',
        }
        added = {
            'calendar_annotations_lite.c', 'lite_holiday.c', 'lite_holiday_transfer.c', 'lite_personal.c',
            'lite_broadcast.c',
            'lite_time.c', 'EPD_config_lite.c', 'lite_store.c', 'lite_nvm.c',
            'resource_store_lite.c', 'resource_protocol_lite.c',
            'ui_resources_lite.c', 'builtin_calendar_resources.c',
        }
        self.assertEqual(lite_names, (full_names - replaced) | added,
                         'lite Keil source list is not full - replaced + added')
        self.assertIn('epd_models.c', lite['files'])
        self.assertEqual(len(lite['groups']), len(set(lite['groups'])),
                         'lite project has duplicated groups')
        self.assertEqual(len(lite['raw_files']), len(set(lite['raw_files'])),
                         'lite project has duplicated FilePath entries')

    def test_keil_lite_c_sources_match_gcc_lite_profile(self):
        lite = self._single_lite_target()
        gcc_sources = _gcc_profile_sources('lite')
        gcc_c = _c_basenames(gcc_sources)
        keil_c = _keil_c_basenames(lite)
        self.assertIn('epd_models.c', gcc_c)
        self.assertIn('epd_models.c', keil_c)
        # Each toolchain carries exactly its own support file and none of the
        # other toolchain's support file (see the module constants for why).
        self.assertTrue(set(GCC_ONLY_C_SOURCES) <= gcc_c)
        self.assertFalse(set(GCC_ONLY_C_SOURCES) & keil_c)
        self.assertTrue(set(ARMCC_ONLY_C_SOURCES) <= keil_c)
        self.assertFalse(set(ARMCC_ONLY_C_SOURCES) & gcc_c)
        self.assertEqual(keil_c - set(ARMCC_ONLY_C_SOURCES),
                         gcc_c - set(GCC_ONLY_C_SOURCES),
                         'Keil lite C sources drifted from the GCC lite profile')
        # Release configuration: no RTT/SystemView/log sources on either side.
        for name in ('nrf_log_frontend.c', 'SEGGER_RTT.c', 'SEGGER_SYSVIEW.c'):
            self.assertNotIn(name, keil_c)
        self.assertEqual(_keil_asm_basenames(lite), {ARMCC_STARTUP_ASM})
        gcc_asm = {Path(path).name for path in gcc_sources if not path.endswith('.c')}
        self.assertEqual(gcc_asm, {GCC_STARTUP_ASM})

    def test_keil_lite_output_paths_are_isolated_from_full(self):
        """Lite must not overwrite the full image's HEX/objects/listings.

        uVision writes objects into OutputDirectory keyed by source file name,
        so a shared directory would silently mix the two images even with a
        different OutputName. The lite paths therefore live in a lite/
        subdirectory (already covered by the repository ignore rules for the
        full Keil build output) and use a distinct output name.
        """
        lite = self._single_lite_target()
        for field in ('output_dir', 'output_name', 'listing_path'):
            self.assertNotEqual(lite[field], self.full[field],
                                f'lite {field} must not reuse the full value')
        for field in ('output_dir', 'output_name', 'listing_path'):
            self.assertIn('lite', lite[field].lower(), field)
        full_out = _normalize_keil_path(self.full['output_dir'])
        self.assertEqual(_normalize_keil_path(lite['output_dir']),
                         full_out + '/lite',
                         'lite Keil output directory is not isolated from the full build')
        full_listing = _normalize_keil_path(self.full['listing_path'])
        self.assertEqual(_normalize_keil_path(lite['listing_path']),
                         full_listing + '/lite',
                         'lite Keil listing directory is not isolated from the full build')

    def test_keil_lite_after_make_does_not_generate_full_artifacts(self):
        lite = self._single_lite_target()
        # Full keeps building the merged HEX and OTA package from its app HEX.
        self.assertIn('keil-postbuild.bat', self.full['after_prog1'])
        hooks = ((lite['after_run1'], lite['after_prog1']),
                 (lite['after_run2'], lite['after_prog2']))
        for run, program in hooks:
            blob = (program or '').lower()
            for token in ('keil-postbuild', 'dfu_release', 'mergehex', 'nrfutil'):
                self.assertNotIn(token, blob,
                                 'lite After Make must not build full HEX/OTA artifacts')
            if run == '1':
                self.assertIn('lite', blob,
                              'an enabled lite After Make hook must be lite-specific')
        self.assertNotEqual((lite['after_run1'], lite['after_prog1'],
                             lite['after_run2'], lite['after_prog2']),
                            (self.full['after_run1'], self.full['after_prog1'],
                             self.full['after_run2'], self.full['after_prog2']))

    def test_keil_lite_project_is_regenerated_from_full_template(self):
        self.assertTrue(GEN_KEIL_LITE.is_file(),
                        f'missing generator: {GEN_KEIL_LITE.relative_to(ROOT)}')
        result = subprocess.run(
            [sys.executable, str(GEN_KEIL_LITE), '--check'],
            cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0,
                         f'{GEN_KEIL_LITE.name} --check failed:\n'
                         f'{result.stdout}{result.stderr}')


if __name__ == '__main__':
    unittest.main()
