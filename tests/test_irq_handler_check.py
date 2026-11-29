"""Tests for production IRQ and main-loop checks (no ARM build required).

Run with: python tests/test_irq_handler_check.py
"""
import importlib.util
import contextlib
import io
import subprocess
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'check_irq_handlers', ROOT / 'tools/check_irq_handlers.py')
checker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checker)

STRONG_IMAGE = '\n'.join([
    '200 2 T Default_Handler',
    '154036 336 T GPIOTE_IRQHandler',
    '153780 20 T RTC1_IRQHandler',
    '156400 36 T WDT_IRQHandler',
    '156308 44 T SPIM0_SPIS0_SPI0_IRQHandler',
    '156352 48 T TWIM0_TWIS0_TWI0_SPIM1_SPIS1_SPI1_IRQHandler',
    '153604 4 T SWI2_IRQHandler',
])

BROKEN_IMAGE = '\n'.join([
    '200 2 T Default_Handler',
    '200 2 W GPIOTE_IRQHandler',
    '200 2 W RTC1_IRQHandler',
    '200 2 W WDT_IRQHandler',
    '200 2 W SPIM0_SPIS0_SPI0_IRQHandler',
    '200 2 W TWIM0_TWIS0_TWI0_SPIM1_SPIS1_SPI1_IRQHandler',
    '200 2 W SWI2_IRQHandler',
])

MAIN_SYMBOLS = STRONG_IMAGE + '\n4096 16 T main\n8192 32 t ble_epd_process.constprop.0\n12288 8 W app_error_handler_bare\n'
MAIN_LOOP = '''
00001000 <main>:
    1000: cbz r0, 1006 <main+0x6>
    1002: bl 3000 <app_error_handler_bare>
    1006: bl 2000 <ble_epd_process.constprop.0>
    100a: b.n 1006 <main+0x6>
'''
TBB_LOOP = '''
00001000 <main>:
    1000: cmp r0, #1
    1002: bhi.n 1012 <main+0x12>
    1004: tbb [pc, r0]
    1008: .short 0x0401
    100a: bl 2000 <ble_epd_process.constprop.0>
    100e: b.n 100a <main+0xa>
    1010: b.n 100a <main+0xa>
    1012: bl 3000 <app_error_handler_bare>
'''
TBH_LOOP = '''
00001000 <main>:
    1000: cmp r1, #2
    1002: bcs.n 1014 <main+0x14>
    1004: tbh [pc, r1, lsl #1]
    1008: .word 0x00050002
    100c: bl 2000 <ble_epd_process.constprop.0>
    1010: b.n 100c <main+0xc>
    1012: b.n 100c <main+0xc>
    1014: bl 3000 <app_error_handler_bare>
'''


