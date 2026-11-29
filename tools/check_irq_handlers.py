"""Verify that the application vectors, handlers and main loop survive LTO.

With GCC 9.3.1 LTO, an IRQ handler that LDFLAGS keeps with `-Wl,-u` can be
internalized: the vector table then resolves to the startup file's weak
`Default_Handler` (`b .` infinite loop) and the first interrupt hangs the
device. This was measured on this project when nrfx_gpiote.c / drv_rtc.c /
nrfx_wdt.c / nrfx_spim.c / nrf_sdh.c were compiled with LTO.

The application startup leaves the required vectors undefined. Check that
they resolve to strong Thumb handlers and inspect the real vector words with
--vectors. With --objdump, also check that main repeatedly calls the BLE worker.

Usage:
    python tools/check_irq_handlers.py --nm <arm-none-eabi-nm> \
        --objdump <arm-none-eabi-objdump> --vectors \
        _build/nrf52811_xxaa.out
"""
import argparse
import re
import subprocess
import sys

# External IRQ numbers in the nRF52811 vector table.
IRQ_NUMBERS = {
    'GPIOTE_IRQHandler': 6,
    'RTC1_IRQHandler': 17,
    'WDT_IRQHandler': 16,
    'SPIM0_SPIS0_SPI0_IRQHandler': 4,
    'TWIM0_TWIS0_TWI0_SPIM1_SPIS1_SPI1_IRQHandler': 3,
    'SWI2_IRQHandler': 22,
}
FORCED_HANDLERS = tuple(IRQ_NUMBERS)
VECTOR_WORDS = re.compile(r'^ +([0-9a-f]+)((?: [0-9a-f]{8}){1,4})(?= {2}|\r?$)', re.M)

# A weak alias of Default_Handler is 2 bytes on Cortex-M (`b .`). Real handlers
# are at least a 4-byte branch/load, even for the SoftDevice event dispatcher.
MIN_STRONG_SIZE = 4
INSTRUCTION = re.compile(r'^\s*([0-9a-f]+):[ \t]+([a-z.][a-z0-9.]*)[ \t]*(.*)$', re.M)
CONDITIONAL_JUMPS = {
    'b' + condition for condition in 'eq ne cs hs cc lo mi pl vs vc hi ls ge lt gt le'.split()
} | {'cbz', 'cbnz'}
TABLE_GUARDS = {'bhi': 1, 'bhs': 0, 'bcs': 0}
TABLE_INDEX = {
    'tbb': re.compile(r'\[pc,\s*([a-z][a-z0-9]*)\]'),
    'tbh': re.compile(r'\[pc,\s*([a-z][a-z0-9]*),\s*lsl\s+#1\]'),
}
INDEX_LIMIT = re.compile(r'([a-z][a-z0-9]*),\s*#(0x[0-9a-f]+|[0-9]+)')
DATA_WIDTH = {'.byte': 1, '.short': 2, '.hword': 2, '.word': 4, '.long': 4}
# These fault handlers stop or reset the application. No alternative path
# through a caller may assume that control falls through their BL instruction.
NORETURN_FUNCTIONS = {
    'app_error_handler', 'app_error_handler_bare', 'app_error_fault_handler',
    'assert_nrf_callback',  # main.c forwards the SDK callback to app_error_handler.
}


def parse_symbols(nm_output):
    """Return {name: (type, address, size)} from `nm --print-size --radix=d`."""
    symbols = {}
    for line in nm_output.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        try:
            address = int(parts[0], 10)
        except ValueError:
            continue
        if len(parts) >= 4 and parts[1].isdigit():
            size = int(parts[1], 10)
            symbol_type, name = parts[2], parts[3]
        else:
            size = 0
            symbol_type, name = parts[1], parts[2]
        symbols[name] = (symbol_type, address, size)
    return symbols


def verify(nm_output, forced=FORCED_HANDLERS):
    """Return a list of human-readable errors (empty list means OK)."""
    symbols = parse_symbols(nm_output)
    default = symbols.get('Default_Handler')
    errors = []
    for name in forced:
        symbol = symbols.get(name)
        if symbol is None:
            errors.append(f'{name}: missing from the linked image')
            continue
        symbol_type, address, size = symbol
        if symbol_type != 'T':
            # W = weak alias, t = local, U = undefined
            errors.append(f'{name}: type {symbol_type} (expected strong T)')
        if size < MIN_STRONG_SIZE:
            errors.append(f'{name}: size {size} B (expected >= {MIN_STRONG_SIZE} B)')
        if default is not None and address == default[1]:
            errors.append(f'{name}: aliases Default_Handler at 0x{address:08x}')
    return errors


