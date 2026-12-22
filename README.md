# nRF_EPD

[English](README.en.md) · [GPL-3.0-only](#开源许可) · [快速开始](#快速开始) · [低功耗日历设置](#广播间隔与空闲断开)

**[打开墨水屏在线控制台](https://ycd12.github.io/nRF_EPD/html/index.html)**（请使用支持 Web Bluetooth 的浏览器）

面向盒马 / 阿里系 `nRF52811` 电子价签的开源墨水屏项目，基于 [tsl0922/EPD-nRF5](https://github.com/tsl0922/EPD-nRF5)。当前可构建 7.5 寸 UC8179 Full、7.5 寸 UC8179 Lite 和 4.2 寸 SSD1619 Lite（黑白红与黑白各一版），四个配置共用 Web Bluetooth 控制台和 Nordic Secure DFU 升级页。

从 [屏幕与驱动型号对照表](#屏幕与驱动型号对照表) 选定固件后，可在 [GitHub Releases](https://github.com/YCD12/nRF_EPD/releases) 查找对应产物，或按 [Full / Lite 构建入口](#full--lite-构建入口) 自行编译。

## 目录

- [项目定位](#项目定位)
- [仓库结构](#仓库结构)
- [发布亮点](#发布亮点)
- [版本发布与下载](#版本发布与下载)
- [功能概览](#功能概览)
- [支持设备](#支持设备)
- [屏幕与驱动型号对照表](#屏幕与驱动型号对照表)
- [快速开始](#快速开始)
- [固件编译与刷机](#固件编译与刷机)
- [典型刷机流程图](#典型刷机流程图)
- [模拟器编译](#模拟器编译)
- [网页端使用说明](#网页端使用说明)
- [DFU 升级说明](#dfu-升级说明)
- [协议与低电量行为](#协议与低电量行为)
- [FAQ](#faq)
- [文档导航](#文档导航)
- [开源许可](#开源许可)

## 项目定位

仓库提供价签固件、蓝牙网页控制台、OTA 升级页和本地模拟器。日历和待办按设备时间离线运行，手机或电脑只需在更新内容、校时或维护设备时连接。

适合以下场景：

- 盒马 / 阿里 `nRF52811` 电子价签二次开发
- 墨水屏 BLE 传图与控制
- Buttonless DFU 升级流程接入
- GUI 逻辑本地模拟与调试

## 仓库结构

```text
nRF_EPD/
├─ EPD/        墨水屏分层代码（hal/driver/board/storage/app/service，见架构文档）
├─ GUI/        日历、时钟、字体和界面绘制逻辑
├─ html/       Web Bluetooth 控制台与独立 DFU 页面
├─ Keil/       应用工程和 DFU 工程文件
├─ config/     GCC 固件构建配置
├─ resources/  默认资源与界面布局
├─ tests/      固件主机测试与网页回归测试
├─ SDK/        Nordic nRF5 SDK 17.1.0
├─ tools/      OTA 打包、SoftDevice 中转、密钥与工具
├─ docs/       设备资料、开发说明、协议说明、数据手册
├─ main.c      固件入口
├─ keil5_disp_size_bar.exe  Keil 编译后显示 Flash/RAM 占用的辅助工具
├─ Makefile.nRF52
├─ Makefile.win32
└─ emulator.c  Windows 模拟器入口
```

## 发布亮点

- Lite 重新上电默认进入日历。校时前显示内置历法首月和校时提示，连接网页校时后显示实际月份并高亮当天。
- 所有配置均支持日期标注和离线定时待办。Full 支持待办与日历分屏，Lite 提供全屏待办。
- Full 和 Lite 均可在网页关闭蓝牙广播、设置每日广播时段、广播间隔及空闲断开时长，定时模式可预览跨日时段和每天的广播时长。
- 图片工作台支持横放、左右竖放和拖动取景。传图会按块选择原始数据或 RLE 压缩。
- 支持 RGB 指示灯的设备可从网页选色、切换灯效和定时关灯。

## 版本发布与下载

在 [GitHub Releases](https://github.com/YCD12/nRF_EPD/releases) 按屏幕尺寸、驱动 IC、屏幕颜色和 Full / Lite 配置选择固件。三种文件的用途如下。

| 文件 | 用途 |
| --- | --- |
| `nrf52811_xxaa.hex` | 用于 SWD 写入应用。设备需已有匹配的 SoftDevice。启用 Bootloader 的设备还需写入相应 DFU 设置。 |
| `*-full.hex` | 用于 SWD 首刷或全量恢复，包含 S112 7.3.0、配套 Bootloader、应用和 DFU 设置。 |
| `*-ota.zip` | 通过网页固件升级页更新应用。屏型或 Full / Lite 配置不同会提醒确认。Bootloader 仍校验签名。 |

Full 首刷后，可在网页的「设备资源」工作区安装日历、UI 布局和字体。Lite 的默认日历、固定布局和基础字库随固件提供。

## 功能概览

### 1. MCU 固件

- 所有配置均支持图片传输、月历、日期标注、节假日与调休、农历与节气同步、定时待办、低电量保护和 Buttonless DFU。
- Full 另有全屏时钟、时钟 + 日历、待办 + 日历，支持时钟局刷和外置 Flash 资源管理。待办可保存 32 项，可配置字体、字号、粗体、斜体和屏上显示条数。
- Lite 均使用全刷。全屏待办最多保存 8 项，事项保存在内部 Flash，断开蓝牙后继续定时显示。两种尺寸均使用固定 12×12 中文待办字模。升级前请备份旧版自定义字体待办，升级后重新保存。
- 各配置的待办均支持常驻、提前显示、触发、截止后删除线和保留期结束后隐藏。各配置均可显示未完成项数与清单总数。操作与容量限制见 [待办工作区说明](docs/todo-calendar.md)。

### 1.1 Secure DFU Bootloader

完整 HEX 和签名 OTA 打包使用仓库中的 [配套 8 KiB 布局 Bootloader HEX](tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex)。独立工程 `Keil/DFU-nRF52.uvprojx` 所引用的 `Bootloader/` 源码目录当前缺失，重编该工程需要先恢复对应源码。详见 [Bootloader 源码复核](docs/current-code-review-20261010.md)。

### 2. 图片传输

- 网页按设备支持的色层传输图像，每块使用 `WRITE_BLOCK + CRC16` 校验，支持查询进度、补发和断点续传。
- 设备通告 RLE 能力后，网页按当前 MTU 和压缩结果自适应分块，每块独立选择 RLE 或原始字节。设备直接将各层写入屏幕 RAM。

### 3. Web 控制台

主页面为 [html/index.html](html/index.html)。连接后读取设备的固件版本、电压和能力，按固件配置开放图片、校时、显示模式、日历、标注、待办及资源入口。

- 新版网页最低支持 `0x21`，当前源码的 MCU `APP_VERSION` 也是 `0x21`。网页按设备上报的能力启用功能，因此同为 `0x21` 的 Full 和 Lite 会显示各自支持的操作。
- 低于 `0x21` 时，兼容提示提供「使用旧版网页」「升级设备」和取消。选择旧版后在 `legacy/index.html` 重新连接。持有匹配的签名 OTA 包时，可选择「升级设备」进入独立 DFU 页。
- 图片工作台支持裁剪、旋转、镜像、抖动、手绘、文字和课表。黑白屏发送黑白图片，三色屏还可发送黑白红图片。四色、六色用于网页预览及导出。
- 竖放屏幕时，按屏幕原上边朝向选择「竖屏向左」或「竖屏向右」。横图默认等比居中，可选「铺满裁剪」后拖动取景，或用「拉伸填充」。网页在发送和导出数组前将预览像素排回屏幕原生尺寸。刷新后如需找回裁掉的部分，请重新导入原图。
- 在「待办事项」工作区添加、预览和保存清单。旧待办草稿可以手动导入。Full 的日历、布局和字库可在「设备资源」工作区生成、发送、备份和导出。

### 4. 独立 DFU 页

新版主控台的「固件升级」打开 `html/dfu.html`。准备与设备匹配的 Nordic Secure DFU ZIP，在支持 Web Bluetooth 的浏览器中按 [升级步骤](#dfu-升级说明) 操作。

### 5. 本地模拟器

- 可以在 Windows 下直接运行 GUI 代码
- 修改 `GUI/` 后无需每次烧录到硬件即可查看界面效果
- 适合调试字体、布局、日历与时钟绘制逻辑

### 6. Keil 构建辅助工具

- `keil5_disp_size_bar.exe` 会在 `Keil/EPD-nRF52.uvprojx` 编译完成后自动运行
- 用于辅助查看当前固件的 Flash / RAM 占用情况
- 适合在持续迭代功能时快速观察体积变化，判断是否逼近芯片资源上限

## 支持设备

当前固件面向盒马 / 阿里系 `nRF52811` 电子价签。选包时先核对面板驱动 IC，再确认分辨率、屏幕颜色、引脚映射和 Full / Lite 配置。

## 屏幕与驱动型号对照表

| 固件配置 | 面板 | 型号 ID | 显示模式 | 资源存储 |
| --- | --- | --- | --- | --- |
| Full | 7.5 寸 UC8179，800×480，黑白红 | `0x07` | 图片、日历、时钟、时钟 + 日历、待办 + 日历、全屏待办，支持时钟局刷 | 外置 Flash 保存 UI、字库、日历和用户数据 |
| Lite | 7.5 寸 UC8179，800×480，黑白红 | `0x07` | 图片、日历、全屏待办，全刷 | 固定布局及基础资源内置，用户数据存内部 Flash |
| Lite 4.2 三色 | 4.2 寸 SSD1619，400×300，黑白红 | `0x02` | 图片、日历、全屏待办，全刷 | 固定布局及基础资源内置，用户数据存内部 Flash，待办采用固定 12×12 中文字模 |
| Lite 4.2 黑白 | 4.2 寸 SSD1619，400×300，黑白 | `0x04` | 图片、日历、全屏待办，全刷 | 与 4.2 寸三色版共用主板、引脚及存储布局，待办采用固定 12×12 中文字模 |

网页选择器还列出其他画布和驱动预设。实际可用的硬件组合由上表所列固件决定。4.2 寸的标注容量、字模和 OTA 说明见 [4.2 寸 SSD1619 Lite](docs/lite-420-ssd1619.md)。

## 快速开始

点控制台顶部的「首次使用教程」，选择任务后跟随橙色标记操作。从 0x20 升级时选「旧版升级到 0x21」，进入固件升级页后教程会继续。Full 设备外置 Flash 为空时，选「Full 外置 Flash 恢复」逐步生成、发送并校验资源。

1. 按屏型、屏幕颜色和配置选择 `*-full.hex` 或 `*-ota.zip`。首次安装或更新 Bootloader 时，通过 SWD 写入完整 HEX。设备已安装匹配的 Bootloader 时，可用签名 OTA ZIP 更新应用。
2. 用支持 Web Bluetooth 的浏览器打开[在线控制台](https://ycd12.github.io/nRF_EPD/html/index.html) 或通过 `http://localhost` 访问本地控制台，连接 `NRF_EPD` 设备并校时。若页面提示使用旧版网页，可在旧版页重新连接。
3. Full 首次使用日历、时钟或待办前，在「设备资源」安装默认资源。Lite 连接校时后即可使用内置日历。
4. 在控制台发送图片、切换模式，或先保存待办清单再启用待办布局。编译入口和输出路径见 [固件编译与刷机](#固件编译与刷机)。

### 网站统计

控制台与升级页由 GitHub Pages 发布。原有不蒜子计数独立运行。可选的[设备与当日访客统计](statistics/README.md)使用 Cloudflare Worker 和 D1，未配置时隐藏新增计数。无需修改 MCU 或在个人电脑上运行服务。

### 日历、标注与待办

四款设备冷启动的默认时间均为 2026-01-01 00:00:00，仍需校时。网页连接后默认只读核对设备历法，列出从今年到 2032 年缺少或与网页不同的农历节气数据，并在线检查中国时区今年、明年的放假调休。点击提醒可以查看详情，只有手动点击同步按钮才会写入。休班覆盖表只能保存一个年度，提前同步次年会替换原覆盖表。

- 「农历与节气」提供 2026–2032 年的网页数据，也可导入 JSON。Full 将所选年份合并到外置日历资源。Lite 的内置历法覆盖 2026–2029 年，可在内部 Flash 保存一份最多 16 个连续年份的覆盖表。 导入数据需包含 `year_min`、`year_max`、`lunar_month_days`、`solar_new_year` 和 `jieqi_year_bits`，并带上起始年份前一年的农历计算数据。
- 「节假日与调休」用于获取、预览并同步中国年度休班表。「日期标注」可保存自定义短标签，每条最多 9 个 UTF-8 字节。右上角自定义角标显示一个字符，成功显示时占用「休／班」位置并在左上方加圆点。黑白版以黑色绘制圆点、日期高亮及已触发的待办边框。7.5 寸 Lite 在内部 Flash 为日期标注和字模共保留 260 字节。下方位置的标签会替换当天的节日或农历文字。详见 [节假日同步](docs/china-holidays-web.md)。
- 待办事项使用校准后的设备时间离线调度。Lite 断电再上电会进入日历，校时后可重新启用全屏待办。普通复位恢复已保存的模式，待办模式在校时前先显示常驻项和校时提示。详见 [待办工作区](docs/todo-calendar.md)。

### 广播间隔与空闲断开

**长期当日历用**时，先连接网页，点击「日历模式」校时并确认日期正确。需要每天更新待办时，可把广播时段设为 `08:00–08:15`。如果很少连接且方便重新上电，可选择关闭广播。

在「设备连接」的「蓝牙发现方式」中选择设备支持的模式，点击「保存广播设置」。网页会回读设备保存的值。确认成功后断开连接，新设置生效。

| 模式 | 断开后何时能搜到设备 | 设置方法 |
| --- | --- | --- |
| 常驻广播（默认） | 随时 | Full 默认间隔 `250 ms`，Lite 默认 `1000 ms` |
| 定时广播 | 每天一个设备本地时段内 | 设置开启和关闭时间，查看时间轴和每日时长。结束早于开始时标记为「次日」，例如 `23:00–01:00` 共 2 小时。起止时间不能相同 |
| 关闭广播 | 正常运行期间无法扫描发现 | 不需要设置间隔，恢复连接方法见下文 |

- **广播间隔**可点选 `250`、`1000` 或 `2000` 毫秒，也可输入 `20–10240` 毫秒，步长为 `0.625` 毫秒。间隔越长，广播耗电通常越低，扫描等待时间也越长。
- **低功耗运行**时，停播且无任务的设备在 System ON 低功耗模式下等待事件，保留 RTC 计时和日历刷新。停播且日历空闲时，设备按下一个整分钟安排唤醒，单次最长 30 秒。广播期间 Full 每秒检查，Lite 每 10 秒检查。刷屏等任务可能延迟切换。
- **恢复连接**时可重新上电，在启动后 120 秒内连接网页。选择显示模式会同步时间。若本次没有成功切换模式，请点击「断开」并等待设备回传时间。关闭页面、意外掉线和空闲自动断开不会补校时。启用 EPD 通知或写入非空 EPD 命令后结束恢复窗口。若仅建立蓝牙连接就断开，可在原窗口剩余时间内重试。广播设置断电保留。重启后未校时时，定时模式在恢复窗口结束后保持停播。若错过窗口，请重新上电连接。

「空闲断开」可选 `1–65535 秒` 或「一直连接」。Full 默认一直连接，Lite 默认空闲 `120 秒` 后断开。设备完成传输、Flash 写入及待发通知后开始计算空闲时间。点击「保存连接设置」后设置对当前连接生效，并在重启后保留。

### RGB 指示灯

连接后，支持该功能的固件会显示「RGB 指示灯」。可以直接选用七种预设颜色，或分别开关红、绿、蓝三个通道。支持 PWM 的设备还可以自定义颜色、调节亮度或启用呼吸灯。

- 「闪烁」和「七彩循环」由网页控制，使用时请保持页面在前台。切换间隔可选 0.25、0.5、1 或 2 秒。重新选色会停止当前灯效。
- 「自动关灯」默认 30 秒，可选 10 秒、1 分钟、5 分钟或不定时。点击「关灯」可立即关闭。若网页提示固件不支持独立计时，请保持页面在前台。蓝牙断开时指示灯会熄灭，因此空闲断开可能让灯提前关闭。

## 固件编译与刷机

Full / Lite 共用 56 KiB 应用区（`0x19000–0x27000`）和 8 KiB 内置应用数据区域（`0x27000–0x29000`），均停用 SDK FDS。Full 的配置、日期标注、待办及字体使用外置 Flash。Lite 的配置、时间锚点、广播设置、年度节假日和历法覆盖表使用内部 Flash，出厂历法、固定布局和字库随应用编译。需要更新修复后的 Bootloader 时，通过 SWD 安装配套完整 HEX。应用 OTA 仅更新应用。布局背景见 [8 KiB 保留区说明](docs/internal-flash-8k-20261008.md)，Lite 范围与验收状态见 [实施计划](docs/lite-implementation-plan-20261111.md) 和 [最新进度](docs/lite-p1-progress-20261111.md)。

### Full / Lite 构建入口

在仓库根目录按目标表执行命令。

| 固件 | Windows | Bash | GCC 输出目录 |
| --- | --- | --- | --- |
| 7.5 寸 UC8179 Full | `.\build.bat build` | `bash build.sh build` | `_build/` |
| 7.5 寸 UC8179 Lite | `.\build_lite.bat build` | `bash build_lite.sh build` | `_build_lite/` |
| 4.2 寸 SSD1619 Lite 三色 | `.\build_lite_420.bat build` | `bash build_lite_420.sh build` | `_build_lite_420/` |
| 4.2 寸 SSD1619 Lite 黑白 | `.\build_lite_420_bw.bat build` | `bash build_lite_420_bw.sh build` | `_build_lite_420_bw/` |

Full 的 `build` 执行主机测试、编译、合并完整 HEX 并生成外置 Flash 资源包。Windows 下直接运行 `.\build.bat`（等同于 `.\build.bat ota`）还会生成签名 OTA ZIP。使用 Bash 时运行 `bash build.sh ota` 生成升级包。开发时可用 `incremental` 增量编译。

Lite 的 `build` 执行主机测试、编译及打包。`compile` 跳过主机测试并打包，`test` 只跑主机测试，`clean` 清理对应配置的构建产物。这些动作只在本机生成文件。

| 配置 | 完整 HEX 与 OTA ZIP 的文件名前缀（默认 DFU 版本） |
| --- | --- |
| Full | `nrf52811_xxaa-v0x21` |
| 7.5 寸 Lite | `nrf52811_xxaa-uc8179-750-lite-v0x21` |
| 4.2 寸 Lite 三色 | `nrf52811_xxaa-ssd1619-420-v0x21` |
| 4.2 寸 Lite 黑白 | `nrf52811_xxaa-ssd1619-420-bw-v0x21` |

完整 HEX 以 `-full.hex` 结尾，应用 OTA 包以 `-ota.zip` 结尾。签名打包需要与配套 Bootloader 公钥匹配的私钥、Legacy `nrfutil` 和 `mergehex`。Windows 脚本会优先探测随仓库提供的工具，Linux/macOS 需要能在 `PATH` 中找到对应工具。构建设置位于 [config/profiles](config/profiles)。

### 方式一：Keil 编译（推荐）

推荐环境：

- `Keil 5.36` 及以上，并安装 **ARM Compiler 6.11**（MDK 5.38 默认包含；
  本仓库的 Keil 工程文件固定使用 `V6.11 + LTO`）
- J-Link 或 DAPLink

工程文件：

- `Keil/EPD-nRF52.uvprojx`：Full 应用固件（**单 Target** `nRF52811_xxAA`）
- `Keil/EPD-nRF52-lite.uvprojx`：7.5 寸 Lite 应用工程（**单 Target** `nRF52811_xxAA_lite`），输出至 `Keil/_build_nRF52/lite/`。4.2 寸 Lite 使用独立的 GCC 构建脚本。
- `Keil/DFU-nRF52.uvprojx`：独立 Bootloader 工程文件，重编需要恢复 `Bootloader/` 源码。

Keil 工程配套说明：

- `build.bat` 默认生成完整 HEX 和签名 OTA ZIP。正式发布前请核对 DFU 版本，避免重复发布同版本升级包。
- 同时会自动调用 `keil5_disp_size_bar.exe`，辅助查看当前构建结果的 Flash / RAM 占用
- `nRF52811_xxAA` Target 已与 GCC 发布配置对齐：关闭 RTT/日志/SystemView 与
  `DEVELOP_IN_NRF52840`，并移除 `nrfx_gpiote.c`。`USE_SYSVIEW` 会让空闲循环跳过低功耗
  休眠，不要用于发布固件；需要 RTT/SystemView 分析时请临时恢复该 Target 的宏与源文件组，
  或使用 GCC `DEBUG_LAYOUT=1`。
- `nRF52811_xxAA` 使用 **ARM Compiler 6.11 + LTO**，应用区为 56 KiB。配套文件如下。
  - `Keil/EPD-nRF52-ac6.sct`：显式放置 BLE/SDH observer section 的 scatter 文件；
  - `Keil/ac6_gnu_symbols.c`：把 SDK 需要的 `__start_*`/`__stop_*` 等 GNU 符号
    别名到链接器 `Image$$<region>$$Base/Limit`，保证 section 迭代边界精确。
  - 因此请勿删除或重命名这两个文件；如果增加/删除 `NRF_SDH_*_OBSERVER`、
    `NRF_PWR_MGMT_HANDLER_REGISTER` 注册，需要重新验证 section 区域。
- Full 应用工程 **Build/Rebuild 成功后会自动运行** `tools/keil-postbuild.bat`
  （After Make），直接生成完整刷机与 OTA 文件，不需要再手动运行
  `build.bat ota`：
  - `_build/nrf52811_xxaa-v0x21-full.hex`（SoftDevice + Bootloader + App + Settings）
  - `_build/nrf52811_xxaa-v0x21-ota.zip`（Nordic Secure DFU 包）
  - `_build/nrf52811_xxaa-v0x21-settings.hex`、`_build/nrf52811_xxaa-v0x21-release.json`
  - 文件名中的 `v0x21` 来自固件 `APP_VERSION`；发布热修复时可用
    `DFU_APPLICATION_VERSION` 覆盖，文件名会同步变化
  - 该步骤使用仓库自带的 `tools/windows_tools/nrfutil.exe` 与
    `mergehex.exe`，并需要系统 `PATH` 中有 Python（仓库其他构建/OTA 脚本同样需要）。
- `SDK/17.1.0_ddde560/components/libraries/svc/nrf_svci.h` 与
  `.../util/app_error_handler_gcc.c` 各有一处内联汇编改用 `%c` 修饰符，
  以兼容 ARM Compiler 6 的内联汇编语法。
- GCC 应用启动文件要求六个中断处理函数使用强定义，允许 SDK 驱动参与 LTO。发布构建
  会在链接后自动运行 `tools/check_irq_handlers.py`，核对中断符号、实际向量表和主循环。

使用 Keil 安装 Full 时，先 Build 生成完整 HEX，再用 SWD 烧录该文件。单独烧录 SoftDevice 时可运行 `build.bat flash_softdevice`，它从 SDK 读取 S112 7.3.0 HEX。

如果 Keil 提示重复对象文件（如 `_1.o`）或在应用工程中调入旧版 `app_error_handler_keil.c`，请检查打开的是仓库当前的单 Target 工程。旧版 SoftDevice 中转工程的背景见 [SoftDevice 安全刷写说明](docs/flash_softdevice_safe_refactor_summary.md)。

### 方式二：命令行 GCC 编译

入口文件：`Makefile.nRF52`

适合已经具备 Nordic GCC 环境的开发者。需要准备：

- `make`
- `arm-none-eabi-gcc` 工具链
- `nrfjprog`（如需命令行刷机）

常用命令：

```bash
make -f Makefile.nRF52
make -f Makefile.nRF52 flash
make -f Makefile.nRF52 flash_softdevice
make -f Makefile.nRF52 erase
```

Windows 下 `build.bat build` 会先清理，再执行完整测试和编译；日常开发可用
`build.bat incremental` 保留已有目标文件，只重编译发生变化的文件。两者默认都按
单任务编译；如需调整并行数，请设置 `BUILD_JOBS`。批处理会在最后指定并行数，
因此命令行上的 `-jN` 不改变它（例如 `build.bat build -j8` 仍按单任务编译）。
清理会保留输出目录及日志，只移除对应 profile 的构建产物；真正的产物被占用时会报告具体路径并停止，详见 FAQ 第 8 条。

主机测试需要 Python >= 3.10。Cygwin 自带的 `python3` 可能较旧，`tests/run_host_tests.sh`
会自动选用更高版本的 Python（包括 Windows 的 `py -3`）；也可用 `HOST_PYTHON`
显式指定，例如 `set HOST_PYTHON=py -3` 后再执行 `build.bat test`。

说明：

- 默认编译目标是 `nrf52811_xxaa`
- `flash` 烧录应用固件和对应的 DFU 设置
- `flash_softdevice` 会烧录 `s112_nrf52_7.3.0` SoftDevice
- `flash_full` 全片擦除后写入配套完整 HEX，`erase` 只执行全片擦除

### 方式三：生成 DFU/OTA 包

以下版本覆盖示例适用于 Full。打包工具为 `tools/dfu_release.py`，也可使用 `tools/make-ota-nrf52.bat`。

Nordic DFU 的应用版本默认取 `EPD/service/EPD_service.h` 的 `APP_VERSION`
（当前 `0x21`），必须大于/等于设备 bootloader 中保存的版本；否则 bootloader 会以
`NRF_DFU_EXT_ERROR_FW_VERSION_FAILURE` 拒绝升级（官方 App 显示 "FW version failure"）。
同一 `APP_VERSION` 需要多次发布/热修复时，显式覆盖为更大的单调递增版本：

```bat
set DFU_APPLICATION_VERSION=0x22
build.bat ota
```

`DFU_APPLICATION_VERSION` 同时作用于 OTA 包的 `fw_version`、settings hex 和完整 HEX；
Keil After Make 也读取该环境变量。

脚本能力：

- 生成 Nordic Secure DFU 使用的 `.zip`
- 生成 settings hex
- 合并 SoftDevice、Bootloader、Application 为完整 hex

相关资源：

- 私钥：`tools/priv.pem`
- 当前 8 KiB 保留区 Bootloader：`tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex`
- Windows 打包工具由脚本在 `tools/windows_tools/` 等位置探测。非 Windows 环境从 `PATH` 调用。

Windows 下直接运行 `.\build.bat` 即可生成完整 HEX 和签名 OTA ZIP。
Keil 应用工程 `EPD-nRF52.uvprojx` 的 Build/Rebuild 也会通过 After Make 自动生成
`_build/nrf52811_xxaa-v<版本>-full.hex` 与 `_build/nrf52811_xxaa-v<版本>-ota.zip`，无需再运行上述脚本。

仅需开发构建时，执行 `.\build.bat build` 会在应用编译和测试通过后生成
`_build/nrf52811_xxaa-v<版本>-settings.hex` 与 `_build/nrf52811_xxaa-v<版本>-full.hex`。完整 HEX
包含 SoftDevice、配套 8 KiB 保留区 Bootloader、Application 和两页 settings，可用于 SWD 全量烧录，
并直接支持外置 Flash 分区读取和资源更新。
该开发构建只使用 CRC 启动校验，跳过 OTA 打包。
两个构建流程均检查编译后 Bootloader 的布局描述符和 UICR 地址，拒绝缺少正确标识或布局不匹配的镜像；正式发布还核对签名公钥，开发构建不检查签名密钥。完整 HEX 的 settings 与 OTA 使用同一个 DFU 应用版本（默认 `APP_VERSION`，可用 `DFU_APPLICATION_VERSION` 覆盖），保证 OTA 与 SWD 全量烧录的版本基准一致。

### 方式四：生成全部外置 Flash 资源包

此节适用于 Full。在项目根目录执行以下命令，生成分区表、日历、UI、字体、默认 EPD 配置、空用户标注及空待办包：

```bat
build-external-resources.bat
```

可指定资源 revision、输出目录和从旧设备导出的 `EPD-MIG1` 迁移备份：

```bat
build-external-resources.bat 2 output\resources-r2 epd-migration.json
```

第 4 个参数可传入年度日历 JSON，用于更新放假调休表，或同时扩展农历、春节和节气计算年份。没有迁移文件时，第 3 个参数传空字符串：

```bat
build-external-resources.bat 3 output\resources-r3 "" calendar-2027.json
```

脚本只生成并校验 `.ers` 文件，不会写入设备。上传顺序和迁移说明见 [外置资源生成说明](docs/external-resources-p4-20260916.md)。

网页主控制台的“设备资源”区域也可直接执行资源生成与发送流程，复用当前蓝牙连接。进入该功能时，JS 从默认源数据和网页内的基础字模生成并自动载入 7 个 ERS 包；生成过程无需 Python、批处理、本地后端或预生成资源工程。
可修改日历、布局或字模，导入日历 JSON、EPD-MIG1 迁移备份，点击“重新生成并载入”，然后“发送资源到设备”。发送前会自动生成尚未应用的修改并校验；校验或生成失败时停止发送，保留当前工程。“下载全部资源 ZIP”可保存全部文件及日历、布局源数据。仍支持选择批处理生成的资源目录，并兼容不含待办的旧版 6 包目录。使用说明见[浏览器生成设备资源](docs/browser-resource-generation.md)。网页会校验资源并按分区表、日历、UI、字体、配置、标注、待办的顺序连续写入；内容与版本均相同的模块可跳过。
连接设备时会先读取并校验实际分区表。仅当设备报告分区表未安装或未提交时按空白 Flash 初始化；已有有效分区表时保留现有分区表、设备配置、日期标注及待办，只更新日历、UI 和字体资源。
格式错误、CRC 错误或不兼容的分区表不会被当成空白 Flash。单包更新、完整 Flash / 单分区 BIN 备份和 ERS 校验导出收在“高级操作”中。
更新状态区与保留区禁止上传。
当前业务固件直接支持查看、导出和更新分区资源；新版分区固件停用旧版 BIN 字库入口，字体改用 `fonts.ers`。
完整工程 v2 会保留导入的 TTF/OTF、字体设置及尚未生成的源文本，无需先生成成功即可导出备份；资源 ZIP 也包含完整工程。草稿恢复失败时暂停自动保存并保留原草稿，可重试恢复或导出后清除。小字和中字可分别预览最终点阵。

“检查字体并预览点阵”会集中列出缺字及尺寸超限字符。草稿按最新保存序号恢复，并显示待保存/保存中状态。发送前保留旧资源备份，失败后可下载恢复 ZIP，或连接同一设备重试未完成的模块；备份与重试计划仅保留在当前网页，关闭前请保存到本地。
BIN 为原始备份，不能直接作为 ERS 上传；列表的包头校验不代表载荷 CRC 已校验。

“编辑并生成设备资源”支持使用默认数据或导入完整资源工程，在浏览器内修改日历、节日/休班表、文字和 19 个固定 UI 组件。“字体与补字”支持系统字体、拖入 TTF/OTF、额外文字/TXT、仅补字或重绘所选槽位，以及最终二进制字模的点阵和容量预览；高级设置支持兼容的 u8g2 `.bin`。新增文字与已有标注、待办的缺字会一起检查，生成支持进度与取消。编辑内容及导入字体自动保存草稿，刷新后恢复。也可下载单个 ERS、完整 ZIP 或 JSON 工程。JSON 仅用于网页编辑，设备只读取二进制资源。默认年份为 2025–2027；扩展年份须提供相应计算表。替代 Python 生成流程的模块位于 `html/js/ui_tools/`，基础字模位于 `html/resources/fonts/`；只需托管 `html` 目录即可使用。

保存日期标注时，网页会检查设备实际字库，为缺字生成对应字模并写入外置 Flash，字体应用成功后继续保存标注。该能力提供通用的字模生成和设备安装接口；当前支持 Unicode BMP，标注标签仍最多 9 个 UTF-8 字节。使用与接口说明见[网页按需补充外置字库](docs/web-font-generation.md)。待办的字体和事项在同一资源会话内提交，最后一次性应用，避免中途刷新。新保存统一使用 TODO v4，兼容回读 v1/v2/v3；自定义字体、更大字号、加粗和斜体使用 `FPK1` 可选第四槽，不替换日历及时钟基础字体。时间及字形格式见[待办说明](docs/todo-calendar.md)。

Full 资源写入后可在蓝牙连接期间校验并应用，保留设备时间。资源维护、传图和屏幕初始化期间会暂缓自动刷新，操作结束后重新检查显示状态。设备断开后继续按已保存的模式、时间和清单运行，按保存的广播模式和时段决定是否可发现。

Full 启动或绘制时遇到暂时的外置 Flash 读取故障，会保留屏上画面并重试加载资源。屏幕显示 `NO DATA` 时，可在「设备资源」检查分区与布局并安装资源。图片模式重启后保留墨水屏原有画面，更新画面需要重新传图。

本轮实现和实测占用见[资源生命周期与内存优化记录](docs/project-optimization-20260928.md)。

## 典型刷机流程图

### 1. 本地编译并直刷设备

```mermaid
flowchart TD
    A[确认屏型和 Full 或 Lite 配置] --> B[构建对应的完整 HEX]
    B --> C[通过 SWD 烧录并重启]
    C --> D[打开网页并连接校时]
    D --> E{固件配置}
    E -->|Full| F[在设备资源中安装默认资源]
    E -->|Lite| G[使用内置日历或传图]
```

### 2. 生成 OTA 包与网页升级

```mermaid
flowchart TD
    A[编译应用固件] --> B[指定已部署和待发布的 DFU 版本]
    B --> C[发布工具生成并审计 OTA ZIP]
    C --> D[在固件升级页选择 ZIP]
    D --> E[选择应用设备并切换]
    E --> F[按临时名称在蓝牙列表授权]
    E --> G[兼容模式下确认 DfuTarg]
    F --> H[校验 DFU 服务并写入]
    G --> H
    H --> I[设备重启后读取应用版本]
```

## 模拟器编译

模拟器入口：`emulator.c`

Windows 下可以通过 `Makefile.win32` 直接编译：

1. 安装 [MSYS2](https://www.msys2.org)
2. 打开 `MSYS2 MINGW64`
3. 安装依赖

```bash
pacman -Syu
pacman -S make mingw-w64-x86_64-gcc
```

4. 在项目目录执行

```bash
make -f Makefile.win32
```

生成产物：

- `emulator.exe`

说明：

- 修改 `GUI/` 下代码后重新执行上述命令即可
- `GUI/` 目录尽量不要直接依赖 MCU 平台 API，否则模拟器无法编译
- 模拟器按 `800x480` 黑白红（BWR）面板预览，日历/时钟布局与真机同源
- 为脱离 MCU 与外置 Flash，模拟器使用内置字库和 `tests/stubs/` 下的 host 资源桩：
  默认 UI 布局、日历数据来自仓库内默认资源；真机替换外置资源后以真机显示为准
- 默认可查看日历模式与时钟+日历分屏模式
- 键盘交互包括：`空格` 切换模式、`R` 切换颜色模式、`W` 切换周起始日、方向键调整日期/月视图
- 它更适合验证 GUI 逻辑与显示效果，不等价于完整 MCU/BLE 行为模拟

## 网页端使用说明

发布网页时保留完整的 `html/` 目录，包括 `legacy/` 和 DFU 页依赖。Web Bluetooth 需要支持该功能的浏览器和安全上下文。可通过 HTTPS 部署，也可从仓库根目录启动本地服务。

```bash
python -m http.server 8000 --directory html
```

在浏览器访问 `http://localhost:8000/`。主控台进入 `dfu.html` 后按升级页提示重新授权蓝牙。低于新版兼容门槛的设备可在 `legacy/index.html` 中连接和操作。

## DFU 升级说明

在支持 Web Bluetooth 的 Chrome 等浏览器中，通过 HTTPS 或 `http://localhost` 打开新版主控台。点击「固件升级」，也可直接打开 `html/dfu.html`。

1. **选择包。** 使用对应屏型、屏幕颜色和 Full / Lite 配置的已签名 Nordic Secure DFU `*-ota.zip`。网页检查 ZIP 条目长度与 CRC、应用 DAT 和 BIN 的长度与 SHA-256 是否一致、56 KiB 应用区容量并显示包内 DFU 版本与适用型号。应用包须带有镜像内产品标识，旧包缺少标识时请用当前工程重编译并打包。签名、硬件版本、SoftDevice 与升级版本仍由设备 Bootloader 校验。
2. **选择墨水屏并切换。** 在浏览器的蓝牙列表中选择正常运行的墨水屏。网页在同一次确认中提示型号差异与电量。型号不同仍可继续，驱动或存储布局不同可能导致屏幕无法显示或数据不可用，建议先备份。只返回单字节 `0x20` 的旧固件不支持上报型号，网页会显示固件包适用型号，跳过手动型号确认。确认电量充足并同意进入升级模式后，网页设置本次专用的 `EPD-DFU-XXXXXXXX` 广播名并请求重启。
3. **选择升级设备。** 再点一次网页上的按钮，在浏览器列表中选择本次临时名称。设备确认临时名称后，会话只接受这个名称。旧设备若使用 `DfuTarg`，或设备已在升级模式，可按兼容或恢复入口操作。先让附近只留目标设备处于升级模式，再核对实物型号并确认。网页校验控制及数据特征后开始写入。
4. **确认重启。** 按临时名称完成升级后，点击「重连并读取版本」。网页会核对原设备返回的产品型号及应用协议版本是否与所选应用包一致。包内有固件修订号时还会核对修订号。使用 `DfuTarg` 恢复时，网页显示所选 Bootloader 的写入结果，请在主界面连接实际升级的设备查看版本。

默认 `bl_nrf52811_xxaa_s112_8k.hex` 正常进入 DFU 后的空闲超时约为 120 秒。仅切换模式而未升级时，超时复位后会启动有效的原应用。如果应用已失效，复位后会重新进入 DFU。其他 Bootloader 的超时设置可能不同。

**中断后请保持供电，使用同一 ZIP 重新操作。** 网页不保存跨页面升级进度，也不会自动重连写入。看到普通设备名时从第 2 步开始。看到 `DfuTarg` 或 `EPD-DFU-…` 时，展开第 3 步的恢复入口并重新选择。Bootloader 仍会核对写入偏移和 CRC。单分区写入可能已经覆盖原应用，无法保证回退。若重新扫描、复位后始终没有应用或 DFU 广播，请检查供电并通过 SWD 恢复匹配的完整 HEX。

发布新构建时递增 `EPD/app/epd_features.h` 中的 `EPD_FIRMWARE_REVISION`（网页显示为 r1、r2 等）。它与协议版本 `APP_VERSION` 和升级计数 `DFU_APPLICATION_VERSION` 独立，不能替代升级计数。

历史现场记录中有设备的 Bootloader 应用升级计数是 `0xAA`，应用为 `0x21`。出包时用现场升级计数确定 `DFU_APPLICATION_VERSION`，避免降级被拒绝。详见 [现场记录](docs/lite-p1-progress-20261111.md) 和 [流程设计记录](AiCoding/20260611_dfu_flow_analysis.md#2026-11-23-分步授权与设备识别)。

## 协议与低电量行为

BLE 协议详情见 [docs/ble-protocol.md](docs/ble-protocol.md)。

- `INIT (0x01)` 在主循环初始化驱动，完成确认后上报可用数据长度、设备时间和电压。新版固件在扩展 INIT 成功后才保存候选型号和引脚，网页随后用 `GET_CONFIG (0x93)` 核对已保存的型号和引脚。
- `SET_MODE (0x22)` 切换显示模式。Full 提供 `0–5`，Lite 提供图片 `0`、日历 `1` 和全屏待办 `5`。传图期间切换模式会返回忙。
- `SET_TIME (0x20)` 和 `SYNC_TIME_SILENT (0x23)` 用于校时。`SET_WEEK_START (0x21)` 改变周起始日后，含月历的布局会安排全刷。
- 网页先按链路可用长度和 RLE 能力为所有图层分块，每层最多 512 块。`WRITE_BLOCK (0x30)` 逐块校验 CRC16，`QUERY_STATUS (0x31)` 查询进度。重试时用 `RESET_TRANSFER (0x32)` 从本层第 0 块重传。
- 传图以 `REFRESH (0x03)` 成功完成为准，此时才保存图片模式。传输中断或超时后，原有日历、时钟或待办会恢复刷新。`SLEEP (0x04)` 让面板休眠。

### 低电量行为

- 图片刷新成功后检查一次电压，正常图片模式下每 60 秒再检查一次。
- 电压 ≤ 2800 mV 时保留原画面，暂停周期刷新，空闲时每 10 秒检查电压、每 30 秒闪一次 LED。恢复到 2800 mV 以上后退出低电量保持。
- 电压 < 2700 mV 时进入 `SYSOFF`。图片模式保留当前画面，其他模式在条件允许时先完成最后一帧。采样失败返回的 0 不触发关机。

## FAQ

### 1. 我只是想刷固件，不想自己编译，需要先刷 SoftDevice 吗？

如果你使用的是已经打包好的完整发布固件，通常不需要手动单独处理 SoftDevice。  
如果你是基于当前仓库自己编译应用固件，再按本文档流程刷机，建议先刷一次 `s112_nrf52_7.3.0` SoftDevice。

### 2. `EPD-nRF52.uvprojx` 和 `DFU-nRF52.uvprojx` 分别是干什么的？

- `Keil/EPD-nRF52.uvprojx`：应用固件工程（单 Target `nRF52811_xxAA`），负责屏幕驱动、BLE 服务、图片传输、界面模式等主功能
- `Keil/EPD-nRF52-lite.uvprojx`：7.5 寸 Lite 应用固件工程。
- `Keil/DFU-nRF52.uvprojx`：独立 Bootloader 工程文件。打包所需的预编译 HEX 位于 `tools/bootloader/`。

### 2.1 同为 7.5 寸 UC8179，怎么选 Full 和 Lite？

需要全屏或分屏时钟、时钟局刷、待办分屏或外置资源编辑时，选择 Full。主要使用传图、日历及全屏待办时，可选用自带基础资源的 Lite。两者使用相同屏型，签名 OTA 包仍需与设备上的固件配置对应。

### 3. `keil5_disp_size_bar.exe` 是必须的吗？

不是必须。它主要用于在 Keil 编译完成后辅助查看 Flash / RAM 占用，方便你判断资源余量。  
即使不关注体积分析，也不影响固件本身功能。

### 4. `emulator.exe` 能替代真机调试吗？

不能完全替代。它更适合验证 `GUI/` 里的界面绘制逻辑、字体布局和日历/时钟显示效果。  
BLE 连接、真实墨水屏刷新、电源与低电量行为，仍然需要在真机上验证。

### 5. 网页端为什么建议分成主页和独立 DFU 页？

因为日常控制连接和升级连接属于两条不同流程。  
独立升级页管理固件包、两次蓝牙授权和续传会话。主页跳转前交接原设备标识并释放 GATT 连接。

### 6. Web 页面为什么要用 `https://` 或 `localhost` 打开？

因为 Web Bluetooth 依赖安全上下文。  
如果不是 `https://` 或 `http://localhost`，浏览器通常不会允许页面访问蓝牙设备。

### 7. 传图不稳定时先看什么？

建议先检查这几项：

- 浏览器是否支持 Web Bluetooth
- 当前访问环境是否为安全上下文
- MTU、确认间隔设置是否过激
- 设备是否低电量
- 是否已经切换到了正确的屏幕驱动和画布尺寸

### 8. `build.bat` 报 `_build could not be removed` / `_build` 删不掉怎么办？

先看具体占用文件，不能仅凭删不掉目录就认定是 ACL 问题。例如本地网页服务持续打开的
`.log` / `.err` 文件也会阻止删除；不需要为此修改整个目录的权限。

`build.bat clean` 和 Makefile 的 `clean` 共用 `tools/clean_build_output.py`：只删除
`nrf52811_xxaa` 对象目录、对应镜像 / 版本化升级文件 / 构建参数戳，以及当前输出目录内的
`host_tests` 和临时大小报告。保留输出目录本身及日志、缓存、备份等其他文件；Full 和 Lite
输出分别清理，网页服务可以继续运行。该工具使用项目已有的 Python 环境。

如果真正的构建产物被占用，清理会短暂重试后报出具体路径并返回失败；关闭使用该产物的
工具后重试。不会将未清除的对象文件视为清理成功，也不会自动修改 ACL 或取得所有权。

## 文档导航

- 开发说明：[docs/develop.md](docs/develop.md)
- BLE 协议：[docs/ble-protocol.md](docs/ble-protocol.md)
- 4.2 寸 SSD1619 Lite：[构建、显示与容量](docs/lite-420-ssd1619.md)
- 定时待办：[待办工作区](docs/todo-calendar.md)
- 年度调休同步：[中国节假日同步](docs/china-holidays-web.md)
- Full 屏幕关断和待机：[低功耗优化记录](docs/power-idle-optimization-20261203.md)
- 内置 Flash / RAM 优化、构建配置与缺陷修复（2026-11-04）：[docs/flash-ram-optimization-20261104.md](docs/flash-ram-optimization-20261104.md)
- 参考上游 EPD-nRF5 的对比分析与优化（2026-11-04）：[docs/upstream-reference-optimization-20261104.md](docs/upstream-reference-optimization-20261104.md)
- EPD 分层架构、模块划分与屏幕扩展指南（2026-11-04）：[docs/epd-architecture-20261104.md](docs/epd-architecture-20261104.md)
- 网页按需补充外置字库：[docs/web-font-generation.md](docs/web-font-generation.md)
- Flash 与网页优化实现及验证：[docs/flash-web-optimization-20261001.md](docs/flash-web-optimization-20261001.md)
- 当前内置 8 KiB 保留区及配套固件：[docs/internal-flash-8k-20261008.md](docs/internal-flash-8k-20261008.md)
- 当前待办、字库和 Flash 修改复核：[docs/current-changes-review-8k-20261009.md](docs/current-changes-review-8k-20261009.md)
- SDK 目录恢复及项目定制迁移：[docs/sdk-cleanup-20261009.md](docs/sdk-cleanup-20261009.md)
- SoftDevice 安全刷写说明：[docs/flash_softdevice_safe_refactor_summary.md](docs/flash_softdevice_safe_refactor_summary.md)
- 应用工程：`Keil/EPD-nRF52.uvprojx`
- Bootloader 工程：`Keil/DFU-nRF52.uvprojx`
- 数据手册：`docs/datasheets/`
- OTP/LUT 参考：`docs/OTP/`

## 版本说明

- `V0.0.1`：同步上游 `tsl0922/EPD-nRF5`，作为当前项目演进基础

## 开源许可

本项目的原创代码采用 [GNU 通用公共许可证第 3 版](LICENSE)（`GPL-3.0-only`）。本项目基于 [tsl0922/EPD-nRF5](https://github.com/tsl0922/EPD-nRF5)，上游代码保留其版权和许可声明。

第三方代码、字体、资源和工具沿用各自的许可条款，包括 Nordic nRF5 SDK、SoftDevice、SEGGER 组件及编译工具链。部分文件（如 [main.c](main.c)）也包含第三方版权声明。分发包含这些组件的固件前，请核对相关条款及其与 GPL 的兼容性。
