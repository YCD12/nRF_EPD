# lite 固件设计输入 02：外置 Flash 依赖盘点与内置 Flash 存储方案

> **分析对象**：`D:\Desk\hema\he-ma_n-rf_-epd`，分支 `dev`，基线 `cd426a1`（2026-11-10；工作区另有团队并行改动，未提交）。
> **分析方式**：只读源码/构建产物/资源 fixture，不改固件、不跑固件编译；所有“实测”数字来自 2026-11-10 对仓库现有 `_build/` 产物、`_build/host_tests/` fixture 与 `tools/` 生成器的只读运行。
> **证据标记**：`[源码]` 已读源码确认；`[构建]` 来自 `_build/` 构建产物；`[实测]` 本次运行脚本/解析 fixture 得到；`[假设]`/`[未验证]` 需后续 size spike、实机或 Bootloader 侧确认。
> **口径说明**：本仓库没有 `Bootloader/` 源码目录（`git ls-files` 无该目录，磁盘亦不存在），Bootloader 结论来自 SDK 配置 + 预编译 HEX 的 BLD1 描述符实测；`tools/epd_resources.bin` 实际 516,096 B 且首部**不是**有效 ERS 表，不能作为当前资源基准，本报告无效外置 Flash 镜像基准改用 `_build/host_tests/reload-flash.bin`（524,288 B，有效 ERS1 表）[实测]。
> **2026-11-10 增量（响应 protocol-web 与 Lead 草案）**：新增 §3.5 对 `0x25 LITE_DATA`（ANNO/GLY1、META/BEGIN/DATA/COMMIT/掉电语义）与 F5 年度表的联合预算；记录头改为 **20 B（含 commit 字段）**；GLY1 协议上限从 4,080 B 下调为 **1,024 B**（推导见 §3.5.2）；v1.0/v1.1 预算拆分见 §4.2；Lead 草案 §5.3.3/§5.3.5 的容量与寿命公式需按本文件修正。

---

## 1. 外置 Flash 依赖清单

### 1.1 物理与容器参数

| 项 | 值 | 出处 |
| --- | --- | --- |
| 外置 Flash 型号/容量 | FM25Q04B，512 KiB（524,288 B） | `EPD/hal/fm25q04b.h:9` |
| 扇区/页 | 4,096 B / 256 B | `EPD/hal/fm25q04b.h:10-11` |
| SPI | SPIM1，CS=P0.12，MISO=P0.13，SCK=P0.14，MOSI=P0.15，8 MHz，Mode 0 | `EPD/hal/fm25q04b.c:12-16`、`:236-245` |
| 面板 SPI | SPIM0（实例 0），与外置 Flash 不共用实例 | `EPD/hal/EPD_driver.c:19`、`:29-30`、`:114-119` |
| 写保护处理 | 初始化时清 SR1/SR2 块保护；JEDEC 探测 | `EPD/hal/fm25q04b.c:155-195`、`:308-340` |
| 低功耗 | 有 `fm25q04b_sleep()/wake()`，但应用层**没有任何调用点**（只在上电 init 时 release powerdown） | `EPD/hal/fm25q04b.c:271-306`；grep 全仓 `fm25q04b_sleep` 无应用调用 [源码] |

> 结论：外置 Flash 在现固件中常处于待机/上电状态，休眠 API 定义但未使用；lite 删除该驱动即可同时去掉 SPI1 初始化与芯片待机功耗（P0.12–15 释放为普通 GPIO，硬件侧建议 CS 上拉/固定高电平，见 §7）。

### 1.2 分区表（`EPD/storage/resource_layout.h:4-32`）[源码]

`RS_CAPACITY=524288`、`RS_SECTOR_SIZE=4096`；分区必须扇区对齐、连续、无重叠、覆盖整片（`tools/resource_pack.py:35-58` 校验）。

| ID | 名称 | 偏移 | 容量 | 当前内容（默认） |
| ---: | --- | ---: | ---: | --- |
| 1 | PARTITION_TABLE | 0x00000 | 4 KiB | ERS 分区表（9 项 ×16 B=144 B 载荷） |
| 2 | EPD_CONFIG | 0x01000 | 4 KiB | `epd_config_t` 14 B + REC1 头 |
| 3 | CALENDAR_ANNOTATIONS | 0x02000 | 4 KiB | 标注 blob（16–1,040 B）+ REC1 头 |
| 4 | RESOURCE_UPDATE_STATUS | 0x03000 | 4 KiB | **不落盘使用**（仅 RAM 传输进度）[源码 `EPD/service/resource_protocol.c`；docs/external-resources-p1-20260916.md:67] |
| 5 | CALENDAR_RESOURCES | 0x04000 | 16 KiB | CAL1 日历/农历/节气/节日/休班数据 |
| 6 | UI_RESOURCES | 0x08000 | 64 KiB | UIR2 布局/样式/文案 |
| 7 | FONTS | 0x18000 | 256 KiB | FPK1：3 个基础字模（可选第 4 槽待办字模） |
| 9 | TODO_ITEMS | 0x58000 | 4 KiB | TODO v1–v4 待办载荷 |
| 8 | RESERVED | 0x59000 | 156 KiB | 预留（可能有历史数据） |

### 1.3 逐文件/符号依赖清单

| # | 文件 / 关键符号 | 数据内容 | 读写时机 | 容量 | 缺失/失败行为 | lite 处置（迁移可行性） |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `EPD/hal/fm25q04b.c/.h`：`fm25q04b_init/probe/read/write/erase_sector/erase_range/read_region/wake/sleep` | 无自有数据；SPI1 访问原语 | 上电 `epd_config_init()` 调 init（忽略失败）；`font_store_init`/`resource_protocol` 再 probe；资源读、维护写 | 驱动代码约 **2,794 B**（`nm`：`fm25q04b_*` 合计 4,840 B，其中 `nrfx_spim_*` 2,046 B 由面板继续使用）[构建] | 初始化失败 → `font_store_init` 返回 `NRF_ERROR_NOT_FOUND`，资源不可用但 BLE 维护入口保留 | **整文件删除**；SPIM1 不初始化。无数据需迁移 |
| 2 | `EPD/storage/resource_store.c`：`resource_store_mount/find/open/read/begin/write/buffered_write/erase/commit/abort`、`header_read`、`table_validate`、`write_data` | ERS 容器读写、32 B 包头、16 B 表项、提交协议 | 资源激活/挂载、每次资源包读取、维护事务 | 容器开销 32 B/包；表项 16 B/分区；代码约 **2,522 B** line-attribution [构建] | 表损坏 → `RS_INVALID`，整资源不可用；单包损坏 → `RS_CRC/RS_NOT_FOUND`，按包回退 | **删除**；由“app rodata 静态数据 + 8 KiB 内置记录区”替代（§3） |
| 3 | `EPD/storage/resource_crc.c`：`resource_crc32` | CRC32（IEEE，初值/异或 0xFFFFFFFF） | 所有 ERS/REC1/字体/任务 CRC | 68 B | — | **保留**（新记录区与数据校验继续使用） |
| 4 | `EPD/storage/resource_crc_flash.c`：`resource_crc32_flash` | 分块读回并校验外置 Flash 区域 | 开放包/字体/擦除校验 | 260 B + 104 B line-attribution | 读失败 → `RS_IO` | **删除**（内置数据直接内存校验，无需读回） |
| 5 | `EPD/storage/persistent_record.c/.h`：`persistent_record_load/save/data_crc` | REC1 16 B 头 + 业务数据；magic `EPC1`（配置）/`ANC1`（标注） | 上电读配置/标注；BLE SET_CONFIG/SET_ANNOTATIONS/CFG_ERASE 触发保存（主循环） | 头 16 B；配置载荷 14 B；标注载荷 16–1,040 B | 无记录 → `RS_NOT_FOUND`（配置用默认、标注为空）；I/O → 重试（1 s，最多 3 次）；损坏 → 重建/清空 | **格式沿用、介质换成内置日志**：新记录区记录头保留 `magic/length/data_crc` 语义，`revision` 语义与 ACK 0xA8/0xA9 不变（§3.3） |
| 6 | `EPD/storage/font_store.c/.h`：`font_store_init/retry_init/invalidate/get_source/font_metrics/todo_*`、`resource_font_pack_load`、`validate_*` | FPK1 目录 + 3（可选 4）槽字模 + 结构/CRC 校验；向 u8g2 提供 `fm25q04b_read_region` 源 | 资源激活时加载；每帧字形解码按需读 | 代码约 **1,684 B** line-attribution；FPK1 头 8 B + 16 B/槽 | 任一字模缺失/CRC 错/结构非法 → 整包失败；激活返回 `RS_NOT_FOUND/RS_INVALID`，界面显示 `NO DATA` | **删除外部字库加载/校验**；3 个基础字模直接内联 rodata，`u8g2_font_source_t{data=数组,read=NULL}` 走内存读取（`GUI/u8g2_font.h:95-101`、`GUI/u8g2_font.c:126-145` 已支持内部 Flash 字体）。可选自定义/子集字模见 §3.3 记录类型 3 |
| 7 | `EPD/app/epd_resources.c/.h`：`epd_resources_apply/reload/invalidate_partitions/ready` | 挂载 + 字库/日历/UI/待办激活编排 | 上电 `main.c:1082`；资源变更事件 | 154 B line-attribution | 任一必需资源失败 → `m_ready=false`，渲染层回退 NO DATA/最小提示 | **删除外置挂载编排**；改成“静态资源恒可用 + 用户记录按需加载”，`epd_resources_ready()` 恒 true 或删除 |
| 8 | `EPD/service/resource_protocol.c/.h`：`resource_protocol_execute/reset/entered`，op 0–11（status/read/begin/write/commit/abort/enter/leave/offline/info/buffered/erase） | BLE 资源维护事务（分区表、任意分区读写擦、迁移 MIG1、离线断开） | 网页“设备资源/字库/待办/标注”安装时 | 代码约 **1,088 B** line-attribution；包缓冲 244 B×2（`resource_transfer.c:12-18`） | 未进入事务 → `RS_WRITE_PROTECTED`；忙 → `RS_BUSY` | **删除**（lite 无外置资源维护协议；仅保留配置/标注两类小记录的写入命令，见 §3.3） |
| 9 | `EPD/service/resource_transfer.c/.h`：`resource_transfer_receive/process` | 维护请求/应答单槽、重传去重（长度+CRC32）、断连代次清理 | 主循环每轮；60 s 无活动复位 | 334 B line-attribution；RAM 约 500 B | 应答投递失败按 NRF_ERROR_RESOURCES/BUSY 保留、其它丢弃 | **删除** |
| 10 | `GUI/calendar_resources.c/.h`：`calendar_resources_init/retry/invalidate`、`calendar_resource_read/text/u32/u8/festival/holiday` | CAL1 解析：16 个 section 的偏移/条目宽/数量校验 + 按需读 | 首次显示日历时挂载（惰性）；每帧读 section | 代码约 **1,150 B** line-attribution；section 头 16 B×16=256 B | 包缺失/非法 → `false`；上层显示 NO DATA（日历数据全部缺失时不能绘制真实日历） | **改为 rodata 常量访问**：只保留 4 个访问器（text/u32/u8/holiday）约 200–300 B；CAL1 272 B 头改为编译期常量（§3.2） |
| 11 | `GUI/ui_resources.c/.h` + `GUI/ui_render.h` 解释器：`ui_resources_init`、`ui_resource_params/text`、`ui_style_*`、`ui_resources_clock_geom`、`DrawResourceScene` | UIR2 布局/样式/文案/组件校验；5 模式绘制调度 | 每次渲染；资源变更后重新校验 | `ui_resources.c` 约 **2,436 B** line-attribution；`ui_render.h` 2,382 B；`DrawResourceScene` 符号 24,608 B（含全部绘制内联）[构建] | 校验失败 → 整 UI 不可用 → NO DATA；字段/文本非法逐条拒绝 | **删除动态布局解释器**；日历模式固定版式常量表（§3.2）+ 保留日历绘制路径。时钟/待办模式绘制路径裁剪（“无时钟模式、无局促刷”）。LTO 下净收益需 size spike 复核 |
| 12 | `GUI/todo_items.c/.h` + 待办绘制：`todo_items_init/select/read/...`、`DrawTodoText` | TODO v1–v4：16 B 头 + 80 B/记录（≤32 条）+ 字体/时序尾；派发显示窗口 | 上电可选加载；待办模式渲染；用户同步 | 载荷极值 2,645 B；代码约 **1,918 B** line-attribution（+绘制/服务路径另计） | 分区缺失 → 空列表成功；损坏 → 隐藏列表直到重新初始化 | **整体裁剪**（冲突功能，lite 只保留日历+传图）。记录不迁移 |
| 13 | `EPD/app/calendar_annotations_store.c/.h`、`EPD/app/calendar_annotations_tx.c/.h`、`GUI/calendar_annotations.c/.h` | 标注 blob（16 B 头 + 16 B/记录 ≤64 条）；BLE 读写/通知（0xA2/0xA8） | 上电读；BLE SET_ANNOTATIONS 后主循环保存；GET 时按块通知（5 B/包） | blob 16–1,040 B；store 约 660 B、tx 230 B、GUI 约 1,128 B（GUI 逻辑保留） | 读失败 → 空 + 1 s 重试；写失败 → 重试 3 次，失败回报；旧记录可能已被擦（单副本） | **保留功能、改介质**：payload 原样存入 8 KiB 日志记录类型 2；BLE 命令/ACK 不变 |
| 14 | `EPD/board/EPD_config.c/.h`：`epd_config_init/read/write/clear/process/read_pending/retry_read/take_save_result/is_saved/busy` | 14 B `epd_config_t`（引脚/型号/显示模式/周起始/全刷间隔） | 上电读（持久值优先）；SET_PINS/SET_CONFIG/SET_WEEK_START/SET_MODE 保存；CFG_ERASE 清除 | 14 B；代码约 **938 B** line-attribution | 全 0xFF → 校验失败用 `EPD_BOARD_DEFAULT_CONFIG` 并回写；瞬时 I/O → 每秒重试，RAM 用默认值但不落盘 | **保留功能、改介质**：14 B 原样存入记录类型 1；ACK 0xA9 14 B 线格式不变；lite 校验需限制 `display_mode`（去时钟/待办模式） |
| 15 | `EPD/service/EPD_service.c`：`epd_resource_event`、`epd_resource_idle`、配置/标注处理、`ble_epd_init` | 资源事件→重载；配置/标注主循环处理；初始化顺序 | 每轮主循环；资源事务；上电 | 文件 6,232 B line-attribution（含大量命令/显示路径，不可整文件删） | 资源配置失败 → `RS_INVALID` 使激活失败；图片模式例外可继续 | **部分裁剪**：资源维护/待办/时钟刷新相关分支删除；配置/标注/图片路径保留。估算删 1.5–2.5 KB [假设] |
| 16 | `GUI/GUI.c` 资源读取协议：`resource_store_render_begin/valid`（`:675`、`:721`、`:744`、`:775`） | 每帧开始重试一次挂载；渲染失败则不提交帧 | 每帧 | 少量代码 | 读取 I/O 失败 → 本帧不提交，保持上帧 | **删除**（内置数据不会 I/O 失败；保留帧缓冲失败检测） |
| 17 | `GUI/fonts.c`：`GUI_ExternalFontsInit/GetExternalFont/GetFontMetrics/TodoFontMatches`、`font_slot_geometry` | 外置字库入口与兜底几何 | 上电初始化；取源/度量 | 56 B + `font_geometry` 少量 | 外置字体失败 → `GUI_ExternalFontsInit` 返回 0，激活失败 | **改为内置字体入口**：3 个 `u8g2_font_source_t` 常量（data=rodata 数组，read=NULL），度量从字体头直接读；删除 TODO 字体判定 |
| 18 | `GUI/Lunar.c` 历法计算 | 农历换算算法（表数据在 CAL1） | 每帧 | 1,446 B line-attribution | 表缺失 → 显示失败 | **保留**（算法不变，表改 rodata） |

