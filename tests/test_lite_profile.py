"""Static contracts for the P0/P1 lite profile scaffolding.

These checks do not build firmware; they guard the frozen entry points that
must stay identical between the GCC/Keil and full/lite build descriptions.
Build-level behavior is covered by the actual build commands and the host C
test tests/test_features.c.
"""
from pathlib import Path
import re
import os
import shutil
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
MAKEFILE = ROOT / 'Makefile.nRF52_linux'
FEATURES = ROOT / 'EPD/app/epd_features.h'
EXT_PROTOCOL = ROOT / 'EPD/service/epd_ext_protocol.h'
SERVICE_C = ROOT / 'EPD/service/EPD_service.c'
UC8179_C = ROOT / 'EPD/driver/UC8179.c'
MODELS_C = ROOT / 'EPD/driver/epd_models.c'
LITE_BAT = ROOT / 'build_lite.bat'
LITE_SH = ROOT / 'build_lite.sh'


def read(path: Path) -> str:
    return path.read_text(encoding='utf-8')


class LiteProfileContracts(unittest.TestCase):
    def test_profile_makefiles_freeze_outputs_and_defines(self):
        full = read(ROOT / 'config/profiles/full.mk')
        lite = read(ROOT / 'config/profiles/lite.mk')
        self.assertIn('PROFILE_OUTPUT_DIR ?= _build', full)
        self.assertIn('PROFILE_CFLAGS += -DEPD_PROFILE_FULL=1', full)
        self.assertIn('PROFILE_OUTPUT_DIR ?= _build_lite', lite)
        self.assertIn('PROFILE_CFLAGS += -DEPD_PROFILE_LITE=1', lite)
        self.assertIn('epd_models.c', full)
        self.assertIn('epd_models.c', lite)

    def test_makefile_defaults_full_and_selects_profile_sources(self):
        makefile = read(MAKEFILE)
        self.assertIn('PROFILE ?= full', makefile)
        self.assertIn('include $(PROFILE_FILE)', makefile)
        self.assertIn('SRC_FILES += $(PROFILE_SRC_FILES)', makefile)
        self.assertIn('OUTPUT_DIRECTORY ?= $(PROFILE_OUTPUT_DIR)', makefile)
        self.assertIn('CFLAGS += $(PROFILE_CFLAGS)', makefile)
        # The model registry is profile-owned; it must not also live in the
        # unconditional source list or lite/full would link two registries.
        base = makefile.split('SRC_FILES += $(PROFILE_SRC_FILES)', 1)[0]
        self.assertNotIn('epd_models.c', base)

    def test_profile_source_paths_exist(self):
        # A misspelled exclusion otherwise silently leaves a full module in lite.
        for profile in ('full', 'lite', 'lite-420-ssd1619', 'lite-420-ssd1619-bw'):
            content = read(ROOT / f'config/profiles/{profile}.mk')
            for relative in re.findall(r'\$\(PROJ_DIR\)/([^\s\\]+\.c)', content):
                self.assertTrue((ROOT / relative).is_file(), f'{profile}: {relative}')

    def test_feature_matrix_matches_frozen_capability_bits(self):
        features = read(FEATURES)
        # Locate the feature-switch block (EPD_IS_LITE) and split its two arms.
        after_switch = features.split('#if EPD_IS_LITE', 1)[1]
        lite_block, full_rest = after_switch.split('#else', 1)
        full_block = full_rest.split('#endif', 1)[0]
        for token in ('EPD_FEATURE_PARTIAL_REFRESH     0',
                      'EPD_FEATURE_TODO                0',
                      'EPD_FEATURE_INTERNAL_STORAGE    1',
                      'EPD_FEATURE_TIME_STATUS         1'):
            self.assertIn(token, lite_block)
        for token in ('EPD_FEATURE_PARTIAL_REFRESH     1',
                      'EPD_FEATURE_TODO                1',
                      'EPD_FEATURE_EXTERNAL_FLASH      1',
                      'EPD_FEATURE_INTERNAL_STORAGE    0'):
            self.assertIn(token, full_block)
        self.assertIn('EPD_CAP_PRODUCT_LITE  (1U << EPD_CAP_PRODUCT_SHIFT)', features)
        # The exact numeric values are asserted by the host C test; keep a
        # static guard here so the 14-bit product field cannot drift silently.
        self.assertIn('EPD_CAP_PRODUCT_SHIFT 14U', features)
        self.assertIn('EPD_FW_PROTO_GEN 1U', features)
        self.assertIn('EPD_VERSION_CHAR_LEN 10U', features)

    def test_ext_protocol_constants_are_frozen(self):
        ext = read(EXT_PROTOCOL)
        for token in ('#define EPD_CMD_EXT 0x27U',
                      '#define EPD_RSP_EXT 0xADU',
                      '#define EPD_RSP_TIME_STATUS 0xACU',
                      '#define EPD_TIME_STATUS_LEN 20U',
                      '#define EPD_HOLIDAY_MAX_BYTES  748U'):
            self.assertIn(token, ext)
        # The draft opcode stays reserved and must not be wired as the channel.
        self.assertIn('#define EPD_CMD_LITE_DATA 0x25U', ext)

    def test_version_characteristic_uses_declared_length(self):
        service = read(SERVICE_C)
        self.assertIn('app_version[EPD_VERSION_CHAR_LEN]', service)
        self.assertIn('add_char_params.max_len = EPD_VERSION_CHAR_LEN;', service)
        self.assertIn('add_char_params.init_len = EPD_VERSION_CHAR_LEN;', service)

    def test_uc8179_partial_path_is_profile_specific(self):
        uc = read(UC8179_C)
        self.assertIn('#if EPD_FEATURE_PARTIAL_REFRESH', uc)
        self.assertIn('epd_drv_uc8179_full', uc)
        self.assertIn('.init_partial = NULL', uc)
        self.assertIn('epd_uc8179_750_bwr_full', uc)
        models = read(MODELS_C)
        self.assertIn('EPD_FEATURE_PARTIAL_REFRESH', models)
        self.assertIn('epd_uc8179_750_bwr_full', models)

    def test_lite_wrappers_pin_profile_and_output(self):
        sh = read(LITE_SH)
        bat = read(LITE_BAT)
        for wrapper in (sh, bat):
            self.assertIn('LITE_PROFILE=lite', wrapper)
            self.assertIn('LITE_OUTPUT=_build_lite', wrapper)
            self.assertIn('LITE_PROFILE=lite-420-ssd1619', wrapper)
            self.assertIn('LITE_OUTPUT=_build_lite_420', wrapper)
            self.assertIn('LITE_PROFILE=lite-420-ssd1619-bw', wrapper)
            self.assertIn('LITE_OUTPUT=_build_lite_420_bw', wrapper)
        for suffix in ('sh', 'bat'):
            entry = read(ROOT / f'build_lite_420.{suffix}')
            self.assertIn(f'build_lite.{suffix}" --420', entry)
            bw_entry = read(ROOT / f'build_lite_420_bw.{suffix}')
            self.assertIn(f'build_lite.{suffix}" --420-bw', bw_entry)

    def test_lite_build_packages_without_using_full_release_targets(self):
        # Exercise the actual Makefile, without compiling, cleaning or flashing.
        make = shutil.which('make')
        cygwin_make = Path('D:/cygwin64/bin/make.exe')
        if os.name == 'nt' and cygwin_make.is_file():
            make = str(cygwin_make)
        if not make:
            self.skipTest('GNU Make unavailable')
        args = [make, '-f', str(MAKEFILE), 'PROFILE=lite',
                f'PROJ_DIR={ROOT.as_posix()}']
        gcc = list((ROOT / 'tools/windows_tools/gcc').glob('*/bin/arm-none-eabi-gcc.exe'))
        if os.name == 'nt' and gcc:
            args += [f'GNU_INSTALL_ROOT={gcc[0].parent.as_posix()}/',
                     f'SDK_ROOT={ROOT.as_posix()}/SDK/17.1.0_ddde560']
        for target in ('merge_full', 'ota', 'flash', 'flash_full'):
            with self.subTest(target=target):
                result = subprocess.run(args + ['-n', target], cwd=ROOT,
                                        capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('does not support release/programming targets',
                              result.stderr)
        for target in ('build', 'default'):
            with self.subTest(target=target):
                result = subprocess.run(args + ['-n', '-o', 'firmware', target],
                                        cwd=ROOT, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn('merge_full', result.stdout)
                self.assertIn('tools/dfu_release.py --lite-750', result.stdout)
                self.assertIn('nrf52811_xxaa-uc8179-750-lite', result.stdout)


    def test_full_wrappers_reject_lite_profile(self):
        # The Makefile guard covers make goals, but the full wrappers also
        # clean/generate ERS/merge the full HEX outside make; keep a second gate.
        sh = read(ROOT / 'build.sh')
        bat = read(ROOT / 'build.bat')
        for text, name in ((sh, 'build.sh'), (bat, 'build.bat')):
            self.assertIn('full release entry', text, name)
            self.assertIn('build_lite.', text, name)


if __name__ == '__main__':
    unittest.main()
