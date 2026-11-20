# lite 固件 P1 进度与证据（P0/P1 实施记录）

日期：2026-11-18 更新。状态：**实现与开发回归持续推进，尚未完成整体验收；现场 DFU Gate 未完成**。最新产品类型与按需唤醒范围修订、容量及双 profile 验证见 §18；§16–§17 为前次开发提交的验证与网页版本收尾，前文为历史阶段记录。计划正文见 [lite-implementation-plan-20261111.md](lite-implementation-plan-20261111.md)，基线与契约见 [lite-p0-baseline-20261111.md](lite-p0-baseline-20261111.md)。

## 1. 已完成

### 1.1 双 profile 构建

| 项 | full | lite |
| --- | --- | --- |
| profile 定义 | `config/profiles/full.mk` | `config/profiles/lite.mk` |
| 宏 | `EPD_PROFILE_FULL=1` | `EPD_PROFILE_LITE=1` |
| 输出目录 | `_build/`（保持历史路径，兼容 build.bat/Keil） | `_build_lite/` |
| wrapper | `build.sh` / `build.bat`（未改行为） | `build_lite.sh` / `build_lite.bat` |
| 源列表 | 基础列表 + `PROFILE_SRC_FILES` | 基础列表 − `PROFILE_EXCLUDE_SRC_FILES` + lite 专属源 |

Makefile 变更（[Makefile.nRF52_linux](../Makefile.nRF52_linux)）：`PROFILE` 选择与 include、`OUTPUT_DIRECTORY ?= $(PROFILE_OUTPUT_DIR)`、`epd_models.c` 移入 profile 源、`CFLAGS += $(PROFILE_CFLAGS)`、`--limit/--reserve` 传入 flash budget、sub-make 传递 PROFILE、`info` 显示 profile。full 默认输出目录不变，现有 full 脚本与 Keil 后处理路径不受影响。

构建证据（同一工具链：xPack GCC 9.3.1 / Cygwin Make 4.4.1 / Python 3.13）：

| 配置 | text | data | bss | BIN | free | BIN SHA256 |
| --- | --- | --- | --- | --- | --- | --- |
| P0 基线（改动前） | 55,712 | 220 | 9,232 | 55,932 | 1,412 | `5DB15CCD…B71D55` |
| full 当前（4 B 版本特征后） | 55,776 | 220 | 9,232 | **55,996** | 1,348 | `4E396703…171575` |
| lite 脚手架（仅裁局刷/型号虚表） | 55,248 | 220 | 9,232 | **55,468** | 1,876 | `3C73574A…DE7C13` |
| **lite 内部后端落地（2026-11-12）** | **51,000** | **208** | **6,692** | **51,208** | **6,136** | `DEFEBD96…90D4C4` |

- full 相对基线 **+64 B**，静态 RAM/栈不变；`nm -S` 对比旧基线 ELF 只看到两个具名符号尺寸变化（`main` +64、`m_cb` −64，属 LTO 内联/归因变化），data/bss 与协议/存储路径符号未变；`app_version` 符号两侧均为 4 B。没有发现 full 行为变化。
- lite 相对 full **−4,788 B**；首次达到 P2 目标 **51,208 ≤ 51,609 B**（余量 401 B），距绝对底线 **53,248 B** 余量 2,040 B。静态 RAM 6,900 B，预留 2,048 B 栈后 8,948 / 15,656 B，剩余 6,708 B；后续 TIME_STATUS/年度表/广播实现仍需在这个余量内。
- lite hex 144,110 B（full hex 157,573 B）；full 合并包 503,257 B。lite 不生成合并 HEX/OTA。

符号可达性证据（`arm-none-eabi-nm`）：
- full ELF 含 `UC8179_Init_Partial` / `UC8179_Refresh_Partial` / `UC8179_Partial_Diff_Push` / `UC8179_PartialAreaValid` / `epd_uc8179_750_Partial_bwr`；
- lite ELF 仅含 `epd_uc8179_750_bwr_full`，上述 partial 符号全部不存在；
- 两个 ELF 的 `app_version` 符号大小均为 **4 B**（`nm -S`）。

wrapper 验证：
- `build.bat build`：clean → host 测试 → full 编译 → `dfu_release.py --audit-only` → nrfutil/mergehex 生成 `_build/nrf52811_xxaa-v0x21-full.hex`，成功。
- `build_lite.bat build`：host 测试 → lite 编译 → size/memory，成功；输出 `_build_lite/nrf52811_xxaa.*`，不生成 full 合并 HEX/ERS。

### 1.2 版本特征与能力位（shared 4 B）

- 特征 `0x0003` 改为 `[APP_VERSION, PROTO_GEN, CAP_LO, CAP_HI]`，`max_len=init_len=4`（[EPD_service.c](../EPD/service/EPD_service.c)）；`APP_VERSION` 暂保持 `0x21`，最终发布版本待现场审计后由 P6 决定。
- 冻结值：`PROTO_GEN=1`；full caps `0x10FF`；lite 目标 caps `0x5F03`，当前实际公布 `0x5003`（产品类型 bit14-15=1）。
- `EPD/app/epd_features.h`：profile/feature/capability 唯一入口，含互斥宏与能力位编译期断言。
- `EPD/service/epd_ext_protocol.h`：冻结 `0x27/0xAC/0xAD`、扩展帧头、TIME_STATUS 20 B 字段偏移、广播/年度表长度；`0x25` 保留不复用。
- 旧网页仍只读 `getUint8(0)`，长度扩展不破坏其读取；新网页按长度 1/4 分流工作在 P4。

### 1.3 lite 型号表与全刷虚表

- `UC8179.c` 的 partial LUT/窗口校验/Init/Refresh/DiffPush 由 `EPD_FEATURE_PARTIAL_REFRESH` 包裹；lite 使用 `epd_drv_uc8179_full`（三个 partial 指针为 NULL），只有全刷虚表进入链接。
- `epd_models.c` 按 feature 选择 `epd_uc8179_750_Partial_bwr`（full）或 `epd_uc8179_750_bwr_full`（lite），不改变公共结构 ABI。

### 1.4 独立 Keil lite 工程

- 新增 `Keil/EPD-nRF52-lite.uvprojx`（单 Target `nRF52811_xxAA_lite`，AC6+LTO，`EPD_PROFILE_LITE=1`，输出 `Keil/_build_nRF52/lite/EPD-nRF52-lite`，AfterMake 禁用 full 合并 HEX/OTA）。
- 源列表从 full 模板派生：移除 `EPD_config.c`、`epd_clock_refresh.c`、`fm25q04b.c`、`resource_store.c`、`resource_crc_flash.c`、`font_store.c`、`resource_protocol.c`、`ui_resources.c`，加入 8 个 lite 源；C/ASM define 增加 `GUI_USE_EXTERNAL_FONTS=0`、`GUI_INCLUDE_INTERNAL_FONTS=1`，与 GCC lite profile 一致。
- 新增 `tools/gen_keil_lite_project.py`（模板→lite 确定性生成，源集合/define/输出/AfterMake 均由生成器校验，`--check` 防漂移）。
- `tests/test_build_config_parity.py` 16 项全部通过，覆盖单 Target、无重复 group/FilePath、define 集合、`full − replaced + added` 源集合、与 GCC lite profile 的 C/ASM 源集合 parity、AC6/LTO/scatter、输出隔离、AfterMake、生成器同步。
- 2026-11-12 用 uVision 5.38 / ARMCLANG 6.11 实际编译 lite 工程：**0 Error(s), 0 Warning(s)**（见 §1.7）。

### 1.5 内置日历资源生成器

- 新增 `tools/embed_calendar_resources.py`：复用 `tools/resource_pack.py:calendar_payload(tools/dist)` 与 `tools/ui_resource_codec.py`，生成确定性的 `GUI/builtin_calendar_resources.c/.h`。
- CAL1：**1,425 B**，格式 1/16 sections，lite 窗口 **2026–2027**，holiday_year 2026；`tools/lite-calendar-window.json` 固化窗口与 2025-based 计算表（从 2024–2030 tools/dist 源切片；含 2025 基年用于 2026 年春节前日期）。web/full 默认工程仍为 2025–2027，lite 载荷是它的严格派生切片（测试验证固定段逐字节一致、month/solar/jieqi 段为对应切片），不再要求整包逐字节相等。
- 固定组件表：从 `resources/ui-layout.json` 按 `modes & 1` 过滤出 **10 个组件**（ids 1,2,3,24,25,26,27,42,43,44）；无 clock(kind=4)/todo(kind=6)；id42–44 保留 `modes=5`、`flags=2 (UI_FLAG_SYNC_ONLY)`，id44 URL 与发布地址一致。
- 只读载荷合计 **1,973 B** = CAL1 1,425 + compact UIR2 body 228 + const component table 320；`builtin_calendar_ui_params/text` 直接读取，不依赖运行时 ERS/UIR2 解析器。
- 生成器支持 `--check`；`tests/test_embed_calendar_resources.py` **15 项**通过；新增 `tests/test_builtin_calendar_resources.c` 直接用真实 `calendar_resources.c` + `Lunar.c` 解析生成 blob（2026/2027 春节、2026 节气、2026 假期、SYNC 表/URL 全部通过）。生成产物已加入 GCC lite 与 Keil lite 源列表，运行时通过 `resource_store_lite`/`ui_resources_lite` 读取。
- 年份窗口：lite 按产品确认使用 **2026–2027**（`tools/lite-calendar-window.json`）；full/web 默认工程仍为 2025–2027，二者是派生切片关系。若后续要扩到 2029，需更新窗口文件并同步网页默认工程/resource_pack（CAL1 约 +22 B），留待 P2/P6 决策。

### 1.6 新增测试

