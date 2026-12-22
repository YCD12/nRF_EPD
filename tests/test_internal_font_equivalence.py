"""Every retained glyph keeps the reference metrics and draw stream."""
import os
from pathlib import Path
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]
out = ROOT / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
results = {}
for name, flags in {
    'reference': ['-DEPD_PROFILE_FULL=1'],
    '750': ['-DEPD_PROFILE_LITE=1'],
    '420': ['-DEPD_PROFILE_LITE=1', '-DEPD_PROFILE_SSD1619_420=1'],
}.items():
    exe = out / f'font_equivalence_{name}.exe'
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
        '-Wall', '-Werror', '-std=c11', '-O2', *flags,
        '-DGUI_USE_EXTERNAL_FONTS=0', '-DGUI_INCLUDE_INTERNAL_FONTS=1', '-IGUI',
        'GUI/fonts.c', 'GUI/font_geometry.c', 'GUI/u8g2_font.c',
        'tests/test_internal_font_equivalence.c', '-o', str(exe)], cwd=ROOT, check=True)
    rows = (line.split() for line in subprocess.check_output([str(exe)], text=True).splitlines())
    results[name] = {(int(font), int(code)): digest for font, code, digest in rows}

reference = results['reference']
for name in ('750', '420'):
    current = results[name]
    assert current.items() < reference.items(), name
    for key in reference:
        font, code = key
        if code <= 255 or font == 2:
            assert current.get(key) == reference[key], (name, key)
# The small panel draws weekday and calendar captions in WQY9 even offline.
for slot, text in enumerate(('日立春清明端午中秋国庆节班休', '年月')):
    for char in text:
        key = (slot, ord(char))
        assert results['420'][key] == reference[key], (slot, char)
print('PASS: Lite glyph subsets match the reference, including ASCII and the 4.2-inch calendar header')
