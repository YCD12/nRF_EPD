"""Bit-for-bit glyph metrics/draw equivalence for all three internal fonts."""
import os
from pathlib import Path
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]
out = ROOT / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
results = []
for profile in ('FULL', 'LITE'):
    exe = out / f'font_equivalence_{profile.lower()}.exe'
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
        '-Wall', '-Werror', '-std=c11', '-O2', f'-DEPD_PROFILE_{profile}=1',
        '-DGUI_USE_EXTERNAL_FONTS=0', '-DGUI_INCLUDE_INTERNAL_FONTS=1', '-IGUI',
        'GUI/fonts.c', 'GUI/font_geometry.c', 'GUI/u8g2_font.c',
        'tests/test_internal_font_equivalence.c', '-o', str(exe)], cwd=ROOT, check=True)
    results.append(subprocess.check_output([str(exe)], text=True).strip())
assert results[0] == results[1], results
print('PASS: internal font metrics/pixel streams match shared reader:', results[0])
