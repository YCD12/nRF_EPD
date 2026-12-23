"""Report nRF52811 application storage from the BIN and GNU ld map."""
import argparse
from pathlib import Path
import re


def report(binary):
    used = binary.stat().st_size
    layout = binary.with_suffix('.map').read_text(encoding='utf-8', errors='replace')

    def values(pattern):
        match = re.search(pattern, layout, re.MULTILINE)
        if not match:
            raise ValueError(f"Missing linker map entry for {pattern}")
        return tuple(int(value, 16) for value in match.groups())

    def region(name):
        return values(rf"^{re.escape(name)}\s+(0x\w+)\s+(0x\w+)")

    def address(symbol):
        return values(rf"^\s*(0x\w+)\s+{symbol}\s+=")[0]

    _, flash = region('FLASH')
    origin, ram = region('RAM')
    static = sum(region(section)[1] for section in ('.data', '.fs_data', '.bss'))
    # __HeapLimit includes gaps between RAM sections and alignment before heap.
    heap_end = address('__HeapLimit')
    bottom = address('__StackLimit')
    top = address('__StackTop')
    if not (0 < used <= flash and origin + static <= heap_end <= bottom < top == origin + ram):
        raise ValueError("Inconsistent application image or RAM layout")
    free = bottom - heap_end
    return (
        "=== Memory budget (nRF52811 application layout) ===\n"
        f"  Flash: {used} / {flash} bytes (free {flash - used})\n"
        f"  RAM static: {static} bytes (.data + .fs_data + .bss)\n"
        f"  RAM reserved: {ram - free} / {ram} bytes (includes {top - bottom}-byte stack"
        f" and {heap_end - origin - static} bytes of heap/alignment/other sections; free {free})"
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    args = parser.parse_args()
    try:
        print(report(args.binary))
    except (OSError, ValueError) as error:
        parser.exit(1, f"Cannot report memory for {args.binary}: {error}\n")
