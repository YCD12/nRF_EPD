"""Exercise the real automatic display retry policy for both products."""
import os
from pathlib import Path
import re
import shlex
import subprocess

root = Path(__file__).resolve().parents[1]
source = (root / 'EPD/service/epd_service_display.c').read_text(encoding='utf-8')


def function(name):
    match = re.search(r'(?:static )?(?:bool|void) ' + name + r'\([^;]+?\{', source)
    assert match, name
    end, depth = match.end(), 1
    while depth:
        depth += (source[end] == '{') - (source[end] == '}')
        end += 1
    return source[match.start():end]


fixture = r'''
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include "epd_features.h"
static uint32_t now;
static uint32_t app_uptime_seconds(void) { return now; }
static volatile uint32_t s_display_retry_at;
static volatile uint8_t s_display_retry_step;
/* PRODUCTION */
int main(void) {
    const uint32_t expected_lite[]={1,5,15,30,300,900,3600};
    const uint32_t expected_full[]={1,5,15,30,30,30,30};
    const uint32_t *expected=EPD_IS_LITE?expected_lite:expected_full;
    assert(!epd_display_retry_scheduled() && !epd_display_retry_waiting());
    now=UINT32_MAX-20U;
    for(unsigned i=0;i<12;i++) {
        uint32_t start=now, delay=expected[i<7?i:6];
        epd_display_retry_failed();
        assert(epd_display_retry_scheduled() && epd_display_retry_waiting());
        assert(s_display_retry_at==start+delay);
        now=start+delay-1; assert(epd_display_retry_waiting());
        now++; assert(!epd_display_retry_waiting());
    }
    /* Explicit request/day change/success use this same existing reset API. */
    epd_display_retry_reset();
    assert(!epd_display_retry_scheduled() && !epd_display_retry_waiting());
    epd_display_retry_failed(); assert(s_display_retry_at==now+1);
    epd_display_retry_reset(); now=0;
    unsigned attempts=0;
    /* Immediate failure + 10 s maintenance: upper-rate evidence, not power. */
    while(now<86400U) {
        if(!epd_display_retry_waiting()) { attempts++; epd_display_retry_failed(); }
        now+=10U;
    }
    if(EPD_IS_LITE) assert(attempts<=32U);
    else assert(attempts>=2800U);
    /* Once the long cooldown is active there is room for the 120 s idle
     * connection window. The pending retry remains scheduled across it. */
    if(EPD_IS_LITE) {
        now=s_display_retry_at-3600U;
        now+=120U;
        assert(epd_display_retry_scheduled() && epd_display_retry_waiting());
    }
    printf("PASS: %s retry deadlines/wrap/reset/saturation; %u failed attempts/24h at 10s ticks\n",
           EPD_PROFILE_NAME,attempts);
}
'''
production = '\n'.join(function(name) for name in (
    'epd_display_retry_reset', 'epd_display_retry_failed',
    'epd_display_retry_scheduled', 'epd_display_retry_waiting'))
out = root / os.environ.get('HOST_TEST_OUT', '_build/display_retry_tests')
out.mkdir(parents=True, exist_ok=True)
generated = out / 'display_retry.c'
generated.write_text(fixture.replace('/* PRODUCTION */', production), encoding='utf-8')
for profile in ('FULL', 'LITE'):
    binary = out / ('display_retry_' + profile.lower() + '.exe')
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
        '-std=c11', '-Wall', '-Werror', '-DEPD_PROFILE_' + profile + '=1',
        '-IEPD/app', str(generated), '-o', str(binary)], cwd=root, check=True)
    subprocess.run([str(binary)], check=True)