### 1.4 lite 处置汇总

| 处置 | 模块 | 说明 |
| --- | --- | --- |
| **删除**（无数据迁移） | fm25q04b 驱动、resource_store、resource_crc_flash、resource_protocol、resource_transfer、font_store 外部加载器、ui_resources 解释器、todo_items、EPD 资源维护事件/离线维护路径、更新状态分区语义 | 外置 Flash 完全不访问，SPI1 不初始化 |
| **改内置 rodata**（只读、随固件） | 3 个基础字模、CAL1 载荷中的 16 个 section、固定日历版式参数 | 生成脚本嵌入（§3.2） |
| **改 8 KiB 内置日志**（可变） | `epd_config_t`（14 B）、日历标注 blob（≤1,040 B）、可选的 GLY1/LBL1 子集字模（**≤1,024 B**，v1.1）、HOL1 年度节假日/调休表（≤512 B，F5）、时间锚点（4 B） | 记录格式见 §3.3；`0x25 LITE_DATA` 的落盘与容量上限见 §3.5 |
| **新增 BLE 通道** | `0x25 LITE_DATA`（slot 0x01 ANNO / slot 0x02 GLY1）+ `0xAC` 应答：META/BEGIN/DATA/COMMIT/ABORT | 替代`0x26`外部资源安装；ANNO v1 仍走 `0x24`（§3.5.1） |
| **保留但简化** | 图片直传（WRITE_BLOCK/RLE→面板 RAM，无持久化）、注释 BLE 读写、配置读写 ACK、BLE/DFU/显示刷新、Lunar 算法、日历绘制 | — |

**迁移可行性总判断**：

- 设备数据只有两类需要保真：`epd_config_t`（14 B）与标注 blob（≤1,040 B）。两者格式可原样作为新日志 payload，BLE 命令与 ACK 保持不变，因此**网页侧/协议侧迁移成本低**。
- 但 **OTA 升级不会执行旧固件的迁移代码**（DFU 由 Bootloader 完成，应用不运行）。旧设备从“全功能固件”直接 OTA 到 lite 固件时：
  - 8 KiB 区在上电前内容未知（可能是历史 FDS 或 0xFF），lite 首次启动会因 magic 不匹配而视为空 → 配置回默认、标注为空；
  - 外置 Flash 里的旧数据 lite 无法读取（驱动已删）。
  - **推荐迁移流程**：网页在 DFU 前用现有 `0xA2`/`0xA9` 读回标注与配置并本地备份，DFU 后重新下发（标注走 `0x24`，配置走 `0x90`）。此流程需要网页改动，属于 Lead 需协调的跨模块项（§7）。
- 工厂新机：8 KiB 区为擦除态，首启用默认值，无需预置。

---

## 2. 数据量实测

### 2.1 容器固定开销（[源码] + [实测]）

| 容器 | 固定开销 | 说明 | 出处 |
| --- | ---: | --- | --- |
| ERS 包头 | 32 B | magic `ERS1`(0x31535245)、ABI<<16\|id、revision、length、payload CRC32、capacity(0x80000)、header CRC32、commit 0xA55AC33C | `EPD/storage/resource_store.h:8-13`、`resource_store.c:98-111`、`:346-370` |
| ERS 分区表项 | 16 B/分区 | id:u16、type:u16、offset:u32、size:u32、schema:u16、flags:u16 | `resource_store.c:58-70`、`tools/resource_pack.py:61-64` |
| ERS 发布文件附加戳 | +12 B | `ERST`+built_at+CRC32，只存在于 `.ers` 发布文件，**不写入设备** | `tools/resource_pack.py:16`、`:67-76` |
| REC1 记录头 | 16 B | magic、schema=1、头长=16、length、flags(tombstone)、data CRC32 | `EPD/storage/persistent_record.h:9-11`、`.c:23-40` |
| FPK1 包头+目录 | 8 B + 16 B/槽 | magic `FPK1`、version、count；槽记录 offset/length/crc32/key | `EPD/storage/font_store.c:11-15`、`tools/resource_pack.py:134-150` |
| CAL1 头 | 16 B + 16 B/section | magic `CAL1`、version、sections、year_min/max、holiday_year；section 元数据 | `GUI/calendar_resources.c:6-10`、`tools/resource_pack.py:219-237` |
| UIR2 头 | 16 B + 32 B/组件 | magic `UIR2`、version=2、count、800×480、记录长 32 | `GUI/ui_resources.c:144-159`、`resources/ui-schema.json` |
| TODO 头 | 16 B/记录 80 B | v1–v4 兼容，v4 追加 5 B 时序尾 | `GUI/todo_items.h:27-44`、`docs/todo-calendar.md` |
| 标注 | 16 B 头 + 16 B/记录 | ≤64 条，标签 ≤9 UTF-8 字节 | `GUI/calendar_annotations.h:19-28` |

### 2.2 各资源包实测（2026-11-10）

方法：解析 `_build/host_tests/reload-flash.bin`（512 KiB 模拟镜像，含 rev1 有效 ERS 表/日历/UI/字库包）并用 `tools/resource_pack.py`、`tools/ui_resource_codec.py` 的生成函数复算（只读执行，不落盘）[实测]。

| 资源 | 载荷 | 容器/目录开销 | 设备内 ERS 包 = 32+载荷 | `.ers` 文件 = 设备包+12 | 备注 |
| --- | ---: | ---: | ---: | ---: | --- |
| 分区表（9 项） | 144 | — | **176** | 188 | 表是唯一固定定位包（`resource_store.c:72-96`） |
| 配置 | REC1 16+14=30 | 16 | **62** | 74 | 载荷 14 B；默认值 `tools/resource_pack.py:108-110` |
| 标注（默认/空） | 16 | 16 | **64** | 76 | blob 头 16 B |
| 标注（最大 64 条） | 1,040 | 16 | **1,088** | 1,100 | `16+64×16=1,040` |
| 日历 CAL1 | 1,436 | 0（载荷内含272 B头） | **1,468** | 1,480 | 头 272 B + body 1,164 B；2025–2027，休班年 2026 |
| UI UIR2（默认工程） | 2,541 | 0（载荷内含16 B头） | **2,573** | 2,585 | 46 组件；34 B/组件（32 B 记录 + 参数/文本净额）；**不是 440 B**——`docs/internal-flash-data-inventory-20261005.md:63` 的 440 B 是 UIR1 旧口径，已过时 |
| 字库 FPK1（3 槽） | 9,590 | 0（载荷内含56 B目录） | **9,622** | 9,634 | 8 B 头 + 3×16 B 目录 + 9,534 B 原始 BIN |
| 待办（v1 空/网页 v4 空） | 16 / 21 | 0 | **48 / 53** | 60 / 65 | v4 空包 fixture 实测 21 B：`54 4f 44 4f 04 50 ... 000a000500` |
| 待办（最大 32 条） | 2,645 | 0 | **2,677** | 2,689 | `TODO_ITEMS_MAX_BYTES`=`GUI/todo_items.h:43-44` |
| **当前设备默认总占用** | — | — | **14,018**（≈13.7 KiB，占 512 KiB 的 2.67%） | — | 表176+配置62+标注64+日历1,468+UI2,573+字库9,622+待办53 |
| **最大个人数据占用** | — | — | **17,666**（3.37%） | — | 标注最大 + 待办最大；预留 156 KiB 未用 |

**字库明细**（引用 `html/resources/fonts/` 与 `tools/dist/`，字节数 [实测]）：

| 槽 | 字模 | 原始 BIN | FPK1 槽偏移 | CRC32 | 字形数/范围（字体头） |
| ---: | --- | ---: | ---: | --- | --- |
| 0 | `u8g2_font_wqy9_t_lunar.bin` | 4,315 | 56 | 0x2319E209 | 228 字形，max 12×12，ascent 8/descent −2 |
| 1 | `u8g2_font_wqy12_t_lunar.bin` | 4,830 | 4,371 | 0x5DA27322 | 142 字形，max 16×16，ascent 11/descent −3 |
| 2 | `u8g2_font_helvB18_tn.bin` | 389 | 9,201 | 0x22A4716A | 18 字形（数字/符号），max 13×22，ascent 19/descent −5 |
| — | 合计 | **9,534** | — | — | 与题设 4,315+4,830+389 一致 |

**CAL1 body 明细**（`tools/resource_pack.py:201-218`，实测 section 表）：

| section | 名称 | 条目宽 | 数量 | 字节 | 备注 |
| ---: | --- | ---: | ---: | ---: | --- |
| 1 | month_names | 7 | 13 | 91 | 正月…腊月/闰 |
| 2 | leap_names | 4 | 2 | 8 | — |
| 3 | date_names | 7 | 31 | 217 | 初一…三十 |
| 4 | weekday_names | 4 | 7 | 28 | — |
| 5 | zodiac_names | 4 | 12 | 48 | — |
| 6 | stem_names | 4 | 10 | 40 | — |
| 7 | branch_names | 4 | 12 | 48 | — |
| 8 | jieqi_names | 7 | 24 | 168 | 二十四节气 |
| 9 | lunar_month_days | 4 | 5 | 20 | (年数+2)×u32，首年 2024 |
| 10 | solar_new_year | 4 | 5 | 20 | 同上 |
| 11 | jieqi_year_bits | 1 | 12 | 12 | (年数+1)×3 |
| 12 | jieqi_base_days | 1 | 24 | 24 | — |
| 13 | solar_festivals | 12 | 15 | 180 | 月日+10 B 名称 |
| 14 | lunar_festivals | 12 | 11 | 132 | — |
| 15 | holidays | 2 | 39 | 78 | 月/日/班休位 |
| 16 | special_festival_names | 10 | 5 | 50 | 除夕/母亲节/父亲节/感恩节/清明 |
| — | **body 合计** | — | — | **1,164** | +头 272 = 1,436 |

> 年范围扩展成本：`每年` 增加 `4+4+3=11 B`（农历月/春节/节气位表）；节假日表 39×2=78 B/年。lite 若把年范围从 2025–2027 扩到 2025–2035，日历 rodata 约 +88 B（月/春节/节气）+ 节假日按需另计。

**UIR2 默认工程结构**（`tools/resource_pack.py:240-247` 运行 `ui_resource_codec.default_ui()` 实测）：

| 项 | 值 |
| --- | --- |
| 组件数 | 46（上限 64，`GUI/ui_resources.h:7`） |
| 记录/参数/文本 | 46×32=1,472 B；参数 331×i16=662 B；文本 391 B；头 16 B → 合计 2,541 B |
| 组件按模式（含叠加） | 日历 10 个（548 B 内容）、分屏时钟 18（933 B）、全屏时钟 16（862 B）、待办日历 10（526 B）、全屏待办 4（237 B） |
| lite 仅保留日历模式 | 10 组件 / 记录 320 B / 参数 108 B / 文本 120 B = **548 B** 原始内容；改固定 C 表后可压到约 430–550 B |

