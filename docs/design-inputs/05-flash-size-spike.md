# lite 固件设计输入 05：Flash / RAM 预算真实量化（构建 + 符号归因 spike）

> 任务：`task-5`，产出人：size-spike（并行队友 fw-trim-power / storage-budget / calendar-image）。
> 基线：`dev` 分支 `cd426a1`（2026-11-10），本机 `_build/nrf52811_xxaa.*` 真实 ARM 构建。
> 结论适用范围：nRF52811 + S112 100 KiB + 应用槽 `[0x19000,0x27000)=57,344 B` + Bootloader 20 KiB + 应用数据保留区 8 KiB（`NRF_DFU_APP_DATA_AREA_SIZE=8192`）。
> 本文所有数字都是**实测或基于实测符号表的逐项归因**；估算项显式标注区间与依据。实验均在独立 worktree `D:\Desk\hema\ha-lite-size-spike` 完成，主工作区源码未改动。

---

## 0. 结论速览

1. **基线可复现**：当前 HEAD 构建 BIN **55,932 B / 57,344 B（free 1,412）**，text 55,712 / data 220 / bss 9,232；与 `docs/epd-architecture-20261104.md` §5 记录的 55,932 B 一致。用 worktree 在 `1e94124^`（`ff643f1`，2026-11-05 17:43）重建得到文档记录的 **55,916 B**，当前 HEAD 的 +16 B 来自其后 `1e94124` 服务层修复，基线漂移已解释清楚。
2. **符号归因完成**：`nm` 符号合计 55,602 B（+330 B 匿名只读串/对齐 = BIN 55,932）。符号级（调用者归属）与指令级（DWARF 内联修正）两套口径都给出；LTO 内联使符号级把 **5,869 B** 的代码记在 `main` 名下（指令级 `main.c` 仅 1,122 B），预算口径应以指令级为准。
3. **可裁剪回收（任务口径：裁动态 UI 解释器）预期 ≈20.6 KiB（21,098 B；min 16.8 / max 22.4 KiB）**，分解：外置 Flash 驱动 1.4 KiB（SPI 驱动与面板共享、不随 Flash 删除）、外部字体路径 0.9 KiB、资源存储层 4.9 KiB、资源协议/维护 2.5 KiB、待办 3.4 KiB、时钟+局刷 4.0 KiB、动态 UI 3.1 KiB、模式/ACK/NO-DATA 等 0.3 KiB、保留函数内残差 0.6 KiB。
4. **lite 新增（任务口径）预期 ≈12.4 KiB（12,737 B；min 10.7 / max 14.0 KiB）**：内置字模 **9,534 B（实测，符号级精确）** + 字库路径代码 +173 B + CAL1 日历资料 **1,436～1,480 B** + 固定版式渲染 250～700 B + 内置 NVM 记录层 250～900 B + 标注点阵/时间/功耗状态机等 300～1,100 B（标注是否保留）。
5. **预算结论：56 KiB 够用，不需要回收 8 KiB 保留区。**三种情景（见 §5）：
   - 任务口径（裁动态 UI，保留标注）：预期 **47,571 B → free 9,773 B（17.0%）**；保守 52,978 B → free 4,366 B（7.6%，仍 ≥4 KiB）。
   - 任务口径 + 砍标注（功能面最小）：预期 **44,843 B → free 12,501 B（21.8%）**；保守 free 6,866 B（12.0%）。
   - Lead 设计稿 D5 口径（保留 UIR2 只读解释器 + 标注点阵）：预期 **50,313 B → free 7,031 B（12.3%，满足 10% 预留）**；保守 55,274 B → free 2,070 B（3.6%，连 ≥4 KiB 都不满足）。
   即：**预期情景全部满足 10% 预留；保守极限下只有“任务口径+砍标注”能同时保住 10%，Lead D5 必须再压字模/UI payload**。**预留 8 KiB 扩容只在“产品要求 D5 + 任何情况都 ≥10%”时才有必要，且代价明显（见 §5.3），当前不建议。**
6. **RAM 非常宽裕**：当前 static 9,452 + stack 2,048 / 15,656（余 4,156）。lite 预期 static 降至 **4.5～7.6 KiB（预期 5.2 KiB）**，含栈后余量 **5.7～8.8 KiB（预期 8.4 KiB）**；最大单项 `m_components` 2,048 B（UIR2 全部组件展开）在固定版式方案中可整块删除。
7. **真实实验（内置字模）**：在 worktree 用 `GUI_INCLUDE_INTERNAL_FONTS=1 GUI_USE_EXTERNAL_FONTS=0` 构建，**默认链接脚本直接溢出（region FLASH overflowed by 5,648 B）**；为测量改用实验用扩大 FLASH 区（`LENGTH=0x1C000`，仅 worktree `_build` 内）后测得 BIN **63,204 B（text 62,992 / data 212 / bss 9,016）**，即比基线 **+7,272 B**。符号级分解证明 3 个字模数组恰好 **+9,534 B**、外部字库路径 **−2,543 B**、内部字库新代码 +173 B、LTO 重排 +102 B。**内置字模单独上线会超 56 KiB 约 5.9 KiB，只有在 lite 裁剪之后才装得下。**
8. **给 Lead 的可贴表**见 §7；风险与不确定性见 §8（LTO 归因误差、Keil AC6 差异、字体/CAL1 范围、标注是否保留等）。

---

## 1. 方法、构建基线与哈希

### 1.1 构建配置（实测）

- 工具链：`tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin/arm-none-eabi-gcc`（GCC 9.3.1），`arm-none-eabi-size/nm/addr2line/objdump/readelf` 同目录。
- 编译选项（`Makefile.nRF52_linux:227`）：`OPT = -Os -g3 -flto -flto-partition=one`；`-mcpu=cortex-m4 -mthumb -mabi=aapcs -mfloat-abi=soft`；`-ffunction-sections -fdata-sections -fshort-enums`；`-Wall -Werror`；`-D__HEAP_SIZE=0 -D__STACK_SIZE=2048`；发布宏 `S112`、`NRF_LOG_ENABLED=0`、`GUI_USE_EXTERNAL_FONTS=1`、`GUI_INCLUDE_INTERNAL_FONTS=0`、`GFX_FIXED_BWR_PANEL=1`、`GUI_FIXED_PANEL_WIDTH=800`、`GUI_FIXED_PANEL_HEIGHT=480`。
- 链接脚本：`SDK/17.1.0_ddde560/gcc_nrf52.ld`：`FLASH (rx) ORIGIN=0x19000 LENGTH=0xE000`（57,344 B）；`RAM (rwx) ORIGIN=0x200022d8 LENGTH=0x3d28`（15,656 B，S112 保留 8,920 B 之后的全部 24 KiB 剩余 RAM）。
- 链接期保护：`--gc-sections`、`-Wl,-u` 强制保留 6 个 IRQ 处理函数（`RTC1/WDT/GPIOTE/SPIM0/TWIM0/SWI2`），`nrfx_spi.c/nrfx_spim.c/nrf_sdh.c/drv_rtc.c/nrfx_wdt.c` 保持 `-fno-lto`；链接后自动跑 `tools/check_flash_budget.py` 与 `tools/check_irq_handlers.py`。
- `_build/nrf52811_xxaa.build-options` 记录有效选项；`PASS_LINKER_INPUT_VIA_FILE=0`。

### 1.2 基线产物（当前 HEAD `cd426a1`）

产物目录 `D:\Desk\hema\he-ma_n-rf_-epd\_build\`：

| 文件 | 大小（B） | SHA-256 |
| --- | ---: | --- |
| `nrf52811_xxaa.out` | 1,891,800 | `F1435BA3CC92A79760FD6E1AF9BA1342D1E07D56018E57FCB5B3E3F339BF5BCE` |
| `nrf52811_xxaa.bin` | **55,932** | `5DB15CCD5380826C0BF02608A17906411F3C686B6198CDE2A648FD2B00B71D55` |
| `nrf52811_xxaa.hex` | 157,393 | `5211F509063A62153BBCC3C90F6C3A38AD7E9163424D1B85E4C2FB42D8D93605` |
| `nrf52811_xxaa.map` | 938,918 | —（Link map，含内存配置/丢弃节/公共符号分配） |

`arm-none-eabi-size`：

```text
   text    data     bss     dec     hex filename
  55712     220    9232   65164    fe8c nrf52811_xxaa.out