def verify_vectors(contents, address, symbols):
    words = {}
    for start, data in VECTOR_WORDS.findall(contents):
        for offset, word in enumerate(data.split()):
            words[int(start, 16) + 4 * offset] = int.from_bytes(bytes.fromhex(word), 'little')
    errors = []
    for name, number in IRQ_NUMBERS.items():
        target = words.get(address + 4 * (16 + number))
        expected = symbols[name][1] | 1  # Cortex-M vector entries must have the Thumb bit.
        if target != expected:
            actual = 'missing' if target is None else f'0x{target:08x}'
            errors.append(f'{name}: vector is {actual}, expected 0x{expected:08x}')
    return errors


def branch_target(operands):
    # CBZ/CBNZ put the target after the register, unlike B/BL.
    target = operands.rsplit(',', 1)[-1].split(maxsplit=1)
    try:
        return int(target[0], 16) if target else None
    except ValueError:
        return None


def reachable(start, successors):
    seen = set()
    pending = [start]
    while pending:
        address = pending.pop()
        if address in successors and address not in seen:
            seen.add(address)
            pending.extend(successors[address])
    return seen


def ends_path(op, operands):
    # Data embedded in .text, returns and unresolved indirect jumps do not
    # fall through to the next line of the disassembly.
    if op.startswith('.') or op in {'bx', 'tbb', 'tbh', 'udf', 'bkpt'}:
        return True
    if op in {'pop', 'ldm', 'ldmia', 'ldmdb'}:
        return bool(re.search(r'\bpc\b', operands))
    return op in {'ldr', 'mov', 'add', 'sub'} and operands.startswith('pc,')


def operands_without_comment(operands):
    return re.split(r'[;@]', operands, maxsplit=1)[0].strip()


def embedded_data(instructions):
    data = {}
    for address, op, operands in instructions:
        width = DATA_WIDTH.get(op)
        if width is None:
            continue
        try:
            raw = int(operands_without_comment(operands), 0).to_bytes(width, 'little')
        except (ValueError, OverflowError):
            continue
        data.update((address + offset, value) for offset, value in enumerate(raw))
    return data


def guarded_table_targets(sequence, data, code):
    # GCC uses CMP index,#limit; BHI/BHS default; TBB/TBH [PC,index].
    # Resolve successors from the CMP so a branch that skips the comparison
    # cannot use its bound to follow the table.
    if len(sequence) != 3:
        return ()
    (compare, _, limit_operands), (guard, condition, fallback), (dispatch, op, table_operands) = sequence
    if (condition not in TABLE_GUARDS or op not in TABLE_INDEX or
            guard - compare not in {2, 4} or dispatch - guard not in {2, 4}):
        return ()
    limit = INDEX_LIMIT.fullmatch(operands_without_comment(limit_operands))
    index = TABLE_INDEX[op].fullmatch(operands_without_comment(table_operands))
    if not limit or not index or limit[1] != index[1] or index[1] in {'pc', 'sp'}:
        return ()

    bound = int(limit[2], 16 if limit[2].startswith('0x') else 10)
    count = bound + TABLE_GUARDS[condition]
    width = 1 if op == 'tbb' else 2
    base = dispatch + 4
    table_size = count * width
    default = branch_target(fallback)
    if not 0 < table_size <= len(data) or default is None or dispatch <= default < base + table_size:
        return ()
    try:
        table = bytes(data[base + offset] for offset in range(table_size))
    except KeyError:
        return ()
    targets = tuple(base + 2 * int.from_bytes(table[offset:offset + width], 'little')
                    for offset in range(0, table_size, width))
    return targets if all(target >= base + table_size and target in code for target in targets) else ()