### 2.3 数据量结论

1. lite 真正需要的**不可变数据只有 9,534 B 字模 + 1,164 B 日历 body + 固定版式约 0.5 KiB ≈ 11.1 KiB**。
2. 外置 Flash 中占比最大的是 256 KiB 字库分区，但实际默认只用了 9,622 B；UI 分区 64 KiB 实际 2,573 B；预留 156 KiB 完全未用——外置 512 KiB 对 lite 是巨大冗余。
3. 可变数据只有 62 B（配置）到 1,100 B（标注最大）级别，8 KiB 内置区足够，且可支持 A/B 双页日志。
4. 待办最大 2,677 B 在 lite 中删除；若未来保留待办，8 KiB 区也放得下"标注+待办"（1,088+2,677=3,765 B），但需要更多页管理，不建议 v1 做。
5. lite 的 NVM 记录（20 B 头）：配置 36 B、标注 ≤1,060 B、HOL1 ≤532 B、时间锚点 24 B、GLY1 ≤1,044 B（v1.1）；小记录合计 ≤2,696 B，单页 4,080 B 可容，但**追加余量**要求 GLY1 ≤1,186 B（旧+新副本共存，§3.5）。

---

## 3. 内置 Flash 布局设计

### 3.1 整片地址图（左闭右开）

| 区域 | 地址 | 容量 | 当前状态 | 出处 |
| --- | --- | ---: | --- | --- |
| MBR + S112 SoftDevice | `0x00000–0x19000` | 100 KiB | 实际占用 100,884 B | `_build/nrf52811_xxaa-v0x21-release.json:38-45` |
| **应用区** | `0x19000–0x27000` | **56 KiB（57,344 B）** | 镜像 **55,932 B**，结束 `0x26A7C`，余 **1,412 B** | `_build/...-release.json:4-8`；`SDK/17.1.0_ddde560/gcc_nrf52.ld:8-13`；`arm-none-eabi-size` text 55,712+data 220 |
| **应用数据保留区** | `0x27000–0x29000` | **8 KiB（8,192 B）** | FDS 关闭、实际未使用；被 Bootloader BLD1 声明保护 | SDK `dfu/sdk_config.h:1286-1287`；`nrf_dfu_types.h:134-144`；`release.json:19-28`、`:46-52` |
| Bootloader 代码 | `0x29000–0x2E000` | 20 KiB | 预编译 20,396 B | `release.json:9-13`；`tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex` |
| MBR 参数 / settings 备份 | `0x2E000–0x2F000` | 4 KiB | — | SDK `nrf_dfu_types.h:123-131` |
| settings | `0x2F000–0x30000` | 4 KiB | — | SDK `nrf_dfu_types.h`；`release.json:86-92` |
| UICR Bootloader 记录 | `0x10001014–0x1000101C` | 8 B | — | `tools/dfu_release.py:31-32` |

**布局不变式（lite 必须保持）**：

1. 应用代码+rodata 必须 ≤ `0x27000`；链接脚本已强制（`gcc_nrf52.ld:11`），越界在链接期报错。
2. `0x27000–0x29000` 归应用数据独占：应用**可以**写，Bootloader/DFU **不得**写（§3.4 核实）。
3. lite 不得使用 `gcc_nrf52_debug.ld`（84 KiB，`SDK/17.1.0_ddde560/gcc_nrf52_debug.ld:9-12`）做量产或存储测试——它会让应用覆盖 8 KiB 区甚至 Bootloader 区。
4. 运行时地址常量固定 `0x27000`/`0x28000`，不依赖链接器符号（避免链接脚本改动）。

### 3.2 (a) 不可变默认数据 → app rodata

#### 3.2.1 内容与字节预算

| 内容 | 字节 | 生成来源 | 说明 |
| --- | ---: | --- | --- |
| 基础字模 3 套（原样 u8g2 BIN） | **9,534** | `html/resources/fonts/*.bin`（= `tools/dist/*.bin`） | 4,315+4,830+389；无需 FPK1 目录/校验 |
| 字体描述符/度量 | ≤ 90 | 生成器 | 3×`u8g2_font_source_t`(20 B)+度量 3×8 B+槽表（§3.2.4） |
| 日历 body（16 section 原始数据） | **1,164** | `tools/dist/` 16 个 section 文件 | 与 CAL1 body 逐字节一致 |
| 日历元数据 | 16 | 生成器 | year_min/max、holiday_year、版本、section 偏移表可编译期常量（可省略偏移表则 8 B） |
| 固定版式（仅日历模式 10 组件） | 430–550 | `resources/ui-layout.json` 过滤 `modes&1` | 预算取 **550** |
| **合计（预算）** | **11,354（取 11,400 含对齐余量）** | — | 占应用区 19.8% |

> 不含：BLE 文本、`NO DATA` 兜底字形、七段时钟字形（lite 无时钟模式）、待办字模、UIR2 其余 36 组件。若保留分屏/全屏时钟（本 lite 目标不含），需再 +0.8–0.9 KiB 版式与 helvb18 已含的字模。
>
> **F5 年度表（Lead 草案 `docs/lite-firmware-design-20261110.md:234`）**：rodata 仍保留**出厂默认年份**的节假日表（78 B，含在上述 1,164 B 内）作为 fallback；NVM 记录类型 4（≤512 B）覆盖年度数据（§3.5.4）。跨年时 NVM 无新数据 → 只少显示“班/休”标记，不破坏日历主体。
>
> **Lead 草案 D5（保留 UIR2 只读解析）的反向预算影响**：若不做固定 C 表而保留 UIR2 解析，rodata 放日历模式 UIR2 子集 payload（≈548 B，与固定表 550 B 相当），但**代码**需保留 `ui_resources` 解析/校验/路径（约 +1.2–2.1 KB）。按 §4.2 v1.0 目标值，镜像将变为约 52.8–53.7 KB、余量约 6.4–8.0%，**低于 10% 目标**。结论：存储/预算视角建议**固定 C 表**；若渲染一致性要求必须复用 UIR2 解析，应同时从别处（如日历渲染重写/字库裁剪）找回 ≥1.5–2 KB，属于 Lead 的取舍。

#### 3.2.2 生成方式（建议新增工具，本轮不实现）

1. 新增 `tools/embed_lite_resources.py`，输入：`html/resources/fonts/*.bin`、`tools/dist/*.bin`（CAL1 section 源文件）、`resources/ui-layout.json`；输出 `EPD/generated/lite_resources.c` + `.h`（生成文件入库，构建不依赖 Python）。
2. 生成形态（Keil/GCC 双构建可用，不用 `.incbin`）：
   ```c
   /* EPD/generated/lite_resources.c —— 由 tools/embed_lite_resources.py 生成 */
   #include <stdint.h>
   #include "u8g2_font.h"
   #include "lite_resources.h"
   const uint8_t g_lite_font_wqy9[4315] __attribute__((aligned(4))) = { 0x00, /* ... */ };
   const uint8_t g_lite_font_wqy12[4830] __attribute__((aligned(4))) = { /* ... */ };
   const uint8_t g_lite_font_helvb18[389] __attribute__((aligned(4))) = { /* ... */ };
   const u8g2_font_source_t g_lite_font_sources[LITE_FONT_SLOT_COUNT] = {
       { g_lite_font_wqy9,  sizeof(g_lite_font_wqy9),  NULL, NULL, 1U },
       { g_lite_font_wqy12, sizeof(g_lite_font_wqy12), NULL, NULL, 1U },
       { g_lite_font_helvb18, sizeof(g_lite_font_helvb18), NULL, NULL, 1U },
   };
   /* 日历：原始 section 数据 + 编译期索引 */
   const uint8_t g_lite_cal_month_names[91] = { /* ... */ };
   /* ... 16 个 section ... */
   const lite_cal_meta_t g_lite_cal_meta = { 2025, 2027, 2026, 1 };
   /* 固定日历版式（仅 modes&1 的 10 个组件） */
   const lite_component_t g_lite_calendar_layout[LITE_CAL_COMPONENT_COUNT] = { /* ... */ };
   ```
3. `--check` 模式：重新生成并逐字节比较已入库文件，与 `tools/resource_pack.py:250-267` 的 `generate(..., check=True)` 模式一致；接入 `tests/`。
4. 对齐：全部 `aligned(4)`（u8g2 按字节读，无 DMA 要求；4 B 对齐与 `sd_flash_write` 无关但便于未来映射）。放置普通 `.rodata`（`nrf_common.ld` 已有 `.rodata*` 入 FLASH），不需要改链接脚本；被代码引用即不会被 `--gc-sections` 回收。

#### 3.2.3 内存字体接入（无需外置源）

`u8g2_font_source_t` 已定义 `data` 非空 + `read==NULL` 即“内部 Flash 字体”语义（`GUI/u8g2_font.h:95-101`），`u8g2_font_read_byte()` 在 `read==NULL` 时直接 `u8x8_pgm_read(source->data + offset)`（`GUI/u8g2_font.c:126-145`）。因此 lite 只需：
- 生成 3 个源常量（上面数组）；
- `GUI_GetExternalFont()` 改为返回 `&g_lite_font_sources[slot]`（或直接改名 `GUI_GetFont`）；
- 删除 `font_store`/`fm25q04b` 的图像缓存与读错误路径；`u8g2_font.c` 中 `read != NULL` 的缓存分支可在 lite 中裁掉（估几百字节 [假设]）。
- `GUI_GetFontMetrics()` 从 `g_lite_font_*` 前 23 B 头解析（`font_geometry` 兜底保留）。

#### 3.2.4 是否压缩：实测收益 vs 代码成本

| 载荷 | 原始 | zlib -9 | 压缩后占比 | PackBits RLE（项目 `epd_rle` 同款） | 结论 |
| --- | ---: | ---: | ---: | ---: | --- |
| wqy9 BIN | 4,315 | 3,672 | 85.1% | 4,348（100.8%，反而变大） | 不压 |
| wqy12 BIN | 4,830 | 3,860 | 79.9% | 4,865（100.7%） | 不压 |
| helvb18 BIN | 389 | 377 | 96.9% | 391（100.5%） | 不压 |
| 3 槽合计/FPK1 | 9,590 | 7,893 | 82.3% | — | 若全量 deflate 省约 1.7 KB |
| CAL1 载荷 | 1,436 | 902 | 62.8% | — | 省 534 B |
| UIR2 载荷（lite 不存） | 2,541 | 1,181 | 46.5% | — | 不适用 |

**决策：rodata 默认数据不做通用压缩。**
- u8g2 字体本身已是位压缩格式，deflate 仅省 ~17%；
- 内置 `inflate` 约需 2–4 KB 代码 + 32 KiB 历史窗口 RAM（nRF52811 只有 24 KiB RAM，不可行）；若用自定义静态 Huffman/LZ，仅省 1.7 KB 却要 0.5–1 KB 代码 + 解压 RAM，净收益 <1 KB，且增加启动路径失败面；
- PackBits/RLE 对字模无效（>100%），对 CAL1 可省约 500 B，不值得引入格式。
- 若后期预算告急，更优先的备选是：把 CAL1 body（1,164 B）下沉到 8 KiB 保留区出厂预置（容量换尺寸，需同步链接/发布/生产工具）或裁 helvb18（389 B，但日历年份数字依赖它，不推荐）。

### 3.3 (b) 可变用户数据 → 8 KiB 应用数据保留区

#### 3.3.1 介质约束（决定格式）

