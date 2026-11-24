"""Reject full-only display/storage implementations in the linked lite ELF.

Date/RTC clock helpers and the read-only CAL1/legacy error adapters are shared
intentionally. This check targets business implementations, not those API names.
"""
import argparse
import re
import subprocess

FORBIDDEN = re.compile(
    r'todo_items_|epd_clock_refresh_|DrawClockFace|DrawTodo|partial_sync_overlay|'
    # Full refreshes also use SetPartialRamArea for paged RAM addressing.
    # Ban waveform/differential entry points, not that shared addressing helper.
    r'UC8179_(?:Init_Partial|Refresh_Partial|.*Diff_Push)|epd_uc8179_.*Partial|fm25q04b_|font_store_|'
    r'builtin_calendar_cal1_blob'
)


def verify(output):
    return sorted({line.split()[-1] for line in output.splitlines()
                   if len(line.split()) >= 3 and FORBIDDEN.search(line.split()[-1])})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('elf')
    parser.add_argument('--nm', default='arm-none-eabi-nm')
    args = parser.parse_args()
    output = subprocess.run([args.nm, '--defined-only', args.elf],
                            check=True, capture_output=True, text=True).stdout
    errors = verify(output)
    if errors:
        parser.exit(1, 'Full-only lite symbols: ' + ', '.join(errors) + '\n')
    print('Lite symbols: no Full TODO/clock display/partial/external Flash/font store or redundant CAL1 blob')


if __name__ == '__main__':
    main()