def has_main_loop(disassembly, symbols):
    if 'main' not in symbols:
        return False
    workers = set()
    stops = set()
    for name, (kind, address, size) in symbols.items():
        base_name = name.split('.', 1)[0]
        if size and kind.lower() == 't' and base_name == 'ble_epd_process':
            workers.add(address & ~1)
        if size and kind.lower() in {'t', 'w'} and base_name in NORETURN_FUNCTIONS:
            stops.add(address & ~1)

    instructions = [(int(address, 16), op.removesuffix('.n').removesuffix('.w'), operands)
                    for address, op, operands in INSTRUCTION.findall(disassembly)]
    data = embedded_data(instructions)
    code = {address for address, op, _ in instructions if not op.startswith('.')}
    successors = {}
    worker_calls = {}
    for index, (address, op, operands) in enumerate(instructions):
        following = instructions[index + 1][0] if index + 1 < len(instructions) else None
        if op in {'b', 'bal'}:
            successors[address] = (branch_target(operands),)
        elif op in CONDITIONAL_JUMPS:
            successors[address] = (following, branch_target(operands))
        elif op in {'bl', 'blx'}:
            target = branch_target(operands)
            if target not in stops:
                successors[address] = (following,)
                if target in workers:
                    worker_calls[address] = following
        elif op == 'cmp':
            targets = guarded_table_targets(instructions[index:index + 3], data, code)
            successors[address] = (following, *targets)
        elif not ends_path(op, operands):
            successors[address] = (following,)
    main_reachable = reachable(symbols['main'][1] & ~1, successors)
    return any(call in main_reachable and call in reachable(following, successors)
               for call, following in worker_calls.items())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('elf', help='linked ELF (.out) file')
    parser.add_argument('--nm', default='arm-none-eabi-nm',
                        help='path to arm-none-eabi-nm')
    parser.add_argument('--objdump', help='path to arm-none-eabi-objdump (check main)')
    parser.add_argument('--vectors', action='store_true', help='check linked nRF52811 vector entries')
    args = parser.parse_args(argv)
    if args.vectors and not args.objdump:
        parser.error('--vectors requires --objdump')
    try:
        output = subprocess.run(
            [args.nm, '--print-size', '--radix=d', args.elf],
            check=True, capture_output=True).stdout.decode('ascii', errors='replace')
    except (OSError, subprocess.CalledProcessError) as error:
        print(f'ERROR: cannot read symbols ({error})', file=sys.stderr)
        return 2
    errors = verify(output)
    if errors:
        print('ERROR: forced IRQ handlers are not strong definitions:',
              file=sys.stderr)
        for error in errors:
            print(f'  {error}', file=sys.stderr)
        print('Check the application startup and required IRQ definitions.', file=sys.stderr)
        return 1
    print(f'IRQ handlers: {len(FORCED_HANDLERS)} forced handlers are strong T')
    symbols = parse_symbols(output)
    if args.vectors:
        vector = symbols.get('__isr_vector')
        end = 4 * (17 + max(IRQ_NUMBERS.values()))
        if not vector or vector[2] < end:
            print('ERROR: missing or truncated application vector table', file=sys.stderr)
            return 1
        address = vector[1]
        try:
            contents = subprocess.run(
                [args.objdump, '-s', '-j', '.text', f'--start-address={address + 64:#x}',
                 f'--stop-address={address + end:#x}', args.elf],
                check=True, capture_output=True).stdout.decode('ascii', errors='replace')
        except (OSError, subprocess.CalledProcessError) as error:
            print(f'ERROR: cannot read the application vector table ({error})', file=sys.stderr)
            return 2
        errors = verify_vectors(contents, address, symbols)
        if errors:
            print('ERROR: ' + '\nERROR: '.join(errors), file=sys.stderr)
            return 1
        print(f'IRQ vectors: {len(IRQ_NUMBERS)} entries point to their Thumb handlers')
    if args.objdump:
        try:
            disassembly = subprocess.run(
                [args.objdump, '-d', '--no-show-raw-insn', '--disassemble-zeroes',
                 '--disassemble=main', args.elf],
                check=True, capture_output=True).stdout.decode('ascii', errors='replace')
        except (OSError, subprocess.CalledProcessError) as error:
            print(f'ERROR: cannot disassemble main ({error})', file=sys.stderr)
            return 2
        if not has_main_loop(disassembly, symbols):
            print('ERROR: main has no reachable loop that calls the BLE worker. '
                  'Check LTO options, especially -fipa-pta with SoftDevice SVC calls.',
                  file=sys.stderr)
            return 1
        print('Main loop: recurring BLE worker call is reachable from main')
    return 0


if __name__ == '__main__':
    sys.exit(main())