- `tests/test_features.c`：full/lite 两份编译，断言 feature/capability 数值与扩展协议常量；已加入 `run_host_tests.sh`。
- `tests/test_lite_profile.py`：9 项静态契约（profile mk、Makefile profile 选择、能力矩阵、扩展常量、4 B 版本特征、UC8179 profile 虚表、lite wrapper、lite Makefile 发布目标守卫、full wrapper 的 PROFILE=lite 守卫）。
- `tests/test_build_config_parity.py`：16 项（含 lite）。
- `tests/test_embed_calendar_resources.py`：15 项（含 2026–2027 窗口与 web 默认 2025–2027 的切片关系）。
- `tests/test_builtin_calendar_resources.c`：真实固件 parser/Lunar 对生成 CAL1 的 2026/2027 解析测试。
- `tests/test_lite_store.c`：lite A/B 存储的 busy/error、整理、复位恢复、tombstone 与结果回执测试（已加入 `run_host_tests.sh`）。
- `tests/test_lite_time.c`：lite_time 的 power-on INVALID、LAST_KNOWN 恢复、VALID、5 s/30 s/3600 s 锚点写入节流、写失败重试和 0xAC 状态包测试（已加入 `run_host_tests.sh`）。
- 最近一次 `build.bat test` / `build_lite.bat build`：`HOST_OK`、exit 0（包含上述 Python/C 测试与全部既有测试）。

### 1.7 本机 Keil 编译验证（2026-11-12 更新）

发现本机安装 `D:\STM32\Core\UV4\UV4.exe`（uVision 5.38，ARMCLANG 6.11）。用 uVision 批处理编译两个单 Target 工程：

| 工程 | 结果 | Code | RO-data | RW-data | ZI-data | HEX |
| --- | --- | --- | --- | --- | --- | --- |
| `Keil/EPD-nRF52.uvprojx`（full） | **0 Error(s), 0 Warning(s)** | 52,800 | 1,400 | 112 | 11,160 | 152,827 B |
| `Keil/EPD-nRF52-lite.uvprojx`（lite，源列表已拆分） | **0 Error(s), 0 Warning(s)** | 35,936 | 12,416 | 96 | 8,184 | 136,328 B |

- 结论：full 工程本身可正常编译；lite 工程现在使用 lite 专属源列表/内置字体宏，不再误编 full 的 `EPD_config.c`/外置 Flash/资源后端。full 工程未定义 lite profile，因此用它编出来是 full；要编 lite 请直接用 lite 工程。
- 产物位于 `Keil/_build_nRF52/` 与 `Keil/_build_nRF52/lite/`（构建产物，不提交）。Keil 与 GCC 的 Code/RO 归因不同，容量以 GCC BIN + flash budget 为主口径，Keil 作为第二工具链冒烟。

### 1.8 lite 内部后端与时间状态落地（2026-11-12）

- **存储**：新增 `EPD/storage/lite_store.c/.h`（A/B 各 4 KiB 页、20 B 记录头、页头、commit 最后写、header CRC、整理重放、tombstone、结果回执）与 `EPD/storage/lite_nvm.c/.h`（SoftDevice `sd_flash_*` + SOC observer，8 KiB 应用数据区，单 owner 仲裁）。记录头/页头实际布局已同步到 P0 §2.6。
- **配置**：`EPD/board/EPD_config_lite.c` 用 type1 存配置、type2 tombstone 表示广播清除；`CFG_ERASE` 先删配置再删广播，成功后才 `epd_config_clear_complete()` 复位；保留 full 的 `0x90/0x93/0xA8` 结果/revision/CRC 语义。
- **时间**：`EPD/app/lite_time.c/.h` 实现 INVALID/LAST_KNOWN/VALID、power-on 不信任旧锚点、非上电复位恢复锚点、校时后 5 s 合并写、失败 30 s 重试、同日 3600 s 节流、跨日刷新触发写入、0xAC 20 B 状态包。`main.c` 主循环已接 `lite_time_process(timestamp(), app_uptime_seconds())`；发现并修复“提交时过早更新 `saved_date`，写失败后 1 小时内不再重试”的缺陷（改为成功后提交 `writing_date`）。
- **资源/UI/service 适配**：`resource_store_lite.c`、`resource_protocol_lite.c`、`ui_resources_lite.c`、`builtin_calendar_resources.c` 接入 lite 源列表；GUI 的 clock/todo/TODO 渲染按 feature 宏裁剪，SYNC 组件按 `lite_time_valid()/has_date()` 显隐；lite SET_MODE 只接受 0/1，默认 `MODE_CALENDAR`，`ble_epd_on_timer` 在非 VALID 时抑制普通定时刷新（`force_update` 仍可刷）。
- **构建修复**：为 lite 下未使用的 `DrawTodo`/`DrawTodoText`/`m_todo_ellipsis` 加 feature 守卫；Keil lite 工程补 `GUI_USE_EXTERNAL_FONTS=0`/`GUI_INCLUDE_INTERNAL_FONTS=1`，否则 `epd_resources.o`/`fonts.o` 会引用被排除的 `font_store` 符号。
- **容量**：lite BIN 51,208 B（free 6,136），已首次越过 P2 目标 51,609 B；静态 RAM 6,900 B。P2 正式验收仍需 map/nm 归因、内置资源/字库尺寸核对与广播/TIME_STATUS 实装后的复测。

### 1.9 Goal round 1 复核（2026-11-12）

- `build.bat build`：clean → host 测试 → full 编译 → DFU 审计 → 合并 HEX，exit 0；产物 BIN 55,996 B / hex 157,573 B / full hex 503,257 B；BIN SHA256 `4E396703…171575`。
- `build_lite.bat build`：host 测试 → lite 编译 → size/memory，exit 0；产物 BIN **51,208 B** / hex 144,110 B；SHA256 `DEFEBD96…90D4C4`；free 6,136 B；RAM static 6,900 / reserved 8,948 / 15,656。
- 身份字节实测：lite BIN 含 `21 01 03 50`（APP_VERSION=0x21、PROTO_GEN=1、CAP=0x5003 LE）；full BIN 含 `21 01 FF 10`（CAP=0x10FF）。full BIN/hash 未受本轮 lite 改动影响。
- `nm`：full 含 3 个 partial 函数与 partial 型号；lite 只含 `epd_uc8179_750_bwr_full`；两 profile 的 `app_version` 均为 4 B。
- 主机测试：`build.bat test` `HOST_OK`；`test_lite_profile.py` 9 OK、`test_embed_calendar_resources.py` 15 OK、`test_build_config_parity.py` 16 OK、`test_lite_store`/`test_lite_time` PASS、`gen_keil_lite_project.py --check` OK。
- Keil：full 与 lite 工程均在 uVision 5.38/ARMCLANG 6.11 实际编译 **0 Error/0 Warning**（尺寸见 §1.7）。

## 2. 剩余工作（按依赖顺序）

1. ~~存储抽象与配置后端~~ **已完成本轮**：lite 内部 NVM A/B 日志、NVM 适配、`EPD_config_lite`、`lite_time` 已落地；P3 继续做异步/SOC 故障注入、寿命与现场数据区验证。
2. **§5.1 共享文件拆分**：GUI.c/ui_render.h 已完成 clock/todo 调用级裁剪，source 级仍需把 full-only 的 clock/annotation/todo/resource 文件移出 lite 源列表；`epd_resources.c` 的 lite ready 语义和 `font_store` 引用仍需整理。
3. **lite 资源/协议收尾**：内置 CAL1/组件已通过 `resource_store_lite`/`ui_resources_lite` 接入；SYNC 已改为 `lite_time_valid/has_date` 显隐；剩余 TIME_STATUS GET/通知（0xAC/20 B）与首次 GET 后启用推送。
4. **扩展协议实现**：扩展接收帧/年度表/广播配置（0x27/0xAD）、初始三段顺序保持、旧命令兼容桩（0x24 A8、0x26 A7、SET_TIME 内嵌 mode、旧模式映射）。
5. **广播 P2 实现**：FAST timeout=0 + general discoverable + lite 单调度入口（禁用 SDK 自动重启、主循环恢复；full 保持现状）；配置持久化/回读/pending_apply。
6. **P2 容量正式验收**：当前 lite 51,208 B 已低于 51,609 B 目标；仍需按 map/nm 给出裁剪归因、内置资源/字库分项、RAM 峰值，并在 TIME_STATUS/年度表/广播实装后复测，确保不越底线 53,248 B 与 RAM 预算。

## 3. 风险与已知问题

