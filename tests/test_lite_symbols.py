import importlib.util
from pathlib import Path
import unittest

path = Path(__file__).resolve().parents[1] / 'tools/check_lite_symbols.py'
spec = importlib.util.spec_from_file_location('lite_symbols', path)
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


class LiteSymbols(unittest.TestCase):
    def test_full_implementations_fail_even_when_local_or_lto_renamed(self):
        names = ['todo_items_read.constprop.0', 'epd_clock_refresh_init', 'DrawClockFace',
                 'UC8179_Init_Partial', 'UC8179_Refresh_Partial.constprop.0', 'UC8179_Diff_Push.isra.0',
                 'epd_uc8179_750_Partial_bwr', 'fm25q04b_init', 'font_store_open',
                 'builtin_calendar_cal1_blob']
        self.assertEqual(checker.verify('\n'.join(f'00019000 t {n}' for n in names)), sorted(names))

    def test_shared_date_clock_and_compatibility_adapters_are_allowed(self):
        names = ['clock_update_locked', 'resource_store_read', 'calendar_annotations_blob',
                 'lite_holiday_validate', 'UC8179_ConfigureFull',
                 'UC8179_SetPartialRamArea', 'UC8179_SetPartialRamArea.constprop.0']
        self.assertEqual(checker.verify('\n'.join(f'00019000 T {n}' for n in names)), [])


if __name__ == '__main__':
    unittest.main()