class IrqHandlerCheckTests(unittest.TestCase):
    def test_strong_handlers_pass(self):
        self.assertEqual(checker.verify(STRONG_IMAGE, forced=checker.FORCED_HANDLERS), [])

    def test_vector_words_must_point_to_the_strong_thumb_handlers(self):
        symbols = checker.parse_symbols(STRONG_IMAGE)
        address = 0x19000
        words = [0] * 40
        for handler, irq in checker.IRQ_NUMBERS.items():
            words[16 + irq] = symbols[handler][1] | 1

        def dump():
            return '\n'.join(f' {address + index*4:x} ' + ' '.join(
                word.to_bytes(4, 'little').hex() for word in words[index:index+4]) + '  ................'
                for index in range(16, len(words), 4))

        self.assertEqual(checker.verify_vectors(dump(), address, symbols), [])
        words[16 + checker.IRQ_NUMBERS['SWI2_IRQHandler']] &= ~1
        words[16 + checker.IRQ_NUMBERS['WDT_IRQHandler']] = symbols['Default_Handler'][1] | 1
        errors = checker.verify_vectors(dump(), address, symbols)
        self.assertEqual(len(errors), 2)
        self.assertTrue(any(error.startswith('SWI2_IRQHandler:') for error in errors))
        self.assertTrue(any(error.startswith('WDT_IRQHandler:') for error in errors))

    def test_weak_aliases_are_rejected(self):
        errors = checker.verify(BROKEN_IMAGE, forced=checker.FORCED_HANDLERS)
        for name in checker.FORCED_HANDLERS:
            self.assertTrue(any(error.startswith(name + ':') for error in errors), name)
        self.assertGreaterEqual(len(errors), len(checker.FORCED_HANDLERS))

    def test_missing_handler_is_rejected(self):
        errors = checker.verify('200 2 T Default_Handler\n',
                                forced=('GPIOTE_IRQHandler',))
        self.assertEqual(errors, ['GPIOTE_IRQHandler: missing from the linked image'])

    def test_tiny_local_handler_is_rejected(self):
        image = ('200 2 T Default_Handler\n'
                 '153604 2 t SWI2_IRQHandler\n')
        errors = checker.verify(image, forced=('SWI2_IRQHandler',))
        self.assertIn('SWI2_IRQHandler: type t (expected strong T)', errors)
        self.assertIn('SWI2_IRQHandler: size 2 B (expected >= 4 B)', errors)

    def test_accepts_reachable_loop_without_debug_info(self):
        self.assertTrue(checker.has_main_loop(MAIN_LOOP, checker.parse_symbols(MAIN_SYMBOLS)))

    def test_rejects_worker_after_unconditional_self_loop(self):
        unreachable = MAIN_LOOP.replace('cbz r0, 1006 <main+0x6>', 'b.n 1000 <main>')
        self.assertFalse(checker.has_main_loop(unreachable, checker.parse_symbols(MAIN_SYMBOLS)))

    def test_rejects_worker_after_unconditional_fault_call(self):
        fault = MAIN_LOOP.replace('cbz r0, 1006 <main+0x6>', 'nop')
        for name in ('app_error_handler_bare', 'assert_nrf_callback', 'assert_nrf_callback.constprop.0'):
            with self.subTest(handler=name):
                assembly = fault.replace('app_error_handler_bare', name)
                symbols = MAIN_SYMBOLS.replace('app_error_handler_bare', name)
                self.assertFalse(checker.has_main_loop(assembly, checker.parse_symbols(symbols)))

    def test_rejects_worker_outside_loop(self):
        one_call = MAIN_LOOP.replace('b.n 1006 <main+0x6>', 'b.n 100a <main+0xa>')
        self.assertFalse(checker.has_main_loop(one_call, checker.parse_symbols(MAIN_SYMBOLS)))

    def test_accepts_bounded_byte_and_halfword_tables(self):
        for assembly in (TBB_LOOP, TBH_LOOP):
            self.assertTrue(checker.has_main_loop(assembly, checker.parse_symbols(MAIN_SYMBOLS)))

    def test_rejects_unbounded_or_invalid_tables(self):
        symbols = checker.parse_symbols(MAIN_SYMBOLS)
        for old, new in (
            ('cmp r0, #1', 'cmp r1, #1'),
            ('bhi.n 1012', 'bhi.n 1004'),
            ('.short 0x0401', '.byte 0x01'),
            ('.short 0x0401', '.short 0x0400'),
        ):
            with self.subTest(old=old, new=new):
                self.assertFalse(checker.has_main_loop(TBB_LOOP.replace(old, new), symbols))

    def test_branch_past_comparison_does_not_inherit_table_bound(self):
        symbols = checker.parse_symbols(MAIN_SYMBOLS)
        checked_then_bypassed = '    ffe: b.n 1002 <main+0x4>\n' + TBB_LOOP
        symbols['main'] = ('T', 0xffe, 24)
        self.assertFalse(checker.has_main_loop(checked_then_bypassed, symbols))

    def test_non_ascii_tool_output_does_not_block_main_loop_check(self):
        with mock.patch.object(checker.subprocess, 'run', side_effect=[
            subprocess.CompletedProcess([], 0, MAIN_SYMBOLS.encode('ascii')),
            subprocess.CompletedProcess([], 0, b'\xe6\x97\xa5.elf\n' + MAIN_LOOP.encode('ascii')),
        ]) as run, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(checker.main(['app.elf', '--objdump', 'objdump']), 0)
        self.assertNotIn('-l', run.call_args.args[0])


if __name__ == '__main__':
    unittest.main()
