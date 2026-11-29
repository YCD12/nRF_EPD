"""Compare production fixed-template rendering against the generic bindings."""
import os
from pathlib import Path
import re
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]
out = ROOT / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
args = ['-Wall', '-Werror', '-std=c11', '-O2', '-DEPD_PROFILE_LITE=1',
        '-DGUI_USE_EXTERNAL_FONTS=0', '-DGUI_INCLUDE_INTERNAL_FONTS=1',
        '-DGFX_FIXED_BWR_PANEL=1', '-DGFX_FIXED_FONT_DIRECTION_0=1',
        '-DGUI_FIXED_PANEL_WIDTH=800', '-DGUI_FIXED_PANEL_HEIGHT=480',
        '-IGUI', '-IEPD/hal', '-IEPD/driver', '-IEPD/board', '-IEPD/storage',
        '-IEPD/app', '-IEPD/service', '-Itests/stubs', '-Itools/test/host/shim',
        'tests/test_lite_calendar.c', 'GUI/Adafruit_GFX.c', 'GUI/u8g2_font.c',
        'GUI/fonts.c', 'GUI/font_geometry.c', 'GUI/Lunar.c',
        'GUI/calendar_resources.c', 'GUI/builtin_calendar_resources.c',
        'GUI/ui_resources_lite.c', 'GUI/calendar_annotations_lite.c',
        'EPD/app/lite_personal.c', 'EPD/storage/resource_store_lite.c']
results=[]
for generic in (False, True):
    exe=out/f'lite_render_equivalence_{int(generic)}.exe'
    flags=['-DUI_BINDING_ENABLED(token)=1'] if generic else []
    subprocess.run(shlex.split(os.environ.get('HOST_CC','gcc'))+args+flags+
                   ['-o',str(exe)], cwd=ROOT, check=True)
    output=subprocess.check_output([str(exe)],text=True)
    results.append(re.search(r'PIXELS=([0-9a-f]+)',output).group(1))
assert results[0]==results[1],results
print('PASS: fixed/generic calendar pixels match for both SYNC states:',results[0])