- **Keil 已在本机实际编译验证**（uVision 5.38 / ARMCLANG 6.11，full 与 lite 均 0 Error/0 Warning）；仍需在正式发布环境用固定的 Keil 版本复测一次，并确认 scatter/AfterMake 行为符合发布流程。
- **年份窗口**：lite 为 2026–2027；full/web 默认仍 2025–2027（测试要求 lite 是其派生切片）。若产品要求覆盖更长年份，需扩展窗口并同步网页默认资源。
- **host 测试并发 flake**：同时运行两个构建时，`test_dfu_release.py` 的临时目录 rename 偶发 `WinError 5`；串行运行 `build.bat test` 通过。CI/Lead 验证必须串行，不并行跑多个 host 测试套件。
- **lite 容量**：51,208 B 已低于 P2 目标 51,609 B（余量 401 B），但 P2 正式验收仍需 map/nm 归因 + 资源/字库/协议实装后复测；剩余 Flash 余量只有 6,136 B，功能继续增长时优先看 RO 数据和 lite 源列表。
- **lite_nvm 未做 SOC 故障注入**：当前只有 `lite_store` 模拟 Flash 测试，`lite_nvm` 的 `sd_flash_*` BUSY、SOC 事件延迟/丢失、超时和擦写失败仍需实机或宿主 stub 覆盖。
- **compaction 源地址**：整理时 `lite_store` 以 flash 内旧记录为 `sd_flash_write` 的 `p_src`（[lite_store.c](../EPD/storage/lite_store.c#L128)）；SoftDevice 文档未禁止，但需实机验证，不能只凭模拟 Flash 测试通过。
- **EPD_config_lite/lite_time 覆盖不完整**：`lite_time` 已有状态机/节流测试；`EPD_config_lite` 的 clear/type2 失败、active 写入中被 clear、掉电提交等仍缺宿主用例，P3 前补。
- **full BIN 变化**：+64 B 为版本特征/能力位代码换取统一身份，属 P1 预期差异；full 协议行为、存储格式、Keil 工程未变。
- **现场 DFU Gate 未完成**：仓库 Bootloader 审计通过（app_data_bytes=8192），但现场 UICR/BLD1 未读回，禁止据此向未核实设备写数据区。

## 4. Review 修复（2026-11-11 / 2026-11-12）

### 4.1 2026-11-11

- 将产品目标能力与当前可用能力分开；lite 版本特征仅公布 0x5003。未实现的扩展接口不再引导网页发起请求；这不代表已消除外置 Flash 依赖。
- Makefile 的 lite build/rebuild/default 仅构建应用；直接请求 merge_full/ota/flash/flash_full 在解析阶段拒绝，不再绕过 wrapper 进入 full 发布流程。full 入口保留。
- 修正四字节对齐后的快照为 892 B、追加空间为 2676 B、锚点每条 32 B，以及 RAM 分项总计 1144 B。寿命仍是待 P3 模拟和器件规格验证的估算。
- §1 表中 full 行是能力掩码修复前后的同一产物；lite 行已更新为当前能力掩码（0x5003）产物，hash 因而与修复前不同。后续能力位变化必须重测并更新。

### 4.2 2026-11-12（本轮）

- 修复 lite 编译：把 `DrawTodo`/`DrawTodoText`/`m_todo_ellipsis` 的**定义**也放进 `EPD_FEATURE_TODO` 守卫，避免 lite 下 `-Werror=unused-function`；lite GCC 重新 0 warning。
- 把 `lite_time_process()` 接进 main 主循环，解决“锚点永远不写”的漏接；同时删除 `cmd_sync_time_silent` 里重复的 `lite_time_sync`（`set_timestamp` 已记录一次）。
- `lite_time` 写失败修复：提交时只记 `writing_date`，成功后才更新 `saved_date`，避免失败后同日 3600 s 节流阻止 30 s 重试。
- 输出目录统一为 `_build_lite/`：更新 `build_lite.sh/.bat` 提示、`test_lite_profile.py`、`.gitignore`、P0/P1 文档；`test_lite_profile.py` 9 项恢复全绿。
- Keil lite 工程按 lite 源列表重新生成：生成器新增 replaced/added 源集与 `GUI_USE_EXTERNAL_FONTS=0`/`GUI_INCLUDE_INTERNAL_FONTS=1` define；parity 16 项全绿；uVision 实编 0 Error/0 Warning。
- 注册 `test_lite_store.c`、新增 `test_lite_time.c` 到 `run_host_tests.sh`；修复 `service_init_notify_fixture.c` 缺少 `MODE_CALENDAR` 导致的主机编译失败。
- 主机测试输出目录改为固定 `_build/host_tests`（不再随 profile 写到 `_build_lite/host_tests`），修复 Cygwin make 下测试进程的 `NtCreateDirectoryObject` 失败；`build.bat test`/`build_lite.bat build` 均恢复通过。
- P0 §2.6 记录头/页头布局同步到 `lite_store` 实现（header CRC offset 12；页头 magic/version/generation/commit）。

## 5. 2026-11-14 续实现

### 5.1 已落地

- TIME_STATUS：0xAC/20 B，首次扩展 GET 后订阅；保留初始 config/mtu/v 三段顺序，通知繁忙重试、断连清订阅。网页先分流 opcode，再处理 14 B 原始配置，校验状态与 generation。
- 广播：lite 禁用 SDK 自动断连恢复，由主循环统一启动 FAST、常驻 timeout=0、general discoverable；按需窗口 120 s。默认间隔 1000 ms，网页可配置 20–10240 ms（0.625 ms 单位）。断连后按配置恢复，当前连接不更改广播参数。
- 广播配置 type=2：内部 Flash 提交完成才 ACK，GET 返回保存值、实际应用值及 pending_apply；按需模式要求唤醒 GPIO 无冲突且普通配置已持久化。断连不撤销正在提交的保存，但丢弃旧连接 ACK；回复发布与请求提取采用临界区，避免断连竞争。
- 共用网页新增广播设置入口；lite 连接跳过不支持的标注/资源自动同步，隐藏不支持的时钟、待办模式按钮。完整资源编辑入口的能力控制仍需补齐。
- 旧标注兼容：WRITE 流式计算整包 CRC 后 A8/partition=3 拒绝；CLEAR 使用空包 CRC；GET 返回合法空 A2 流。非法 SET_TIME 内嵌模式不改变模式，正常校时仍生效。
- 存储补充部分擦除/写入后的恢复测试，配置异步 ACK/清除失败测试；外置 Flash CS 保持高，其他相关 GPIO 恢复默认输入；lite 维护节拍改为 10 s，电量检查采用 uptime。
- lite 外置资源事件处理裁剪；Keil 源列表同步加入广播模块。

### 5.2 当前 GCC 构建

| profile | BIN | text/data/bss | 静态 RAM（data+bss） | Flash 剩余 |
| --- | ---: | --- | ---: | ---: |
| full | 55,996 B | 55,776 / 220 / 9,232 | 9,452 B | 1,348 B |
| lite | 51,568 B | 51,368 / 200 / 6,360 | 6,560 B | 5,776 B |

lite 距 51,609 B 目标仅 41 B；距离 53,248 B 硬底线还有 1,680 B。静态 RAM 不代表含栈和运行时峰值的最终验收。

- lite BIN SHA256：`FFFC385BF777A398E485B0B41606D8A927289F467B512DCE6C1AE5A2B6A23CB3`。
- full BIN SHA256：`4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，与本轮修改前基线相同；full 余量低于 4 KiB 为已有情况。
- 当前能力位 `0x5C03`：新增 TIME_STATUS 与广播配置；年度表及完整存储能力仍不宣告。
- 本轮 GCC 双构建通过；最新 Keil 仅同步工程文件，未重新实编，不能沿用历史 Keil 结果作为本轮证明。
- 完整 `tests/run_host_tests.sh` 返回 `HOST_OK`，日志 `_build/lite_host_broadcast.log`；另补的断连前未处理请求/待发回复清理用例单独重编通过。网页 TIME_STATUS/广播通知 5 项通过，`git diff --check` 通过。宿主测试不替代 BLE 无线或电流实测。

### 5.3 仍需实现/验证

1. 年度节假日表：分块传输、校验、持久化、GUI 覆盖与网页入口；先裁剪剩余 full-only 依赖，为其留出容量。
2. SYSTEMOFF/复位/DFU 前的异步写入与锚点收尾；完整 SOC 故障注入、单页快照预算断言。
3. 源/符号消失清单、RAM 最坏峰值、网页所有不支持入口的能力控制及旧客户端实际解析器联测。
4. 实机断连再发现、Flash 擦写与 BLE/传图并行、按需 GPIO 唤醒、电流测量、现场 UICR/BLD1 与 full→lite 残留数据验证。未烧录设备。

## 6. 2026-11-15 年度表与关闭前收尾

### 6.1 本轮实现

- `lite_holiday` + `lite_holiday_transfer`：0x27/record=3，BEGIN/DATA/COMMIT/ABORT 和 GET；BLE 回调只复制 ≤244 B 帧，主循环做 CRC、HOL1 校验和异步提交。token、偏移、分块 CRC16、整包 CRC32、相同分块重试、30 s 会话过期、BUSY/通知重试均已实现。COMMIT 只在 Flash 成功后 ACK；失败保留旧表。断连释放未提交会话，已提交操作继续完成，旧连接回复不泄漏。
- 年表只存一个年度，≤366 项/748 B，年份约束取内置 CAL1 的 2026–2027。该年度作为完整覆盖表，未列日期不沿用内置调休；其他年度仍取内置数据。GUI 查询经真实 `calendar_resource_holiday()` 接入；提交成功时日历全刷一次，图片模式不刷屏。验证结果按记录 revision/CRC/长度缓存，避免每个日格、每个绘制页重复扫描整个表；不缓存跨整理的 Flash 指针。
- 年表借用 NVM 原有 staging，不另分配 748 B 缓冲；上传期间其他保存排队。type1–5 分别强制 14/5/9/748/8 B 上限，最大对齐快照 892 B；页头 16 B + 快照 + 整理余量 512 B 的编译期断言和实际写入边界检查已接入。
- 网页支持 JSON 预检、分块上传、提交后整表逐字节回读及 CRC 核验、导出已保存表。最小 MTU 20 可用；迟到的 DATA/GET 重试回复按偏移分流。能力位为 `0x5E03`，尚未提供的完整存储维护能力仍不宣告。
- NVM 日志复用的租借接口、空标注读取后端替换 full 标注解析/存储；lite 源列表移除 `todo_items.c`，GUI 内置字体路径不再引用 TODO 字号。Keil lite 已同步为 79 个源文件。
- 通过 SDK 电源管理 observer 延迟 SYSTEMOFF/显式软复位/DFU：停止接收新应用写入，主循环取消未提交上传，等待配置、已接受 Flash 操作和符合限频规则的日期锚点；其间继续处理 SOC/BLE 和看门狗。锚点提交失败保持运行并按原退避重试，不把失败当成功。WDT/掉电不能等待收尾，仍按 LAST_KNOWN/INVALID 恢复。`CFG_ERASE` 保持自身 tombstone 提交后复位的范围。
- 网页按能力禁用标注、待办和外置资源的设备操作，仍可本地编辑；lite 不绑定外置资源客户端。EPD-MIG1 导出保留基本配置并写合法空标注包。资源和缓存版本同步为 `20261115a` / `20261115-1`。
- 增加链接后符号守护 `tools/check_lite_symbols.py`，lite 构建自动拒绝 TODO、时钟显示、局刷、外置 Flash/字库实现符号；日期计时与只读 CAL1/旧命令应答适配器保留。

### 6.2 当前构建与验证

| profile | BIN | text/data/bss | 静态 RAM | Flash 剩余 |
| --- | ---: | --- | ---: | ---: |
| full | 55,996 B | 55,776 / 220 / 9,232 | 9,452 B | 1,348 B |
| lite | 52,884 B | 52,684 / 200 / 5,628 | 5,828 B | 4,460 B（7.78%） |

lite 通过 ≥4,096 B 硬底线，距底线余 364 B；比 ≤51,609 B 的 10% 目标多 1,275 B。**目标余量仍未达成，不视为最终 P2 容量验收通过**；后续容量优化须保持已确认功能。静态 RAM 不包含实际栈峰值。

- GCC 双构建、IRQ 检查、lite 符号检查通过；full BIN SHA256 仍为 `4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，与基线逐字节一致。
- lite BIN SHA256：`C41B2D21D31855E896AC0195BC3649235E8AAED0992B68981EE2A725B9C3C736`；最新构建日志 `_build/lite_final_review.log`。
- 完整宿主套件 `HOST_OK`：`_build/lite_host_complete.log`。新增年表测试覆盖真实日历查询、CRC/偏移/重复包、租借互斥、提交失败、整理/重挂载、MTU20 回读、断连提交与旧 token 隔离；关闭前 observer/pump 和锚点失败重试、限频另有生产函数提取测试。
- 后续针对性复测包括网页上传/回读、能力禁用、旧网页路径、Service Worker 资源一致性，以及源路径/parity/符号守护。网页组合测试 218 项通过，日志 `_build/lite_web_verified.log`；源路径/profile 10 项、Keil 工程 parity 16 项通过。本轮未实际编译 Keil，不能沿用历史实编结果。

### 6.3 仍需完成

1. 容量再缩减至 10% 目标；共享文件条件块/目标对象清单、RAM 栈峰值及最终资源预算核对。
2. `lite_nvm` 实际 SOC observer 的成功/错误/BUSY/延迟注入与 Flash 操作寿命模拟；当前主要以 store/NVM shim 验证，不能代替 SoftDevice 实机证据。
3. 实机 BLE 擦写并行、断连再发现/按需 GPIO、图片与复位/跨日交互、功耗、full→lite 残留数据和 DFU 收尾验证。
4. 现场 UICR/BLD1/Bootloader Gate、发布版本与升级/回退验证。未烧录设备，未进行电流测量或发布。

## 7. 2026-11-15 review 修复与容量优化

本节取代 §6.2 的当前容量与验证结果；前节保留为阶段记录。

### 7.1 已完成

- **年表通知背压**：即使旧 ACK 未发出，主循环仍处理 30 s 会话过期和 NVM 提交完成，释放 staging/owner。已完成提交使用独立 13 B 延迟回复，不覆盖在途回复；断连清空旧回复。日历更新不依赖 ACK 是否已发出，其他持久化操作不再被无通知额度的连接长期阻塞。
- **保存失败元数据**：配置和广播分别保留最后成功提交的 revision/CRC，失败尝试不能污染后续同内容去重 ACK。基本配置失败 A8 仍按原契约报告失败事务的元数据，供网页匹配。
- **年份范围降级**：lite 在 2026–2027 之外只显示公历，不显示错误农历、生肖、节日或节气倒计时；缺失农历/节气的整段组件连同固定文字一起隐藏。范围内公历日期对应农历 2025 年仍正常显示；2027 年末不能跨到无数据的 2028 年计算节气。full 路径保持原行为。
- **年表内容去重**：完整校验后按长度、整包 CRC 和逐字节内容与持久化表比较，新 token 的相同表直接返回原 revision/CRC，不新增写入和刷屏。
- **日历容量优化**：生成期校验 CAL1 后输出紧凑数据和 const 索引，lite 移除运行期 CAL1 目录解析及可变索引；标准 CAL1 参考数组保留供测试，lite 链接符号守护禁止其进入镜像。逐 section/逐字节测试验证两种表示一致，详情见基线 §2.11。
- **Keil 链接修复**：实际编译发现 GCC LTO 已消除的 `epd_todo_font_valid()` 仍引用 TODO 实现，补齐 `EPD_FEATURE_TODO` 守卫和模式检查守卫；full 生成产物保持相同。

### 7.2 最终构建结果

| profile / 工具链 | BIN 或代码数据口径 | text/data/bss | 静态 RAM | Flash 剩余 |
| --- | ---: | --- | ---: | ---: |
| GCC full | BIN 55,996 B | 55,776 / 220 / 9,232 | 9,452 B | 1,348 B |
| GCC lite | BIN 52,276 B | 52,076 / 200 / 5,516 | 5,716 B | 5,068 B（8.84%） |
| Keil lite | Code + RO + RW = 50,300 B | Code 37,920 / RO 12,276 / RW 104 / ZI 7,416 | 7,520 B | 不与 GCC BIN 口径混算 |

相对 §6.2，lite 净减少 BIN **608 B**、静态 RAM **112 B**，包含本轮修复新增代码。GCC lite 距 53,248 B 硬上限还有 **972 B**，距 51,609 B 的目标仍多 **667 B**；P2 的 10% 容量目标仍未通过。静态 RAM 不等于含栈的运行时峰值。

- lite BIN SHA256：`56A2859F91373DC6B178070822000F9DEC83E99F20C42A78AD936B0B22B894A7`；产物 `_build/lite_broadcast_review/nrf52811_xxaa.bin`，日志 `_build/lite_review_fixes.log`。
- full BIN SHA256：`4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，与本轮前基线一致；产物 `_build_review_full/nrf52811_xxaa.bin`，日志 `_build/full_review_fixes.log`。full 低于 4 KiB 余量是已有情况。
- uVision 5.38 / ARMCLANG 6.11 实际编译 lite **0 Error / 0 Warning**，日志 `_build/keil_lite_review_fixes.log`；AXF 通过 TODO/clock/partial/外置资源/重复 CAL1 参考数组符号检查。本轮未重编 Keil full。

### 7.3 回归证据与剩余限制

- 完整宿主套件通过 `HOST_OK`，日志 `_build/host_review_fixes.log`。其后紧凑索引和最终守卫改动分别补跑真实 GUI/字体/内置资源日历测试、年表传输/存储测试、TODO service pipeline 测试；均通过。
- 新测试覆盖通知长期背压时到期释放、BUSY ACK 前的提交完成、释放后其他 owner 可写、断连丢弃延迟 ACK、跨 token 内容去重，以及配置/广播失败后回退已保存内容的元数据。
- 真实 GUI 测试覆盖超范围公历渲染与农历区域留空、有效年份的农历文字、农历跨公历年和节气跨年；紧凑 section 数据与标准 CAL1 逐字节一致及读取边界。
- 生成器测试 16 项、构建 parity 16 项、profile 10 项、符号守护 2 项、生成资源/Keil 工程一致性检查通过。GCC full/lite 构建通过，full SHA256 一致。
- 仍需：10% 容量目标、源码条件块/目标对象清单和栈峰值、真实 SOC observer 故障注入/寿命验证，以及 §6.3 的无线、功耗、关闭前收尾和现场 DFU Gate。宿主测试与 Keil 编译不代替实机证据；本轮未烧录或发布。

## 8. 2026-11-16 重复刷新与内部字体路径优化

本节取代 §7.2 的当前容量数据。未修改已确认的功能、版式、默认广播间隔、Flash 分区或升级布局。

### 8.1 行为与实现

- lite 断连不再无条件提交一次全刷。校时、配置、年表已有的显示队列和失败重试保留；中断传图仍可恢复日历，图片模式保持屏幕画面。full 保持旧路径。
- lite 已有效校时且日期未变时，SET_TIME/静默校时正常更新 RTC 和时间状态，不强制重绘。清除 SYNC、日期前后跳转、切模式、尚未成功显示的日期和失败重试仍经原调度器刷新；非法内嵌 mode=2–5 不改变模式。
- `u8g2_font` 增加内部字库专用路径：不链接外置读回调/256 B 字节缓存/多源缓存元数据及 SPI I/O 重试；保留单字体 glyph 查找缓存、现有三套完整字模和缺字行为。full 的外置字体路径和结构布局不变。
- 资源生成器 1.2.0 从已编码模板自动生成 token 位集，lite 只保留实际使用的绑定计算。布局增加 token 后重新生成会自动恢复对应分支，不维护手写白名单；日格节气/节日查询仍保留。
- 符号守护精确禁止 `Init_Partial`/`Refresh_Partial`/`Diff_Push` 等局刷入口，允许全刷分页写入共用的 `UC8179_SetPartialRamArea`，包括 LTO 后缀。其余 TODO/时钟显示/外置存储/冗余 CAL1 守护不放宽。

### 8.2 构建结果

| profile / 工具链 | BIN 或代码数据口径 | text/data/bss | 静态 RAM | Flash 剩余 |
| --- | ---: | --- | ---: | ---: |
| GCC full | BIN 55,996 B | 55,776 / 220 / 9,232 | 9,452 B | 1,348 B（已有情况） |
| GCC lite | BIN 51,908 B | 51,708 / 200 / 5,180 | 5,380 B | 5,436 B（9.48%） |
| Keil lite | Code + RO + RW = 49,820 B | Code 37,440 / RO 12,276 / RW 104 / ZI 7,072 | 7,176 B | 不与 GCC BIN 混算 |

相对 §7，GCC lite BIN 减少 **368 B**、静态 RAM 减少 **336 B**；Keil lite Code + RO + RW 减少 **480 B**、静态 RAM 减少 **344 B**。GCC lite 距 53,248 B 硬上限还有 **1,340 B**，距 51,609 B 的 10% 目标仍多 **299 B**；仍不能宣布 P2 最终容量验收通过。静态 RAM 不代表栈峰值；本轮没有电流实测数据。

- GCC lite SHA256：`D59034773F74896161EEDACA216212181DC53BC30932031F11499664904731C0`，产物 `_build/opt_20261116/nrf52811_xxaa.bin`，日志 `_build/opt_20261116.log`。
- GCC full SHA256：`4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，与 §7 基线一致；产物 `_build/opt_20261116_full/nrf52811_xxaa.bin`，日志 `_build/opt_20261116_full.log`。
- Keil lite 0 Error / 0 Warning，日志 `_build/keil_opt_20261116.log`，AXF 通过 lite 符号守护。本轮没有重编 Keil full。

### 8.3 回归与后续

- 三套内置字体遍历全部 BMP code point，对照共享路径验证 glyph 存在性、宽度、偏移和绘制指令流；摘要均为 `7c7e0728`，并验证 lite 拒绝外置源时不调用回调或替换有效内部字体。
- 真实 GUI 对照通用绑定路径，覆盖 2026–2027 全部 24 个月、两种 SYNC 状态和七种周起始设置；完整黑/红页数据摘要均为 `d247284a`。同时保留超范围公历降级测试。
- 断连回归覆盖无变更、已排队、已显示/失败标志、中断传图、图片保持及超时；校时回归直接执行生产命令和 timer，覆盖同日重复、SYNC、日期前后跳转、非法内嵌模式、失败重试及图片保护。
- 新 `test_lite_nvm.c` 直接编译生产 NVM 适配层和 store，只替换 SDK 调用、observer 登记及宿主 Flash 读视图；注入 BUSY、立即错误、SOC 异步错误、延迟/无关 SOC 事件，验证对齐/字计长、源缓冲不可变、单操作、owner 正确领取和重启读回。最大五类记录快照下连续 1,000 次锚点写入及整理通过，A/B 擦除计数为 6/5；这只是模拟工作负载，不能当作最坏日写入量或器件保证寿命。
- 完整宿主回归通过 `HOST_OK`（退出码 0），日志 `_build/host_opt_20261116_final.log`；含新增 NVM/断连/校时/字模/GUI 等价回归、17 项资源生成器测试、16 项构建 parity、生成资源及 Keil 工程一致性检查，以及 full 外置字库故障和 TODO/时钟渲染测试。
- 后续仍需：10% 容量目标、各压力场景耐久模型与器件寿命依据、源码条件块/目标对象清单、实际栈峰值；GPIO/SPI 按操作持有及 BUSY 可睡眠等待须分别配合生命周期回归和实机积分电荷验证。无线并行擦写、关闭前收尾、外置 Flash 残留/禁用状态、广播功耗与现场 DFU Gate 尚未完成。未烧录或发布。

## 9. 2026-11-16 BUSY 睡眠等待复核

本节容量取代 §8；仍保留相同功能、默认参数、字库、分区和升级布局。未烧录或发布。

### 9.1 改动与边界

- lite 的 `EPD_WaitBusy` 在主上下文启动名义 10 ms 周期的独立 RTC app_timer，然后通过 `nrf_pwr_mgmt_run()` 使用 SDK/SoftDevice 事件等待，替换等待期持续 CPU 忙等。回调只提供唤醒，不操作屏幕、不执行嵌套调度器；每 500 ms 喂狗、原超时和中断取消仍保留。
- 先启动定时器再复查 BUSY；入睡前恰好释放/取消时仍由周期唤醒兜底。所有已启动路径退出时停止定时器；取消与 BUSY 同一唤醒释放时返回失败，防止被当作准备成功后继续写图。
- ISR、PRIMASK/BASEPRI/FAULTMASK 屏蔽、APP_TIMER_CONFIG_USE_SCHEDULER=1、USE_SYSVIEW 分析构建，以及创建/启动失败时退回原 1 ms 轮询；分析构建与 main 一致保持 DWT 周期计数时间轴。核查本地 SDK `app_timer2.c` 发现 START 入队失败前已修改 end_val，直接重试会假成功；失败后停止并锁定轮询，STOP 失败也禁止重用不确定队列状态的 timer。创建失败可安全重试。
- full 保留原代码路径。未调整 GPIO/SPI 连接引用、面板复位/放电/睡眠延时、LFCLK、DC/DC 或广播间隔；实机电流收益尚未测量。名义周期不是硬件实时延迟保证，还需计入 RTC 量化及中断延迟。

### 9.2 构建与验证

| profile / 工具链 | BIN 或代码数据口径 | text/data/bss | 静态 RAM | Flash 剩余 |
| --- | ---: | --- | ---: | ---: |
| GCC full | BIN 55,996 B | 55,776 / 220 / 9,232 | 9,452 B | 1,348 B（已有情况） |
| GCC lite | BIN 52,124 B | 51,884 / 240 / 5,180 | 5,420 B | 5,220 B（9.10%） |
| Keil lite | Code + RO + RW = 49,708 B | Code 37,296 / RO 12,276 / RW 136 / ZI 7,088 | 7,224 B | 不与 GCC BIN 混算 |

GCC lite 相对 §8 增加 216 B BIN、40 B 静态 RAM，用于可睡眠等待及错误兜底；硬上限 53,248 B 仍有 1,124 B 空间，10% 目标还差 515 B。Keil 的优化结果不同，Code + RO + RW 减少 112 B、静态 RAM 增加 48 B。不以 BIN 变小作为本轮低功耗改动的目标或功耗证据。

- GCC lite SHA256：`A56731B88308B182F96F18B9FC223E6CABF863E7CAF0B844B00372C1BFEFBF58`；产物 `_build/review_20261116_busy/nrf52811_xxaa.bin`，日志 `_build/review_20261116_busy.log`。6 个强 IRQ、lite 符号守护及 4 KiB 余量检查通过。
- GCC full SHA256：`4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，与 §8 基线一致；日志 `_build/review_20261116_full.log`。
- Keil lite 0 Error / 0 Warning，AXF 通过 lite 符号守护，日志 `_build/keil_review_20261116_busy.log`。本轮未重编 Keil full。
- 新 `test_busy_wait.py` 直接抽取生产等待函数和 timer 助手，执行 full、lite、scheduler 回调及 USE_SYSVIEW 配置；覆盖已经释放/已取消、先启动后复查、同一唤醒取消与释放、BLE 提前唤醒、40 ms/65,535 ms 超时、24-bit RTC 回绕、500 ms 喂狗、连续等待 timer 复用、创建/启动/停止失败及四种不可睡眠上下文。SDK 错误 stub 模拟 START 失败时先改变 timer 状态，验证不会再次误睡。软件模拟不代替实机 BLE/功耗和中断最坏延迟验收。
- 完整宿主回归 `HOST_OK`，退出码 0，日志 `_build/host_review_20261116_busy.log`；包括 BUSY 新回归、真实 NVM 故障注入、字体/GUI 等价、网页协议与 full 时钟/TODO 测试。随后补充 USE_SYSVIEW 条件并单独重跑上述四种 BUSY 配置全部通过；重新构建 GCC full/lite 与 Keil lite 后尺寸和生产 BIN 哈希均保持本节记录。`git diff --check` 通过，仅有既有 resource_layout.h 换行提示。

### 9.3 后续优先级

GPIO/SPI 按操作持有需要把 INIT、首块准备/RESTART、连续传图、REFRESH/SLEEP、超时及断连清理作为一个生命周期修改，避免只删连接 Init 后首块永远被拒绝，或在图层之间断电丢面板 RAM。下一轮应先补上述实际服务状态机测试，再实施租用变更。其后补各写入负载耐久模型、栈水位及剩余容量优化；实机验证 BUSY 等待时广播/连接、传图中断与全刷电荷，保留现场 DFU Gate。

## 10. 2026-11-16 关闭失败与显式休眠收尾

本节取代 §9 的当前容量数据，对应 [差距复核 A1/A2](lite-gap-review-20261116.md)。仍不改变已确认的日历/图片范围、默认广播、分区和升级布局。未烧录或发布。

### 10.1 行为

- 关闭前时间锚点采用最佳努力：首次关闭准备后，新锚点提交窗口为 10 秒；已明确失败的锚点不再重试，也不因后续跨日重新写入。保留上一已提交日期；下次非上电启动仍按 LAST_KNOWN 提示校时，不伪报最新日期已持久化。正常运行仍按原 5 秒去抖、30 秒合并和 3600 秒限频/失败退避处理。
- NVM 适配层对持续 `NRF_ERROR_BUSY` 的未受理 SDK 命令设置 10 秒准入重试期限，之后向原 owner 返回失败，由原配置/广播/年度表/锚点流程领取处理。期限按单调 uptime 计算并覆盖回绕；实际处理时刻还受维护节拍和中断延迟影响。
- **已受理**的 SDK 擦写不使用人工完成/超时取消：源缓冲、owner 和关闭等待保持到真实 SOC 完成/错误事件，哪怕超过准入期限。关闭前锚点失败采用旧日期恢复语义；配置保存仍通过原失败 ACK 报错，不生成成功 ACK。若已受理操作永远没有完成事件，本轮没有强行关闭策略，仍需设备故障诊断与实机验收。
- 用户 `SYS_SLEEP` 要求有效且不冲突、已持久化的唤醒 GPIO；配置输入后须读到低电平，避免当前高电平导致进入 SYSTEMOFF 后立即唤醒。不满足时保留运行并尽力发 `sleep=invalid`（13 B 文本，不占 14 B config 或新二进制 opcode）。这是软件合法性检查，不能替代接线验证；临界低电直接关机不受用户命令的唤醒条件限制。
- lite 的 `sleep_mode_enter()` 先登记 SDK 关闭请求，不在调用者（可能是 GUI 最终刷新内部）执行面板收尾。主循环等待当前操作返回和存储收尾后，休眠已有面板、清空实例并释放连接 GPIO/SPI 引用；失败 INIT 仅有引用也能释放，无实例不重新初始化屏幕。最后再设 ready 并继续 SDK 关闭，避免提前被 observer 放行。full 保持原路径。

### 10.2 验证与容量

| profile / 工具链 | BIN 或代码数据口径 | text/data/bss | 静态 RAM | Flash 剩余 |
| --- | ---: | --- | ---: | ---: |
| GCC full | BIN 55,996 B | 55,776 / 220 / 9,232 | 9,452 B | 1,348 B（已有情况） |
| GCC lite | BIN 52,412 B | 52,172 / 240 / 5,192 | 5,432 B | 4,932 B（8.60%） |
| Keil lite | Code + RO + RW = 50,444 B | Code 38,032 / RO 12,276 / RW 136 / ZI 7,096 | 7,232 B | 不与 GCC BIN 混算 |

相对 §9，GCC lite 增加 288 B BIN、12 B 静态 RAM；硬上限 53,248 B 仍有 836 B 空间，10% 余量目标尚差 803 B，不能宣称 P2 最终容量通过。

- GCC lite SHA256：`68CA02E09E432EE7430ED8484B0F6C25C8649ADA64C47934DC9E7198DFD83186`，产物 `_build/close_20261116/nrf52811_xxaa.bin`，日志 `_build/close_20261116.log`；6 个强 IRQ、lite 符号守护与 4 KiB 余量检查通过。
- GCC full SHA256：`4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，与基线一致，日志 `_build/close_20261116_full.log`。
- Keil lite 0 Error / 0 Warning，AXF 通过符号守护；日志 `_build/keil_close_20261116.log`。未重编 Keil full。
- `test_lite_time.c` 增加关闭前写失败后持续 100 次/跨日不再重试、准入期限及 uptime 回绕、已受理写超过期限仍等待、同日限频测试。普通运行失败重试测试保留。
- `test_lite_nvm.c` 继续执行生产 store/SDK observer 适配层，新增持续 BUSY 到期失败、旧记录保留、uptime 回绕和已受理 I/O 超过 100 秒不伪完成；原 1,000 次整理、延迟 SOC 与缓冲不变性仍通过。
- 新 `test_lite_sleep.py` 执行真实命令、休眠入口、最终收尾和 GPIO 合法性函数，覆盖 full/lite、默认禁用/保留/冲突/未保存/当前高电平/有效唤醒脚、延迟与重复收尾、失败 INIT、无 GPIO 引用及临界低电路径。`test_lite_shutdown.py` 验证准备完成前不提前置 ready。
- 完整宿主回归 `HOST_OK`、退出码 0，日志 `_build/host_close_20261116.log`；含上述新场景、实际 NVM/SOC 故障注入、GUI/字模/网页、构建 parity/生成资源及 full 时钟/TODO 渲染和故障回归。`git diff --check` 通过，仅有既有 resource_layout.h 换行提示。

### 10.3 剩余

屏幕外设随 BLE 连接保持、网页连接强制 INIT、连接空闲策略、广播和永久坏屏退避仍待实现；关闭时释放外设不等于已经实现按操作租用。还需容量目标、RAM 峰值/耐久模型、按需唤醒接线/整机功耗/无线并发和现场 DFU Gate 验收。

## 11. 2026-11-16 业务空闲断连

本节取代 §10 的当前容量和 A4 空闲策略状态。用户已确认允许空闲自动断开、操作时手动重连；三版方案、Git 历史证据、跨领域参考和反方校验见 [本轮评估](lite-idle-review-20261116.md)。没有实施 GPIO/SPI 按操作持有或延迟网页 INIT，也没有改动广播默认值、full 运行策略或发布 Gate。

### 11.1 实现

- lite 连续约 120 秒无设备业务且无在途操作时，由主循环请求断开。用单调 uptime；复用现有维护事件，不新增高频 timer。从忙态转为空闲时重新起算完整窗口，避免长操作完成后立即断开。
- 传图/首块准备、INIT、命令/显示队列、设置/NVM/年度表事务和待回复状态阻止断开；NVM 完成但结果未被 owner 领取也算忙。复用原通知计数等待 HVN_TX_COMPLETE，保护已入 SDK 队列的最后 ACK。
- DFU 准备和关闭期间不执行 idle worker。仅 SDK 请求成功/已在断开中时登记请求；错误等待新窗口再试，不热重试或 fatal reset。只有真实 BLE 断连事件才取消会话，主循环沿用原清理释放 GPIO/SPI、恢复广播。
- 能力新增 bit 13，lite 实际公布 `0x7E03`，full 仍为 `0x10FF`。不新增通知 opcode/NVM 字段。网页仅对新能力提示空闲断连和手动重连，旧 full/lite 文案保持；不自动重连，不误报每次断连都是空闲超时。
- 自动断连不是 SYSTEMOFF，VALID 日历计时继续；常驻模式恢复广播，按需模式开放原 120 秒窗口，随后仍需 GPIO 唤醒。前端本地编辑不发保活包，长时间编辑后需重连再传图。

### 11.2 验证与容量

| profile / 工具链 | BIN 或代码数据口径 | text/data/bss | 静态 RAM | Flash 剩余 |
| --- | ---: | --- | ---: | ---: |
| GCC full | BIN 55,996 B | 55,776 / 220 / 9,232 | 9,452 B | 1,348 B（已有情况） |
| GCC lite | BIN 52,732 B | 52,492 / 240 / 5,204 | 5,444 B | 4,612 B（8.04%） |
| Keil lite | Code + RO + RW = 50,940 B | Code 38,528 / RO 12,276 / RW 136 / ZI 7,104 | 7,240 B | 不与 GCC BIN 混算 |

相对 §10，GCC lite 增加 320 B BIN、12 B 静态 RAM；至少 4 KiB 的硬余量仍满足，离硬上限只剩 516 B，距 10% 目标仍多 1,123 B。不能再无预算地叠加复杂电源状态机，也不能把本轮变化写成容量优化或实测功耗下降。

- GCC lite SHA256 `FA7696502BA8497863B71D3401BFD0D2A38131C224B45A0C94B11AE412AAE2E4`；产物 `_build/idle_20261116/nrf52811_xxaa.bin`，构建日志 `_build/idle_20261116.log`。6 强 IRQ、lite 符号与 4 KiB 余量守护通过。
- GCC full SHA256 `4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，与之前基线一致；日志 `_build/idle_20261116_full.log`。
- Keil lite 0 Error / 0 Warning，AXF 符号守护通过；日志 `_build/keil_idle_20261116.log`。未重编 Keil full。
- 完整宿主回归 `HOST_OK`，日志 `_build/host_idle_20261116.log`。新 `test_lite_idle.py` 执行实际 idle worker、连接入口和共享 idle 判定，覆盖阈值/计时回绕、全部在途状态、SDK 已入队通知排空、重新连接及失败退避；网页增加三组断连提示/旧设备/内部重试回归。真实广播、年度表、NVM 模块补 busy 状态断言。
- 完整回归后进一步补忙→闲转换重新计时，并增加“完成待领取”NVM 断言；这两项定向回归再通过，随后重建 GCC lite/Keil lite，最终容量如上。未改动绘制算法/图片格式，未重复无关渲染测试。

### 11.3 后续与限制

连接窗口内的 GPIO/SPI/面板实例仍按连接持有，网页仍 INIT；A3 尚未实施。A4 的空闲回收已实现，动态连接参数尚未实现。A5 永久坏屏/广播错误退避仍待做；坏屏每 30 秒重试可能一直刷新 last_busy，使连接无法进入空闲期限，不宣称所有故障下均可限时断开。

功耗收益必须测量广播/连接事件电荷及重连成本；短广播间隔可能抵消收益。仍缺真实无线/Flash 并发、长传图/双图层/边界断连、按需唤醒接线、RAM 峰值/寿命和现场 DFU 验收。本轮没有烧录、发布或测量电流。

## 12. 2026-11-17 架构复核与日历故障长冷却

三版架构评审、历史证据、运行约束、反方校验及 B0–B4 顺序见 [架构再评审](lite-architecture-review-20261117.md)。同仓库双 profile 和共享网页继续保留；推荐逐步集中产品策略、按操作持有外设。本轮只实施日历自动刷新失败的长冷却，没有修改连接外设生命周期、默认广播、传图格式或 NVM 布局。

### 12.1 行为与边界

- lite 自动日历显示失败的间隔为 `1、5、15、30、300、900、3600` 秒，饱和后每小时一次探测；不新增 timer 或状态对象。
- 成功显示、已有显式请求与日期变化继续调用原 reset 路径，故障恢复不会被永久禁用。自动恢复的代价是可能等待较长探测间隔；用户可显式请求提前重试。
- 全屏 GUI 重试与图片首块准备、广播启动错误不是同一路径。后两者仍待联动；不能把本轮写成 A5 全部完成，或所有异常下空闲连接都能限时回收。
- `test_display_retry.py` 执行实际四个重试函数、双 profile 编译，覆盖精确 deadline、uint32 回绕、饱和、重置，以及每 10 秒维护、持续立即失败且不重置的 24 小时模拟。full 2,882 次、lite 30 次；只是失败尝试次数证据，不是电流/续航比值。

### 12.2 构建与验证

| profile / 工具链 | BIN 或代码数据口径 | 静态 RAM | Flash 剩余 |
| --- | ---: | ---: | ---: |
| GCC full | BIN 55,996 B；text 55,776 / data 220 / bss 9,232 | 9,452 B | 1,348 B（已有情况） |
| GCC lite | BIN 52,732 B；text 52,492 / data 240 / bss 5,204 | 5,444 B | 4,612 B（8.04%） |
| Keil lite | Code 38,544 / RO 12,292 / RW 136 / ZI 7,104；Code+RO+RW 50,972 B | 7,240 B | 不与 GCC BIN 混算 |

GCC lite 容量与 §11 相同，内容哈希改变；仍只有 516 B 的增长空间可守住 4 KiB 硬余量，距离 10% 目标仍多 1,123 B。Keil Code+RO+RW 增加 32 B，RAM 不变。

- GCC lite SHA256 `F401F397AD5567C149B8E1655B0E9627B2488D8B1464BB240915A18D72A0480E`，产物 `_build/architecture_20261117_lite/nrf52811_xxaa.bin`，日志 `_build/architecture_20261117_lite.log`；IRQ、lite 符号与硬余量守护通过。
- GCC full SHA256 `4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，与基线相同；日志 `_build/architecture_20261117_full.log`。
- Keil lite 0 Error / 0 Warning，AXF 符号守护通过；日志 `_build/keil_architecture_20261117.log`。未重编 Keil full。
- 完整宿主回归 `HOST_OK`、退出码 0，日志 `_build/host_architecture_20261117.log`。含新增重试策略、原显示/时钟/TODO 故障和断连回归、lite idle/时间/NVM/关闭路径、网页协议/能力/PWA 回归、渲染等价与构建检查；定向 `test_lite_sync_refresh.py`、`test_lite_idle.py` 也通过。此前完整 687 项网页回归证据另见 `_build/shared_web_all_final_20261117.log`，不将其与本轮宿主脚本覆盖范围混算。
- `git diff --check` 通过。没有烧录、发布或实际电流测量。

### 12.3 后续顺序

先评估可证明的冗余和静态特化以留出容量，再实施屏幕按操作持有与网页延迟 INIT 的联合生命周期；图片准备/广播错误纳入独立故障策略。其后按测量结果决定 deadline 调度/连接参数优化，并评估将内置历法覆盖窗口扩到可验证的更长范围。RTC/WDT 连续性、双图层面板 RAM、已受理 Flash 完成与 full 基线均为不可破坏的出口。

## 13. 2026-11-17 屏幕按操作持有与网页延迟 INIT

对应架构 B2 / 差距 A3，软件实现完成，真机验收尚未完成。用户已授权通过 J-Link 烧录并用共用网页和摄像头循环验证，且确认目标是前方显示西瓜图片的大屏。

### 13.1 实现与不变量

- lite 普通连接不取得屏幕 GPIO/SPI 引用，也不闪连接 LED；普通命令队列取消 GPIO 前置门控。共享网页 v2.3.5（资源 20261117b / 缓存 20261117-2）对 Lite 产品跳过连接 INIT，传图仍显式 INIT，full / 旧 1 B 身份保留原连接流程；不新增协议命令或能力位。
- 复用已有 `gpio_connection_ref` 作为 lite 操作引用。INIT、首次图片准备与需要面板的命令在主循环取得，双图层、RESET_TRANSFER 以及 CLEAR(false) 之间保持 RAM；REFRESH、CLEAR(true)、SLEEP、失败、超时、断连和最终关闭释放。GUI 完成退还自己的引用，即便 BLE 仍连接也可关 SPI/EN。
- 没有 INIT 的兼容首块：无引用时先验证载荷长度、总块数和 CRC，ISR 只登记准备并回 RESTART；主循环成功后重传块 0。非零首块、无效总数和坏 CRC 不开启硬件。准备失败清 pending 并释放引用，不在主循环自主无限 init；发送端仍可重新提交有效首块。
- 连接代次检查继续防止旧请求提交新连接的模式。30 秒空闲回收未用 INIT / 中断传图；仅 INIT 到期不额外重绘日历，图片模式保持屏幕。面板最终 sleep 期间保留忙态门控，ISR 到来的图块回 RESTART，不写正在休眠的面板，返回后恢复原忙态。
- lite 在配置加载和最后退还引用后将 active-high EN 保持输出低；旧 EN 映射释放，其他屏幕脚退回 DEFAULT，禁用 EN 不访问。该契约来自当前 HAL 高电平使能语义，板级电流和接线仍须实测。

### 13.2 构建与验证

| profile / 工具链 | BIN 或代码数据口径 | 静态 RAM | Flash 剩余 |
| --- | ---: | ---: | ---: |
| GCC full | BIN 55,996 B；text 55,776 / data 220 / bss 9,232 | 9,452 B | 1,348 B（已有情况） |
| GCC lite | BIN 53,004 B；text 52,764 / data 240 / bss 5,188 | 5,428 B | 4,340 B（7.57%） |
| Keil lite | Code 38,816 / RO 12,292 / RW 136 / ZI 7,104；Code+RO+RW 51,244 B | 7,240 B | 不与 GCC BIN 混算 |

相对 §12，GCC lite BIN 增加 272 B，静态 RAM 减少 16 B；仍满足 4 KiB 硬余量，但只剩 244 B 可增长，距离 10% 目标还差 1,395 B。后续扩展必须先处理容量。

- GCC lite SHA256 `1FDCDC527B4D2640658E437E011C09AB5E15E6FEF07AAD5E579287030C9A29B9`；产物 `_build/panel_lease_20261117_lite/nrf52811_xxaa.bin`，日志 `_build/panel_lease_20261117_lite.log`，IRQ / lite 符号 / 硬余量守护通过。
- GCC full SHA256 `4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`，BIN / RAM 与基线相同，日志 `_build/panel_lease_20261117_full.log`。Keil lite 0 Error / 0 Warning，日志 `_build/panel_lease_20261117_keil.log`；未重编 Keil full。
- 完整宿主回归 `HOST_OK`，日志 `_build/host_panel_lease_20261117.log`；完整网页 Node 回归 687 / 687，日志 `_build/web_panel_lease_20261117.log`。随后补最终 sleep 忙态保护，再通过实际生命周期、双 profile 断连/关闭和 EN 停放定向测试，重建 GCC / Keil lite；未重复不受影响的整套网页/渲染回归。
- 新 `tests/test_lite_panel_lease.py` 执行生产函数，验证无 INIT 首块、CRC/总数拒绝、ISR 无初始化、黑红两平面不中断、反复上传、CLEAR(false)/true、INIT ACK 背压、30 秒释放、失败不自主重试、初始化中断连以及休眠期间插入图块的竞争。HAL 部分双 profile 检查引用平衡、EN 低电平、换脚释放与 0xFF 禁用。

### 13.3 真机准备与阻塞

本节保留当时状态；后续已实际烧录、读回并连接网页，见 §14。

已通过工作 DLL `C:\Program Files\SEGGER\JLink_V876\JLink_x64.dll` 读取目标 nRF52811（192 KiB Flash / 24 KiB RAM），备份完整 Flash 和 UICR 至 `_build/hardware_20261117/before-code.hex`、`before-uicr.hex`，审计记录 `device-audit.json`。BLD1 与 UICR 确认应用起点 0x19000、Bootloader 0x29000、数据区 8 KiB、备份设置 0x2E000、设置 0x2F000；现场 DFU application_version 为 170（0xAA），不能按当前 APP_VERSION 0x21 直接降低升级计数。

尚未擦除或烧录设备。下一步需生成保留现场升级计数的开发用 CRC settings，严格检查仅包含应用与两页 settings，保留 SoftDevice / Bootloader / UICR / 内部数据，再烧录校验。该开发烧录不等于 DFU 发布验收。

电脑浏览器原先打开本地 `file:///.../html/index.html`。在为实测打开独立标签页时，Computer Use 返回“无法足够可靠地确定当前浏览器 URL 以执行策略”，停止本轮界面操作。已停止所有后续 UI 输入，尚无本轮日历、图片或无线真机通过证据。后续在工具恢复后以可识别的本地 HTTP 页面继续；不得将软件测试或摄像头里的旧画面算作本轮实测。

仍缺实际电流、无线/Flash 并发、RAM 峰值、现场 DFU 和长期日历维护验收；本轮没有发布。

## 14. 2026-11-17 浏览器、J-Link 与相机逐项验证

按用户要求依次验证三条工具链。J-Link 已实际烧录 §13 的 GCC lite 开发镜像；相机已看到前方西瓜大屏；网页已成功连接和识别 Lite。随后再次遇到浏览器工具的 URL 识别策略阻塞，日历实际刷新未确认，完整功能验收仍未完成。

### 14.1 浏览器与蓝牙

- 通过 Computer Use 的 `@oai/sky` 成功选中并激活 Chrome，读取当前共用网页 v2.3.5，点击切换“图片工作台”及“设备连接”，可读取屏幕与控件。
- 本轮仍使用现有 `file:///D:/Desk/hema/he-ma_n-rf_-epd/html/index.html` 页面。蓝牙设备选择窗口可打开；其中的无障碍元素索引一次提示不在缓存中，重新观察后用截图坐标成功选择设备。
- 通过目标芯片 FICR DEVICEADDR `0xBB113AA9` 核对当前固件生成的设备名 `NRF_EPD_3AA9`，随后成功连接。网页显示固件 `0x21`、`Lite 精简版`、电压 `3301 mV`；只保留连接/图片导航，时间状态、广播配置和年度表范围可读取。现场另有多个 NRF_EPD 广播，不能仅凭旧网页历史名称选择设备。
- 初始连接完成约 10:20:13，10:22:13 网页收到断连并显示空闲省电提示。手动重连前两次报 `Connection attempt failed`，既有重试流程随后成功；是否为无线/Windows 栈或固件时序尚未归因，不能记为重连完全稳定。
- 紧接着点击“日历模式”时，工具返回 `Computer Use has been stopped ... could not determine the current browser URL ... enforce policy`。已停止所有后续 UI 输入；命令是否送达未知，未获取刷新后相机画面，不将该操作记为通过。阻塞发生在工具 URL 识别/策略检查，浏览器基础操作和 BLE 首次连接已有成功证据；工具内部失败原因仍不明确。

### 14.2 J-Link 实际编程与保护范围

- 探针 SNR `23121302`、`nrfjprog` 配合 `C:\Program Files\SEGGER\JLink_V876\JLink_x64.dll` 工作正常。芯片 nRF52811，Flash 192 KiB / RAM 24 KiB；应用向量、现场设置可读。
- 使用 `nrfutil settings generate` 生成开发用 CRC settings，DFU application version 保持 `170 / 0xAA`、Bootloader version 1、settings version 2。该版本计数独立于网页看到的 APP_VERSION 0x21，本次没有发布 OTA 包。
- 本机 `nrfutil` 显式传 `--backup-address` 时异常报告 backup disabled；移除该参数、沿用默认相邻页后，生成结果经地址和内容审计确认同时包含 `0x2E000` 与 `0x2F000`，没有修改发布脚本。
- 合并镜像 `_build/hardware_20261117/lite-dev-jlink.hex`，SHA256 `344EFB21697EB03C6879B02C5756BBF38D376CFA519555BA8A19CCD00BE2659C`。应用 `0x19000..0x25F0B`，设置仅两页，应用 BIN SHA256 仍为 §13 的 `1FDCDC527B4D2640658E437E011C09AB5E15E6FEF07AAD5E579287030C9A29B9`。
- 执行 halt → `--program --sectorerase --verify` → 读回完整 Flash/UICR → 独立比对 → reset/run，均成功。编程日志 `lite-dev-program.log`；比对报告 `lite-dev-flash-verified.json`：应用/settings 内容匹配，允许页以外的 Flash 完全不变，UICR 完全不变。烧录时保留 SoftDevice、Bootloader、内部数据区；应用启动后的正常 NVM 写入另计。
- 一次空闲/断连边界采样为 GPIO OUT `0x1000`、DIR `0x1080`、P0.07 PIN_CNF `3`、SPI0 ENABLE `0`，符合 EN 输出低、外置 CS12 高和 SPI 禁用；随后网页已经显示断连，不能据此证明整个连接期间状态，更不能当作电流测量。

### 14.3 相机与剩余验证

已通过工具激活 Windows 相机并读取预览，清楚看到用户指定的前方西瓜大屏，无需拍照文件或人工上传截图。烧录复位后的首次观察仍是西瓜画面；图片模式保留画面的结果与需求相容，但没有用这张旧画面证明新固件刷新正确。

目前卡在浏览器工具 URL 识别环节；下一步在该环节恢复后确认日历命令、前方大屏对应关系和新画面，再验证双图层上传、重复传图、设置持久化、复位时间状态、空闲重连及低功耗外设生命周期。尚未完成真机全功能验收、实际电流、RAM 峰值或 DFU 升级验收。

## 15. 2026-11-17 年度表在线同步与 Lite 回读时序实测

后续通过 Computer Use 的原生 Chrome 截图坐标输入，成功操作本地 HTTP 网页和蓝牙选择框；§14 的 URL 识别阻塞在本次操作中未重现。网页 v2.3.7，设备 `NRF_EPD_3AA9`、APP_VERSION `0x21`、3308 mV，仍使用 §13 / §14 已烧录镜像，未再次烧录。

共享网页增加年度表在线获取，独立功能设计、数据来源及提交边界见 [china-holidays-web.md](china-holidays-web.md)。公共 Full 基线功能已单独提交到 `feat/china-holidays-web` 的 `bfc3045`，未推送，不包含 Lite 固件；以下 HOL1 复用、去重及等待期限修复留在 Lite 工作区。

### 15.1 实测问题与修复

首次 2026 年表在 15:16:50 已收到 COMMIT 成功确认，但后续 GET 等待主循环完成日历全刷，网页原 5 秒期限 × 3 次重试在 15:17:05 结束，错误显示未完成核验。不能把它归类为写入失败：提交已确认，失败发生在提交后回读。源码 `epd_control_notifications_process()` 在年度表变更时安排全刷，驱动 DRF BUSY 等待上限 30 秒；后续实测该阶段约 28 秒。

修改 `html/js/main.js`：`holidayRequest()` 接受可选期限，仅在 COMMIT 成功后的首次 `loadHolidayStatus()` 传入 45 秒；普通状态 / 分块仍为 5 秒，COMMIT 保持 30 秒。响应到达立即继续，断连继续走原 waiter 取消机制。日志明确“已提交，正在回读核验；设备全刷时会等待刷新结束”。不增加固件容量，不修改 Full 行为。

### 15.2 真机闭环与边界

- 2027 年 34 条（29 休 / 5 班）：15:31:30 提交确认，15:31:58 完成全部分块回读与内容核验。
- 恢复 2026 年 39 条（33 休 / 6 班）：15:32:20 提交确认，15:32:48 核验完成；设备最终保留 2026 年覆盖表。
- 再次同步 2026 年：15:33:45–46 只发 GET 状态 / 分块，没有 BEGIN / DATA / COMMIT，网页显示一致无需重复写入。
- 相机看到前方指定大屏由刷新过程转为 2026 年 11 月日历，17 日红色高亮；证明本次日历显示实际更新，未以旧图片推断。
- 新增生产上传函数的模拟 31 秒显示队列测试，定向 26 项通过（`_build/china-holiday-refresh-timing.log`）；最终完整网页回归 717 / 717（`_build/china_holiday_web_final.log`），`git diff --check` 通过。

本轮只覆盖在线年度表获取、Lite 写入 / 回读 / 去重及日历画面。Full 真机、图片模式与换年交互、掉电 / NVM 故障注入、长期运行、实际电流、RAM 峰值和 DFU 仍未因此完成验收；§14.3 的其他待测项继续保留。

## 16. 2026-11-18 dev review 修复与双 profile 兼容验证

用户授权修复整体 review 发现的问题，并要求 Full / Lite 兼容。详细原因、测试及本轮范围见 [dev-working-tree-review-20261118.md](dev-working-tree-review-20261118.md) 的“修复跟进”。

- Lite 在 CCCD 关闭 / 断连时取消扩展通道的接收会话和不可投递回复，已受理 NVM 写入继续完成；未启用通知时不受理 EXT，避免无接收者的回复永久阻止空闲断连。
- 广播配置旧 SET 持久化期间，新连接 GET / SET 可使用已有单槽排队；不新增 RAM，前次 I/O 源缓冲与回复代次继续隔离。
- Lite 重复配置、唤醒脚或 Full 专用刷新间隔修改不触发无意义全刷，唤醒脚修改不丢失面板 SRAM。仍走原配置持久化 / ACK；正常跨日、失败重试和显示相关变化继续触发刷新。Full 的原配置更新 / GPIO 退还行为保持。
- 标准网页测试改为发现全部 `tests/test_*.cjs`，并发上限 2；已纳入原漏跑的连接、传图、能力兼容及资源归档测试。精确忽略旧 review 构建目录，避免误提交产物。

`output/dev-optimization-20261118/host-tests.log`：完整 C / Node / Python / 生成器回归 `HOST_OK`，网页 736 / 736；Windows 符号链接权限用例跳过 1 项。两个 GCC profile、6 个强 IRQ、Lite 禁用符号检查及 `git diff --check` 均通过。`measurements.json` 通过实际 BIN 比较断言 Full 与修改前相同，Lite 满足 4 KiB 余量。

| Profile | BIN | 静态 RAM | Flash 余量 | 相对 review 基线 |
| --- | ---: | ---: | ---: | --- |
| Full | 55,996 B | 9,452 B | 1,348 B | BIN 逐字节相同 |
| Lite | 53,084 B | 5,428 B | 4,260 B | +80 B，RAM 不变 |

Full SHA256 `4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`；Lite SHA256 `11BBCB92EDF3A75503B66CD61CF450D4062B52E679B9C761D1FEB039E083B782`。Lite 距 53,248 B 硬底线仅剩 164 B，10% 余量目标仍未达成。本轮未重编 Keil、烧录或发布；此前真机 / 功耗 / RAM 峰值 / DFU 待验收项继续保留。

## 17. 2026-11-18 网页版本与提交前文档收尾

用户授权按提交前建议完成版本与文档收尾。共享网页显示版本由 v2.3.10 更新至 **v2.3.11**，构建日期为 2026-11-18；`index.html` / `dfu.html` / `404.html` 的资源查询版本与 `sw.js` 的 `ASSET_VERSION` 一并更新至 `20261118a`，`CACHE_VERSION` 更新至 `20261118-1`。保留现有“发现更新 → 用户确认刷新 → 激活新 worker”的流程，避免同 URL 复用上次发布的页面资源。

README 增加 Full / Lite 的 Windows 与 Bash 编译入口、增量 / 清理 / 测试命令、输出与打包差异，以及 Lite 单 Target Keil 工程。修正仅适用于 Full 的外置存储说明和旧 ACL 清理描述。本文件顶部的更新日期和最新章节指引同步修正；历史测试数字与历史网页版本保留其当时含义。

本轮仅修改网页版本 / 资源引用及文档，固件源码、协议和 DFU application version 沿用 §16。全部网页回归 **736 / 736** 通过，含 PWA 资源版本、更新提示、离线行为及 Full / Lite / legacy 兼容用例；双 profile 配置一致性 16 项、协议常量、内置资源 / Keil 工程 / 网页模板 / UI codec 的生成校验与 `git diff --check` 均通过。`html/` 中已无旧发布版本引用，网页测试日志见 `output/dev-precommit-20261118/web-tests.log`。固件输入未变，本轮未重复 ARM 构建；§16 的 GCC 产物与验证继续有效。未提交 / 推送、部署网页或烧录设备；开发提交与正式发布验收仍分开记录。

## 18. 2026-11-18 按需唤醒按产品类型收口

用户明确 Full（产品类型 0）与 Lite（1）均不支持按需唤醒，仅产品类型值 3 支持；本轮先修正现有产品限制并为类型 3 预留网页入口，名称暂为“类型 3”，不新增固件 profile。此决策取代此前双模式广播要求。此前修改已生成本地提交 `9983580`、未推送；本节为其后的工作区改动。

- 网页只对已读到 4 B 身份、类型值为 3 且声明广播设置能力的设备开放按需选项与唤醒 GPIO；其余产品只提供常驻模式及已有的间隔能力。切换设备时更新隐藏 / 禁用状态，旧单字节固件与保留类型 2 不误开放。
- 保存入口与 GATT 发包入口均拒绝 Full / Lite 的按需请求；旧 Lite 固件回读 mode=1 时，页面选择常驻并提示保存 / 断连应用，不提前改写 GPIO。类型 3 的 GPIO 冲突检查沿用原协议入口。
- Lite 固件对合法按需 SET 回 5 B RS_INCOMPATIBLE，不产生 NVM 写入；启动时对旧 mode=1 记录在 RAM 中恢复常驻、保留间隔并清除旧 revision/CRC 去重依据，下次显式保存才提交 mode=0，启动不增加擦写。
- Full 的广播 IDLE 不再因旧配置含唤醒脚而停播等待或在图片模式自动 SYSTEMOFF；其他 observer、连接恢复、手动睡眠、临界低电与 DFU 路径保留。Lite 意外 IDLE 继续由主循环恢复广播。
- 网页版本 v2.3.12，构建日期 2026-11-18；三份页面 / Service Worker 的资源版本 `20261118b`，缓存 `20261118-2`。实施计划 D3、低功耗章节、协议契约及 README 同步修正，历史记录保留其当时语义。

定向网页、实际广播模块和生产 Full 生命周期回归通过。新的 GCC Full / Lite 构建、6 个强 IRQ 及 Lite 禁用符号检查均通过：

| Profile | BIN | 静态 RAM | Flash 余量 | 相对 §16 |
| --- | ---: | ---: | ---: | --- |
| Full | 55,836 B | 9,452 B | 1,508 B | BIN -160 B，RAM 不变 |
| Lite | 52,892 B | 5,436 B | 4,452 B | BIN -192 B，RAM +8 B |

Full SHA256 `E9E4A74AFD9692CFF01906EE764F38EE893895B687025CF89F4D5516958B1230`；Lite SHA256 `A51C296D75B39B492CF3D5FC4798D6D4350B267CF020E61FAE38117F05643988`。Lite 满足至少 4 KiB 余量，距离 53,248 B 底线剩 356 B 增长空间，10% 目标尚未达到。Full 因本次明确修正广播 IDLE 行为，BIN 不再与 §16 相同。

完整标准回归 **HOST_OK**，网页 **741 / 741**；新用例覆盖 Full / Lite / 保留类型 2 / 类型 3 / 单字节旧固件、设备切换、手工发包绕过、旧 mode=1 回读、间隔单独保存及旧记录首次写回。双 profile 配置一致性、协议、内置资源 / Keil 工程 / 网页模板 / UI codec 生成检查和 `git diff --check` 通过；最终统一身份派生后的 Full / Lite capability 契约与广播模块定向回归再次通过。RAM 符号尺寸对比没有新增 / 变大项，Lite 的 8 B BSS 增量属于链接布局变化。

日志 / BIN / MAP 和断言容量的 `measurements.json` 位于 `output/product-wakeup-20261118/`。本轮未烧录、部署、提交或推送，Keil Lite 实编、真机功耗 / RAM 峰值 / DFU 等未验收项继续保留；设备运行新限制须烧录本轮固件。