| 约束 | 内容 | 出处 |
| --- | --- | --- |
| 页大小/擦除 | 4 KiB/页，`sd_flash_page_erase(page_number=addr/4096)` | `SDK/.../s112/headers/nrf_soc.h:901-930`；nRF52 NVMC |
| 写粒度 | `sd_flash_write(dst, src, size_words)`：**dst/src 必须 4 B 对齐，size 以 32 位字计**，最多一页 | `nrf_soc.h:863-898` |
| SoftDevice 启用 | 写/擦阻塞 CPU 与射频，完成事件 `NRF_EVT_FLASH_OPERATION_SUCCESS/ERROR` | `nrf_soc.h:867-885` |
| 源缓冲 | 完成事件前源数据不得修改 | `nrf_soc.h:881-882` |
| 区域合法性 | SoftDevice 只允许写“应用 Flash 区”；标准 Nordic 方案正是用 FDS（fstorage_sd 后端）使用该 8 KiB 区：FDS 从 UICR bootloader 地址(0x29000) 向下取 `FDS_PHY_PAGES×FDS_PAGE_SIZE=8192 B`→基址 `0x27000` | `SDK/.../fds/fds.c:1659-1699`、`fds_internal_defs.h:90-99`、`nrf_dfu_types.h:132-144` |
| 耐久 | nRF52 Flash **10,000 次擦/写循环**；同一 block 地址两次擦除间写入次数上限 nWRITE=181 | DevZone 官方答复（[devzone 15408](https://devzone.nordicsemi.com/f/nordic-q-a/15408/nrf52-write-erase-flash-cycles-confusion/58821)、[devzone 11357](https://devzone.nordic.com/f/nordic-q-a/11357/nrf52-flash-programming-writes-in-a-block-between-erase/42775)）；nRF52811 PS 本地 `docs/datasheets/nRF52811_PS_v1.2.pdf`（PDF 子集字体编码，本机未能自动抽取，数值标记 [假设]） |
| 时间 | 页擦除约 2–90 ms、字写约 68–338 µs（nRF52 系列；nRF52811 具体值待实机确认 [假设]） | 同上 DevZone 引用 nRF52 PS |

> 本设计的写法：小记录（配置/标注/HOL1/TIME）每次保存只发 **1 次`sd_flash_write`**（≤1,060 B ≈265 字，远小于一页 1,024 字）；GLY1 流式上传按 `0x25` 协议分 ≤16 帧写 + 1 次提交，每包 ≤20 次写（protocol-web §2.4.1）。每个地址两次擦除间至多写 1–2 次，满足 nWRITE=181 约束；页擦除只在页满/回收时发生，主循环内同步等待 SOC 事件（≤90 ms），写前喂狗。

#### 3.3.2 页布局

```
0x27000 ┌──────────────────────────────────────────────┐  Page A = 0x27000..0x28000
        │ page header 16 B (offset 0x000)             │
        │ record #0  (20 B hdr + payload, 4B 对齐)     │
        │ record #1                                    │
        │ ...  (append only)                           │
        │ 0xFF ... 未用                                │
0x28000 ├──────────────────────────────────────────────┤  Page B = 0x28000..0x29000
        │ page header 16 B                             │
        │ record #0 ...                                │
0x29000 └──────────────────────────────────────────────┘
```

- **A/B 双页**：两页都保存“每类数据的最新版本”，正常只在当前 active 页尾部追加；页满时把“每类最新记录”重放到另一页（页回收/compaction），写新页头提交后擦旧页。
- 页头始终**最后写**（记录先写、页头后写 = 页提交点）。

#### 3.3.3 可直接实现的 C 布局

```c
/* EPD/storage/internal_log.h —— lite 内置记录区（0x27000..0x29000） */
#define IL_BASE           0x00027000UL
#define IL_PAGE_SIZE      4096U
#define IL_PAGE_A         0U          /* +0x0000 */
#define IL_PAGE_B         1U          /* +0x1000 */
#define IL_PAGE_ADDR(p)   (IL_BASE + (uint32_t)(p) * IL_PAGE_SIZE)
#define IL_PAGE_MAGIC     0x3153564EUL /* "NVS1", little endian */
#define IL_RECORD_MAGIC   0x3143534EUL /* "NSC1" */
#define IL_FORMAT_VERSION 1U

typedef struct {                       /* 16 B, word aligned, written last */
    uint32_t magic;                    /* +0  IL_PAGE_MAGIC */
    uint32_t seq;                      /* +4  单调页序号，1..0xFFFFFFFF，越大越新 */
    uint16_t used;                     /* +8  页内已用字节（含 16 B 页头），未提交=0xFFFF */
    uint16_t state;                    /* +10 0=未提交/擦除中；1=已提交 */
    uint32_t crc;                      /* +12 CRC32(前 12 B) ^ 0xFFFFFFFF */
} il_page_header_t;
#define IL_PAGE_HEADER_SIZE  sizeof(il_page_header_t)   /* 16 */
#define IL_PAGE_STATE_COMMITTED 1U

/* 记录类型：只加不减；未知类型按“有效但忽略”处理，便于前后兼容 */
enum {
    IL_REC_EPD_CONFIG   = 1,  /* payload = 14 B epd_config_t */
    IL_REC_ANNOTATIONS  = 2,  /* payload = 16..1040 B ANNO blob（格式与现外置分区 3 的 REC1 载荷一致） */
    IL_REC_FONT_SUBSET  = 3,  /* GLY1/LBL1 包，≤1,024 B（0x25 slot 0x02 落盘；容量上限推导见 §3.5） */
    IL_REC_CAL_YEAR     = 4,  /* HOL1 年度节假日/调休覆盖，≤512 B（Lead 草案 F5；v1.0 可先不启用） */
    IL_REC_TIME_ANCHOR  = 5,  /* 时间锚点，4 B（Lead 草案 §8 可选；随记录区提交） */
};
#define IL_FLAG_TOMBSTONE  0x01U

typedef struct {                       /* 20 B, word aligned */
    uint32_t magic;                    /* +0  IL_RECORD_MAGIC */
    uint8_t  type;                     /* +4  IL_REC_* */
    uint8_t  flags;                    /* +5  bit0 = tombstone */
    uint16_t length;                   /* +6  payload 字节数，LE，可为 0（tombstone） */
    uint32_t revision;                 /* +8  每类单调递增，0 保留，保存时 old+1，溢出回 1 */
    uint32_t data_crc;                 /* +12 CRC32(payload) ^ 0xFFFFFFFF；length==0 时为 0 */
    uint32_t commit;                   /* +16 0xFFFFFFFF=未提交（pending）/ 0x00000000=已提交 */
} il_record_header_t;
#define IL_RECORD_HEADER_SIZE sizeof(il_record_header_t) /* 20 */
#define IL_ALIGN4(x)          (((x) + 3U) & ~3U)
#define IL_RECORD_TOTAL(len)  (IL_RECORD_HEADER_SIZE + IL_ALIGN4(len))
#define IL_PAGE_PAYLOAD_MAX   (IL_PAGE_SIZE - IL_PAGE_HEADER_SIZE) /* 4080 */

/* RAM 写缓冲：覆盖所有“小记录”（config 36 B / ANNO ≤1,060 B / HOL1 ≤532 B / TIME 24 B）
 * 以及 GLY1 ≤1,024 B 的整包（记录 1,044 B）。大包流式写入见 §3.3.3-2。 */
#define IL_MAX_RECORD_BYTES  IL_RECORD_TOTAL(1040)   /* 20 + 1040 = 1060 */
static uint8_t s_write_buf[IL_MAX_RECORD_BYTES] __attribute__((aligned(4)));
```

**两条写入路径**（均为 `0x25` 语义：BEGIN 写非活动副本 → COMMIT 写提交标记；旧副本在 COMMIT 前始终可用）：

1. **小记录单次写**（config / ANNO ≤1,040 B / HOL1 ≤512 B / TIME 4 B；`0x24` 标注、`0x90` 配置、`0x25` slot 0x01）：
   - 组装整条 `header(20 B, commit=0) + payload + 0xFF 填充` 到 `s_write_buf`，一次 `sd_flash_write`；
   - 写成功（`NRF_EVT_FLASH_OPERATION_SUCCESS`）即“已提交”，旧记录保留在同一页更早位置；
   - 页空间不足时先 compaction（§3.3.4）再追加。
2. **GLY1/LBL1 流式写**（`0x25` slot 0x02，包 ≤1,024 B）：对齐 protocol-web §2.4.3 的“BEGIN 擦除非活动副本 → DATA 落盘 → COMMIT 提交标记”，且 RAM 不放大：
   - **BEGIN**：校验 `total/crc/version`；空间不足则先 compaction；写 20 B 记录头（`commit=0xFFFFFFFF`、`length=total`、`data_crc=网页给的整包 CRC`）；
   - **DATA**：每帧 237 B 先入 244 B 对齐帧缓冲；跨帧保留 0–3 B 余量凑满 32 位字后 `sd_flash_write`（`size_words=帧字数`，等完成事件再回 `AC 02 durable`）；全部帧 ≤16 次 DATA + 1 次头 + 1 次提交 ≤20 次写（满足协议“单包写入 20 次以内”）；
   - **COMMIT**：从 flash 回读 payload 重算 CRC32（256 B 分块），与记录头 `data_crc` 及 `length` 比对；通过后写 `commit=0`（4 B 对齐字）→ **原子提交点**；失败/掉电保持 pending；
   - **ABORT/超时/断连**：不写 commit；pending 记录在下次上电扫描时被忽略，旧副本继续可用；其占用的页空间由下一次 compaction 回收（compaction 只重放 `commit==0` 的记录）。
   - 掉电窗口：头写一半/数据写一半/commit 写一半 → 记录校验失败或 `commit!=0` → 忽略 → 旧副本可用；commit 写成功后新副本生效。

> **为什么小记录也带 commit 字段**：统一格式/扫描逻辑，且单次写场景下 `commit=0` 与数据同一落盘，不额外增加写次数；流式场景则用它精确表达“未提交副本”。
>
> **页头 `used` 语义**：日常追加不重写页头；页头里的 `used` 只是最近一次 compaction 的快照，掉电后扫描活跃页从偏移 16 逐条解析到非法/撕裂记录为止，重建 used。扫描以记录头 magic/CRC/commit 为准。

#### 3.3.4 保存 / compaction / 掉电原子性

**正常保存（追加）**

1. `record = header(20) + ALIGN4(payload)`；
2. 若 `m_page_used + record <= 4096`：`sd_flash_write` 一次写入记录区（`commit=0`）；回读/内存不校验（CRC 靠载荷计算）；成功即提交（最后一条有效记录胜出）；
3. 若空间不足：compaction。

**Compaction（A/B 轮换）**

1. 目标页 S = 非 active 页；先 `sd_flash_page_erase(IL_PAGE_ADDR(S))`（若已是擦除态可跳过）；
2. 从 active 页收集**每类最新有效且已提交（`commit==0`）的非 tombstone 记录**（配置、标注、GLY1/LBL1、年度表、时间锚点；tombstone 表示“无该项”，不复制；pending 记录丢弃）；
3. 按固定顺序（配置→标注→字体→年度表→时间锚点）把各记录写入 S 偏移 16 起，逐条 `sd_flash_write`；
4. 写 S 页头（`magic/seq=active.seq+1/used/state=1/crc`），**这一步是提交点**；
5. 回读 S 页头与所有记录头，校验 magic/CRC/长度（失败则放弃 S，active 页仍有效，返回 `RS_IO`）；
6. `sd_flash_page_erase(active 页)`，令 active=S。

**掉电注入下的结果**

| 掉电时刻 | 恢复结果 |
| --- | --- |
| 追加记录写到一半 | 该记录 magic/CRC 非法 → 扫描停止于该记录；之前记录（含同类上一条）有效，**只丢失本次保存** |
| compaction 第 1–3 步中（记录未提交） | S 页头未写/magic 非法 → S 忽略；active 页完好 → 数据不丢 |
| compaction 第 4 步页头写一半 | 页头 CRC/`state` 非法 → S 忽略；active 页仍有效 → 数据不丢 |
| compaction 第 5 步校验失败 | 放弃 S，active 不变；返回错误让上层重试 |
| 第 6 步擦 active 页中途 | S 已提交且校验通过 → 取 S；active 变 0xFF/部分擦除 → 忽略 |
| 两页都非法 | 视为首次使用：配置用默认值（RAM），标注为空；首次保存时重建页（§3.3.5） |

**并发**：所有写操作串行在主循环（与现 `epd_config_process`/`calendar_annotations_store_process` 一致，`EPD_service.c:516-527`）；写期间禁止进入图片传输/资源会话（`epd_resource_idle()` 判忙，`EPD_service.c:412-420`）；写前 `app_feed_wdt()`。

#### 3.3.5 首次初始化 / 加载 / 损坏回退

```c
/* 上电（主上下文，仅一次） */
rs_result_t il_load(void);   /* 两页都扫描；返回 RS_OK / RS_NOT_FOUND（无有效页）/ RS_CRC（两页都坏→已清空 RAM 视图）*/

/* 加载算法 */
1. 对 p ∈ {A,B}: 读页头 16 B；magic==IL_PAGE_MAGIC && state==1 && crc 正确 → 候选；
2. 选 seq 最大的候选为 active；若都无 → RS_NOT_FOUND（上层用默认值/空标注，不立即写 Flash）；
3. 从偏移 16 顺序扫描到 4096：
   - 读 20 B 记录头；magic 非法 → 停止扫描（撕裂尾/新鲜擦除区）；
   - `commit != 0`（pending，例如 0x25 上传到一半被掉电）→ 该记录忽略并停止扫描（旧记录已在前）；
   - type 未知 → 记录头合法、`commit==0` 且 data_crc 通过时跳过（前向兼容），否则停止；
   - length 越界（>剩余）或 data_crc 校验失败 → 停止扫描；
   - 按类型记录“位置/length/revision/data_crc”，后写覆盖先写（最后有效版本胜出）；
   - tombstone 记录（`commit==0` 且 flags bit0）：把该类型标记为“已删除”；
4. 对配置：若存在则读出 14 B → epd_config_t；否则 RS_NOT_FOUND；
5. 对标注：存在则读出 blob（≤1040 B）→ `calendar_annotations_load()`；否则空。
```

- **首次初始化**：两页全 0xFF 时不格式化、不写；首次保存时直接以 A 页为目标写记录（A 页本就擦除态），最后写页头提交。若将来引入“出厂预置默认记录”，则只允许生产工具写一次。
- **损坏回退**：单条记录 CRC 错 → 回退到同页更早记录；整页坏 → 用另一页；两页都坏 → 默认值/空标注（**不自动擦写**，避免把坏页证据抹掉；下次保存再重建）。
- **版本迁移**：`il_page_header_t`/记录头都带 magic+版本；未来格式升级可读取旧记录后 compaction 到新格式。旧 FDS 数据**不兼容**（格式/位置语义不同），需按 §1.4 迁移方案处理。

#### 3.3.6 容量、共存与擦写寿命估算

页可用 4,080 B（=4,096−16）。记录尺寸（20 B 头）：

| 记录 | payload 上限 | 记录总大小（20 B 头 + 4 B 对齐） | 单页可容条数（仅该类） |
| --- | ---: | ---: | ---: |
| CONFIG | 14 | 36 | 113 |
| ANNO（空） | 16 | 36 | 113 |
| ANNO（10 条=176 B） | 176 | 196 | 20 |
| ANNO（30 条=496 B） | 496 | 516 | 7 |
| ANNO（64 条=1,040 B） | 1,040 | 1,060 | 3 |
| GLY1/LBL1 | ≤1,024 | ≤1,044 | 3 |
| HOL1 年度表 | ≤512 | 532 | 7 |
| TIME 锚点 | 4 | 24 | 170 |

**关键约束 1：所有“最新记录 + 一份新副本”必须能在一个 4 KiB 页内共存。** 设 `others` = 除目标外所有类型最新记录之和（config 36 + ANNO A + HOL 532 + TIME 24），目标记录大小 R：

```
16（页头）+ others + 2R ≤ 4,080        ← 追加/流式写的前提（旧+新、或 pending+已提交）
```

以 ANNO=64 条（A=1,060B）、HOL1 512B 为例：`others = 36+1,060+532+24 = 1,652` → `2R ≤ 2,412` → **R ≤ 1,206 B**。GLY 记录 R=20+GLY：

| ANNO 上限 | HOL1 | others | GLY 硬上限 R≤(4,080−16−others)/2 → payload 上限 |
| --- | ---: | ---: | ---: |
| 64 条（1,040 B） | 512 B | 1,652 | R≤1,206 → **GLY ≤ 1,186 B** |
| 64 条 | 0（rodata 固化） | 1,120 | R≤1,472 → GLY ≤ 1,452 B |
| 32 条（528 B） | 512 B | 1,140 | R≤1,462 → GLY ≤ 1,442 B |
| 32 条 | 0 | 608 | R≤1,728 → GLY ≤ 1,708 B |

**关键约束 2：ANNO 是高频更新项，必须给“下一次追加”留余量，否则每次保存都触发 compaction（擦除放大 ×2）。** compaction 后页内已有全部最新记录（含旧 ANNO A）；下一次 ANNO 保存要追加新 A。设剩余空闲 F：

```
F = 4,080 − 16 − others − R           （R=GLY 记录大小，无 GLY 时 R=0）
每 q+1 次 ANNO 保存触发 1 次 compaction，q = floor(F / A)，每次 compaction 对两个物理页各擦 1 次
每个物理页每 10,000 次擦除以年限 = 10,000 / (每年 ANNO 保存次数 × 1/(q+1))
```

给 lite 的明确建议（§3.5 有与 protocol-web 的最终对齐表）：

- **v1.0（Lead D11：仅内置字模、无 GLY）**：ANNO 64 条 + HOL1 512 B：F=4,080−16−1,652=2,412 → q=2 → 每 3 次保存 1 次 compaction，每页 0.333 擦/保存 → 1 次/天≈82 年、10 次/天≈8.2 年、100 次/天≈0.82 年（最坏 64 条全满）。
- **v1.1 启用 GLY1（推荐上限 1,024 B，R=1,044）**：ANNO 64 条：F=4,080−16−1,652−1,044=1,368 → q=1 → 每 2 次保存 1 次 compaction → 每页 0.5 擦/保存 → 10 次/天≈5.5 年（最坏）。若 ANNO 降到 32 条（A=516）：F=4,080−16−1,140−1,044=1,880 → q=3 → 每 4 次保存 1 次 compaction → 每页 0.25 擦/保存 → 10 次/天≈11 年。
- **禁止**：GLY>硬上限（如上表），或记录接近整页（F<A，每保存都 compaction，100 次/天≈100 天）；这也是 v1 不接受 9.7 KB 完整 FPK1 的原因。
- HOL1/GLY/TIME 本身是低频写入（每年/按字符集变化/关机），其擦写成本可忽略；**寿命由 ANNO 保存频率决定**。
- 建议软件节流：同内容去重（沿用现 `persistent_record_save` 的“committed CRC 相同则跳过”，`EPD/app/calendar_annotations_store.c:146-154`）；连续编辑合并 2 s 防抖；网页端限制标注保存频率（如 3 分钟内最多一次）。

### 3.4 (c) Bootloader / DFU 对 8 KiB 区的保护核实

| 核实点 | 结论 | 证据 |
| --- | --- | --- |
| 应用数据区容量 | `NRF_DFU_APP_DATA_AREA_SIZE=8192` | `SDK/17.1.0_ddde560/dfu/sdk_config.h:1281-1287` |
| DFU 区结束地址 | `DFU_REGION_END = bootloader_start − NRF_DFU_APP_DATA_AREA_SIZE = 0x29000 − 0x2000 = 0x27000` | `SDK/.../nrf_dfu_types.h:134-152` |
| 预编译 Bootloader 实际布局 | 从 `tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex` 读出 **BLD1 描述符：app_start=0x19000、bootloader_start=0x29000、app_data_bytes=8192、settings_backup=0x2E000、settings=0x2F000、security_flags=3** | 2026-11-10 运行 `tools/dfu_release.py:209-232` 的 `bootloader_layout()` 实测 [实测]；发布清单 `_build/nrf52811_xxaa-v0x21-release.json:19-28`、`:58` |
| DFU 安全配置 | 签名必须 1、降级防护 1、强制双 Bank 0、单 Bank 配置 0（因此“有空间则双 bank，否则单 bank 原地”） | SDK `dfu/sdk_config.h:1020-1021`、`:1045-1046`、`:1060-1061`、`:1071-1072`；`release.json:29-37` |
| DFU 缓存选址 | `bank1_start = align(bank0_start + bank0.image_size)`；写缓存前断言 `cache_address <= DFU_REGION_END`，且 `required_size <= DFU_REGION_END − cache_address` | `SDK/.../nrf_dfu_utils.c:87-104`、`:140-198` |
| 当前镜像下的实际行为 | bank0 起点 0x19000、镜像 55,932 B → `bank1_start = align(0x26A7C)=0x27000`，而缓存可用空间 = `0x27000−0x27000=0` → 触发删除 app 并回退到 **单 bank 原地更新**（新镜像写回 0x19000 起，overall ≤57,344 B） | 上述源码 + `release.json:4-8`、`:29-37`；`docs/internal-flash-8k-20261008.md:24` |
| 是否擦 8 KiB 区 | **不擦**：DFU 的所有写/擦目标都 ≤ `DFU_REGION_END(0x27000)`（缓存 bank1 起点已被限制在 0x27000，且 required_size>0 时不会选它；原地更新写 0x19000 起） | 同前 |
| 发布工具保护 | `APP_END=0x27000`、`FDS_START=0x27000`、`FDS_END=0x29000`；审计要求 app HEX 区间 ⊆ `[0x19000,0x27000)`，并要求 bootloader 的 `app_data_bytes == 8192`、BLD1 与发布配置一致 | `tools/dfu_release.py:24-31`、`:413-447` |
| 应用链接脚本 | 应用 `FLASH: ORIGIN=0x19000, LENGTH=0xE000`（止于 0x27000），越界链接期报错 | `SDK/17.1.0_ddde560/gcc_nrf52.ld:8-13` |

**结论：无需改 Bootloader，也无需改链接脚本。** 理由：

1. 已部署的 8 KiB Bootloader 已经通过 BLD1 声明 `app_data_bytes=8192`，DFU 逻辑天然把 0x27000 作为 DFU 区终点，应用 OTA 不会碰该区；生产 Bootloader 与固件配套 SHA 已记录（`release.json:56-58`）。
2. 应用链接脚本已停在 0x27000；lite 只是使用一段本就保留、当前闲置的区域，不改变分区/链接布局。
3. 改 Bootloader/分区属于高风险动作：Bootloader **不能通过应用 OTA 更新**（`release.json:56` `application_only_ota_updates_bootloader: false`），必须对每台已部署设备做 SWD 重刷；同时要改 UICR、BLD1、DFU 发布审计、旧数据迁移与回退约束，代价远大于收益。lite 按本方案预算（§4）可在现布局内完成。
4. 若未来功能继续增长，需要把应用区扩到 64 KiB（回收 8 KiB），应作为**独立容量项目**评估，参考 `docs/internal-flash-followup-20261018.md:63-65`、`docs/flash-optimization-roadmap-20260915.md:93`；且需确认现场设备实际 Bootloader（见 §7 风险 1）。
5. 注意：**用 `gcc_nrf52_debug.ld`（84 KiB）构建时应用会覆盖 0x27000–0x2E000**，任何内置存储测试/产测都不得用调试布局；量产与存储回归必须用生产链接脚本。

---

### 3.5 与 `0x25 LITE_DATA` / GLY1 / F5 的联合预算（响应 protocol-web，2026-11-10）

> 输入：`docs/design-inputs/04-protocol-web-contract.md` §2.4.4/§2.4.5/§7（新 `0x25 LITE_DATA` + `0xAC`：META/BEGIN/DATA/COMMIT/ABORT，单包协议上限 4,080 B，两副本原子提交，META 返回 revision/length/crc32）；Lead 草案 `docs/lite-firmware-design-20261110.md:234`（F5 年度节假日/调休表进 NVM）、`:412`（GLY1 ≤2,048 B）、`:430`（4 类记录合计 3,700 B）。**本节结论以第 02 号文档为准，Lead 草案 §5.3.3/§5.3.5 的数字需按本节修正。**

#### 3.5.1 协议要求 → 本设计的落点

| protocol-web 要求 | 本设计实现 |
| --- | --- |
| 两个用户数据槽：ANNO（≤1,040 B）、GLY1/LBL1（协议上限 4,080 B） | ANNO = 记录类型 2；GLY1/LBL1 = 记录类型 3；同处 8 KiB 日志区。**GLY 实际上限不是 4,080 B，见 3.5.2** |
| BEGIN 写非活动副本 | 记录类型 3 走“流式写”（§3.3.3-2）：BEGIN 写 `commit=0xFFFFFFFF` 的记录头；旧记录（更早位置）保持可用。**不要求每次 BEGIN 擦页**——擦除只在 compaction 时发生（语义等价、寿命更优）；协议侧不应依赖“BEGIN 后旧副本物理消失” |
| DATA 落盘、可重复 offset 幂等 | 帧数据追加到 pending 记录 payload；每帧 ≤1 次 `sd_flash_write`，回 `durable`；总写次数 ≤20（协议要求） |
| COMMIT 原子切换 + 整包 CRC32 | COMMIT 从 flash 重算 payload CRC32，校验 `length==total` 后写 `commit=0`（4 B 字）；`commit` 是唯一提交标志 |
| 掉电保留旧副本；未 COMMIT 副本重启忽略 | 扫描只接受 `commit==0` 的记录；pending 记录被忽略，其空间由下次 compaction 回收；旧记录在 COMMIT 前始终更早存在 |
| META revision/length/crc32 | 直接取最新已提交记录头的 `revision`/`length`/`data_crc`（CRC 多项式与网页一致：0xEDB88320、初值/终值异或 0xFFFFFFFF） |
| 事务期间与显示/标注互斥 | 复用 `epd_resource_idle()` + 主循环独占；`0x25` 期间拒绝 `0x24` 与 WRITE_BLOCK/CLEAR/REFRESH（协议 §2.4.3） |
| `0x25` 帧不能进 16 B 普通命令队列 | 沿用 `0x24` 模式：ISR 收帧到 ≤256 B 暂存 → 主循环落盘 → 主循环回 `0xAC` |

**RAM 代价**：小记录一次写用 1,060 B 缓冲；GLY 流式写只需 244 B 帧缓冲 + 256 B CRC 扫描缓冲（复用现有缓冲区），**不需要 4 KB 整包 RAM**。GLY 记录 ≤1,044 B 时也可退化为“整包入 1,060 B 缓冲一次写”，两种实现二选一。

#### 3.5.2 结论 1：GLY 4,080 B 协议上限在 8 KiB 区内**不可实现**；硬上限约 1.2 KB

推导见 §3.3.6“关键约束 1/2”。要同时满足“旧副本保留（旧+新两份）+ ANNO 1,040 B + HOL1 512 B + 配置 + 时间锚点”，单个 4 KiB 页放不下 2×(20+4,080)=8,200 B 的 GLY 双副本（仅此就超过 8 KiB 全区）。

| 方案 | ANNO 上限 | HOL1 | GLY payload 硬上限（旧+新可共存） | 推荐协议上限（留余量） | 典型汉字数（WQY12 平均 35.1 B/字） |
| --- | ---: | ---: | ---: | ---: | ---: |
| **A（推荐 v1.1 默认）** | 64 条 1,040 B | 512 B（NVM） | **1,186 B** | **1,024 B** | ≈28 字 |
| B（标注减半换容量） | 32 条 528 B | 512 B | 1,442 B | 1,280 B | ≈36 字 |
| C（年度表固化 rodata，放弃 F5 网页更新） | 64 条 | 0 | 1,452 B | 1,280 B | ≈36 字 |
| D（B+C） | 32 条 | 0 | 1,708 B | 1,536 B | ≈43 字 |
| E（坚持 4,080 B） | — | — | 需要 ≥ **9,852 B** 数据区（2×4,100+1,652）；即使只要求“单份可放”也需 ≥5,768 B，但会失去旧副本/追加余量 | 不可行 | — |

**给协议/网页的明确答复**：
- `0x25` 的 GLY1 **协议上限从 4,080 B 下调为 1,024 B**（v1.1 默认方案 A）；网页容量预检按 1,024 B 拦截并提示“生僻字过多，请减少标注条数/生僻字”。
- 若 Lead 决定 **v1.0 不启用 GLY**（Lead D11 倾向，`lite-firmware-design-20261110.md:217`），则 8 KiB 区只需 ANNO+HOL1+CONFIG+TIME，**ANNO 保持 64 条、GLY 不占容量**；GLY 作为 v1.1 增量（同时协议上限 1,024 B）。
- 若 Lead 坚持 **GLY 2,048 B**（草案 `:412`）：不可行——在 ANNO 64 条下硬上限 1,186 B；即使 ANNO 降 32 条也只有 1,442 B。**必须把 GLY 降到 ≤1,186 B，或选方案 B/D（ANNO 32 条）把上限提到 1,442/1,708 B**；GLY 1,280 B 需搭配 ANNO 32 条（0.333 擦/页/次，10 次/天最坏≈8.2 年）。
- 若改选 **LBL1 点阵**（协议 §2.4.7）：64 条×40–60 B ≈2.6–3.8 KB，同样超硬上限；需 **≤32 条标注并压缩点阵**才可能 ≤1,280 B，或按方案 E 扩数据区（不推荐）。
- **不建议**“不做旧副本、只写单份+commit”来换 4,080 B：违反 protocol-web §2.4.4 的掉电承诺，且大记录会摧毁 ANNO 追加余量（见 3.5.3）。

#### 3.5.3 结论 2：寿命由 ANNO（而非 GLY/HOL）决定；GLY 占位会显著放大 ANNO 擦除

按 §3.3.6 模型（ANNO 64 条=1,060 B 记录、HOL1 512 B、config、time）：

| 配置 | compaction 后空闲 F | q（两次 compaction 间的 ANNO 追加数） | 每次保存擦/页 | 10 次/天最坏年限 |
| --- | ---: | ---: | ---: | ---: |
| 无 GLY（v1.0） | 2,412 | 2 | 0.333 | ≈8.2 年 |
| GLY 1,024 B | 1,368 | 1 | 0.5 | ≈5.5 年 |
| GLY 1,280 B | 1,112 | 1 | 0.5 | ≈5.5 年 |
| GLY 1,434 B（方案 B 上限附近） | 958 | 0 | 1.0 | ≈2.7 年 |
| ANNO 32 条 + GLY 1,024 B | 1,880 | 3 | 0.25 | ≈11 年 |
| ANNO 32 条 + GLY 1,280 B | 1,624 | 2 | 0.333 | ≈8.2 年 |

- 1 次/天典型使用下，所有方案均 >20 年；上表是**“64 条全满 + 每天 10 次编辑”**的保守上界。
- 因此若 v1.1 启用 GLY，建议同时把 **ANNO 上限从 64 条降到 32 条**（可把 8.2→11 年、5.5→11 年），或在网页侧对“64 条标注 + 每天多次编辑”做保存节流。

#### 3.5.4 HOL1（F5 年度节假日/调休表）

- payload ≤512 B（78 B 表 + 年份/版本/对齐余量），记录 532 B；每年 1–2 次写入，寿命与容量可忽略。
- rodata 侧仍保留**出厂默认年份表**（2026 年 78 B）作为 NVM 无数据时的 fallback；NVM 记录类型 4 覆盖之（满足 Lead F5，又不会因跨年完全失去“班/休”标记）。
- 在方案 A（ANNO 64 + GLY 1,024 + HOL 512）下，硬上限公式已计入 HOL；若 GLY 必须更大，可把 HOL 改为 rodata-only（省 532 B，GLY 硬上限 +260 B），但次年班休标记需 OTA 更新——需 Lead 权衡。

---

## 4. 全局 Flash 预算

### 4.1 现状（实测）

| 项 | 字节 | 出处 |
| --- | ---: | --- |
| 应用镜像（BIN） | **55,932** | `_build/nrf52811_xxaa.bin` 文件大小；`release.json:4-8` |
| 应用区容量 | 57,344 | `gcc_nrf52.ld:11` |
| 当前余量 | **1,412**（2.5%） | — |
| `.text`/`.data`/`.bss` | 55,712 / 220 / 9,232 | `arm-none-eabi-size _build/nrf52811_xxaa.out`（2026-11-10）[实测] |
| 静态 RAM + 2 KiB 栈 | 9,452 + 2,048 = 11,500 | 同上；RAM 预算 15,656（`gcc_nrf52.ld:12`，0x3d28）→ 余 4,156 |

### 4.2 lite 目标预算

**可裁剪代码来源（LTO-aware line-table 字节归属，2026-11-04 size spike 基线 BIN 56,388 B；当前 55,932 B ≈ −456 B，误差 ±0.5 KB）** [构建，来源 `output/work-20261104/size/report.md:96-148` 与 `baseline_analysis.json` 的 `line_bytes`]

| 来源文件 | 归属字节 | lite 处置 | 净保留估算 |
| --- | ---: | --- | ---: |
| `EPD/fm25q04b.c` | 1,380 | 删 | 0 |
| `EPD/resource_store.c` | 2,522 | 删（新日志约 +0.9–1.3 KB 另计） | 0 |
| `EPD/persistent_record.c` | 520 | 删（并入新日志） | 0 |
| `EPD/resource_crc.c` | 44 | 留（新日志用 CRC32） | 44 |
| `EPD/resource_crc_flash.c` | 104 | 删 | 0 |
| `EPD/font_store.c` | 1,684 | 删外部加载/校验 | 0 |
| `EPD/resource_protocol.c` | 1,088 | 删 | 0 |
| `EPD/resource_transfer.c` | 334 | 删 | 0 |
| `GUI/ui_resources.c` | 2,436 | 删解释器（固定表约 +0.3 KB 另计） | ≈300 |
| `GUI/todo_items.c` | 1,918 | 删 | 0 |
| `GUI/calendar_resources.c` | 1,150 | 改常量访问器 | ≈250 |
| `EPD/app/calendar_annotations_store.c` | 660 | 留（改介质） | 660 |
| `EPD/board/EPD_config.c` | 938 | 留（改介质） | 938 |
| `EPD/service/EPD_service.c` | 6,232 | 部分裁（资源维护/待办/时钟刷新） | −1,500…−2,500 |
| `GUI/GUI.c` + `GUI/ui_render.h` | 3,598 + 2,382 | 部分裁（时钟/待办/自定义样式绘制） | −1,500…−2,500 |
| `GUI/u8g2_font.c` | 2,812 | 部分裁（外部源缓存/读错误路径） | −500…−900 |
| `GUI/fonts.c` | 56 | 改内置入口 | 56 |

- **直接删除/改造归属合计**：1,380+2,522+520+104+1,684+1,088+334+2,436+1,918+1,150 ≈ **13,136 B**（不含保留的 resource_crc 44 B）。
- **部分裁剪（LTO 内联，无法逐符号精确归属，按上面区间）**：约 **3,500–5,900 B** [假设]。
- **新增 lite 代码（v1.0，仅日历+传图）**：内置记录区 ≈900–1,300 B（含 compaction/扫描/CRC/页管理）+ sd_flash 封装与 SOC 事件等待 ≈250–400 B + 字体/日历常量访问器 ≈300–500 B + 固定版式渲染简化（净负）→ **+1,450–2,200 B** [假设]。
- **新增代码（v1.1：0x25 LITE_DATA + GLY1 overlay）**：在 v1.0 基础上再 **+1,000–2,000 B**（`0x25` 状态机/暂存/应答 + GLY 覆盖查字 + 提交语义；protocol-web 估 +1–2 KB Flash，`docs/design-inputs/04-protocol-web-contract.md:776`、`:848`）[假设]；NVM 容量占用 GLY ≤1,044 B（§3.5）。
- **净裁剪区间**：v1.0 = `13,136 + (3,500…5,900) − (1,450…2,200)` = **14,936–16,586 B**；v1.1 = **12,936–15,586 B**。题目给的“可裁剪 15–20 KB”**只有 v1.0 且需要接近上半区才能达到**；20 KB 需要额外重写日历渲染器，属乐观值 [假设]。

**预算表（v1.0，无 0x25/GLY）**

| 项 | 保守（净裁 14.9 KB） | 目标（净裁 15.7 KB） | 乐观（净裁 16.6 KB） | 上限 |
| --- | ---: | ---: | ---: | ---: |
| lite 代码 | 40,996 | 40,209 | 39,346 | — |
| 不可变默认数据（rodata） | 11,354 | 11,354 | 11,354 | — |
| **合计** | **52,350** | **51,563** | **50,700** | **57,344** |
| 余量 | 4,994（8.7%） | 5,781（10.1%） | 6,644（11.6%） | — |
| 余量占容量 | 8.7% | 10.1% | 11.6% | 目标 ≥10%（5,735 B） |

**预算表（v1.1，+0x25/GLY，新增代码 +1.0–2.0 KB，取中值 +1.5 KB）**

| 项 | v1.0 目标值 | v1.1（+1.0 KB） | v1.1（+1.5 KB） | v1.1（+2.0 KB） |
| --- | ---: | ---: | ---: | ---: |
| 图像 BIN | 51,563 | 52,563 | 53,063 | 53,563 |
| 余量 | 5,781（10.1%） | 4,781（8.3%） | 4,281（7.5%） | 3,781（6.6%） |
| 结论 | 达标 | 低于 10% 目标 | 需从别处再省 ~1.5 KB | 需从别处再省 ~2 KB |

> v1.1 落地路径：Lead D11 已建议 **v1.0 不带 GLY**，把 `0x25`/GLY 作为 v1.1；届时需在 §4.2 备选（渲染器重写/日历表下沉）中先取得 ≥1.5–2 KB，再启用 GLY。若 v1.1 预算不成立，**GLY 功能应继续推迟**，而不是压缩 ANNO/牺牲掉电语义。

- 满足项目 ≥10% 余量目标的条件：**净裁剪 ≥ 15,677 B**（按 rodata 11,354 B 计；即 代码+数据 ≤51,609 B；净裁 15.7 KB 时 BIN=51,563 B、余 5,781 B=10.1%）。这落在估算区间中部，**可行性较高但需要 size spike 用真实构建确认**。
- 若实测净裁剪只有 13–14 KB：合计约 53.2–54.3 KB，余量 3–4 KB（5–7%）→ 触发备选方案（按优先级）：
  1. 日历 body（1,164 B）下沉到 8 KiB 保留区出厂预置（容量换尺寸，需发布/产测工具配合）；
  2. 进一步重写日历渲染（固定版式专用绘制，预计再省 3–6 KB，但工作量/回归风险高）；
  3. 压缩/裁剪字库（收益 <1 KB，不推荐）。
- **RAM 侧**：删除 resource_transfer 双 244 B 缓冲、todo 选择表约 0.4 KB、font_store 缓存等，预计净减约 1–1.5 KB；新日志静态量约 +1.2 KB（1,060 B 写缓冲 + 页状态/CRC）→ 净 RAM 约持平或略降。GLY/LBL1 流式写**不需要 4 KB 暂存**（244 B 帧缓冲 + 256 B CRC 扫描缓冲复用现有）；若采用“整包入缓冲一次写”模式，GLY ≤1,024 B 时仍用同一 1,060 B 缓冲。`0x25` 状态机另加约 +0.3 KB [假设]。RAM 仍满足 15,656 B 预算。

### 4.3 与 size spike 的对齐与验收口径

- 采用 size spike 的基线与方法：LTO 单分区，line-table 归属 ≠ 净收益；所有裁剪必须用真实 ARM 构建 A/B 确认（`output/work-20261104/size/report.md:1-7`、`:96-148`、`:196-263`）。
- 建议 lite 预算验收门槛（写入 size spike 任务）：
  1. `BIN <= 51,609 B`（10% 余量）为通过线；`BIN <= 52,350 B`（≥8.7%）为可接受线；
  2. map/ELF 中 `binary size = text + data` 口径（`tools/check_flash_budget.py:5-24`，limit 57,344、reserve 4,096）；
  3. rodata 默认数据实际字节数（从 map 读 `g_lite_*` 符号）必须在 11,354 ± 128 B；
  4. RAM 静态 + 2 KiB 栈 ≤15,656 B。
- 注意 size spike 报告基于 2026-11-04 基线 56,388 B；当前 `_build` 为 55,932 B。两者差异为 2026-11-04 后已落地的优化，不改变模块占比结论；最终预算以 lite 真实构建为准 [未验证]。

---

## 5. 图片是否内置存储的评估

### 5.1 尺寸事实

| 项 | 数值 | 出处 |
| --- | ---: | --- |
| 面板 | 7.5" UC8179 800×480 BWR（黑白+红双平面） | `EPD/driver/UC8179.c`、`EPD/hal/epd_panel.h`；`README.md` |
| 单平面 1bpp | 800×480/8 = **48,000 B** | — |
| BWR 双平面 | **96,000 B** | `EPD/service/EPD_service.h:67`（`EPD_MAX_BLOCKS 512` 注释“96KB / 192B”，512×192=98,304） |
| 8 KiB 保留区 | 8,192 B = 单平面的 17.1%、双平面的 8.5%；**需 11.7 倍容量才够整帧** | — |

### 5.2 压缩/降采样评估 [实测]

对 `_build/host_tests/ui_render/*/device.pixels`（800×480 调色板 1 B/像素：0 黑、1 白、2 红）转 1bpp 双平面后用项目 `epd_rle` 同款 PackBits（按 236 B 块，`EPD/service/epd_rle.h:19-20`）压缩：

| 场景类型 | 原始 | RLE(236B 块) | 占比 | 结论 |
| --- | ---: | ---: | ---: | --- |
| 日历/文字页（default-1） | 96,000 | 11,596 | 12.1% | 仍 > 8,192 B |
| 六行日历（six-rows） | 96,000 | 12,197 | 12.7% | 仍 > 8,192 B |
| 带背景图（holiday-background） | 96,000 | 12,705 | 13.2% | 仍 > 8,192 B |
| 编辑态（resource-edit-4） | 96,000 | 14,099 | 14.7% | 仍 > 8,192 B |
| 竖条纹/棋盘/随机噪声（最坏） | 96,000 | 49,221 | 51.3% | 完全放不下 |
| zlib 参考（文字页双平面） | 96,000 | 4,130–4,663 | 4.3–4.9% | 理论可进 8 KiB，但需 32 KiB 窗口/数 KB 解压代码，nRF52811 24 KiB RAM 不可行 |

- **降采样**：4× 降采样（200×120）后 BWR 双平面 = 6,000 B，勉强可进 8 KiB 区，但会占掉用户数据区约 3/4，且图片需网页端/固件端缩放算法，失去“传图”精度；不推荐。
- **UIR2 背景图**：默认资源无位图，`ui-layout` 只有颜色/矩形；图片路径是独立“直传（WRITE_BLOCK/RLE→面板 RAM）”，从未持久化（`docs/display-resource-audit-20261017.md:3,18`；`EPD/service/epd_service_transfer.c:228-229` 只调 `write_ram`）。

### 5.3 结论

**不把图片存进内置 Flash。** 理由：
1. 全帧 96,000 B 是 8 KiB 区的 11.7 倍，物理上不可能；存 app rodata 更不可能（超过整个应用区）。
2. 即使只存压缩帧，日历类画面 RLE 后仍 11.6–14.1 KB > 8 KiB；照片/噪声类 RLE 后约 49 KB。zlib 虽能到 4.5 KB，但 nRF52811 的 24 KiB RAM 与代码预算均不支持 inflate。
3. 墨水屏**断电自保持**：显示完成后可整机断电/深睡，图像不丢失；设备复位/重新上电后才需要重绘，此时由网页重新下发（网页保留原图/工程）。这符合 lite“日历 + 传图”的即时显示定位。
4. 传图路径已直接写面板 RAM，无 Flash 擦写寿命与掉电一致性问题（`EPD/service/epd_service_transfer.c:213-236`）。

**例外条件**（仅在产品明确要求时考虑）：
- 固定开机图/logo：可放 app rodata 的压缩小图（如 200×120、1bpp、RLE 后 1–3 KB），开机/恢复时解码显示；不进 8 KiB 区、不占用用户数据。
- 需要“离线轮播多图”：超出本设计范畴，应评估回收 8 KiB 后的 64 KiB 应用区或外置 Flash 方案，不建议在 lite 上做。

---

## 6. 测试策略

### 6.1 宿主 C 模拟 Flash（沿用现有 pattern）

- 现有模式：`tests/test_resource_store.c:11`（`static uint8_t flash[524288]`）、`:44-79`（stub `fm25q04b_init/probe/read/write/erase_sector`；写用按位与模拟 1→0，擦除置 0xFF，并带 `init_fail`/`erase_partial` 故障开关）；`tests/test_font_store.c:15,39-86`、`tests/test_storage.c:31`、`tests/test_resources_reload.c:10-44` 同模式 [源码]。
- lite 新记录区测试 stub 改为 `sd_flash_write/sd_flash_page_erase`：
  - 写：断言 `dst % 4 == 0`、`src % 4 == 0`、`size <= 1024`、地址 ⊆ {0x27000..0x28000, 0x28000..0x29000}；实现 `flash[dst+i] &= src[i]`；
  - 擦：断言页号 ∈ {0x27, 0x28}；整页置 0xFF；
  - 完成事件：同步投递 `NRF_EVT_FLASH_OPERATION_SUCCESS` 或按测试配置延迟/投递 ERROR；
  - 全局统计每次擦除次数（用于寿命/放大断言）。
- 用例矩阵：
  1. 空区上电 → 默认配置、空标注、无写 Flash；
  2. 保存配置/标注 → 重新上电 → 值一致、`revision` 递增、`data_crc` 一致；
  3. 同内容重复保存 → 不产生写操作（去重）；
  4. tombstone/清除 → 上电回默认/空，且清除后不残留旧值；
  5. 记录 CRC 篡改 / 长度越界 / 未知类型 / 记录头撕裂 → 回退到旧记录或默认；
  6. 页头 CRC 篡改 / state=0 / magic 错 → 该页忽略，回退另一页；
  7. 两页都坏 → 默认值且不自动擦写；
  8. 页满触发 compaction → 数据不丢、页序递增、擦除次数符合预期；
  9. 标注 0/1/10/30/64 条边界 + 配置 14 B；容量边界不含填充越界；
  10. 并发保护：资源会话/图片传输期间调用保存 → `RS_BUSY`、不写。
- 参考现有测试：`tests/test_storage.c`、`tests/test_resource_store.c`、`tests/test_resource_erase.c`、`tests/test_calendar_annotations.c`、`tests/test_service_config.py`；新测试建议命名 `tests/test_internal_log.c`，并接入 `tests/run_host_tests.sh`。

### 6.2 掉电注入

- 在 stub 中增加“第 N 次写入只落 k 字节 / 第 N 次擦除只落半页”的故障注入；对保存/compact 的**每个写入与擦除边界**做参数化矩阵：
  - 追加记录：header 前/中/后、payload 前/中/后；
  - compaction：目标页擦除后、每条重放记录后、页头前/中/后、旧页擦除前/中/后。
- 断言：恢复后“最后一次成功 ACK 的数据”必在（或按设计只丢当前未 ACK 的一次）；两页至少一页可用；不得出现“配置与标注来自不同 revision 导致语义错配”（两者独立记录，各自 revision，可接受）。
- 与现有 `docs/external-resources-p4-20260916.md:100`（外置真实擦写/断电待验证）一样，内置区最终仍需实机掉电测试。

### 6.3 DFU / 升级前后保留

- 发布审计（`tools/dfu_release.py`、`tests/test_dfu_release.py:305`、`tests/test_dfu_layout.cjs`、`tests/test_bootloader_validation.py`）扩展断言：
  1. 应用 HEX 区间 ⊆ `[0x19000,0x27000)`；
  2. Bootloader BLD1 `app_data_bytes=8192`（已由 `bootloader_layout()` 校验）；
  3. full HEX 生成不含 `0x27000–0x29000` 数据；
  4. OTA 前后用设备模拟：写记录 → 模拟 Bootloader DFU（仅写 app 区）→ 记录仍在；
  5. `NRF_DFU_APP_DATA_AREA_SIZE` 发布配置 = 8192 且与实际 BLD1 一致。
- 实机验证：一次真实 OTA 前后读回配置/标注（BLE 0xA9/0xA2）比对；用 nrfjprog 读回 0x27000 区 CRC 前后一致。
- 注意：SWD 全片擦除/产测会清 8 KiB 区 → 工厂流程需 re-provision（默认值即可，标注为空）。

### 6.4 容量边界与寿命

- rodata 预算断言：新增构建检查或测试，读 map 中 `g_lite_*` 符号总字节，断言 ≤11,400 B（防止资源增长悄无声息吃掉余量）。
- 应用 BIN 预算：`tools/check_flash_budget.py --limit 57344 --reserve 5734`（lite 建议把 reserve 提到 5,734 B = 10%）。
- 寿命加速：宿主循环模拟 1 万次“页满→compaction”，断言每物理页擦除次数近似均分、compaction 频率符合 §3.3.6 模型（v1.0 无 GLY：ANNO 64 条时每 3 次保存 1 次 compaction；v1.1 GLY 1,024 B 时每 2 次），且不出现额外擦除放大；输出年限表。
- 数据容量：标注 64 条（1,060 B）+ 配置（36 B）+ GLY1 1,024 B（1,044 B）+ HOL1 512 B（532 B）+ TIME 4 B（24 B）= **2,696 B ≤4,080 B**，compaction 后可全部保留；但同时容纳“旧+新副本”的追加约束见 §3.5（GLY 硬上限 1,186 B）；断言越界上传返回 `RS_INVALID` 而非静默截断。

### 6.5 回归与兼容

- BLE 协议回归：配置 0x90/0x93/0x99、标注 0x24/0xA2/0xA8 的字节格式、ACK token/revision/data_crc 不变（`EPD/service/epd_protocol.h:26-35`）；`tests/test_service_config.py`、`tests/test_calendar_annotations.c` 改介质后应无需改协议断言。
- 网页交叉验证：读回/写回标注与配置；确认网页不再依赖资源维护能力位（`RESOURCE_CAP_*`，`EPD/service/resource_protocol.h:6-15`）时能降级；新增“lite 能力位/命令集”协商（见 §7）。
- 图片回归：WRITE_BLOCK/RLE 路径不变（`tests/test_rle.c`、`tests/test_legacy_ble_transfer.cjs`）；确认图片模式不因删除资源维护路径而受影响（`EPD/service/EPD_service.c:489-490` 的图片例外保留）。

---

## 7. 风险与待确认项

| # | 风险/待确认 | 影响 | 建议/缓解 |
| ---: | --- | --- | --- |
| 1 | **现场设备 Bootloader 不一定与 8k 预编译 HEX 一致**。仓库只有 `tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex`（含 BLD1 8192）与历史 `..._s112.hex`（无 BLD1 描述符，被审计工具拒绝）；`Bootloader/` 源码/构建目录在仓库中不存在（[未验证] 是否被有意移出仓库）。旧 Bootloader 的 `NRF_DFU_APP_DATA_AREA_SIZE` 若是 12 KiB/默认 3 页，0x27000 可能被当作 DFU 缓存区，OTA 时擦写数据区 | 数据区被 OTA 破坏 | lite 发布前用 nrfjprog/设备读回确认 UICR bootloader 地址与 Bootloader 版本/配对 SHA；固定配套 8k Bootloader（`release.json:58` SHA）；产线统一 SWD 烧写完整 8k 组合；不满足的设备先升级 Bootloader |
| 2 | **实机耐久/掉电未验证**：10,000 次循环、页擦除 2–90 ms、字写 68–338 µs、以及“同一 block 两次擦除间 181 次写”的判定口径来自 nRF52 系列 PS/DevZone，nRF52811 具体值未从本地 PDF 自动抽取 [假设] | 寿命估算偏差、功耗/连接抖动 | 实机掉电/耐久测试 + 拉取 nRF52811 PS 原文核对；写操作只在 main 空闲窗口、写前喂狗、避免图片传输并发 |
| 3 | **年度数据更新**：节假日/调休表若固化 rodata，跨年后只能靠固件 OTA 更新（不能像外置资源那样网页更新） | 次年“班/休”标记过期 | **已按 Lead F5 决议解决**：rodata 保留出厂默认表（78 B）作为 fallback，年度数据放 NVM 记录类型 4（HOL1 ≤512 B，网页每年 1–2 次更新，§3.5.4）；2025–2027 之外的年表需一次固件 OTA（或把月/春节/节气表扩到 ≥10 年，+约 88 B） |
| 4 | **GLY1/标注字模容量冲突**：protocol-web 的 `0x25` 协议上限 4,080 B、Lead 草案 GLY1 ≤2,048 B；8 KiB 区放不下“旧+新副本 + ANNO 64 条 + HOL1” | 上传/掉电语义无法实现，或寿命骤降 | **已量化**（§3.5）：GLY 硬上限在方案 A 下为 **1,186 B**，建议协议上限 **1,024 B**；2,048 B 不可行（ANNO 64 条下硬上限 1,186 B；即使 ANNO 32 条也仅 1,442 B）。v1.0 不启用 GLY（Lead D11），v1.1 按 §3.5 容量表启用；若坚持 GLY 更大，只能把 ANNO 降到 32 条（GLY≤1,442 B，0.333 擦/页/次）或改选更小的 LBL1（≤32 条 + 压缩点阵） |
| 4b | **LBL1 点阵方案**（Lead 草案方向之一）：64 条×40–60 B ≈2.6–3.8 KB，超 §3.5 硬上限 | 需改方案或容量 | 若选 LBL1：标注条数需 ≤32 且点阵压缩到 ≤1.3 KB 量级（`04-protocol-web-contract.md:368`）；传输层（META/BEGIN/DATA/COMMIT）不变 |
| 5 | **代码裁剪估计不确定**：line-table 归属 ≠ 净收益；LTO 可能把删除模块的常量池/内联残余留在调用方；size spike 尚未跑 lite 原型 | 可能达不到 10% 余量 | 以 §4.3 门槛做真实构建 A/B；余量不足时按 §4.2 备选顺序处理；先做“能裁剪的最大单点”（ui 解释器/todo/font_store/resource_store）原型验证 |
| 6 | **迁移/旧数据丢失**：OTA 升级不执行旧固件代码，外置 Flash 的旧配置/标注不会自动进内置区；8 KiB 区旧 FDS 数据不兼容 | 用户升级后配置回默认、标注为空 | 网页 DFU 前读回备份、DFU 后重发（§1.4）；发布说明；若要求无感迁移，需旧固件先支持“迁移到 8 KiB”的过渡版本（成本高，建议不做） |
| 7 | 8 KiB 区历史内容未知（可能是旧 FDS 或其他残留），首次读取必须严格 magic/CRC 校验；不能因“读到非 0xFF”就当有效数据 | 误读垃圾导致默认/异常 | 严格校验收敛到“两页都无效→默认值”，不自动擦除；首次保存时重建 |
| 8 | **硬件外置 Flash 去留**：lite 软件禁用 SPI1 与驱动后，若板子上仍贴 FM25Q04B 且 CS 浮空，可能增加待机漏电/误动作 | 省电目标打折 | 硬件确认：CS 上拉/固定高或后续 BOM 去件；软件不初始化 SPI1、不配置 P0.12–15 为输出（保持输入/默认态） |
| 9 | 调试/测试用 84 KiB 链接布局会覆盖 8 KiB 区与 Bootloader | 测试数据/固件被破坏 | 存储相关主机测试与产测只用生产布局；在测试脚本中断言 `gcc_nrf52_debug.ld` 不参与存储用例 |
| 10 | 写记录期间重启/断连：sd_flash 操作同步阻塞 ≤90 ms，可能错过 BLE 连接事件 | 偶发断连 | 只在空闲/用户操作后写；避免在传输/刷新窗口；必要时延长连接间隔/从机延迟（BLE 参数在 Lead/协议侧确认） |
| 11 | 8 KiB 区写保护：SoftDevice 对应用区写入有 `NRF_ERROR_FORBIDDEN`；本方案依赖标准 FDS 用法（fds.c:1659-1699）。若 lite 仍关闭 fstorage 直接调 `sd_flash_*`，需确认 S112 允许该地址 | 写失败 | 已确认 S112 提供 `sd_flash_write/page_erase`（`nrf_soc.h:898-930`）；原型阶段实机写一次验证；不要启用 BPROT 保护该区 |
| 12 | 产品需求尚未闭环：lite 是否保留“时钟/待办/自定义字体/年度更新”任何一项都会改变预算与布局 | 设计返工 | 需 Lead/产品确认 lite 功能矩阵（本报告按“仅日历+传图、无时钟、无待办、无动态 UI、无外置资源维护”设计，并给出扩展位） |

---

## 8. 供 Lead 综合的关键结论（≤15 条）

1. **外置 Flash 依赖是整条资源链**：`fm25q04b` 驱动 + `resource_store`(ERS) + `persistent_record`(REC1) + `font_store`(FPK1) + `calendar_resources`(CAL1) + `ui_resources`(UIR2) + `todo_items`(TODO) + `resource_protocol/transfer` + `epd_resources`；删除 fm25q04b 后 SPI1 完全不用，面板 SPI0 不受影响（`EPD/hal/fm25q04b.c:12-16` vs `EPD/hal/EPD_driver.c:29-30`）。
2. **实测外置包尺寸**（设备内，含 32 B ERS 头）：分区表 176 B；配置 62 B；标注 64 B（默认）/1,088 B（最大）；CAL1 1,468 B；UIR2 2,573 B；FPK1 9,622 B；TODO 53 B（默认）/2,677 B（最大）；默认总占用 **14,018 B**，最大个人数据 **17,666 B**（512 KiB 的 2.7%/3.4%）——外置 512 KiB 严重冗余。
3. **字模实测 9,534 B**（4,315+4,830+389），FPK1 额外 56 B 目录；CAL1 body 1,164 B + 272 B 头；UIR2 默认 2,541 B（46 组件，**不是旧文档的 440 B**）；标注最大 1,040 B；配置 14 B；TODO 最大 2,645 B。
4. **lite 不可变数据放 app rodata 预算 11,354 B**（取 11,400 B 含对齐）：3 套字模 9,534 + 日历 body 1,164 + 元数据 16 + 固定日历版式 430–550 + 字体描述符 90；由新脚本 `tools/embed_lite_resources.py` 从 `html/resources/fonts/*.bin`、`tools/dist/*.bin`、`resources/ui-layout.json` 生成 C 数组（带 `--check`），4 B 对齐，不改链接脚本，`u8g2_font_source_t{data,read=NULL}` 直接读内存字体。
5. **默认数据不压缩**：字模 zlib 仅 82.3%、PackBits RLE >100%；CAL1 zlib 62.8% 仅省 ~500 B；nRF52811 无 32 KiB 窗口 RAM 做 inflate，自定义解压代码净收益 <1 KB——不值得。
6. **可变数据用 8 KiB 区 A/B 双页追加日志**（0x27000/0x28000 各 4 KiB）：页头 16 B（magic `NVS1`/seq/used/state/CRC，最后写=提交点）；记录头 **20 B**（magic `NSC1`/type/flags/tombstone/length/revision/data_crc/**commit**）+ 4 B 对齐 payload；类型 1=配置(14 B)、2=标注(16–1,040 B)、3=GLY1/LBL1(**≤1,024 B**，v1.1)、4=HOL1 年度表(≤512 B)、5=时间锚点(4 B)。`commit=0xFFFFFFFF` 为 pending、`0` 为已提交——直接对应 `0x25` 的 BEGIN/COMMIT 语义。
7. **掉电原子性**：小记录（配置/ANNO/HOL1/TIME）单次 `sd_flash_write`（≤1,060 B）写入并提交，旧记录在页内更早位置保留；GLY1 走 `0x25` 流式写——BEGIN 写 pending 头、DATA 每帧 ≤1 次写（全包 ≤20 次）、COMMIT 回读校验整包 CRC32 后写 4 B `commit=0`（唯一提交点）；ABORT/掉电保留 pending（重启忽略）与旧副本。页满时 compaction 到另一页、**新页头写成功并回读校验后才擦旧页**；所有 `sd_flash_write` 的 dst/src 必须 4 B 对齐、长度按字计（`nrf_soc.h:863-898`）。
8. **寿命**（20 B 头、ANNO 64 条=1,060 B 记录、HOL1 512 B）：compaction 后页内空闲 F=4,080−16−(36+1,060+532+24)−R；v1.0 无 GLY 时 q=2（每 3 次保存 1 次 compaction、每页 0.333 擦/保存）→ 1 次/天≈82 年、10 次/天≈8.2 年；v1.1 GLY 1,024 B 时 q=1（每 2 次保存 1 次、每页 0.5 擦/保存）→ 10 次/天最坏≈5.5 年，若 ANNO 降到 32 条则约 11 年。配置/年度表/时间锚点写入极少，可忽略。**禁止接近整页的大记录**；标注保存需去重（committed CRC 相同跳过）+ 2 s 防抖 + 网页保存节流。
9. **Bootloader/DFU 不需要改**：预编译 8k Bootloader 的 BLD1 实测 `app_data_bytes=8192`（0x29000−0x2000=0x27000）；`DFU_REGION_END=0x27000`、缓存选址与大小检查均 ≤0x27000（`nrf_dfu_utils.c:87-104,140-198`），当前 55,932 B 镜像下 DFU 走单 bank 原地更新，**OTA 不擦 8 KiB 区**；应用链接脚本 `gcc_nrf52.ld:11` 已停在 0x27000，**加载/链接脚本均不需改**。
10. **不要动 Bootloader 的扩容方案**：改 8 KiB 需 SWD 重刷 Bootloader（应用 OTA 不能更新 Bootloader，`release.json:56`）+ UICR/BLD1/审计/回退联动，收益仅是容量；lite 方案在现布局内可行，扩容留作独立容量项目。
11. **全局预算**：当前 BIN 55,932/57,344（余 1,412）。lite v1.0 净裁剪估算 **14.9–16.6 KB**（line-table 归属可直接删除/改造 13,136 B + 部分裁剪 3.5–5.9 KB − 新增 1.45–2.2 KB）；加 rodata 11,354 B 后：**保守 52,350 B（余 4,994/8.7%）→ 目标 51,563 B（余 5,781/10.1%）→ 乐观 50,700 B（余 6,644/11.6%）**；满足 10% 余量需净裁剪 ≥15,677 B（按 rodata 11,354 B 计），需 size spike 真实构建确认。v1.1 若加 `0x25`+GLY（+1–2 KB 代码）则 BIN 约 52.6–53.6 KB、余量降到 6.6–8.3%，**必须先找到 1.5–2 KB 再启用 GLY**（备选顺序：日历表下沉 8 KiB 出厂预置 > 渲染器重写 > 字库压缩；Lead D5 保留 UIR2 解释器会再吃掉 1.2–2.1 KB，与 10% 目标冲突）。
12. **图片不内置存储**：800×480 BWR 双平面 96,000 B，是 8 KiB 区的 11.7 倍；RLE 后日历类 11.6–14.1 KB 仍超 8 KiB，噪声类约 49 KB；zlib 理论 4.5 KB 但 24 KiB RAM 无法提供 32 KiB 窗口。结论：**不存图，墨水屏自保持 + 网页重发**；例外仅允许 app rodata 放 ≤数 KB 的固定开机图。
13. **测试口径**：宿主 C 用 RAM 数组模拟 Flash（写=按位与、擦=0xFF，沿用 `tests/test_resource_store.c:11,44-79`）→ 改为 stub `sd_flash_write/page_erase` 并注入 SOC 完成事件；必须覆盖掉电注入（每个写/擦边界）、DFU 前后保留、0/1/64 条标注边界、compaction 擦除放大与 1 万次加速寿命；另加 rodata 预算断言（map `g_lite_*` ≤11,400 B）。
14. **最大风险**：①现场 Bootloader 是否为 8k（否则 0x27000 可能被 DFU 缓存使用）——必须实机确认/产线统一；②**GLY1 容量冲突已量化**（硬上限 1,186 B，建议协议上限 1,024 B；Lead 草案 2,048 B 不可行；LBL1 64 条≈2.6–3.8 KB 更不可行，需 ≤32 条+压缩）——v1.0 不启用 GLY，v1.1 按 §3.5 表决策；③网页“缺字自动生成字模”流程在 lite v1.0 失效（改为拒绝/提示，或 v1.1 GLY1 1,024 B≈28 个典型汉字）；④OTA 不会自动迁移旧外置数据，需网页 DFU 前备份/DFU 后重发；⑤年度节假日表按 F5 走 NVM（≤512 B）已解决容量，但网页需新增 HOL1 上传/校验。
15. **建议的 lite 最终布局（权威输入）**：应用区 `0x19000–0x27000`（57,344 B）= lite 代码 39.4–41.0 KB + 默认数据 11,354 B；应用数据区 `0x27000–0x29000`（8,192 B）= Page A/B 双页日志（配置 14 B、标注 ≤1,040 B、HOL1 ≤512 B、时间锚点 4 B；v1.1 再加 GLY1/LBL1 **≤1,024 B**）；Bootloader `0x29000–0x2E000` 与 settings 不动；外置 Flash 驱动/分区/资源协议全部删除。**代码预算门槛：BIN ≤51,609 B（10% 余量，v1.0 通过线），可接受 ≤52,350 B（8.7%，v1.0 底线）**。

---

### 附：本报告引用到的关键文件/产物索引

| 用途 | 路径 |
| --- | --- |
| 分区/容量/地址 | `EPD/storage/resource_layout.h`、`_build/nrf52811_xxaa-v0x21-release.json`、`SDK/17.1.0_ddde560/gcc_nrf52.ld` |
| ERS/REC1/FPK1/CAL1/UIR2/TODO 格式 | `EPD/storage/*.c/.h`、`GUI/fonts.c`、`GUI/calendar_resources.c`、`GUI/ui_resources.c`、`GUI/todo_items.h`、`GUI/calendar_annotations.h`、`EPD/board/EPD_config.h` |
| 生成器/预算工具 | `tools/resource_pack.py`、`tools/ui_resource_codec.py`、`tools/font_store_tool.py`、`tools/check_flash_budget.py`、`tools/dfu_release.py` |
| 有效模拟镜像/fixture | `_build/host_tests/reload-flash.bin`、`_build/host_tests/ui_render/*/`、`html/resources/fonts/*.bin`、`tools/dist/*.bin` |
| Bootloader 预编译/布局 | `tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex`、SDK `dfu/sdk_config.h`、`nrf_dfu_types.h`、`nrf_dfu_utils.c`、`nrf_dfu_validation.c` |
| 体积归属/实验 | `output/work-20261104/size/report.md`、`output/work-20261104/size/baseline_analysis.json`（`output/` 为本地生成目录，不入库） |
| 既往评审（供交叉核对） | `docs/internal-flash-8k-20261008.md`、`docs/internal-flash-data-inventory-20261005.md`、`docs/internal-flash-followup-20261018.md`、`docs/display-resources-uir2.md`、`docs/todo-calendar.md`、`docs/ble-protocol.md` |
