# nRF_EPD

[中文文档](README.md) · [Web console](https://ycd12.github.io/nRF_EPD/html/index.html) · [Firmware releases](https://github.com/YCD12/nRF_EPD/releases) · [License](#license)

Turn a compatible Hema or Alibaba nRF52811 shelf label into an e-paper photo frame, calendar or offline task list. Use the Web Bluetooth console to transfer images, set the clock and update what the display shows.

## Choose a firmware build

| Panel | Driver ID | Build | Display features |
| --- | --- | --- | --- |
| 7.5″ UC8179, 800 × 480, black/white/red | `0x07` | Full | Images, calendar, clock with partial refresh, tasks and split views. Requires external flash for resources. |
| 7.5″ UC8179, 800 × 480, black/white/red | `0x07` | Lite | Images, calendar and full-screen tasks with built-in layouts. |
| 4.2″ SSD1619, 400 × 300, black/white/red | `0x02` | Lite | Same Lite modes and fixed 12×12 task glyphs. Back up tasks with custom fonts before upgrading and save them again afterwards. |
| 4.2″ SSD1619, 400 × 300, black/white | `0x04` | Lite | Same 4.2″ features in monochrome. |

Full stores up to 32 tasks and Lite stores up to 8. Both support scheduled tasks, date annotations, Chinese lunar dates, holidays and adjusted workdays.

## Get started

1. Match the panel, color support and firmware build to your device. For a first installation or bootloader update, flash the matching `*-full.hex` via SWD. For an application update with a compatible bootloader, use the signed `*-ota.zip` on the [DFU page](https://ycd12.github.io/nRF_EPD/html/dfu.html).

A model mismatch prompts for confirmation. Different drivers or storage layouts can prevent display updates or make existing data inaccessible. The page checks ZIP entries and compares the application size and SHA-256 against the DAT. The bootloader verifies the signature. Increment `EPD_FIRMWARE_REVISION` for each release independently of the BLE protocol and DFU counter.

The default 8 KiB reserved-area bootloader resets after about 120 seconds of inactivity in normal DFU mode. It starts the application if valid or returns to DFU otherwise. If interrupted, keep power connected and retry with the same ZIP. For a normal device name, repeat step 2. For `DfuTarg` or `EPD-DFU-…`, use the recovery option in step 3. The page does not persist progress or automatically resume. The previous app may have been overwritten. If neither mode advertises after reset, check power and use SWD recovery.
2. Open the web console in a browser with Web Bluetooth support. Connect to `NRF_EPD` and sync the clock. The console shows controls based on the capabilities reported by the firmware.
3. On Full, install the default resources in **设备资源** before using the calendar, clock or tasks. Lite includes its basic resources.
4. Send a photo, select calendar mode or save a task list and select a task layout. The calendar and tasks continue to run after disconnection.

For local use, run `python -m http.server 8000 --directory html` from the repository root and open [localhost](http://localhost:8000/). See the [build and flashing guide in Chinese](README.md#固件编译与刷机) for build scripts and output paths.

## Bluetooth discovery and battery life

Under **设备连接 → 蓝牙发现方式**, select a discovery mode, save the settings and disconnect for the change to take effect.

- **Always on** is the default. The advertising interval defaults to 250 ms on Full and 1000 ms on Lite. Choose 250, 1000 or 2000 ms, or enter a value from 20 to 10240 ms in 0.625 ms increments.
- **Scheduled** opens one daily window in device local time. The timeline previews the duration. For example, 23:00 to 01:00 spans two hours across midnight. Screen refreshes can delay switching.
- **Off** stops advertising after disconnection. When idle, the device can wait in System ON low-power mode while keeping time and refreshing the calendar.

For a desk calendar, sync the clock and set a short daily window for updates. Configure idle disconnection separately. Full stays connected by default and Lite disconnects after 120 seconds of inactivity.

All four models start at 2026-01-01 00:00:00 on cold power-up until synced. On connection, the console checks lunar and solar-term coverage through 2032 and published holiday schedules for this year and next in China. Reviewing an update does not write to the device. Syncing a holiday year replaces the previous override.

**To reconnect while advertising is off**, power-cycle the device and connect within 120 seconds. Enabling EPD notifications or writing a nonempty EPD command ends the window. If discovery fails before then, retry within the original window. Connecting alone does not set the clock. Select a display mode to sync, or click Disconnect and wait for the device to report its time. Closing the page, losing the link or letting it time out skips this step and may leave scheduled advertising inactive. If you miss the window, power-cycle the device again.

## Web console

- Rotate photos for portrait mounting, fit or crop them, and add text, drawings or a class schedule.
- On supported devices, select an RGB color, set an auto-off timer or use PWM brightness and breathing effects. Keep the page in the foreground for blinking and color cycling. If the firmware lacks a built-in timer, keep the page in the foreground for auto-off as well. Disconnection turns the LED off, so an idle timeout can shorten the lighting period.
- On Full, edit calendar data, layouts and fonts in the browser and back up resource packs.

## License

Original project code is licensed under the [GNU General Public License version 3 only](LICENSE) (`GPL-3.0-only`). This project builds on [tsl0922/EPD-nRF5](https://github.com/tsl0922/EPD-nRF5). Upstream copyright and license notices remain in effect.

Third-party code, fonts, assets and tools retain their own terms, including the Nordic nRF5 SDK, SoftDevice, SEGGER components and toolchains. Some files such as [main.c](main.c) also contain third-party notices. Check the applicable terms and GPL compatibility before distributing combined firmware.