```

ELF 节级账目（`readelf -S`，与 BIN 逐字节核对）：

| 节 | 起址 | 大小 | 说明 |
| --- | --- | ---: | --- |
| `.text`（代码 + 全部 `.rodata*` 合并） | `0x19000` | **55,608** | 含中断向量表、u8g2 字模解码、字符串常量等 |
| `.sdh_soc/ble/state/stack_observer` 4 段 | `0x26938` | 96 | SDK 观察者表 |
| `.ARM.exidx` | `0x26998` | 8 | 展开表 |
| `.data`（Flash 镜像部分） | `0x269a0` | **220** | RAM 初值镜像 |
| **合计（BIN）** | `0x19000` | **55,932** | 距 57,344 → free **1,412** |
| `.bss` | `0x200023b8` | **9,232** | 静态 RAM（NOBITS，不占 Flash） |
| `.stack_dummy` | `0x200047c8` | **2,048** | 链接器保留栈（`__STACK_SIZE=2048`） |

RAM 账目：`static = data 220 + bss 9,232 = 9,452`；`static + stack = 11,500 / 15,656` → free **4,156**；`.heap = 0`。

### 1.3 与仓库文档一致性（已复现）

| 来源 | BIN | text / data / bss | 说明 |
| --- | ---: | --- | --- |
| `docs/epd-architecture-20261104.md` §5（Stage C 实测） | **55,932** | 55,712 / 220 / — | 与当前 HEAD 构建完全一致 |
| 同上（2026-11-05 ARMCC 告警清理后） | 55,916 | — / — / — 静态 RAM 9,444 | 文档记录值 → 见下行复现 |
| 本次 worktree 重建 `ff643f1`（=`1e94124^`，2026-11-05 17:43） | **55,916** | 55,696 / 220 / 9,224 | 与文档记录 55,916 完全一致；SHA-256 `CDBBB12271261FA5E633A6B10525F39A18BB5DF8DF3159C9E71914BBBB36B88A` |
| 当前 HEAD `cd426a1`（2026-11-10，含 `1e94124` 图片模式初始化/断连竞态修复） | **55,932** | 55,712 / 220 / 9,232 | = 55,916 +16 B（text +16、bss +8），来自 11-05 之后的服务层修复 |

> 判断：当前基线**与仓库文档一致**，+16 B 漂移可归因到 `1e94124`（`EPD/service/*` 与 `Makefile.nRF52_linux` 改动，非本轮任务引入）。`nm` 统计：641 个符号，其中 Flash 类（T/t/R/r/D/d/W/w）479 个、合计 **55,602 B**；BIN 与符号差 **330 B**（匿名 `.rodata.str` 字符串常量 + 节间对齐，无法逐符号归因）。

### 1.4 可复现命令（主工作区实测通过，2026-11-10 18:00）

```powershell
$env:PATH = "D:/Desk/hema/he-ma_n-rf_-epd/tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin;" + $env:PATH
cd D:\Desk\hema\he-ma_n-rf_-epd
D:\cygwin64\bin\make.exe -j1 -f Makefile.nRF52_linux nrf52811_xxaa `
  "PROJ_DIR=D:/Desk/hema/he-ma_n-rf_-epd" `
  "SDK_ROOT=D:/Desk/hema/he-ma_n-rf_-epd/SDK/17.1.0_ddde560" `
  "TOOLS_DIR=D:/Desk/hema/he-ma_n-rf_-epd/tools" `
  "GNU_INSTALL_ROOT=D:/Desk/hema/he-ma_n-rf_-epd/tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin/" `
  "MAKE=make.exe" "PASS_LINKER_INPUT_VIA_FILE=0"
```

本机全量构建约 **24～30 s**（-j1，冷启动约 24 s，选项变更触发全量重建约 23～26 s），因此“变体构建实验”成本很低（§6 正依赖这一点）。

---

## 2. 符号归因（nm + addr2line / DWARF）

### 2.1 方法

1. `arm-none-eabi-nm --size-sort --print-size --defined-only nrf52811_xxaa.out`：取符号地址/大小/类型，按类型过滤 Flash 类符号（`T/t/R/r/D/d/W/w`，含 `.data` 初值镜像）；RAM 类（`B/b`）单独统计。
2. `arm-none-eabi-nm -l --size-sort nrf52811_xxaa.out`：借助 DWARF 行表得到每个**函数**符号的 `源文件:行号`；`nm -l` 对纯数据符号不给行号，数据符号改用源码 grep 定义处归因（本文 77 个无行号符号已逐个归到文件/模块，合计 1,716 B，见 §2.3）。
3. **指令级内联修正**：对全部“有源码行号的代码符号”按 2 B 步长枚举地址，用 `arm-none-eabi-addr2line -e out -f` 取每条指令的 DWARF `file:line`（26,913 个采样点，分块调用 14 次），按**最内层函数/文件**汇总。这样 LTO 内联进调用者的代码会回到它的原始源文件，而不是记在调用者名下。
4. 用 `readelf -S` / `.map`（Memory Configuration + 输出节 + 公共符号分配）与 `size`/BIN 长度交叉核对，误差项单列（330 B）。
5. 工具版本：binutils 2.34（xpack 9.3.1 自带）。

> 口径说明：本文“Flash 占用”= text（含 `.rodata*`）+ `.data` 初值镜像。`nm` 的 `T/t` 里同时混有函数与放到 `.text` 内的 `const` 表（链接脚本把 `*(.rodata*)` 并入 `.text` 输出节），所以**不能**用“T 就是代码”来切分；需要靠指令级归因区分（数据符号无行号）。

### 2.2 归因总账

| 项 | 字节 | 说明 |
| --- | ---: | --- |
| `.text` 节 | 55,608 | 代码 + 只读常量 |
| SDK 观察者表 4 段 + `.ARM.exidx` | 96 + 8 | 链接脚本单独放置 |
| `.data`（Flash 镜像） | 220 | RAM 初值 |
| **BIN 合计** | **55,932** | |
| `nm` Flash 类符号合计 | 55,602 | 479 个符号 |
| 其中：有 DWARF 行号的代码符号 | 53,826 | 372 个，指令级归因覆盖 96.8% Flash |
| 其中：无行号（数据表/启动/库函数） | 1,776 | 77 个符号，按源码定义/类型归因 |
| 未归属（匿名字符串常量 + 节内对齐） | **330** | BIN − 符号合计；`-Os` 下 `.rodata.str` 无符号 |

### 2.3 模块归因表（符号级，`nm -l` 调用者归属）

单位：字节；合计 55,602 B（另有 330 B 未归属）。

| 模块 | Flash | 符号数 | 主要组成（证据） |
| --- | ---: | ---: | --- |
| `GUI/` | **20,040** | 101 | `ui_render.h` 6,602（`DrawResourceScene` 6,020 + `DrawClockFace` 560）、`Adafruit_GFX.c` 2,884、`ui_resources.c` 2,214、`u8g2_font.c` 1,858、`todo_items.c` 1,820、`GUI.c` 1,384、`Lunar.c` 1,218、`calendar_resources.c` 900、`calendar_annotations.c` 334、`clock_layout.h` 206、数据表 492（样式表/字模度量/NO DATA 字形等） |
| `EPD/service/` | **8,492** | 43 | `epd_service_cmd.c` 3,188（`epd_execute_command` 2,328 为总分发器）、`EPD_service.c` 2,744、`epd_service_display.c` 1,822、`epd_service_control.c` 376、`epd_service_transfer.c` 138、`resource_protocol.c` 148（其余内联进 main）、`resource_transfer.c`… |
| `SDK`（链接进应用的适配/驱动） | **8,104** | 191 | app_timer2 1,048、nrfx_spim 1,002、ble_advertising 702、drv_rtc 614、ble_dfu 536、ble_conn_params 520、nrf_sdh 360、system_nrf52 356、nrf_drv_clock 352、nrfx_wdt 244、nrf_ble_gatt 210、app_scheduler 166、pwr_mgmt 164、启动/观察者表/延迟表等 |
| `main.c` | **6,991** | 23 | `main` 5,942（其中 5,869 B 是 LTO 内联进来的 GUI/EPD 代码，见 §2.4）、`on_adv_evt` 176、`clock_update_locked` 154、`GPIOTE_IRQHandler` 136… |
| `EPD/storage/` | **4,291** | 31 | `resource_store.c` 2,168、`font_store.c` 1,496、`persistent_record.c` 478、`resource_crc_flash.c` 104、`resource_crc.c` 44 |
| `EPD/app/` | **2,172** | 10 | `epd_clock_refresh.c` 1,190、`calendar_annotations_store.c` 280、`epd_resources.c` 354、`calendar_annotations_tx.c` 348 |
| `EPD/driver/` | **1,638** | 21 | `UC8179.c` 1,574、`epd_models.c` 16、`epd_drv_uc8179_partial`/`epd_uc8179_750_Partial_bwr` 数据 64 |
| `EPD/hal/fm25q04b.c` | **1,414** | 16 | 外置 SPI Flash 驱动（`fm25q04b_init/read/write/erase/probe…`） |
| `EPD/hal/`（不含 fm25q04b） | **1,330** | 28 | `EPD_driver.c` 1,166、`epd_panel.h` 104、SPI/GPIO 初值 60 |
| libc/启动 | **830** | — | `__isr_vector` 512、`__libc_init_array` 72、`exit` 40、`memcpy/memcmp/strcpy/memset/strlen` 120、`impure_data` 96 |
| `EPD/board/` | **300** | 4 | `EPD_config.c` 300 |
| **合计** | **55,602** | 479 | + 未归属 330 = BIN 55,932 |

### 2.4 指令级内联修正表（预算口径）

只看**代码**（53,826 B，占 Flash 符号 96.8%）。与符号级的差异全部来自 LTO 内联/克隆：

| 模块 | 符号级（调用者归属） | 指令级（DWARF 内联修正） | 差异 | 偏差方向 |
| --- | ---: | ---: | ---: | --- |
| `GUI/` | 20,040 | **21,076** | +1,036 | 符号级偏低：`DrawResourceScene` 克隆体内联的 `DrawMonthGrid`/`DrawWeekHeader`/`DrawClockFace` 等被 `nm -l` 整段记在 `ui_render.h` 一个符号里 |
| `EPD/service/` | 8,492 | **9,564** | +1,072 | 符号级偏低：`resource_protocol_execute`(908)、`epd_resource_event`(220) 等被内联进 `main`，符号表里没有独立符号 |
| `SDK` | 8,104 | **10,258** | +2,154 | 符号级偏低：SDK 小函数（`app_util_critical_region_enter/exit` 各 ~420、`nrf_gpio` 内联 ~556）被内联进应用代码；libc/启动 830 不计入本行 |
| `EPD/storage/` | 4,291 | **4,768** | +477 | 同上（`write_data` 等被内联进 service 调用点） |
| `EPD/app/` | 2,172 | **2,340** | +168 | |
| `EPD/driver/` | 1,638 | **1,298** | −340 | 符号级偏高：`UC8179.c` 内联了部分 EPD_driver 原语，指令级归回 `EPD_driver.c` |
| `main.c` | 6,991 | **1,122** | **−5,869** | 符号级严重偏高：`main()` 符号 5,942 B 中约 5,869 B 实际是 `main.c` 之外的内联代码（`resource_protocol_execute` 908、`epd_service_init` 300、`epd_advertising_init` 314、`calendar_annotations_store_process` 258、`epd_config_process` 292、`nrf_sdh_ble` 148 等） |
| `EPD/hal/fm25q04b.c` | 1,414 | 1,390 | −24 | |
| `EPD/hal/`（其余） | 1,330 | 1,118 | −212 | 部分 HAL 原语被内联进 driver/service |
| `EPD/board/` | 300 | 856 | +556 | `epd_config_process/read/write` 被内联进 main/EPD_service，指令级归回本文件 |

> **偏差方向结论（对裁剪预算的含义）**
> 1. 符号级会把“被内联到别处的模块”算小、把“调用者”算大 → 直接拿 `nm --size-sort` 做裁剪预算会**高估 main/EPD_service 的回收量、低估 GUI/资源栈的回收量**。本文 §3 一律采用**指令级字节**做裁剪估算。
> 2. 指令级仍偏保守：编译器生成的“调用连接/分支胶水”（约几十 B/调用点）保留在调用者符号里，删除被调用功能时这部分不会 100% 消失 → 回收量有 **负偏差（实际略小于估算值）**；反过来，删掉大块代码后 LTO 重新分配/重新内联也可能带来 **±300～600 B** 的二次变化（过往实测可见 ±200 B 级波动，见 `docs/epd-architecture-20261104.md` §5）。
> 3. 上表覆盖了 53,826 B（96.8% Flash）；剩余 1,776 B 数据/库代码 + 330 B 未归属不参与功能裁剪（启动/向量/libc 必须保留，数据表随模块归位）。

---

## 3. lite 可裁剪回收量（逐项 min / expected / max + 符号证据）

> 口径：**指令级字节**（§2.4）；min 为“LTO 保守/部分共享无法回收”的下界，expected 为逐符号合计，max 为“该模块整文件上限 + 内联副本”的上界。基准 = 当前 HEAD 全功能固件。
> 任务书要求按“只保留日历+传图；无时钟模式、无局刷（仅全刷）；数据全内置、禁用外置 Flash；裁剪外置 Flash 驱动/资源存储与协议栈、待办、动态 UI 布局解释器、资源维护/擦除”执行。下文 **B 口径**=任务口径（固定版式，裁掉动态 UI 解释器）；**A 口径**=Lead 设计稿 D5（保留只读 UIR2 解释器）——两套口径差别只在 §3.6，其余项相同。

### 3.1 外置 Flash 驱动 + SPI（`EPD/hal/fm25q04b.c`）

- 回收：**min 1,300 / expected 1,390 / max 1,414 B**。
- 证据（指令级）：`fm25q04b_init` 136、`fm25q04b_clear_block_protection` 130、`fm25q04b_read` 118、`fm25q04b_probe` 114、`fm25q04b_wait_ready` 104、`fm25q04b_page_program` 78、`fm25q04b_erase_sector` 74、`fm25q04b_read_region` 68、`fm25q04b_write` 62、`write_enable/read_status/write_status/release_powerdown/read_jedec_id…`；RAM：`m_fm25q04b_spi` 8 B + `m_cb` 中 SPIM1 实例 ~36 B。
- **SPI 注意**：面板与 Flash **共用 `nrfx_spim` 驱动**（面板经 `nrf_drv_spi` 落到 SPIM0，Flash 直接用 `nrfx_spim` SPIM1；`nrfx_spim.c` 指令级 550 B 不能随 Flash 删除）。因此本条只含 Flash 驱动本身，不含 SPI 驱动（早期评估常把“驱动+SPI”估成 2.5~3 KiB 会高估）。若 lite 顺手把面板从 legacy `nrf_drv_spi` 收窄为直接 `nrfx_spim`，还能再省 `nrf_drv_spi.c` 约 130 B + 头文件胶水 48 B，但属可选。
- 板级：`EPD/hal/EPD_driver.c` 中 `EPD_GPIO_*`/SPI 为面板服务，保留。

### 3.2 外部字体加载路径（外置资源字体包的设备侧解码入口）

- 回收：**min 750 / expected 902 / max 1,000 B**（§6 实验已实测该路径删除量）。
- 证据（指令级）：`u8g2_draw_placeholder` 298、`u8g2_SetExternalFont` 144、`u8g2_select_glyph_source` 140、`u8g2_apply_placeholder_metrics` 128、`u8g2_SetMissingFont` 84、`u8g2_font_cache_reset` 56、`u8g2_SetPlaceholder` 36、`GFX_setExternalFont` 4、`GFX_setMissingFont` 12。**注意**：`u8g2_font_get_glyph_data`(328)、`u8g2_font_find_glyph`(240)、`u8g2_font_decode_glyph`(190) 等内建字模解码保留。
- §6 实测（`GUI_INCLUDE_INTERNAL_FONTS=1 GUI_USE_EXTERNAL_FONTS=0`）中该路径连同 `font_store`/度量表共 −2,543 B，其中归本条的约 902 B，其余在 §3.3。

### 3.3 资源存储层（`EPD/storage/*`、`EPD/app/epd_resources.c`）

- 回收：**min 4,300 / expected 4,928 / max 5,150 B**。
- 证据（指令级）：`resource_store.c` 2,442（`resource_store_commit` 324、`resource_store_begin` 270、`write_data` 266、`table_validate` 184、`header_read` 152、`package_info` 132、`resource_store_mount` 132、`resource_store_read` 122、`compare_received` 108、`resource_store_erase` 100、`resource_store_find` 94、`program_data` 74…）；`font_store.c` 1,660（`font_header_matches_slot` 406、`resource_font_pack_load` 362、`validate_font_records` 170、`validate_glyph_records` 126、`font_reader_byte` 102、`font_store_invalidate` 82…）；`persistent_record.c` 518；`resource_crc_flash.c` 104 + `resource_crc.c` 44；`epd_resources.c` 160。
- **必须替代**：配置/标注/假日表的持久化。current `persistent_record.c` 是**外置 Flash** 记录层（`EPD_config.c`、`calendar_annotations_store.c` 依赖它），lite 改为内置 NVM 记录层（§4.4 新增 400～900 B），不是净删。另 `calendar_resources.c`（保留，指令级 1,120 B）内部读路径改为直接读内置 rodata 后预计净减 ~150 B（区间 −300～0）。
- **字体度量表**：`GUI_GetFontMetrics`/`GUI_TodoFontMatches`/`font_geometry` 表（约 87 B 数据 + 50 B 代码）只服务外置字体，随本条删除。

### 3.4 待办 todo（含模式 4/5 的数据、绘制、调度）

- 回收：**min 3,000 / expected 3,424 / max 3,600 B**。
- 证据（指令级）：`todo_items.c` 1,948（`todo_items_init` 640、`todo_items_select` 228、`text_valid` 186、`todo_items_daily_count` 160、`todo_items_read` 144、`todo_items_reset` 74、`item_before` 72、`record_valid` 70、`todo_items_phase` 68、`todo_items_successful_refresh` 58…）；`DrawTodo`（`ui_render.h`）760；`DrawTodoText` 320；`todo_text_extent` 228 + `todo_text_width` 28；`todo_font_metrics_for_size` 70；`GUI_TodoFontMatches` 36；`epd_todo_font_valid` 34；`m_todo_ellipsis`/`m_items` 等 RAM 640（另计）。
- 相关但归入 §3.5/§3.7：`gui_set_font` 在 `!GUI_USE_EXTERNAL_FONTS` 下对 `GUI_FONT_TODO` 的分支（约十几 B，可一并删）；`epd_perform_full_refresh` 内 `todo_items_successful_refresh` 调用 58（已计入本条）；`cmd_set_mode` 的待办校验分支（归 §3.7）。

### 3.5 时钟模式 + 局部刷新（OLD/NEW、partial、diff、夜间静默、7 段）

- 回收：**min 3,400 / expected 4,024 / max 4,400 B**（含 7 段绘制 560）。
- 证据（指令级）：`epd_clock_refresh.c` 856（`epd_clock_refresh_one` 392、`try` 162、`invalidate` 94、`diff_cb` 74、`capture_cb` 72、`mark_valid` 32、`is_valid` 30）；`clock_layout.h` 494；`epd_clock_window.h` 50；`clock_geometry` 518 + `ui_resources_clock_geom` 236 + `ui_resource_clock_layout` 108；`DrawClockFace` 428 + `Draw7Segment` 132（7 段绘制单独见下）；`DrawGUI_ClockOnly` 236；`gui_clock_geom` 78；`GetTimeRefreshAreaFromLocal` 88；`epd_refresh_policy.h` 的 `epd_is_clock_mode` 32 + `must_yield` 50；`epd_switch_from_clock_mode` 48；`clock_timer_timeout_handler` 24；UC8179 局刷路径 `Init_Partial` 98 + `Refresh_Partial` 98 + `Partial_Diff_Push` 112 + `SetPartialRamArea` 58 + `PartialAreaValid` 54 + `Load_Partial_LUT` 86 = 506；`epd_panel_can_partial` 56；`epd_drv_uc8179_partial`/`epd_uc8179_750_Partial_bwr` 数据 64；另 `epd_gui_update`/`epd_perform_full_refresh`/`ble_epd_on_timer` 内仍保留函数名下的局刷/时钟分支约 300～600 B（归入 §3.9 残差）。
- **7 段时钟绘制**（任务单列）：`Draw7Segment` 132 + `DrawClockFace` 428 = **560 B**（已含在上行 expected 内，单列仅供参考）。
- 时钟不再需要 `s_clock_old_window[512]` RAM、`epd_clock_refresh.c` 的状态量；`clock_update_locked`（main.c，138 B 指令级）是**报时校准**（RTC ppm 补偿，日历跨日也需要），**保留**，不计入裁剪。
- 夜间静默/周期全刷间隔策略：`epd_refresh_schedule` 160 + `epd_refresh_kind` 58 + `full_interval` 18 中约 150 B 随“仅全刷+每日 00:05”策略被改写或删除（保守计入 §3.9 残差，避免重复计）。

### 3.6 动态 UI 布局解释器（`ui_resources.c` / `ui_render.h` / `ui_schema.h`）

两套口径，差别只在“保留多少解释器”：

**B 口径（任务书：裁掉动态 UI 布局解释器 → 固定 C 渲染器）**

- 回收毛额：**min 2,600 / expected 3,096 / max 3,400 B**。
- 证据（指令级）：`ui_resources.c` 1,502（`ui_resources_init` 766、`valid_text` 286、`ui_resource_text` 126、`ui_resource_component` 64、`ui_resource_params` 26、`ui_resource_at` 26、`ui_resources_count` 20、`ui_resources_retry_init` 36、`ui_resources_revision` 34、`ui_resources_invalidate` 20、`ui_resources_todo_capacity` 98）；`DrawResourceScene` 486；`DrawResourceText` 386；`ui_binding` 402；`ui_battery_percent` 114（电压 token 若保留则改由固定渲染直算，可留）；`ui_color` 22；`clock_text_append` 84；`LUNAR_GetStem/Branch/Zodiac + 名称函数` 82（干支/生肖行若保留则保留，见 A 口径）；`ui_style_*` 数据表 233；RAM 大头 `m_components[64]` **2,048 B**（单列）。
- **新替代成本**：固定版式渲染器 + 版式常量 250～700 B（§4.3），并保留 `DrawMonthGrid`(1,220)、`DrawWeekHeader`(240)、`GetFestival`(266)、`Adafruit_GFX`、`u8g2`、`Lunar` 等渲染核心。**净回收 = 3,096 − 400 ≈ 2,700 B**（另加 RAM 2,048 B）。

**A 口径（Lead 设计 D5：保留只读 UIR2 解释器，只裁更新/回读/维护/时钟几何）**

- 回收：**expected 1,354 B**（`valid_text` 286 — 生成期校验后运行期可省；`retry/revision/invalidate/todo_capacity` 98；时钟几何三函数 862；`ui_resource_clock_layout` 108；`ui_battery_percent`/干支名称保留）。UIR2 payload 改为编译进 rodata（§4.3 新增 1,200～1,700 B）。
- 优点：`DrawResourceScene`/`ui_binding`/`ui_resources_init` 与金图测试整体复用，风险低；代价是 RAM `m_components` 仍占 2,048 B（可用 `UI_MAX_COMPONENTS 64→21` 换 RAM，文档实测 **−1,376 B RAM / +64 B Flash**，见 `docs/flash-ram-optimization-20261104.md:179`）。

### 3.7 模式调度 / 相关 ACK / 离线与 NO DATA 等杂项

- 回收：**min 150 / expected 324 / max 450 B**（与 §3.4/§3.5 不重复的部分）。
- 证据：`DrawMissingResources` 138（资源永远内置后 “NO DATA” 兜底可删或简化）；`epd_is_todo_mode` 10、`cmd_set_mode` 的待办/时钟分支约 80～120（176 B 总函数中保留“切日历/图片+校时”主干）；模式相关 ACK 复用 `epd_command_ack`(62) 与 `epd_control_notifications_process`(226) —— **保留**（图片/模式 ACK 必需）；`epd_update_display_mode`(40) 保留；离线状态机 `epd_offline.h` 的函数（38/28/16）在 lite 简化后可删约 80（归 max）。
- 任务书中的“模式 4/5 与相关 ACK”：模式 4/5 的主体已在 §3.4 待办中；其 ACK 与 `cmd_set_mode` 分支在此条覆盖，**不再单独重复计入**。

### 3.8 资源维护 / 擦除 / 记录 ACK / 配置回读

- 回收：与 §3.3/§3.7 有部分重叠；**纯维护链路** expected ≈ **0.9 KiB / 2.45 KiB** 的“资源协议栈+维护”见下：
- 资源协议栈：`resource_protocol.c` 1,140（`resource_protocol_execute` 908、`reset` 52、`enter` 48、`activate` 48…）+ `resource_transfer.c` 446（`process` 362、`receive` 60…）= **1,586 B**（§3.10 汇总里单列）。
- 维护/擦除/回读/记录 ACK：`epd_resource_event` 220、`epd_resource_idle` 92、`resource_blocks_display_command` 24、`resource_notification_send` 64、`epd_record_ack_process` 110、`epd_config_readback_process` 188、`cmd_set_config` 64、`cmd_cfg_erase` 10、`epd_config_clear` 28、`epd_make_*` 52、`epd_send_*` 34 = **864 B**。
- 合计资源协议+维护 expected = **2,450 B**（min 1,450 / max 2,750）。注意 `epd_send_time/mtu` 属状态通知，若网页仍需要则保留（本文 max 已扣）。
- **必须替代**：`0x26` 资源安装/回读/擦除协议整体删除；图片传图走 `0x30 WRITE_BLOCK` 直写面板（保留 `epd_service_transfer.c` 的 `cmd_write_block` 342、CRC16 54、块 ACK 76/46 等，共约 738 B，**不在裁剪内**）。

### 3.9 归因残差（保留函数名下的可裁分支）

- **min 300 / expected 560 / max 800 B**。
- 说明：`epd_gui_update`（470 B 本体）里的局刷决策/时钟 yield 分支、`epd_perform_full_refresh`（212）里的时钟 yield/待办刷新调用、`ble_epd_on_timer`（324）里的时钟/待办模式分支、`epd_refresh_schedule/kind` 的局刷判定等，指令级仍记在保留函数名下。按逐行阅读估计 560 B 可回收（不逐符号列出，故给区间）。

### 3.10 汇总：lite 可裁剪回收量（B 口径 / 任务口径）

| 条目 | min | **expected** | max | 主要证据 |
| --- | ---: | ---: | ---: | --- |
| 外置 Flash 驱动 `fm25q04b` | 1,300 | **1,390** | 1,414 | §3.1 符号列表 |
| 外部字体加载路径 | 750 | **902** | 1,000 | §3.2（§6 实测交叉） |
| 资源存储层 `EPD/storage/*`+`epd_resources` | 4,300 | **4,928** | 5,150 | §3.3 |
| 资源协议栈 + 维护/擦除/回读/记录 ACK | 1,450 | **2,450** | 2,750 | §3.8 |
| 待办 todo（数据+绘制+调度，含模式 4/5 主体） | 3,000 | **3,424** | 3,600 | §3.4 |
| 时钟模式+局刷（含 7 段 560） | 3,400 | **4,024** | 4,400 | §3.5 |
| 动态 UI 布局解释器（B 口径，毛额） | 2,600 | **3,096** | 3,400 | §3.6 |
| 模式调度/ACK/NO DATA/离线杂项 | 150 | **324** | 450 | §3.7 |
| 保留函数内残差 | 300 | **560** | 800 | §3.9 |
| **合计（B 口径）** | **17,250** | **21,098** | **22,964** | |
| 附加可选：标注功能全链路（若不保留） | 1,900 | **2,328** | 2,500 | `calendar_annotations.c` 1,088 + `store` 668 + `tx` 348 + cmd 192 等 |
| 参考：A 口径合计（§3.6 只裁 1,354） | 15,954 | **19,356** | 21,114 | |

> 偏差方向重申：上述是按指令级源文件归属的**毛回收量**；LTO 二次优化 ±300～600 B、编译胶水残留 → 实际净节省略低于毛额（预计 −3%～−8%）。

---

## 4. lite 新增开销估算

### 4.1 内置基础字模（**已实测**）

- 数据：`html/resources/fonts/` 3 个文件 `u8g2_font_wqy9_t_lunar.bin` 4,315 + `u8g2_font_wqy12_t_lunar.bin` 4,830 + `u8g2_font_helvB18_tn.bin` 389 = **9,534 B**（SHA-256 见 §6.1）。`GUI/fonts.c` 中已有同名 C 数组（`GUI/fonts.c:15/161/323`，`const uint8_t name[4315/4830/389]`），内联编译时**符号大小与文件字节完全一致**——§6 实验证实 3 个符号恰为 4,830 + 4,315 + 389 = 9,534 B。
- 对齐/数组开销：`uint8_t` 数组对齐 1；LTO 段落可能按 4/8 B 对齐 → **最多 +6 B**；实测 BIN 增量中无额外数据开销（9,760→…见 §6.2 分解）。若走生成器方案（`lite/gen/lite_resources.h`，见 Lead 稿 §5.2）另加 **FPK1 目录/描述表 56 B + `{ptr,len,crc32,version}` 多 18～20 B**，合计 **+56～76 B**（若复用 `font_store` 的 FPK1 校验路径）。
- **结论区间：9,534 B（纯数组）/ 9,540（对齐）/ ≤9,610（含 FPK1 容器与描述表）**。上限取 9,610。
- 代码侧：内部字模路径不需要外置源回调，`u8g2_SetFont` 直连数组；§6 实测内部字库新代码 +173 B（含 `u8g2_SetFont` 48、LTO 重排等），取 **+100～+250 B**。

### 4.2 日历/农历/节假日内置数据（CAL1）

- 现有默认资源实测：`output/external-resources-r1-20261104-100817/calendar.ers` **1,480 B**（`calendar.ers` 容器 = 32 B ERS 头 + 12 B 目录 + **CAL1 payload 1,436 B**，`output/external-resources-r1/calendar.json` 记 `payload_bytes: 1436`）。CAL1 payload 结构：16 B 头 + 16×16 B 节表 + 各节数据，覆盖 2025–2027（农历年表 4 B/年、春节表 4 B/年、节气位图 3 B/年，扩展约 **11 B/年**）。
- 内置方式与大小：
  - 方案 1（简单）：整份 `calendar.ers`/CAL1 payload 作为 const blob 内嵌 → **1,436 B**（`calendar_resources.c` 按偏移读，保留 `m_sections[16]` 128 B RAM 或改为编译期常量表 → 若改常量表则 RAM −128 B）。
  - 方案 2（完整 .ers）：**1,480 B**，保留 `ERS1` 头/目录解析代码（~50 B）。
  - 方案 3（2025–2030 扩 6 年）：1,436 + 3 年 ×11 ≈ **1,469 B**；再全量名称表不变。
  - Lunar.c 代码（农历换算/节气，指令级 1,436 B）**已在基线内**，保留，不算新增。
- `calendar_resources.c` 改造：读取路径由 `resource_store_read` 改为 `memcpy`/直接指针，`calendar_resources_init`(422) 的包校验/节表读取大部分可省，预计 **净 −150 B（区间 −300～0）**；新增小读取函数 +50～100 B 已计入。
- **结论区间：1,200 B（仅 CAL1 必要节 + 精简）～1,536 B（完整 .ers + 对齐）；推荐 1,436～1,480 B。**

### 4.3 UIR2 日历专用布局数据 与 固定版式渲染（二选一）

- **A 口径（保留 UIR2 解释器）**：`resources/ui-layout.json` 全 5 模式默认 payload 2,541 B（46 组件）；过滤 `modes & 1`（日历 9 组件：年月标题/星期栏/月历网格/干支生肖/农历月日+周/电压/SSID/分隔线/同步提示）并删待办/时钟组件后约 **1,200～1,700 B**（日历专用生成脚本产物）。取 **expected 1,400 B**。
- **B 口径（固定 C 渲染器）**：UIR2 payload 0 B；新增 `DrawFixedScene` 类函数 + 版式常量（9 组件矩形/字体/颜色/样式）：
  - 复用：`DrawMonthGrid` 1,220、`DrawWeekHeader` 240、`GetFestival` 266、`GetWeekOfYear` 218、`calendar_grid.h` 192、`Adafruit_GFX`、`u8g2`、`Lunar`。
  - 新写：固定版式编排函数 150～300 + 组件常量表（rodata）100～200 + 适配 `DrawMonthGrid/DrawWeekHeader` 入参（去 `ui_component_t*`/`s[]` 样式数组，改常量）净 −100～+100。合计 **250～700 B，expected 400 B**。
- 注意 A 口径保留 `m_components[64]` 2,048 B RAM（或按 Lead 后备方案降到 21 槽 ≈ 768 B、−1,376 B RAM/+64 B Flash）。

### 4.4 内置存储（NVM 记录层，8 KiB 应用数据区）

- 需求：配置、日期标注（记录+点阵）、年度假日/调休表、时间锚点，掉电保存且 DFU 不擦除（Bootloader `NRF_DFU_APP_DATA_AREA_SIZE=8192` 已保证）。
- 当前 FDS/fstorage 全部关闭（`FDS_ENABLED=0`、`NRF_FSTORAGE_ENABLED=0`），**不能**直接沿用；若打开 SDK FDS/fstorage，历史实测约 **+3.5 KiB Flash / +466 B RAM**（`docs/module-memory-20260915.md:39`），不划算。
- 推荐直接 NVMC 页写/擦 + CRC 自写记录层：`nvm_erase_page`/`nvm_write`（按字写）+ A/B 双 4 KiB 快照头 + CRC32 回读校验 + 掉电回退选择 → 估算 **250～900 B（expected 600 B）**；RAM 新增 ~100～200 B（挂载状态/页缓冲用栈）。
- 可选：保留一个最小 CRC32 实现（复用 `resource_crc.c` 思路，~44 B）。
- **结论区间：Flash +250～900 B（expected 600），RAM +100～200 B。**

### 4.5 日期标注 / 点阵与子集字模读取代码（可选）

- A 方案（保留标注，推荐 C 点阵方案，见 Lead 稿 §6.3）：
  - 标注记录解析/校验（复用 `GUI/calendar_annotations.c` 现有 1,088 B 中约 700～900 B 可复用）+ 改存储适配（原 `calendar_annotations_store.c` 668 B 外置 Flash → 内置 NVM，重写约 250～450 B）+ 点阵 blit 与网格内绘制（在 `DrawMonthGrid` 内新增 ~150～300 B）+ 上传协议复用 `0x24` 分块（现有 120+150+36 B 可复用）= 净新增 **200～600 B（expected 400）**。
  - RAM：删除 `m_live_words` 1,040 B、改为 ≤1,800 B 点阵 blob 的 RAM 缓存（约 300～600 B）→ **RAM −400～−700 B**。
- B 方案（不保留标注）：**+0 B**，同时可回收 §3.10 的 2,328 B 与 RAM 1,040 B。
- 子集字模：若沿用 Lead 推荐“网页预渲染点阵”，设备**不需要**字模子集/补字代码 → +0；若坚持“任意文字用内置字库子集”，需保留 `font_store` 子集加载路径（约 1.0～1.5 KiB 代码 + 1.8 KiB NVM 数据），**不推荐**。
- **结论区间：0 B（不保留标注）～+600 B 代码（保留点阵标注）；不含子集字库方案。**

### 4.6 精简协议代码

- 保留：传图 `WRITE_BLOCK`/CRC16/块 ACK/RESTART、`QUERY_STATUS`/`RESET_TRANSFER`、`SET_TIME/SYNC_TIME_SILENT`、`SET_MODE`、`SET_CONFIG/SET_PINS` 精简、`SLEEP/SYS_SLEEP`、IMAGE 刷新/清屏、0xA0/0xA1 通知重发（指令级约 2.2～2.5 KiB，已在基线内且**不裁**）。
- 删除：`0x26` 资源安装/回读/擦除/维护会话、记录提交 ACK（待办/标注走新 NVM 快照 ACK）、字体同步、`CFG_ERASE` 等（§3.8 已计回收）。
- 新增/改写：标注点阵上传（复用 `0x24` 分块 = 约 200～400 B，若保留标注）、NVM 快照提交/回执（约 100～200 B）。
- **净变化：0 ± 200 B**（不单列预算行；A 口径下 `0x26` 删除已计入 §3.8）。

### 4.7 新增汇总表

| 新增项 | min | **expected** | max | 备注 |
| --- | ---: | ---: | ---: | --- |
| 内置基础字模数据 | 9,534 | **9,534** | 9,610 | §6 实测；含 FPK1 容器上限 9,610 |
| 内部字库路径代码 | 100 | **173** | 250 | §6 实测 +173 |
| CAL1 日历/农历/节假日数据 | 1,200 | **1,480** | 1,536 | 1,436 payload / 1,480 .ers；2025–2030 扩展 +33 |
| CAL1 代码改造（替换 resource_store 读取） | −300 | **−150** | 0 | 与 §3.3 存储层删除不重复 |
| UIR2 日历专用 payload（A 口径） | 1,200 | **1,400** | 1,700 | 方案 B（固定渲染）为 0 |
| 固定版式渲染新代码（B 口径） | 250 | **400** | 700 | 方案 A 为 0 |
| 内置 NVM 记录层（A/B 快照+CRC） | 250 | **600** | 900 | Flash；RAM +100～200 |
| 标注点阵/存储适配（若保留标注） | 200 | **400** | 600 | 不保留则 0；RAM −400～−700 |
| 时间慢拍/功耗状态机等新代码 | 150 | **300** | 500 | RTC2 慢拍/广播 profile/状态机 |
| 精简协议净变化 | −200 | **0** | 200 | 传图链路保留 |
| **A 口径（保留 UIR2+标注）合计** | **12,134** | **13,737** | **15,296** | 不含 B 口径固定渲染行 |
| **B 口径（固定渲染+保留标注）合计** | **11,184** | **12,737** | **14,296** | 不含 UIR2 行 |
| **B 口径 + 不保留标注** | **10,984** | **12,337** | **13,696** | 再减标注行 |

> 表内“合计”按取整后各项相加，供预算表使用；A 口径下 §3.6 只回收 1,354 B，B 口径下回收 3,096 B。

---

## 5. 预算情景表（Flash + RAM）

### 5.1 Flash 情景（vs 57,344 B 应用槽）

三个方案：
- **S1 = Lead 设计稿 D5 口径**（保留 UIR2 只读解释器 + 标注点阵；回收 19,356 B / 新增 13,737 B，中值）。
- **S2 = 任务书口径 + 保留标注**（固定 C 渲染器；回收 21,098 B / 新增 12,737 B）。
- **S3 = 任务书口径 + 不保留标注**（最小功能面；回收 21,098+2,328=23,426 B / 新增 12,737−400=12,337 B）。

| 情景 | 回收 | 新增 | lite BIN | 余量 vs 57,344 | 余量% | 10% 预留(5,734) | ≥4 KiB 工程余量 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **S1 保守**（回收 min / 新增 max） | 15,954 | 15,296 | **55,274** | **2,070** | 3.6% | ✗ | ✗ |
| **S1 预期** | 19,356 | 13,737 | **50,313** | **7,031** | 12.3% | ✓ | ✓ |
| **S1 乐观**（回收 max / 新增 min） | 21,114 | 12,134 | **46,952** | **10,392** | 18.1% | ✓ | ✓ |
| **S2 保守** | 17,250 | 14,296 | **52,978** | **4,366** | 7.6% | ✗ | ✓ |
| **S2 预期** | 21,098 | 12,737 | **47,571** | **9,773** | 17.0% | ✓ | ✓ |
| **S2 乐观** | 22,964 | 11,184 | **44,152** | **13,192** | 23.0% | ✓ | ✓ |
| **S3 保守** | 19,150 | 13,696 | **50,478** | **6,866** | 12.0% | ✓ | ✓ |
| **S3 预期** | 23,426 | 12,337 | **44,843** | **12,501** | 21.8% | ✓ | ✓ |
| **S3 乐观** | 25,464 | 10,984 | **41,452** | **15,892** | 27.7% | ✓ | ✓ |

（回收 min/max、新增 min/max 取 §3.10、§4.7 的对应口径；S3 = S2 + 标注链路回收 1,900/2,328/2,500、−标注新增 200/400/600。）

**结论**：
- 三个方案**在 56 KiB 应用槽内都装得下**；预期情景余量 **7.0～12.5 KiB（12%～22%）**。
- **10% 预留**：S1 预期 7,031 B ✓；S2 预期 9,773 B ✓；S3 保守~乐观全部 ✓。
- **保守极限**（回收取下限、新增取上限）：S1 只剩 2,070 B（3.6%，连 Lead G4 的 ≥4 KiB 都不满足）；S2 4,366 B（≥4 KiB 但不满足 10%）；S3 6,866 B（12.0% ✓）。
- 因此：**若 Lead 采用 D5（保留 UIR2），为保住 ≥4 KiB 余量，建议同时做“字模子集化/压缩”或 UI payload 精简**（字模是最大单项 9.5 KiB，可再省 1～3 KiB）；若采用 S2/S3（固定渲染）则无需额外动作。
- **结论：56 KiB 够，不需要回收 8 KiB 保留区。**预留区继续作为 8 KiB 内置数据区（配置/标注/假日），与 Lead 设计 §5.1/§5.3 一致。

### 5.2 RAM 情景（vs 15,656 B）

当前：static 9,452（data 220 + bss 9,232）+ stack 2,048 = 11,500 → free **4,156**。

| 可回收 RAM 项 | 大小 | 依据 |
| --- | ---: | --- |
| `m_components[64]`（UIR2 组件 RAM 展开，`ui_component_t` 32 B） | **2,048** | `GUI/ui_resources.c:6`；B 口径整块删除；A 口径可降为 21 槽（−1,376，+64 B Flash，历史实测） |
| `m_live_words[CALENDAR_ANNOTATIONS_MAX_BYTES/4]` 标注 live | **1,040** | `GUI/calendar_annotations.c:22`；不保留标注则删；保留点阵方案改小约 −400～−700 |
| `m_items` 384 + `m_todo_ellipsis` 256 + 待办字体槽状态 3 | **643** | `GUI/todo_items.c`、`GUI/GUI.c:39` |
| 外置存储/字体状态：`m_update` 300、`m_sources` 80、`m_records` 48、`m_regions` 32、`m_flags` 32、`m_base_metrics` 27、`m_custom_metrics` 9、`m_data_limit` 1、`m_revision` 4、`m_sections` 128 | **661** | `resource_store.c`/`font_store.c`/`resource_protocol.c`/`calendar_resources.c` |
| 时钟 OLD 窗口 `s_clock_old_window[512]` | **512** | `EPD/app/epd_clock_refresh.c:18` |
| 小计（B 口径、不保留标注） | **4,904** | 2,048+1,040+643+661+512 |
| 小计（B 口径、保留标注，点阵版本） | **4,364** | 2,048+500+643+661+512；标注 live 改小另计 −400～−700 |
| 小计（A 口径 D5、保留标注+组件降槽） | **1,816（必裁）+1,376（组件槽）= 3,192** | 另可把标注 live 改小 −400～−700 |

RAM 情景（static + 2,048 stack / 15,656）：

| 情景 | lite static | 含栈 | 剩余 | 占比 |
| --- | ---: | ---: | ---: | ---: |
| S1 保守（只裁必裁 1,816 + NVM 状态 +150） | 7,786 | 9,834 | **5,822** | 37% |
| S1 预期（+组件降槽 1,376 + 标注改小 500） | 5,910 | 7,958 | **7,698** | 51% |
| S2 预期（删 `m_components` 2,048、保留标注） | 5,238 | 7,286 | **8,370** | 53% |
| S3 预期（再删标注 live 1,040） | 4,698 | 6,746 | **8,910** | 57% |

> 结论：RAM 不是瓶颈，任何方案都留有 5.8～9.0 KiB 余量；`stack=2,048` 未实测高水位，实机应做一次栈高水位/最坏路径验证（尤其全刷+BLE+标注上传并发时）。

### 5.3 备选方案：回收 8 KiB 应用数据保留区（仅在预算不足时）

| 方案 | 应用槽 | 需要改 | Bootloader 代价 | 首次升级/兼容性 | 结论 |
| --- | --- | --- | --- | --- | --- |
| A. 回收 4 KiB（保留 4 KiB 数据区） | `0x19000–0x28000` = **60 KiB**（61,440 B） | 链接脚本 `LENGTH=0xF000`；`NRF_DFU_APP_DATA_AREA_SIZE=4096`；Bootloader 重编；DFU 打包审计/BLD1 描述符；Keil 两个 Target 的 RO 上限；网页 DFU 容量上限 60 KiB；预算检查 17 项 | 历史实测 Bootloader **20,380 / 20,480 B（仅余 100 B）**，任何修复都很难塞入；需重编并验证签名/公钥/OTA | **旧 Bootloader 无法接收 >57,344 B 的应用**：现场/产线设备必须先 SWD 刷一次新 full HEX（新 Bootloader），之后才能 OTA 新应用；回退仍可刷旧固件 | 可行但成本高；**当前不需要** |
| B. 回收 8 KiB（数据区归零） | `0x19000–0x29000` = **64 KiB**（65,536 B） | 同上，`NRF_DFU_APP_DATA_AREA_SIZE=0`；且 lite 的配置/标注/假日表无处存放（DFU 会擦应用区）→ 需改用应用尾部模拟 EEPROM，与 DFU 擦除冲突 | 当前 8 KiB 版 Bootloader 20,396 / 20,480（余 84 B），重编风险同上 | 同上，且失去 DFU 数据保留能力 | **不推荐**（Lead 稿 §5.8 同结论） |
| C. 不扩区 | 56 KiB | 无 | 无 | 无 | **推荐**：本文三方案均装得下 |

> 历史证据：`docs/internal-flash-4k-20261006.md`（60 KiB 方案完整实施/验证记录，含 Bootloader 20,380/20,480、17 项预算检查、网页 11 项边界测试）；`docs/internal-flash-8k-20261008.md`（8 KiB 保留区与 Bootloader 20,396/20,480）。回收保留区是**分区/Bootloader 项目**，不属于应用体积优化；且会吃掉 lite 唯一的内置可变数据空间。

---

## 6. 低成本真实实验记录（内置字模构建，已执行）

### 6.1 实验设置

- worktree：`D:\Desk\hema\ha-lite-size-spike`（`git worktree add ... HEAD`，起点 `cd426a1`；主工作区源码未动）。
- 唯一变量：`GUI_INCLUDE_INTERNAL_FONTS=1 GUI_USE_EXTERNAL_FONTS=0`（其余与基线相同）。
- 命令（与 §1.4 相同，仅加两个变量；`PROJ_DIR/SDK_ROOT/TOOLS_DIR/GNU_INSTALL_ROOT` 指向 worktree）：

```powershell
$env:PATH = "D:/Desk/hema/ha-lite-size-spike/tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin;" + $env:PATH
cd D:\Desk\hema\ha-lite-size-spike
D:\cygwin64\bin\make.exe -j1 -f Makefile.nRF52_linux nrf52811_xxaa `
  "PROJ_DIR=D:/Desk/hema/ha-lite-size-spike" `
  "SDK_ROOT=D:/Desk/hema/ha-lite-size-spike/SDK/17.1.0_ddde560" `
  "TOOLS_DIR=D:/Desk/hema/ha-lite-size-spike/tools" `
  "GNU_INSTALL_ROOT=D:/Desk/hema/ha-lite-size-spike/tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin/" `
  "MAKE=make.exe" "PASS_LINKER_INPUT_VIA_FILE=0" `
  "GUI_INCLUDE_INTERNAL_FONTS=1" "GUI_USE_EXTERNAL_FONTS=0"
```

- 结果 1（生产链接脚本，**预期内失败**）：`region FLASH overflowed by 5,648 bytes`（`.text section will not fit in region FLASH`，全量编译 24 s，make exit 2）。日志：`D:\Desk\hema\ha-lite-size-spike\_font_build.log`。
- 为**测量真实体积**，在 worktree 的 `_build/`（gitignored，不修改源码）复制一份实验用链接脚本，仅把 `FLASH LENGTH 0xE000 → 0x1C000`（112 KiB），通过 `APPLICATION_LINKER_SCRIPT=.../_build/gcc_nrf52_112k.ld` 传入重链（仅测量，不代表可发布配置）。

### 6.2 实测结果

| 指标 | 基线（HEAD，外置字库） | 内置字模构建（测量配置） | 变化 |
| --- | ---: | ---: | ---: |
| `.text`（size text） | 55,712 | **62,992** | **+7,280** |
| `.data` | 220 | 212 | −8 |
| `.bss` | 9,232 | 9,016 | **−216** |
| BIN | 55,932 | **63,204** | **+7,272** |
| BIN vs 57,344 | free 1,412 | **超 5,860 B**（`check_flash_budget.py`: `Flash: 63204 / 57344; free -5860`） | |
| BIN SHA-256 | `5DB15C…B71D55` | `D0774E74AF59846F2298558B589D37121AEDF8A2A148AEFEDF4211EF0BCA650E` | |

符号级分解（`nm` 差分，基线 vs 内置构建）：

- **新增 12 个符号共 9,839 B**：3 个字模数组 **4,830 + 4,315 + 389 = 9,534**，其余 `epd_resources_apply.part.0` 52、`u8g2_SetFont.constprop.0` 48、`glyphs.6288` 25、`hex.11798` 17、`days_in_month` 12、`message` 7、`get_u32` 4、`APP_SCHED_BUF` 132（RAM，重命名）→ **Flash 侧新增 9,707 B**。
- **删除 33 个符号共 2,887 B**（外部字库/资源路径）：`resource_font_pack_load` 1,084、`u8g2_SetExternalFont` 284、`epd_resources_apply` 248、`u8g2_SetMissingFont` 148、`validate_glyph_records` 126、`fm25q04b_probe` 114、`font_reader_byte` 102、`font_store_invalidate` 82、`fm25q04b_read_region` 68、`GUI_GetFontMetrics` 56、`font_reader_u16` 56、`font_store_get_source` 46、`GUI_TodoFontMatches` 44…（其中 RAM 344 B）→ **Flash 侧删除 2,543 B**。
- **改变大小 25 个符号净 +102 B**（`main` +232、`gui_set_font` −112、`epd_todo_font_valid` −42、`ble_dfu_buttonless_on_ble_evt` −28…）。
- 对账：9,707 − 2,543 + 102 = **+7,266 B**（符号级）；实测 BIN **+7,272 B**，差 6 B 为节内对齐。
- RAM：`bss` −216 B（外置字体源/度量状态被删）。

### 6.3 实验结论

1. **内置 3 个字模的 rodata 成本 = 9,534 B，精确等于 3 个 `.bin` 文件字节**；数组形式（`GUI/fonts.c`）无转义膨胀；数据侧对齐开销 ≤6 B。
2. “切到内部字库”在**不裁其它功能**时净增 **+7,272 B**（含 −2,543 B 外部字库路径回收），使镜像 63,204 B **超出 56 KiB 应用槽 5,860 B** → **内置字模必须与 lite 裁剪一起上线，单独上线不可行**。
3. 内部字库新代码仅 +173 B，UI 无行为差异（宏路径是现有模拟器/host 测试已在用的配置）；`GUI_USE_EXTERNAL_FONTS=0` 与 `GUI_INCLUDE_INTERNAL_FONTS=1` 必须成对设置（`GUI/GUI.c:28` 有 `#error` 保护）。
4. RAM 顺带 −216 B（外部字体源/度量状态）。

### 6.4 第二个实验建议（低成本，供后续冻结前验证）

用**链接期真删文件**的方式测“整块功能删除”的真实收益，而不是继续依赖符号估算：在独立 worktree 复制 `Makefile.nRF52_linux`，从 `SRC_FILES` 移除一组文件并加最小桩（例：先移 `GUI/todo_items.c` + `EPD/app/epd_clock_refresh.c` + `EPD/storage/{resource_store,font_store,persistent_record}.c`，用 host 已有 stub 或临时空实现），用同一链接脚本构建，观察 `size`/BIN 与 `.map` 的 `Discarded input sections` 变化。**每次约 25 s**，可把 §3 的估算换成实测；注意必须在 worktree 做、主工作区保持干净，且生产构建保留 `check_irq_handlers.py` 校验（LTO 对内联 IRQ handler 有已知缺陷，历史实测不可发布，见 `docs/flash-ram-optimization-20261104.md` §2.3）。

---

## 7. 给 Lead 的最终预算表（可直接贴入设计文档）

### 7.1 Flash（应用槽 57,344 B）

| 项 | 保守 | 预期 | 乐观 | 依据 |
| --- | ---: | ---: | ---: | --- |
| 基线（HEAD `cd426a1`） | 55,932 | 55,932 | 55,932 | §1.2 实测 |
| − 可裁剪（S2 口径：固定渲染、保留标注） | −17,250 | −21,098 | −22,964 | §3.10 |
| + 内置字模数据（3 槽 9,534 + 容器/对齐 ≤76） | +9,610 | +9,534 | +9,534 | §6 实测 |
| + 内部字库路径代码 | +250 | +173 | +100 | §6 实测 |
| + CAL1 内置日历资料 | +1,536 | +1,480 | +1,200 | §4.2 |
| + CAL1 代码改造净额 | 0 | −150 | −300 | §4.2 |
| + 固定版式渲染新代码 | +700 | +400 | +250 | §4.3 |
| + 内置 NVM 记录层（A/B 快照+CRC） | +900 | +600 | +250 | §4.4 |
| + 标注点阵/存储适配（保留标注） | +600 | +400 | +200 | §4.5 |
| + 时间慢拍/功耗状态机 | +500 | +300 | +150 | Lead 设计 §8/§9 |
| + 精简协议净额 | +200 | 0 | −200 | §4.6 |
| **lite 镜像（BIN）** | **52,978** | **47,571** | **44,152** | |
| **余量（/57,344）** | **4,366** | **9,773** | **13,192** | |
| **余量占比** | **7.6%** | **17.0%** | **23.0%** | |
| 是否满足 10% 预留（≥5,734） | 否（但 ≥4 KiB） | **是** | **是** | |

> 若 Lead 采用 D5（保留 UIR2 只读解释器 + 标注点阵）：对应行改为 “− 可裁剪 S1 口径 −15,954/−19,356/−21,114；+ UIR2 payload +1,700/+1,400/+1,200；− 固定渲染行取 0”，则保守/预期/乐观 **55,274 / 50,313 / 46,952**，余量 **2,070 / 7,031 / 10,392**（3.6% / 12.3% / 18.1%）。D5 若要保 ≥4 KiB，需再压字模子集或 UI payload ≥2.1 KiB。
> 若连标注也删（S3）：保守/预期/乐观 **50,478 / 44,843 / 41,452**，余量 **6,866 / 12,501 / 15,892**（12.0% / 21.8% / 27.7%）。

### 7.2 RAM（预算 15,656 B = static + 2,048 B 栈）

| 项 | 保守 | 预期 | 乐观 | 依据 |
| --- | ---: | ---: | ---: | --- |
| 当前 static（data 220 + bss 9,232） | 9,452 | 9,452 | 9,452 | 实测 |
| − 待办缓存（`m_items`+`m_todo_ellipsis`+字体槽） | −643 | −643 | −643 | §5.2 |
| − 外置存储/字体状态（含 `m_update`/`m_sections` 等） | −661 | −661 | −661 | §5.2 |
| − 时钟 OLD 窗口 `s_clock_old_window` | −512 | −512 | −512 | §5.2 |
| − UIR2 组件表 `m_components[64]` | 0 | −2,048 | −2,048 | 固定渲染方案整块删除；D5 口径用 64→21 折中 −1,376 |
| − 标注 live `m_live_words` | 0 | −500 | −1,040 | 点阵方案改小 / 不保留标注 |
| + NVM/新状态机 RAM | +150 | +150 | +100 | §4.4 |
| **lite static** | **7,786** | **5,238** | **4,648** | |
| **含 2,048 栈** | 9,834 | 7,286 | 6,696 | |
| **剩余（/15,656）** | **5,822（37%）** | **8,370（53%）** | **8,960（57%）** | |

### 7.3 一句话结论（供 §0 摘要引用）

> 按逐符号/指令级实测归因：lite（无时钟/无局刷/无待办/无外置 Flash/固定渲染）预期镜像 **47.6 KiB（保留标注）/ 44.8 KiB（不保留标注）**，在 56 KiB 应用槽内余量 **9.8 / 12.5 KiB（17.0% / 21.8%）**，满足 10% 工程预留；若保留只读 UIR2 解释器（Lead D5）预期 **50.3 KiB / 余 7.0 KiB（12.3%）**，但保守极限只剩 2.1 KiB，需配套字模子集化。静态 RAM 预期降至 **~5.2 KiB（+2 KiB 栈后余 8.4 KiB）**。**56 KiB 足够，无需回收 8 KiB 应用数据区**；内置字模 9,534 B 已实测，单独上线会超槽 5.9 KiB，必须与 lite 裁剪同版落地。

---

## 8. 风险与不确定性

| # | 风险 | 影响方向/量级 | 缓解/验证 |
| --- | --- | --- | --- |
| R1 | **LTO 归因误差**：指令级归因覆盖 96.8% Flash；调用胶水留在保留函数名下；删除大块代码后 LTO 可能重排 | 回收量预计有 **−3%～−8%**（即实际净省少 600～1,700 B）；单模块 ±200～400 B；§5 已用 min/max 包住 | 冻结前用 §6.4 “删文件真构建”实测 2～3 个组合（每次约 25 s） |
| R2 | **新增代码被低估**：固定渲染器/标注点阵/NVM/时间状态机都只是估算 | §4.7 已给 250～900 B 区间，合计误差约 ±1.2～1.5 KiB；S1 保守情景已接近边界 | 同上，实测后回填 §7 |
| R3 | **字模/CAL1 范围变化**：字模槽再加字/加字体线性增长（每 KB 直接进 BIN）；CAL1 扩年份 +11 B/年、节假日表进 NVM 不占 Flash | 加一个 4～5 KB 字体即可能吃掉 S1 的一半余量 | 字模子集化作为第一后备（Lead 稿 §5.8-1）；生成物入库 + `--check` CI |
| R4 | **标注保留/点阵方案未定**：保留 = +400 B 代码 +~1.8 KB NVM 数据 + RAM 改小；不保留 = 多省 2.3 KiB 代码 +1.0 KiB RAM | 场景差 2.3～2.7 KiB | 产品确认 A4；两种数都已在 §5 列明 |
| R5 | **Keil AC6 与 GCC 差异**：当前 AC6 LTO 镜像 54,216 B（比 GCC 55,932 小 1,716 B，`docs/epd-architecture-20261104.md` §7），但 lite 的裁剪/新增在不同编译器下比例不同；AC6 的 icf/LTO 行为、`.sct` 需同步 | lite AC6 可能比 GCC 小 ~1～2 KiB，也可能因新增代码而不同；**不能把 GCC 余量直接当 Keil 余量** | 冻结前用 Keil AC6 11 实测 lite 镜像；`tests/test_build_config_parity.py` 守护两套构建源集合一致 |
| R6 | **−fno-lto 例外与 IRQ 强符号**：删文件/改 SRC_FILES 后 6 个强制 IRQ handler 仍需强符号；LTO 已知会把 handler 内部化 | 风险是“镜像变小但不可运行”，非体积 | 保留 `tools/check_irq_handlers.py` 链接后强制检查；生产 `make` 目标已内置 |
| R7 | **SPI 共享**：外置 Flash 与面板共用 nrfx_spim 驱动，删 Flash **不会**删 SPI 驱动（§3.1）；早期“驱动+SPI ~2.5–3 KiB”估算偏高 | 若按旧估算做预算会高估回收 1～1.5 KiB（本文已扣除） | 以本文 1,390 B 为准 |
| R8 | **RAM 栈高水位未实测**：2,048 B 栈是链接保留，不是实测峰值；lite 全刷+BLE+标注上传最坏路径可能接近上限 | RAM 余量 5.8～9.0 KiB 足够吸收，但不应再引入 1 KiB 级栈缓冲 | 实机做栈高水位（填 0xA5 模式）与最长路径验证 |
| R9 | **构建可复现性**：hash 依赖工具链版本与源码；`.bin` 已实测可复现（同代码同工具链下 worktree 与主工作区得到相同 BIN 尺寸；`1e94124^` 重建 55,916 与文档一致） | 低 | 归档 `_build/*.build-options` 与工具链路径；发布用 `check_flash_budget.py` 门槛 |
| R10 | **8 KiB 数据区寿命**：A/B 快照每次保存擦 4 KiB 页，nRF52811 内部 Flash 擦写寿命 ~10k 次；标注/假日年更新量小，但若配置频繁保存需限频 | 功能可靠性风险，非体积 | Lead 稿 §5.3.4 已给寿命估算；保存去抖/限频（每日 ≤N 次） |
| R11 | **未归属 330 B**：匿名字符串常量与对齐无法逐符号归因；裁剪后字符串减少会自然下降，但不保证同比例 | 预算误差 ±330 B 内 | 已在 §2.2 单列，min/max 区间吸收 |

---

## 附录 A：复现命令清单

```powershell
# 0) 基线构建（主工作区，~25 s）
$env:PATH = "D:/Desk/hema/he-ma_n-rf_-epd/tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin;" + $env:PATH
cd D:\Desk\hema\he-ma_n-rf_-epd
D:\cygwin64\bin\make.exe -j1 -f Makefile.nRF52_linux nrf52811_xxaa "PROJ_DIR=D:/Desk/hema/he-ma_n-rf_-epd" "SDK_ROOT=D:/Desk/hema/he-ma_n-rf_-epd/SDK/17.1.0_ddde560" "TOOLS_DIR=D:/Desk/hema/he-ma_n-rf_-epd/tools" "GNU_INSTALL_ROOT=D:/Desk/hema/he-ma_n-rf_-epd/tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin/" "MAKE=make.exe" "PASS_LINKER_INPUT_VIA_FILE=0"
$bin = "D:\Desk\hema\he-ma_n-rf_-epd\tools\windows_tools\gcc\xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64\bin"
& "$bin\arm-none-eabi-size.exe" _build\nrf52811_xxaa.out
Get-FileHash _build\nrf52811_xxaa.bin -Algorithm SHA256

# 1) 符号级归因
& "$bin\arm-none-eabi-nm.exe" -l -S --size-sort --defined-only _build\nrf52811_xxaa.out > _build\_nm_l.txt
& "$bin\arm-none-eabi-readelf.exe" -S _build\nrf52811_xxaa.out
& "$bin\arm-none-eabi-size.exe" _build\nrf52811_xxaa.out

# 2) 指令级内联修正（对每个 2 B 地址采样，分块调用 addr2line）
#    （实现见本次分析脚本；核心命令：）
& "$bin\arm-none-eabi-addr2line.exe" -e _build\nrf52811_xxaa.out -f -C <addr列表>

# 3) 内置字模实验（worktree）
git worktree add D:\Desk\hema\ha-lite-size-spike HEAD
#    然后按 §6.1 命令构建（GUI_INCLUDE_INTERNAL_FONTS=1 GUI_USE_EXTERNAL_FONTS=0）
#    默认链接脚本会溢出 5,648 B；测量需在 worktree _build 内复制链接脚本并改 LENGTH=0x1C000，
#    通过 APPLICATION_LINKER_SCRIPT=... 传入（仅测量，不提交）
```

## 附录 B：证据索引

- 基线/文档：`docs/epd-architecture-20261104.md` §5（55,932 / 55,916 / RAM 9,444 / free 1,412 / free RAM 4,164）；`_build/nrf52811_xxaa.map`（Memory Configuration/丢弃节/公共符号）；`_build/nrf52811_xxaa.build-options`。
- 工作区/分区：`SDK/17.1.0_ddde560/gcc_nrf52.ld`（FLASH/RAM 常量）；`docs/internal-flash-8k-20261008.md`（8 KiB 保留区 + Bootloader 20,396/20,480）；`docs/internal-flash-4k-20261006.md`（60 KiB 方案 + Bootloader 20,380/20,480 + 审计清单）。
- 资源/数据：`resources/ui-layout.json`、`html/resources/fonts/*.bin`、`output/external-resources-r1-20261104-100817/{fonts,calendar}.ers`、`output/external-resources-r1/calendar.json`（CAL1 payload 1,436 B）、`docs/design-inputs/03-calendar-image-pipeline.md`（FPK1 9,590 / CAL1 1,436 / UIR2 2,541 B）。
- 历史体积实验：`docs/flash-ram-optimization-20261104.md`（UI_MAX_COMPONENTS 64→21 = −1,376 RAM/+64 Flash；8 KiB 保留区回收结论；LTO/-fno-lto 风险）；`docs/module-memory-20260915.md`（FDS/fstorage 约 3.5 KiB 的旁证）。
- 本次实验：`D:\Desk\hema\ha-lite-size-spike\_font_build.log`（默认链接脚本溢出日志）、`_build/nrf52811_xxaa.out/.map/.bin`（测量构建产物，worktree 内，未提交）。
- 本分析中间产物（gitignored）：`_build/_nm_l.txt`（nm 全量）、`_build/_sym_src.txt`、`_build/_instr_recs.csv`（指令级采样）、`_build/_mod_sym.csv`、`_build/_mod_instr.csv`。

---

*本文只做测量与预算分析，未修改主工作区源码/构建配置；所有实验构建均在独立 worktree `D:\Desk\hema\ha-lite-size-spike` 内完成。*
