"""Exercise cleanup with real Windows locks, native batch and Make entry points."""
from contextlib import contextmanager
import ctypes
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
from clean_build_output import clean_output


@contextmanager
def locked(path, *, directory=False):
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                  wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.CreateFileW(str(path), 0x80000000, 3 if directory else 0, None,
                                3, 0x02000000 if directory else 0x80, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield
    finally:
        kernel.CloseHandle(handle)


class CleanBuildOutputTests(unittest.TestCase):
    def setUp(self):
        (ROOT / 'output').mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix='clean-build-test-', dir=ROOT / 'output')
        self.area = Path(self.temporary.name).resolve()
        self.project = self.area / 'project'
        self.project.mkdir()
        self.out = self.project / '_build'

    def tearDown(self):
        self.assertTrue(self.area.is_relative_to((ROOT / 'output').resolve()))
        self.temporary.cleanup()

    def seed(self, directory=None):
        out = directory or self.out
        out.mkdir(parents=True)
        objects = out / 'nrf52811_xxaa'
        objects.mkdir()
        (objects / 'main.c.o').write_bytes(b'old object')
        for name in ['nrf52811_xxaa.bin', 'nrf52811_xxaa.hex', 'nrf52811_xxaa.build-options',
                     'nrf52811_xxaa.build-options.tmp', 'nrf52811_xxaa-v33-full.hex',
                     'nrf52811_xxaa-v33-settings.hex', 'size_sections.txt']:
            (out / name).write_bytes(b'old output')
        (out / 'host_tests').mkdir()
        (out / 'host_tests' / 'test.exe').write_bytes(b'old test')
        for name in ['web.log', 'web.err', 'nrf52811_xxaa_notes.txt']:
            (out / name).write_bytes(b'keep')
        (out / 'backups').mkdir()
        (out / 'backups' / 'hardware.hex').write_bytes(b'backup')

    def assert_clean(self, out=None):
        out = out or self.out
        self.assertTrue(out.is_dir())
        self.assertFalse((out / 'nrf52811_xxaa').exists())
        self.assertFalse((out / 'nrf52811_xxaa.bin').exists())
        self.assertFalse((out / 'nrf52811_xxaa.build-options').exists())
        self.assertFalse((out / 'nrf52811_xxaa-v33-full.hex').exists())
        self.assertFalse((out / 'host_tests').exists())
        self.assertEqual((out / 'web.log').read_bytes(), b'keep')
        self.assertEqual((out / 'backups' / 'hardware.hex').read_bytes(), b'backup')
        self.assertEqual((out / 'nrf52811_xxaa_notes.txt').read_bytes(), b'keep')

    def test_missing_output_is_a_noop(self):
        self.assertEqual(clean_output(self.out, project_root=self.project), 0)
        self.assertFalse(self.out.exists())

    def test_removes_all_owned_artifacts_and_preserves_unrelated_files(self):
        self.seed()
        self.assertEqual(clean_output(self.out, project_root=self.project), 9)
        self.assert_clean()
        self.assertEqual(clean_output(self.out, project_root=self.project), 0)

    def test_rejects_project_root_and_outside_paths_before_deletion(self):
        self.seed()
        for path in [self.project, self.area / 'outside', self.project / '..']:
            with self.subTest(path=path), self.assertRaises(ValueError):
                clean_output(path, project_root=self.project)
        self.assertTrue((self.out / 'nrf52811_xxaa.bin').exists())

    def test_redirected_object_directory_cannot_delete_external_files(self):
        self.out.mkdir()
        outside = self.project / 'outside'
        outside.mkdir()
        sentinel = outside / 'keep.txt'
        sentinel.write_bytes(b'keep')
        try:
            (self.out / 'nrf52811_xxaa').symlink_to(outside, target_is_directory=True)
        except OSError as error:
            self.skipTest(f'Directory symlinks unavailable: {error}')
        with self.assertRaises(ValueError):
            clean_output(self.out, project_root=self.project)
        self.assertEqual(sentinel.read_bytes(), b'keep')

    @unittest.skipUnless(os.name == 'nt', 'Windows sharing locks')
    def test_locked_logs_and_output_root_do_not_block_cleanup(self):
        self.seed()
        with locked(self.out / 'web.log'), locked(self.out, directory=True):
            clean_output(self.out, project_root=self.project)
        self.assert_clean()

    @unittest.skipUnless(os.name == 'nt', 'Windows sharing locks')
    def test_locked_build_artifact_fails_and_can_be_cleaned_after_release(self):
        self.seed()
        with locked(self.out / 'nrf52811_xxaa.bin'):
            with self.assertRaisesRegex(OSError, 'Cannot remove build artifact.*nrf52811_xxaa.bin'):
                clean_output(self.out, project_root=self.project)
            self.assertTrue((self.out / 'nrf52811_xxaa.bin').exists())
        clean_output(self.out, project_root=self.project)
        self.assert_clean()

    def run_batch(self, project):
        shutil.copyfile(ROOT / 'build.bat', project / 'build.bat')
        (project / 'tools').mkdir(exist_ok=True)
        shutil.copyfile(ROOT / 'tools/clean_build_output.py', project / 'tools/clean_build_output.py')
        environment = dict(os.environ)
        environment.pop('PROFILE', None)
        environment['PATH'] = str(Path(sys.executable).parent) + os.pathsep + environment.get('PATH', '')
        return subprocess.run([os.environ.get('COMSPEC', 'cmd.exe'), '/d', '/c', 'call',
                               str(project / 'build.bat'), 'clean'], cwd=self.area, env=environment,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors='replace')

    @unittest.skipUnless(os.name == 'nt', 'Native batch entry point')
    def test_batch_clean_without_toolchain_survives_locked_logs_and_space_in_path(self):
        project = self.area / 'wrapper with spaces'
        out = project / '_build'
        self.seed(out)
        with locked(out / 'web.log'), locked(out, directory=True):
            result = self.run_batch(project)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assert_clean(out)
        self.assertNotIn('takeown', result.stdout)

    @unittest.skipUnless(os.name == 'nt', 'Native batch entry point')
    def test_batch_reports_real_locked_artifact_and_returns_failure(self):
        self.seed()
        with locked(self.out / 'nrf52811_xxaa.bin'):
            result = self.run_batch(self.project)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('nrf52811_xxaa.bin', result.stdout)
        self.assertNotIn('takeown', result.stdout)

    def test_make_clean_uses_selected_output_and_leaves_other_profile_intact(self):
        make = Path('D:/cygwin64/bin/make.exe') if os.name == 'nt' else shutil.which('make')
        if not make or not Path(make).is_file():
            self.skipTest('GNU make unavailable')
        full = self.out
        lite = self.project / '_build_lite'
        self.seed(full)
        self.seed(lite)
        for profile, out in [('full', full), ('lite', lite)]:
            result = subprocess.run([str(make), '-f', 'Makefile.nRF52_linux', 'clean',
                                     'PROFILE=' + profile,
                                     'OUTPUT_DIRECTORY=' + out.relative_to(ROOT).as_posix(),
                                     'BUILD_PYTHON=' + Path(sys.executable).as_posix()], cwd=ROOT,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors='replace')
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assert_clean(out)
            if profile == 'full':
                self.assertTrue((lite / 'nrf52811_xxaa.bin').exists())


if __name__ == '__main__':
    unittest.main()
