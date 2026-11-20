# lite 固件设计输入 01：运行架构盘点、功能裁剪与省电策略

> 状态：设计输入（供 Lead 综合为 lite 固件设计文档的一章）。
> 范围：现固件运行架构盘点、保留/裁剪/改造矩阵、时间方案、仅全刷刷新策略、省电状态机与广播策略、保留项体积/E2E 取舍、风险。
> 数据来源约定：`文件:行号` 均指当前工作区（git dev）源码；体积数字来自 `_build/nrf52811_xxaa.{out,map}` 与 `_build/_sym_all.txt`（ARM GCC 9.3.1，`-Os -flto -flto-partition=one`）。**符号级体积是 LTO 后的函数符号求和，不能直接相加为 BIN 变化**，精确净收益以 size-spike（`05-flash-size-spike.md`）实测为准。
> 未验证/假设项在文中以 **[未验证]**、**[假设]**、**[待实测]** 标注；所有电流/能耗数字都是估算模型，不是硬件测量。

---

## 0. 结论速览（详细证据见后续章节）

1. 现固件**默认配置（`wakeup_pin=0xFF`）下广播永不停止**，且实际广播间隔是 **250 ms**（`APP_ADV_INTERVAL=400 × 0.625 ms`，`main.c:70` 注释写的 1 s 与常量不符），这是 lite 最大的可省功耗项（估算 25–30 µA）。
2. 去掉时钟模式/局刷对「日历」功耗**几乎无影响**：日历本来就是每自然日一次全刷；省掉的是时钟/待办模式的分钟级刷新、OLD/NEW 缓冲与局刷驱动代码。
3. 去掉 1 Hz 定时器后**必须重做唤醒节拍**：1 Hz 回调同时承担了「喂看门狗、累计时间、跨日检测」三件事。推荐用 **30 s 慢拍 app_timer** 替代（唤醒 2,880 次/日，等效平均电流 ≈0.002 µA，可忽略），保留 24 位 RTC 回绕（1024 s）内的 tick 累计和 ppm 补偿。
4. 若「无时钟模式」后仍用 SYSTEMOFF（当前图片模式 120 s 广播超时会进入），**时间会丢失**：唤醒=复位，`m_timestamp` 回到默认 `2025-01-01`（`main.c:119`），且默认未配置唤醒脚时 SYSTEMOFF 无法被用户唤醒。lite 应默认不自动 SYSTEMOFF。
5. 时间正确性最终取决于「两次 BLE 校时之间」的 RC 漂移（实测 −298 ppm ≈ 25.7 s/天，规格 ±500 ppm ≈ 43.2 s/天）；软件补偿只能修平均频偏，温度/个体差异需靠 BLE 重同步策略保证。
6. 仅全刷后：**日历每自然日一次全刷的能耗与现状相同**；残影问题消失（全刷自带消残影），代价是任何刷新都是 3–5 s 闪烁；刷新去抖/最短间隔与失败退避需要显式设计。
7. 资源内置化存在硬预算矛盾：外置三包 `fonts.ers 9,634 B + calendar.ers 1,480 B + ui.ers 440 B ≈ 11.5 KiB` 需要进入 56 KiB 应用区（8 KiB 数据区放不下 9.6 KiB 字库），必须靠功能裁剪或字体子集化腾空间，与 `02/03/05` 联合定案。
8. 推荐广播策略：无硬件唤醒源时用**常驻慢广播 1–2 s**（≈6–11 µA → 3–5.5 µA）；确认有按键/唤醒脚后再改用「唤醒→窗口广播→深睡」（平均 1–3 µA）。TX 功率可配 −4/−8 dBm 进一步降耗。
9. 保留 DFU、看门狗、电压/低电量、GATT/时间同步、配置读写（内置 Flash）；这些合计应用代码约 1–2 KiB 级，换来 OTA 与可靠性，不建议在 lite 中裁掉。
10. 所有电流数字均为估算，**电池容量、面板刷新电流/时间、DSLP 电流、广播事件电荷、VDD 是否直连电池** 都必须硬件实测后才能写进产品指标。

---

## 1. 现固件运行架构盘点

### 1.1 模块规模与职责

| 层/模块 | 文件（行数） | 职责 | lite 处置方向 |
| --- | --- | --- | --- |
| 入口/生命周期 | `main.c`（1,126） | 初始化序列、1 Hz 时钟、ppm 补偿、广播/唤醒脚、SYSTEMOFF、WDT、主循环 | 改造（去 1 Hz/时钟、重做广播与睡眠） |
| BLE 服务 | `EPD/service/EPD_service.c`（966） | 公开 API、BLE 事件路由、连接生命周期、主循环 `ble_epd_process`、INIT/图片入口、离线请求 | 改造（删资源/离线协议） |
| 显示刷新 | `EPD/service/epd_service_display.c`（505） | 显示请求/重试、电池守卫、全刷、时钟局刷、面板省电 | 改造（只留全刷） |
| 命令 | `EPD/service/epd_service_cmd.c`（561） | 命令分发、配置校验/应用、模式切换、标注、图片模式入口 | 改造（裁剪命令集） |
| 通知/回执 | `EPD/service/epd_service_control.c`（240） | `t=/v=/mtu=`、模式/显示 ACK、记录回执、配置回读 | 保留主体 |
| 传图 | `EPD/service/epd_service_transfer.c`（294） | CRC16 分块、块 ACK、RLE 解压、QUERY/RESET、bulk reply 重发 | 保留 |
| service 头/队列 | `epd_service_internal.h`、`epd_cmd_policy.h`(135)、`epd_command_queue.h`(73)、`epd_display_queue.h`(70)、`epd_work_queue.h`(20)、`epd_offline.h`(36)、`epd_protocol.h`(37) | 声明、命令属性、队列、离线状态 | 部分删除 |
| 广播适配 | `epd_advertising.c`（102） | SDK 广播初始化/数据编码 | 改造（慢广播/功率） |
| 应用策略 | `EPD/app/epd_refresh_policy.c`(80)、`epd_clock_refresh.c`(236)、`epd_clock_window.h`(39)、`epd_battery_policy.h`(54)、`epd_resources.c`(50)、`calendar_annotations_store.c`(194)、`calendar_annotations_tx.c`(74) | 刷全/局决策、局刷窗口、电池策略、资源激活、标注读写 | 删除时钟局刷；其余改造 |
| 板级 | `EPD/board/EPD_config.c`(184)、`EPD_config.h`(47)、`epd_board.h`(25) | 14 B 持久配置（引脚/型号/唤醒脚/模式/周起始/全刷间隔） | 改造（字段裁剪、内置 Flash 存储） |
| HAL | `EPD/hal/EPD_driver.c`(553)、`EPD_driver.h`(102)、`epd_panel.h`(105)、`fm25q04b.c`(577)、`fm25q04b.h` | SPI/GPIO/ADC/BUSY/LED、外置 Flash 驱动、面板虚表 | 删外置 Flash；其余保留 |
| 面板驱动 | `EPD/driver/UC8179.c`(503)、`epd_models.c`(42)、`uc81xx.h`(53) | 全刷/局刷/写 RAM/温度/DSLP | 保留全刷，删局刷路径 |
| 存储 | `EPD/storage/resource_store.c`(379)、`font_store.c`(405)、`persistent_record.c`(105)、`resource_crc*.c`(29)、`resource_layout.h`(33) | 外置 Flash 分区/记录/资源/字库 | 删外置；`persistent_record` 改造为内置 Flash 后端 |
| GUI | `GUI/GUI.c`(813)、`Adafruit_GFX.c`(1600)、`u8g2_font.c`(939)、`Lunar.c`(766)、`todo_items.c`(345)、`ui_resources.c`(276)、`calendar_resources.c`(171)、`fonts.c`(389)、`calendar_annotations.c`(399)、`font_geometry.c`(18) + 头 `ui_render.h`(375)、`clock_layout.h`(426)、`clock_text.h`(129)、`calendar_grid.h`(204)、`ui_schema.h`(155) | 资源驱动 UI 解释器、5 模式绘制、农历/节日、标注、待办 | 裁剪为「日历+图片」固定/静态布局渲染 |

**规模口径**：`EPD/service` 5 个 `.c` 合计 2,566 行；`EPD/app` `.c` 634 行；`EPD/storage` `.c` 918 行；`GUI` 主要 `.c` 约 5,700 行。基线体积（`arm-none-eabi-size`，`_build/nrf52811_xxaa.out`）：**text 55,712 + data 220 = BIN 55,932 / 57,344 B（余 1,412 B）**；bss 9,232 → 静态 RAM 9,452 + 2,048 栈 = 11,500 / 15,656 B（余 4,156 B）。

### 1.2 初始化顺序（`main()`，`main.c:1032-1115`）

| # | 步骤 | 关键行为/副作用 | lite 影响 |
| --- | --- | --- | --- |
| 1 | `log_init()` | `NRF_LOG_INIT(timestamp)`，发布构建 `NRF_LOG_ENABLED=0` | 保留（编译期关闭） |
| 2 | 读/清 `RESETREAS`（`main.c:1043-1045`） | 供复位恢复策略使用 | 保留，扩展「时间持久化」 |
| 3 | 看门狗复位 + 临界电压 → SYSTEMOFF（`main.c:1048-1054`） | 防止临界电量下反复刷屏 | 保留 |
| 4 | WDT 初始化/使能（`main.c:1065-1068`） | 60 s（legacy `WDT_CONFIG_RELOAD_VALUE=60000`） | 保留，**节拍需重新设计（§2/§3）** |
| 5 | `timers_init()`（`main.c:350-358`） | `app_timer_init()` + 创建 1 Hz 周期定时器 | 改为 30 s 慢拍 |
| 6 | `power_management_init()` | `nrf_pwr_mgmt_init()` | 保留 |
| 7 | `ble_stack_init()`（`main.c:736-754`） | SD 使能、BLE 配置、observer 注册 | 保留 |
| 8 | `scheduler_init()` | `APP_SCHED_INIT(4 B, 10)`（`main.c:96-99,342`） | 保留，队列可缩小 |
| 9 | `gap_params_init()` | 设备名 `NRF_EPD_xxxx`、PPCP 7.5–15 ms/latency 6/timeout 4 s（`main.c:81-93`） | 保留 |
| 10 | `gatt_init()` | MTU 247，`max_data_len=MTU-3`（`main.c:921-924,764-773`） | 保留 |
| 11 | `ble_dfu_buttonless_async_svci_init()` | buttonless DFU | 保留 |
| 12 | `services_init()` → `ble_epd_init()`（`EPD_service.c:769-801`） | 命令/显示队列、配置初始化+读取（`epd_config_init` 内 **`fm25q04b_init()` 外置 Flash 初始化**，`EPD_config.c:28`）、标注 store、`todo_items_init()`、`EPD_GPIO_Load`、GATT 服务注册 | 改为内置 Flash 记录层；删 todo |
| 13 | `epd_resources_reload()`（`main.c:1082`） | 挂载外置 Flash 分区、校验 fonts/calendar/ui 资源 | 改为编译期内置资源（无运行时挂载） |
| 14 | `advertising_init()` | 广播数据：flags + 完整设备名（adv），128-bit 服务 UUID + app 版本特征（scan rsp） | 保留（可精简 adv 数据） |
| 15 | `conn_params_init()` | 连接参数协商（失败不断连） | 保留 |
| 16 | `application_timers_start()`（`main.c:365-374`） | 记录基准 tick、启动 1 Hz 重复定时器（保持 RTC 常开） | 改慢拍 |
| 17 | `advertising_start()` | 进入 fast 广播 | 改造（§5.3） |
| 18 | 首帧显示（`main.c:1096-1106`） | 任何复位都 `ble_epd_on_timer(force=true)`，WDT 复位时保留模式/默认时间（2025-01-01） | 改造（时间恢复策略、图片模式空白问题） |
| 19 | 主循环（`main.c:1109-1114`） | `ble_epd_process` → `app_sched_execute` → 离线断连请求 → `idle_state_handle`（喂狗 + 日志 + `nrf_pwr_mgmt_run` 睡眠） | 简化 |

> 关键点：外置 Flash 在**服务初始化内部**被初始化（`EPD_config.c:28`），资源在第一次显示前加载（`main.c:1079-1082` 注释）。lite「完全不用外置 Flash」会同时改动初始化序列、配置读取、资源获取三处。

### 1.3 主循环、命令队列与显示队列

**主循环职责**（`main.c:1109-1114`）：`ble_epd_process()` 每轮推进连接清理/INIT/图片入口/电池/资源传输/通知重发/命令与显示队列调度；`app_sched_execute()` 执行被投递的工作（命令执行、GUI 刷新都在这里跑）；`idle_state_handle()` 喂狗并进入 `sd_app_evt_wait()`（`main.c:974-991`）。

**命令路径**（`EPD_service.c:544-588`、`epd_service_cmd.c:477-560`）：

| 阶段 | 行为 | 证据 |
| --- | --- | --- |
| BLE GATTS 写（SoftDevice 事件中断） | `on_write` → CCCD 处理或 `epd_service_on_write` | `EPD_service.c:600-623` |
| 前置过滤 | 离线状态只放行资源 op 8；`GET_CONFIG` 单独挂起；`RESOURCE(0x26)` 走独立接收；资源会话期间阻塞显示命令 | `EPD_service.c:546-564` |
| 紧急命令 | `INIT/SET_ANNOTATIONS/WRITE_BLOCK/QUERY_STATUS/RESET_TRANSFER/SYS_RESET/SYS_SLEEP/CFG_ERASE` **在中断上下文直接执行** | `epd_cmd_policy.h:11-21` |
| 普通命令 | 2 槽 ×16 B 环形队列（`EPD_CMD_QUEUE_SIZE=2`，`EPD_service.h:78-79`），`app_sched` 投递，主循环 `epd_process_next_command` 顺序执行 | `epd_command_queue.h`、`epd_service_cmd.c:536-560` |
| INIT 特例 | 只登记 `init_pending`，阻塞式面板 init（复位 10 ms + BUSY ≤1 s，最坏约 1 s）在主循环执行；此前已排队命令必须先完成 | `epd_service_cmd.c:194-201`、`EPD_service.c:314-368` |
| 图片模式入口特例 | 首块 `WRITE_BLOCK` 只置 `picture_entry_pending` 并回 `0xA0 status=3 (RESTART)`；主循环确认面板 init 成功后提交 `MODE_PICTURE` | `EPD_service.c:272-311`、`epd_service_transfer.c:118-149` |

**显示刷新队列**（`epd_display_queue.h`、`epd_service_display.c:57-67`）：单槽「最新覆盖」（timestamp + pending/scheduled/processing），`app_sched` 投递到主循环执行 `epd_gui_update`；刷新期间 `is_refreshing=true` 阻止中断里的 `WRITE_BLOCK` 重入面板操作（`epd_service_transfer.c:124-129`），也阻止 `ble_epd_on_timer` 再排刷新（`EPD_service.c:895-896`）。

**刷新触发源汇总**（现状）：

| 触发 | 入口 | 现状行为 |
| --- | --- | --- |
| 1 Hz 定时器 | `clock_timer_timeout_handler` → `ble_epd_on_timer(ts,false)`（`main.c:331-335`） | 跨日/每分钟判定、刷新决策、低电轮询、标注接收超时 |
| BLE 校时/设模式/配置/周起始 | `ble_epd_on_timer(...,true)`（`epd_service_cmd.c:277,420,436`） | 立即排一次强制刷新 |
| 显示完成/清屏/重刷命令 | `cmd_display`（`epd_service_cmd.c:203-234`） | 进入图片模式、驱动 clear/refresh、回 `0xAB` ACK |
| 资源激活/记录恢复/断连/传图超时 | `epd_resource_event`、`epd_connection_process`、`epd_config_restore` | 置 `force_full_refresh` 并请求刷新 |
| 启动/复位 | `main.c:1096-1106` | 强制刷新（图片模式除外，刷新策略直接跳过） |
| 电池状态变化 | `epd_battery_process`（`epd_service_display.c:483-504`） | 低电→正常/临界时强制刷新 |

### 1.4 时间子系统（1 Hz + 校时 + ppm 补偿）

- **1 Hz 周期定时器**：`CLOCK_TIMER_INTERVAL=TIMER_TICKS(1000)`（`main.c:101`），`APP_TIMER_CONFIG_RTC_FREQUENCY=1` → RTC 16,384 Hz，1 s = 16,384 ticks（`sdk_config.h:5556`；`main.c:134` 计算 `CLOCK_TICKS_PER_SECOND`）。
- **tick 累计而非回调计数**（`main.c:166-198`）：每次读取 `app_timer_cnt_get()` 与上次差，24 位计数器在 1 Hz 采样下不会回绕（16,384 Hz → 2²⁴/16,384 = **1,024 s** 回绕）；拆分整数除法保留秒内余量，重复回调迟到不丢秒。
- **ppm 补偿**：`APP_CLOCK_CALIBRATION_PPM=-298`（`main.c:127-128`，来源 `docs/clock-drift-20261023.md`：实测 7 天慢约 180 s ≈ −297.62 ppm；RC 规格 ±500 ppm）；用整数乘除把 raw tick 修正为「补偿后 tick」，余量持续保留（`main.c:178-191`），无需 64 位除法。
- **校时**：`set_timestamp()` 只重置墙上时间及秒内相位，不动 RTC、不重置单调 uptime（`main.c:218-226`），避免反复校时推迟超时/限频。
- **静态约束**：
  - 采样间隔必须 **< 1,024 s**（24 位回绕）；1 Hz 定时器是当前唯一保证（`docs/clock-drift-20261023.md:26-30`）。
  - 校时入口：`SET_TIME(0x20)`（限频 10 s，立即刷新）、`SYNC_TIME_SILENT(0x23)`（不刷新，回 `t=`/`mtu=`）、`SET_MODE(0x22)` 9 B 载荷内含 UTC 秒与整数小时时区（`epd_service_cmd.c:114-121,246-301,386-424`；`docs/ble-protocol.md:88-113`）。时区通过「UTC 秒 + tz×3600」折入设备墙钟。
  - 显示刷新按「日/分钟跨越」补刷（`epd_refresh_policy.c:30-58`），避免补偿/延迟采样跳过边界后漏刷。

> lite 影响：无时钟模式后，「每分钟」分支整体删除；但**跨自然日与 tick 回绕约束保留**，因此不能简单删掉定时器，必须换成更慢但足够的采样节拍（§3）。

### 1.5 显示模式与刷新调度（现状 6 模式）

模式枚举（`GUI/GUI.h:7-14`）：`MODE_PICTURE=0`、`MODE_CALENDAR=1`、`MODE_CLOCK_CALENDAR=2`、`MODE_CLOCK=3`、`MODE_TODO_CALENDAR=4`、`MODE_TODO=5`。`epd_cmd_policy.h:112-116` 校验 `mode<=5`。

| 模式 | 周期刷新策略（现状） | 局刷 | 面板睡眠条件 | lite |
| --- | --- | --- | --- | --- |
| 0 图片 | 无周期；传输完成由 `0x03 REFRESH` 触发 | 否 | 广播超时 + 配置唤醒脚 → SYSTEMOFF（`main.c:609-611`）；连接保持时不 DSLP | 保留（改为慢广播/可选深睡） |
| 1 日历 | 每自然日 00:00 全刷一次（`epd_refresh_policy.c:31-34`） | 否 | 断连/临界/时钟类才会 DSLP（`epd_service_display.c:449-465`）→ **日历保持连接时不 DSLP** | 保留，改为每刷新后必 DSLP |
| 2 分屏时钟+日历 | 每分钟；按 `full_refresh_minutes`（默认 1 h）或夜间静默走全刷，其余局刷 | 是（OLD/NEW 窗口） | 是 | **删除** |
| 3 全屏时钟 | 同上 | 是 | 是 | **删除** |
| 4/5 待办 | 按事项触发/截止/跨日/选择变化调度，全刷 | 否 | 是 | **删除** |

时钟/待办相关代码量（符号级，LTO 后）：`epd_clock_refresh_try` 940 B、`clock_geometry` 518 B、`DrawGUI_ClockOnly` 264 B、`UC8179_Init_Partial/Refresh_Partial/Diff_Push/SetPartialRamArea` 等约 0.6–1 KiB；待办 `todo_items_*`（init 1,004 B、select 528 B…）+ `DrawTodoText` 416 B + 字体几何/容量等合计约 2 KiB；`DrawResourceScene.constprop.0` 6,020 B 是资源驱动场景渲染器（5 模式共用，含时钟/待办绘制），`ui_resources_init` 1,116 B。

### 1.6 时钟局刷（旧功能，lite 删除）

- 仅 `MODE_CLOCK/MODE_CLOCK_CALENDAR` 使用，真 OLD/NEW 硬件局刷：`epd_clock_refresh_try` 用 `DrawGUI_ClockOnly` 分别渲染上一时刻（OLD）与当前时刻（NEW），按 512 B 静态缓冲 `s_clock_old_window` 分条带 `diff_push` 写入 DTM1/DTM2，再 `refresh_partial`（`epd_clock_refresh.c`、`UC8179.c:104-121,217-289`）。
- 资格检查：UI 资源几何（`ui_resources_clock_geom`）、`partial_allowed`、2025-01 校时覆盖层窗口、电量（`epd_battery_allows_clock_partial`，低电禁用局刷）、时钟 OLD 缓存有效（`epd_clock_refresh_is_valid`）；任一条不满足回退全刷（`epd_service_display.c:305-402`）。
- 夜间静默 01:00–05:59 跳过整点全刷（`epd_refresh_policy.c:4-7`）。
- **删除影响**：`epd_clock_refresh.{c,h}`、`epd_clock_window.h`、`GUI/clock_layout.h`、`clock_text.h`、`DrawGUI_ClockOnly`/`GetTimeRefreshArea*`、`UC8179` 三个可选虚表项及 `partial_LUT`、`epd_refresh_policy` 的 `epd_refresh_kind`/安静时段、`s_clock_old_window[512]`（RAM）、时钟相关的 `refresh_kind` 分支、`epd_switch_from_clock_mode()`（`epd_service_cmd.c:61-75`；图片入口不再需要从局刷态重初始化）。这是**耦合相对独立、可整体删除**的一组，但 `epd_ensure_display`/`epd_panel_can_partial` 等包装需按最小接口保留。

### 1.7 图片模式链路（lite 保留）

1. BLE 连接后网页发 `INIT(0x01)` → 主循环 init 面板 → 通知 `mtu=<n> rle=1`、`t=`、`v=`（`epd_service_control.c:195-239`）。
2. 图片层数据用 `WRITE_BLOCK(0x30)` 分块：`[block_id u16LE][total_field u16LE][cfg][payload…][crc16]`，顺序流 + 每块 CRC16；`cfg` 高半字节区分层首块、低半字节区分黑白/红色层；块号空洞/CRC 错回 `0xA0` 状态，客户端从块 0 重传（`epd_service_transfer.c:118-242`；`docs/ble-protocol.md:223-239`）。
3. `RLE` 块按需解压到静态 `s_rle_out[236]`（`epd_service_transfer.c:25,213-226`；`epd_protocol`/`epd_rle.c`）。
4. **数据直写面板 RAM**（`_write_ram`，`epd_service_transfer.c:228`、`UC8179.c:390-401`），不落 MCU 存储；复位/断电后无法重建图片（`docs/internal-flash-usage-review-20260929.md:35`）。
5. 传完后网页发 `REFRESH(0x03)`（或 `CLEAR(0x02)`）→ `cmd_display` 进入图片模式 → 驱动 refresh/clear → 回 `0xAB token/result`；`SLEEP(0x04)` 让面板 DSLP（`epd_service_cmd.c:203-244`；`docs/ble-protocol.md:82-86,197-200`）。
6. 传图看门狗：`EPD_IMAGE_RX_TIMEOUT_S=30`，主循环发现传输超过 30 s 无活动 → 清传输上下文、`force_full_refresh`（`EPD_service.c:392-404`）。
7. 首块进入图片模式可能回 `RESTART`（面板未初始化/仍时钟模式），网页按语义重传（`EPD_service.c:264-311`、`epd_service_transfer.c:130-149`）。

> lite 中「无时钟模式」使图片入口逻辑**显著简化**：`epd_switch_from_clock_mode()`、`picture_entry_pending` 的「保持时钟模式直到 init 成功」约束都可以删除（仍建议保留「首块先回 RESTART、主循环完成 init 再收块」的时序，避免在 BLE 中断里做最多 1 s 的阻塞 init）。
> RLE 建议保留：它减少上传空口时间与整体功耗，代码仅 ~30 行 + 236 B RAM。

### 1.8 BLE 广播/连接/超时/唤醒脚

| 参数/行为 | 现状 | 证据 |
| --- | --- | --- |
| 广播间隔 | `APP_ADV_INTERVAL=400`（单位 0.625 ms）= **250 ms**；注释「1 s」与常量不符 | `main.c:70`；SDK 单位约定 |
| 广播超时 | 120 s（`APP_ADV_TIMEOUT_IN_SECONDS*100` 单位 10 ms） | `main.c:72,265-271` |
| 广播模式 | 仅 fast；`epd_advertising_init` 直接填 `adv_modes_config` | `epd_advertising.c:43-101` |
| 广播数据 | adv：flags + 完整设备名；scan rsp：128-bit 服务 UUID；`ADV_SET_DATA_SIZE_MAX` 范围内 | `epd_advertising.c:52-90` |
| 连接参数 | 7.5–15 ms 间隔、latency 6、监督超时 4 s、首更 5 s/后续 30 s、失败不断连 | `main.c:81-93,495-510` |
| 广播超时回调 | `BLE_ADV_EVT_IDLE`：资源未就绪且非图片模式→重播；否则若配置唤醒脚：图片模式→`sleep_mode_enter()`，其它模式→`setup_wakeup_pin()`；**未配唤醒脚（默认 0xFF）→ `advertising_start()` 无限重播** | `main.c:597-621` |
| 唤醒脚 | GPIOTE PORT 事件（直接寄存器实现，删了 nrfx_gpiote）：低→高唤醒，撤防并 `advertising_start()`；只用于「从广播超时等待中唤醒」 | `main.c:522-576` |
| 断连后广播 | SDK `ble_advertising` 自动重播（DFU prepare 时关闭） | `main.c:279-323` |
| 退出广播 | 仅 DFU/断连配置、或显式重播；`advertising_stop` 未在常规路径使用 | `docs/project-optimization-20260928.md:94-96` |

> **lite 最重要的功耗事实**：板级默认 `wakeup_pin=0xFF`（`EPD/board/epd_board.h:16-21`），网页也没有配置唤醒脚入口（`html/` 中无 `wakeup` 关键字）。因此按默认配置，设备**永不进入 SYSTEMOFF/等待唤醒状态，250 ms 快速广播无限循环**。按 §5 估算，这一项本身约 25–30 µA，远大于其他所有待机项。

### 1.9 睡眠与 SYSTEMOFF 触发路径（全部）

| 触发 | 条件 | 调用点 | 唤醒方式 | 时间是否保留 |
| --- | --- | --- | --- | --- |
| 图片模式广播超时 | `wakeup_pin != 0xFF && display_mode == MODE_PICTURE` | `main.c:609-611` → `sleep_mode_enter()`（`main.c:384-392`） | GPIO SENSE 高电平（`ble_epd_sleep_prepare`，`EPD_service.c:747-753`；`main.c:750`）| **丢失**（唤醒=复位） |
| 临界电量（<2,700 mV） | 画完最后一帧后 | `epd_service_display.c:467-469` → `sleep_mode_enter()` | 同配置唤醒脚 | **丢失** |
| 显式 `SYS_SLEEP(0x92)` | 命令 | `epd_service_cmd.c:439-444` | 同配置唤醒脚 | **丢失** |
| 看门狗复位后仍低于临界电压 | `RESETREAS & DOG` 且电压 <2,700 mV | `main.c:1048-1054` 直接 `NRF_POWER->SYSTEMOFF=1` | GPIO/reset | — |
| DFU 进入 | `BLE_DFU_EVT_BOOTLOADER_ENTER_PREPARE` → SD disable → 写 `GPREGRET2=SKIP_CRC` → shutdown | `main.c:241-257,279-323` | DFU 流程 | — |
| 软复位 | `SYS_RESET(0x91)`、`CFG_ERASE` 完成 | `epd_service_cmd.c:446-457`、`EPD_service.c:527` | — | 丢失（普通复位） |

**复位原因处理**（`main.c:1043-1054,1096-1106`）：WDT 复位且电压正常时保留当前显示模式并用默认时间重绘；其它复位同样 `force_update` 重绘。注意：**图片模式在复位后不会重绘**（刷新策略对 `MODE_PICTURE` 直接返回，`epd_refresh_policy.c:24-28`），面板 EN 引脚随 MCU 复位掉电，画面丢失 → 设备呈空白态直到下次传图（风险项，§7）。

### 1.10 离线（offline）状态机与资源维护会话

`epd_offline.h:7-13` 五状态：`EPD_ONLINE`、`EPD_OFFLINE_ACK`、`EPD_OFFLINE_DRAIN`、`EPD_OFFLINE_READY`、`EPD_OFFLINE_ACTIVE`。

- 连接：`state=EPD_ONLINE`（`EPD_service.c:218-223`）。
- 断开：清通知计数，DRAIN 之后 → READY，否则 ONLINE（`epd_offline.h:29-34`、`EPD_service.c:235-262`）。
- 发送成功且是资源 `LEAVE` 的最终 ACK → DRAIN（`EPD_service.c:813-844`）；`HVN_TX_COMPLETE` 减计数 → READY（`EPD_service.c:665-671`、`epd_offline.h:23-27`）。
- 主循环取 READY 且资源空闲 → ACTIVE，并断开当前连接（`RUN_OFFLINE` 语义：应用资源后断连独立运行，`EPD_service.c:493-498`、`main.c:580-586,1112`）。

> 该状态机只服务于「外置资源维护协议 op 8 RUN_OFFLINE」的断连时机，**lite 删除资源维护协议后可整体删除**（`epd_offline.h`、`take_offline_request`、`disconnect_for_run`、`notification` 里的 offline 分派），同时删掉 `epd_service_on_write` 的离线门控（`EPD_service.c:546-547`）与 `on_write` 的 offline 检查。

### 1.11 看门狗

- 60 s 超时（legacy `WDT_CONFIG_RELOAD_VALUE=60000` 覆盖 nrfx 默认；`main.c:1058-1068` 注释说明）。
- 喂狗点：主循环每轮 `idle_state_handle`（`main.c:975`）；刷新各阶段（`epd_service_display.c:174,191,204,291,417,477`）；`EPD_WaitBusy` 内部每 500 ms（`EPD_driver.c:416-419`）；全帧逐行每 8 行（`UC8179.c:315`）；命令执行前后（`epd_service_cmd.c:494,518`）；外置 Flash 长操作内部。
- 看门狗中断 handler 只 flush 日志（`main.c:1003-1008`）。
- **与 1 Hz 的关系**：1 Hz 定时器每秒产生一次中断 → CPU 退出 WFE → 主循环再喂狗；这是当前 60 s WDT 在空闲态不误复位的隐含前提（`docs/clock-drift-20261023.md:86-104` 的时间表也依赖「RTC 持续运行」）。**lite 删除 1 Hz 后若没有周期性的应用可见事件，60 s WDT 会在空闲时复位设备**。这是必须与时间方案一并设计的硬约束。

### 1.12 电池策略

| 项 | 现状 | 证据 |
| --- | --- | --- |
| 采样 | SAADC 单端 VDD、增益 1/6、内部 0.6 V 基准、10 bit → 满量程 3.6 V；公式 `(value*3600)/1024` mV；0 表示失败 | `EPD_driver.c:487-539` |
| 采样时机 | 每次整屏刷新前（`epd_battery_guard`）、INIT 通知、低电保持轮询 | `epd_service_display.c:102-132`、`epd_service_control.c:93-95,218-220` |
| 低电阈值 | ≤2,800 mV → `low_battery_screen_active=true`，暂停周期刷新（网页主动操作仍可刷），每 10 s 轮询电压、空闲每 30 s 闪 LED | `epd_battery_policy.h:9-52`、`EPD_service.c:875-890`、`epd_service_display.c:483-504` |
| 临界阈值 | <2,700 mV → 画最后一帧 → SYSTEMOFF；不重复刷 | `epd_service_display.c:113-132,444-469` |
| 复杂度 | 低电保持、LED 闪、轮询由 1 Hz 节拍驱动 | 同上 |

> **假设风险**：ADC 测的是 **VDD**，只有电池直接连 VDD（无 LDO）时它才等于电池电压。若板上有稳压器（如 3.0/3.3 V LDO），2.8/2.7 V 阈值语义完全失效。**[待硬件确认]** 另：面板刷新大电流可能拉低 VDD 造成误判，建议在 GPIO/面板上电前采样或连续两次采样取一致值。

### 1.13 外置 Flash 依赖（lite 需全部移除）

`fm25q04b`（512 KiB SPI NOR，SPI1）被以下路径使用（grep `fm25q04b_`）：

| 使用方 | 依赖内容 | 在关键路径的位置 |
| --- | --- | --- |
| `EPD_config.c:28` | `epd_config_init()` 内初始化外置 Flash | **启动路径** |
| `resource_protocol.c:62-90` | STATUS/READ/BEGIN/DATA/… 维护协议 | BLE 连接会话 |
| `resource_store.c`（多处） | 分区表/挂载/读写/擦除/提交 | 启动/资源激活/配置保存 |
| `font_store.c:328-333` | 外置字库探测/加载 | 启动/资源激活 |
| `persistent_record.c` → `resource_store` | 配置/标注记录持久化 | 配置改动、标注保存 |
| `GUI/fonts.c` | 外置字模源（`GUI_USE_EXTERNAL_FONTS=1`，`GUI/fonts.h:9-15`） | 每个字形读取 |

删除后：`EPD/hal/fm25q04b.c(577)`、`EPD/storage/resource_store.c(379)`、`font_store.c(405)`、`EPD/service/resource_protocol.c(181)`、`resource_transfer.c(95)`、`resource_crc_flash.c` 以及 Makefile/Keil 中的 `nrfx_spim` 第二实例等可去掉（面板 SPI0 仍需 `nrfx_spim`）。符号级直接可见约 2,968 B（`fm25q04b`/`resource_store`/`persistent_record`/`resource_crc_flash`），考虑 LTO 内联与调用点开销，预计可回收 **3.5–5 KiB**，精确值见 05。

### 1.14 资源与 GUI 渲染路径

- 启动后 `epd_resources_apply()` 挂载分区并校验：字体槽（`font_store`）、日历资料（`calendar_resources`）、UI 布局（`ui_resources`）（`epd_resources.c:27-48`）。
- `DrawGUI` 依据 `gui_data_t.mode` 统一走 `DrawResourceScene`：从 UIR2 布局取组件坐标/字号/文案，`DrawClockFace`/待办绘制等按组件类型执行，`GFX_*` 分页回调把每页写入面板（`GUI.c:673-740`、`DrawResourceScene` 6,020 B）。
- 日历数据：农历换算（`Lunar.c`）、节日/节气/月历文案来自外置 `calendar.ers`；标注（64 条 16 B 记录，`ANNO` 头）来自外置分区 3，绘制时叠加（`docs/ble-protocol.md:146-175`）。
- lite 影响：这是「动态 UI 布局解释器」与「外置资源维护协议」两条裁剪线的核心。**渲染管线的最终形态（保留解释器+编译期静态布局 vs 固定布局硬编码）会同时决定 GUI 体积、字体数据体积与 BLE 协议命令集**，需与 `03-calendar-image-pipeline.md`、`05-flash-size-spike.md` 统一定案。

---

## 2. 保留 / 裁剪 / 改造矩阵

评估口径：**可删除性** = 代码/依赖是否干净；**体积** = LTO 后函数符号求和或文档实测值（仅供参考，精确值以 05 为准）；**风险** = 删除后对协议/网页/测试的影响。

### 2.1 总表

| # | 功能/符号 | 涉及文件/符号 | 耦合点 | 删除难点 | 建议 | 体积（参考） |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 时钟模式（MODE_CLOCK/CLOCK_CALENDAR） | `GUI.h:10-11`、`GUI.c` 时钟绘制、`DrawClockFace`、`clock_layout.h`、`clock_text.h` | 模式校验、刷新策略、局刷、GUI、网页模式按钮 | 网页仍可能发送模式 2/3 → 必须返回明确错误并升级协议子集；GUI/资源布局需移除时钟组件 | **删除** | `DrawClockFace` 560 B + 布局/绘制若干 |
| 2 | 时钟局刷 OLD/NEW | `epd_clock_refresh.c/h`、`epd_clock_window.h`、`s_clock_old_window[512]`、`UC8179_Init_Partial/Refresh_Partial/Diff_Push/Load_Partial_LUT/SetPartialRamArea`、`epd_refresh_kind()` | 刷新决策、低电守卫、panel 虚表、GUI_ClockOnly、old/new 资格 | 与时钟模式同删；`epd_refresh_policy` 需重写成「全刷+触发」简版；驱动虚表可留空指针但建议直接删字段 | **删除** | 时钟局刷符号组 ~2.4 KiB + RAM 512 B |
| 3 | 待办（模式 4/5） | `GUI/todo_items.c`、`DrawTodoText`、`todo_font_*`、`ui_resources_todo_capacity`、刷新策略 todo 分支、`cmd_set_mode` todo 校验、资源分区 7/9、网页待办 | 模式校验、字体槽、资源协议、GUI、刷新调度、`epd_todo_font_valid` | 与资源协议/外置字体耦合；网页需删除待办入口并做版本协商；host tests 大量 todo 用例 | **删除** | todo 符号 ~2.1 KiB + 字体几何/资源 |
| 4 | 动态 UI 布局解释器（UIR2） | `GUI/ui_render.h`(375)、`ui_resources.c`(276)、`ui_schema.h`、`DrawResourceScene` 中组件解释分支、`m_components[2048 B]` | 5 模式渲染、资源协议、网页资源编辑器/生成器 | **最大改造项**：需替代为固定布局渲染（或编译期静态组件表）；涉及像素回归、网页资源页去留 | **改造（去运行期动态下发，保留静态布局）** | `DrawResourceScene` 6,020 B；ui_* 约 4.5 KiB |
| 5 | 外置资源维护协议（0x26 ENTER/LEAVE/RUN_OFFLINE/…） | `EPD_service/epd_service_on_write` 分支、`resource_protocol.c/h`、`resource_transfer.c/h`、`epd_offline.h`、`main.c` 的 `take_offline_request/disconnect_for_run` | 资源存储、字体/日历/UI 激活、断连语义、网页设备资源页 | 依赖外置 Flash 的「资源热更新」；网页设备资源/DFU 资源安装页面需下线或改造为固件内置 | **删除** | 协议/传输 ~0.4 KiB + 大量状态/缓冲区 RAM（`m` 512 B） |
| 6 | 外置 Flash 驱动与存储栈 | `fm25q04b.c/h`、`resource_store.c/h`、`font_store.c`、`persistent_record.c` 后端、`resource_crc_flash.c`、`resource_layout.h` | 配置/标注/资源读写、启动初始化、SPI1 | 配置/标注需迁移到 8 KiB 内置 Flash 记录层；资源改为编译期数据或最小内置布局 | **删除外置驱动；迁移配置/标注** | 直接符号 ~3 KiB；预计 3.5–5 KiB |
| 7 | 图片模式与 CRC 分块传图（0x30/0x31/0x32/RLE） | `epd_service_transfer.c`、`epd_rle.c`、`cmd_display`、`picture_entry_pending` | 面板 RAM 直写、刷新命令、面板 init | 保留；无时钟模式后入口可简化 | **保留（简化）** | 传输 + RLE 约 1–2 KiB |
| 8 | 日历模式（MODE_CALENDAR）+ 农历/节日 | `GUI.c` 日历绘制、`Lunar.c`、`calendar_resources.c`、`calendar_grid.h` | 日刷触发、标注、资源/字库 | 若去动态布局则改为固定日历绘制；农历/节日数据内置 | **保留（固定布局化）** | 日历/农历符号 ~2 KiB + 数据内置 |
| 9 | 日历标注 0x24 + 0xA2 回读 | `calendar_annotations*.c`、`GUI/calendar_annotations.c`、`cmd_set_annotations` | 外置分区 3 → 需改内置；刷新触发；`0xA8` 回执 | 迁移到内置 Flash 记录；协议保留 | **保留（迁移存储）** | 约 0.5–1 KiB |
| 10 | 配置 14 B + `0x90/0x93/0x99` | `EPD_config.c/h`、`cmd_set_config`、`cmd_cfg_erase`、`epd_config_readback_process`、资源记录回执 | 引脚/型号/模式/周起始/全刷间隔/唤醒脚字段；外置记录 | 字段裁剪（模式只 0/1、`full_refresh_minutes` 取消、引脚固定？）；存储换内置；网页配置兼容 | **改造** | 约 0.8 KiB |
| 11 | 1 Hz 时钟定时器 + ppm 补偿 | `main.c:101,121,166-226,331-335,350-374`；`CLOCK_TICKS_PER_SECOND`；`m_clock_timer_id` | 跨日检测、低电轮询、WDT 喂狗、日志时间戳、超时 uptime | 删除后必须补「慢拍 + WDT 喂狗 + 24 位回绕采样」；`timestamp()` 语义保留 | **改造（30 s 慢拍）** | 约 0.3 KiB 代码 |
| 12 | 广播/唤醒策略 | `main.c:70-73,265-271,516-621`、`epd_advertising.c` | 连接/断连、DFU、SLEEP/SYSTEMOFF 决策 | 无硬件唤醒源时不能自动 SYSTEMOFF；参数需可配置 | **改造（慢广播/窗口）** | 小 |
| 13 | 离线状态机与 `disconnect_for_run` | `epd_offline.h`、`main.c:580-586,1112`、`EPD_service.c:493-498` | 资源 op 8、断连时机 | 随 #5 删除 | **删除** | 小 |
| 14 | buttonless DFU | `main.c:241-323`、`ble_dfu*`、Bootloader 20 KiB、settings | GATT/广播/复位、APP_VERSION | 保留（OTA 必需）；进入 DFU 会断连并 SYSTEMOFF | **保留** | 应用侧 ~0.7–1 KiB |
| 15 | 看门狗 | `main.c:1058-1068,974-991`、`nrfx_wdt` | 主循环/长操作喂狗 | 保留；**节拍与 1 Hz 解耦**（§3.4） | **保留** | ~0.26 KiB + 32 B RAM |
| 16 | 电压/低电量/临界关机 | `EPD_driver.c:487-539`、`epd_battery_policy.h`、`epd_service_display.c:102-132,483-504` | 刷新前守卫、LED、SYSTEMOFF | 保留；采样点/去抖/VDD 假设待确认 | **保留（小改）** | ~0.3 KiB |
| 17 | GATT/时间同步（0x01/0x20/0x21/0x22/0x23） | `epd_service_control.c`、`epd_service_cmd.c` | 模式/时间/周起始/刷新触发 | 保留；`0x20 SET_TIME` 与 `0x23` 功能重叠，可由 04 决定是否合并 | **保留（可精简）** | 小 |
| 18 | 日志/BLE 调试输出 | `main.c:775-914`、`ble_log`/`mini_vsnprintf` | 发布构建 `BLE_LOG_REDIRECT_ALL_NRF_LOG=1`（`EPD_config.h:4-6`），但 `NRF_LOG_ENABLED=0` | lite 可整体关闭 `BLE_LOG_REDIRECT_ALL_NRF_LOG=0` 省格式化代码；开发期可再开 | **改造（默认关）** | 数十~百 B |
| 19 | 双工具链/测试 | Makefile、Keil、`tests/` | 全部 | 裁剪后 host tests（时钟/待办/资源）需同步删/改 | **改造** | — |

### 2.2 命令集裁剪建议（需 04 协议章定案）

| opcode | 名称 | lite 建议 | 理由 |
| --- | --- | --- | --- |
| `0x00` | SET_PINS | **删** | 产品固定引脚；保留反而扩大配置攻击面/测试面 |
| `0x01` | INIT | 保留 | 面板初始化 + 能力/时间/电压上报 |
| `0x02/0x03` | CLEAR/REFRESH | 保留 | 图片刷新确认 |
| `0x04` | SLEEP | 保留 | 面板 DSLP 省电（网页图片完成后使用） |
| `0x20` | SET_TIME | 保留或合并 | 与 `0x23`/`0x22` 重叠；若网页已统一用 `0x22+0x23`，可删（需网页同步） |
| `0x21` | SET_WEEK_START | 保留 | 周起始是日历显示配置 |
| `0x22` | SET_MODE | 保留（收窄到 0/1） | 网页切图片/日历 |
| `0x23` | SYNC_TIME_SILENT | 保留 | 连接后自动校时，不闪屏 |
| `0x24` | SET_ANNOTATIONS | 保留（改内置存储） | 日历标注是日历能力的一部分 |
| `0x26` | RESOURCE | **删** | 外置资源维护协议整体移除 |
| `0x30/0x31/0x32` | WRITE_BLOCK/QUERY/RESET | 保留 | 传图 |
| `0x90` | SET_CONFIG | **删或收窄** | 引脚/全刷间隔字段失效；剩余字段可由专用命令覆盖 |
| `0x91` | SYS_RESET | 保留 | 诊断/恢复 |
| `0x92` | SYS_SLEEP | 保留（明确语义） | 用户主动深睡；需文档说明唤醒条件 |
| `0x93` | GET_CONFIG | 保留或删 | 仅迁移/诊断；lite 数据不兼容旧配置，迁移价值低 |
| `0x99` | CFG_ERASE | 保留 | 恢复出厂（配置+标注） |

### 2.3 裁剪后的体积/预算粗算（方向性，非承诺）

| 项 | 预计回收（符号级粗算） | 备注 |
| --- | --- | --- |
| 时钟局刷 + 时钟模式绘制 | 2.5–3.5 KiB | 含 512 B RAM |
| 待办 | 2–3 KiB | 含 384 B RAM |
| 外置 Flash 栈（驱动/存储/字体/协议） | 3.5–5 KiB | 含 ~1 KiB RAM |
| 离线机制/命令收窄/日志关闭 | 0.5–1.5 KiB | |
| 动态 UI 布局解释器拆除（换固定渲染） | 毛省 4–5 KiB，新增固定渲染 2–3 KiB → **净 1.5–3 KiB**（估算，风险最大） | 对应 Lead 稿 §5.8 后备方案 2；需重做布局像素回归 |
| **合计可腾出** | **≈10–15 KiB** | 用于覆盖内置资源（§2.2/§7 预算矛盾）与新代码（内置 Flash 记录层、慢拍、广播策略） |
| 新增内置资源数据 | +11.5 KiB（若字体 9.6 KiB 全保留） | `fonts.ers 9,634 + calendar 1,480 + ui 440`（`docs/internal-flash-data-inventory-20261005.md:63`、`docs/flash-web-performance-review-20260930.md:33`）；若只保留日历所需字符可显著减少 |

> 结论：**裁剪收益与内置资源成本在同一量级**，lite 能否装下取决于「字体子集/是否保留农历节日」与「是否去动态布局」两个决策；必须由 03/05 给出最终数字后再冻结功能。

---

## 3. 时间方案比较与推荐

### 3.1 约束

1. **不能有 1 Hz 常驻逻辑**（产品要求：无时钟模式、省电优先）。
2. **日历跨日必须离线可用**：不能依赖 BLE 连接才能翻页。
3. **24 位 RTC 回绕 1,024 s**（prescaler=1）：任何「从上次采样到现在」的时间差计算必须保证采样间隔 <1,024 s（`main.c:166-169`、`docs/clock-drift-20261023.md:26-30`）。
4. **60 s 看门狗**必须有周期性的、证明主循环存活的事件来喂（§1.11）。
5. 时间精度需求：日历只需要「日」正确；若页面含日期/时间文字，秒级精度就够（无时钟模式后分钟级刷新已删除）。
6. 漂移不可消除：RC 校准规格 ±500 ppm，实测 −298 ppm（`docs/clock-drift-20261023.md:7-12`）；软件 ppm 补偿只能修平均频偏。

### 3.2 候选方案

- **(a) 每日午夜单次 app_timer（不维持走时）**：只在午夜一次性唤醒，直接把「日」+1，不维护秒级时间。
- **(a') 慢速 tick 采样（推荐与 (a) 混合）**：固定 30 s 周期定时器，每次采样 RTC tick 并累计时间；在 tick 内判断跨日并触发日刷。等价于把 1 Hz 降为 1/30 Hz。
- **(b) 完全不维持走时，仅 BLE 校时**：无定时器；只有连接时才有正确时间。
- **(c) RC 漂移 + ppm 补偿（现状：1 Hz + 补偿）**：保留现状时间算法，仅删时钟模式。
- **(d) RTC2 低频计数 + 每日一次刷新（Lead 设计稿 T1 候选）**：用空闲 RTC2 以 8 Hz 计数（24 位回绕 = 2²⁴/8 ≈ 24.3 天），白天不唤醒、不入时间，仅每天固定时刻（如 00:05）唤醒一次，用 RTC2 counter 差值更新日期并触发日刷。优点：唤醒/日=1；代价：新增 RTC2 驱动/ISR 代码、WDT 喂狗需单独解决（见 §3.4）。
- 硬件增强（可选）：外接 32.768 kHz LFXO（若板上有/可加）→ ±20 ppm，漂移降为 1/25。

### 3.3 定量比较

估算口径：回调成本按 15–25 µs/次（ISR 进入 + 时间累计 + 少量逻辑）以 4.5 mA 活跃电流折算；平均电流 = 每日 mAh / 24 h。

| 方案 | 唤醒/日 | 日均 CPU 时间 | 日均电流贡献（估算） | 跨日刷新 | 日期正确性 | 代码量（相对现状） | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| (c) 现状 1 Hz + ppm | 86,400 | 1.3–2.2 s | ≈0.07–0.12 µA | ✅ 00:00 触发，分钟级 | 受漂移限制（同下） | 0（基线） | 可工作但违背「无时钟」且 1 Hz 必须去掉 |
| (a) 仅午夜单次 | 1 | <0.1 s | <0.001 µA | ✅ 精确到 drift 边界 | 设备侧日期正确；**无法回答「现在几点」**，BLE 连接/断电后时间不可恢复（跨 >1,024 s 无法回算） | 小，但需另建 tick 回绕/时间基准方案，实际复杂度不低 | **不可单独采用** |
| (a') 30 s 慢拍 + ppm（推荐） | 2,880 | ≈43–72 ms | ≈0.002–0.004 µA | ✅ 午夜后 ≤30 s 内补刷（可再加精确午夜 one-shot） | 与 (c) 相同：设备时钟正确，绝对精度=漂移；BLE 校时可随时纠偏 | 小：复用 `clock_update_locked` 的 tick 累计/补偿，仅换定时器周期 | **推荐** |
| (a'+LFXO) | 2,880 | 同上 | 同上 | 同上 | ±20 ppm → 1.7 s/天、52 s/月，显著优于 RC | 硬件改动 + `NRF_SDH_CLOCK_LF_SRC` 配置 | 若硬件允许则更优 |
| (d) RTC2 8 Hz + 每日一次（Lead T1） | 1/日 + **WDT 喂狗另行设计** | <0.1 s | <0.001 µA（若 WDT 问题解决） | ✅ 每日固定时刻 | 同 (c)：设备时钟正确，绝对精度=漂移；RTC2 24.3 天回绕窗口允许日级采样 | 新增 RTC2 驱动/ISR（约 0.5–1 KiB 代码 + 少量 RAM）；**60 s WDT 需要独立喂狗事件或放宽/关闭策略**，否则空闲 60 s 即复位 | 可行但需先解决 WDT；推荐以 (a') 为默认，RTC2 作为 05 评估后的可选优化 |
| (b) 仅 BLE | 0 | 0 | 0 | ❌ 离线永不翻页（日历停在最后校时日） | 连接时才正确 | 最小 | **不可接受（日历产品离线即错误）** |

补充：把 1 Hz 换成 30 s 慢拍，**省下的电流只有约 0.1 µA 量级**（≈广播的 1%），真正收益是删掉 86,400 次/日中断与分钟级刷新逻辑、让代码可裁剪；不要把「去 1 Hz」当作主要省电手段写进产品指标。

**日期正确性数学**（用实测 −298 ppm）：
- 每天漂移 86,400 × 298e-6 ≈ 25.7 s；每月 ≈ 12.9 min；每年 ≈ 2.6 h。
- 规格最坏 ±500 ppm：43.2 s/天、21.6 min/月、4.3 h/年。
- 因此「显示日期与实际日期一致」的容忍窗口是漂移 <12 h，但「午夜翻页时刻偏差」随重同步间隔线性增长：建议 **≥每 1–2 周 BLE 校时一次**（网页连接即自动 `0x23`），可把边界偏差控制在 <6–13 min；若产品要求更严，必须上 LFXO。

### 3.4 推荐方案：(a') 混合，具体设计

1. **删除** 1 Hz `m_clock_timer_id` 与 `ble_epd_on_timer(timestamp, false)` 的秒级入口。
2. 新建 **30 s 周期 app_timer**（`EPD_TIME_TICK_MS=30000`，`TIMER_TICKS(30000)=491,520 ticks < 2³²` OK）：
   - ISR 只做「投递 app_sched 事件」，在工作函数中：
     - `clock_update_locked()`：累计 tick、ppm 补偿、更新 `m_timestamp` 与 `m_uptime_seconds`（复用现状算法，回绕余量 1,024 s / 30 s ≈ 34 倍安全）；
     - `app_feed_wdt()`（喂狗点放在**主循环上下文**，保持看门狗语义：主循环卡死仍会被复位）；
     - 跨日判断（现 `EPD_service.c:898-927` 的 `s_last_tick_day` 链移到简化后的 tick 处理）：`timestamp()/86400 != s_last_day` → `force_full_refresh=true` + `epd_display_request()`；
     - 低电保持时按 30 s 轮询电压（原 10 s 可放宽；或低电时临时改为 10 s 定时器）；
     - 标注接收 10 s 超时检查（`EPD_service.c:869-873`）可保留在同处。
   - **不修改 RTC prescaler**（保留 16,384 Hz），避免影响 SDK/时间算法和 `EPD_WaitBusy`。
3. **可选精准午夜**：每次 tick 计算「距本地午夜秒数」，若 <30 s 则把下一次一次性定时器排在午夜（比 30 s 网格更准，最多省 30 s 误差）；实现为一个 one-shot，成本小，可后加。
4. **校时**：保留 `SET_TIME(0x20)`/`SYNC_TIME_SILENT(0x23)`/`SET_MODE(0x22)` 的 `set_timestamp()`；校时后立即重算「下一 tick/午夜」。
5. **时间持久化（可选但建议）**：
   - 在显式 SYSTEMOFF/临界关机前，把 `timestamp()` 写入内置 Flash 记录（4 B + 头），启动时若复位原因为 OFF/复位则恢复（误差=关机时长，至少日期不离谱）；
   - 或每日日刷成功后写一次（擦写 1 页/天，10k 擦写寿命 ≈ 27 年）；也可先用 `GPREGRET` 跨 WDT 软复位保存秒数（不跨断电，需确认 bootloader 不会清）。
   - **[未验证]** `GPREGRET2` 被 buttonless DFU 用作 `SKIP_CRC`（`main.c:245`），自定义跨复位时间建议用 `GPREGRET` 并核对 bootloader 行为。
6. **WDT 节拍**：30 s tick 满足 60 s WDT（2× 余量）；若希望更低唤醒，可把 WDT 放宽到 300 s 并把 tick 改 120–240 s（决策项，默认保持 60 s/30 s）。

**与 Lead 设计稿 T1/T2 决策的对齐**（`docs/lite-firmware-design-20261110.md` §0-5、D6）：
- Lead 稿 T1 =「RTC2 8 Hz + 每日 00:05 单次全刷」，T2 =「仅 BLE 校时」。本文结论：**T2 不可接受**（离线日历永不翻页，见 §3.3 表）；T1 可行，但 **WDT 是前置约束**——每日只唤醒 1 次意味着空闲最坏 24 h 无应用可见事件，60 s WDT 必须在「(i) 放宽到 >24 h（不现实）/(ii) 保留一个 ≤30–60 s 的心跳定时器（则唤醒次数又回到 (a') 量级）/(iii) 调整 WDT 策略」之间取舍。若团队坚持「每日仅 1 次唤醒」，建议方案是 **RTC2 8 Hz 时间基准 + 30 s（或 60 s）app_timer 心跳专用于喂 WDT/低电轮询**；这与本文 (a') 的功耗几乎相同，但多了 RTC2 驱动代码。**本文默认推荐 (a')（30 s 慢拍、复用现有 RTC1/app_timer，零新驱动）；RTC2 方案留作 05 体积与实测电流确认后的可选优化。**

### 3.5 跨日刷新触发方式（lite 定案建议）

| 触发 | 时机 | 动作 |
| --- | --- | --- |
| 慢拍检测跨日 | 设备本地日 `timestamp/86400` 变化后 ≤30 s | 强制全刷日历（唯一周期刷新） |
| BLE 校时后补刷 | `SET_TIME`/`SET_MODE`（含时间）后 | 现状即强制刷新（`ble_epd_on_timer(...,true)`）；建议保留，但做去抖（§4.2） |
| 连接时静默校时 | `SYNC_TIME_SILENT(0x23)` | 现状不刷新（省一次全刷功耗）；**若跨日则允许补刷一次**（比较校时前后 `timestamp/86400`） |
| 模式切换/标注/配置变更 | 命令完成 | 强制全刷（现状） |
| 传图完成 | `REFRESH(0x03)` | 面板刷新（图片路径，不经过 GUI 渲染） |
| 失败重试 | 刷新失败后 | 退避 {1,5,15,30} s 重试（复用现状 `epd_display_retry_*`） |

> 「每天只刷一次」的纯离线底线：**午夜全刷是唯一周期性刷新**；其余刷新全部由用户/连接事件驱动。低电量保持期间暂停该周期刷新（现状语义），恢复后补一次。

---

## 4. 仅全刷刷新策略

### 4.1 现状全刷流程（保留骨架，删局刷分支）

`epd_gui_update`（`epd_service_display.c:249-479`）→ `epd_perform_full_refresh`（`:135-227`）：

| 阶段 | 动作 | 时间/能耗特征（现状代码） |
| --- | --- | --- |
| 0 | 队列取请求；若 `mode_ack/initial_notify/资源回复/INIT/断连` 挂起则本轮放弃 | 毫秒级 |
| 1 | `is_refreshing=true`、`EPD_GPIO_Init()`、清 BUSY 错误、`EPD_LED_OFF` | GPIO/SPI 初始化约 50 ms（EN 引脚 50 ms 稳定，`EPD_driver.c:127-131`） |
| 2 | 读电压 + 低电/临界守卫 | **建议移到 GPIO 上电前**（降低面板负载对 ADC 影响） |
| 3 | 面板 `init`：复位 10 ms + BUSY ≤1 s + PWR/TRES/TCON/PSR/VDCS/CDI | 驱动 `UC8179.c:208-215` |
| 4 | 读面板温度（TSC + BUSY） | `UC8179.c:67-72` |
| 5 | `DrawGUI` 分页渲染 → `write_image` 逐页写 DTM1/DTM2（8 MHz SPI，两层共约 96 KB） | 约 96 ms 总线 + 渲染 CPU（`docs/epd-architecture-20261104.md:209-214`） |
| 6 | `refresh`：PON → DRF → BUSY（名义 ≤30 s）→ POF（+100 ms 放电） | `UC8179.c:186-206` |
| 7 | 成功：`last_full_clear=ts`、`force_full_refresh=false`、清重试；失败：置 `force_full_refresh` 并退避重试 | `epd_service_display.c:204-227,416-426` |
| 8 | 面板 DSLP（条件，见 §4.4）、`EPD_GPIO_Uninit()`、`is_refreshing=false` | `:444-478` |

### 4.2 触发源、去抖与最小间隔（lite 定案）

| 触发源 | 是否强制 | 去抖建议 | 备注 |
| --- | --- | --- | --- |
| 跨日（慢拍） | 强制全刷 | 每天只触发一次（`last_full_clear/86400` 比较，现状已实现） | 唯一周期刷新 |
| BLE 时间/模式/配置/周起始 | 强制 | 合并窗口：同一次连接内多个强制请求只保留最新（显示队列天然 latest-wins） | 现状 `force_update` 绕过所有去抖 |
| 标注写入/回读恢复 | 强制 | 同一连接内合并 | 改内置存储后回调不变 |
| 图片 `REFRESH/CLEAR` | 强制 | 与 GUI 刷新共用 `is_refreshing` 互斥 | 图片路径不经过 GUI |
| 启动/复位 | 强制 | 上电后 1 次 | 时间未恢复时显示降级页（§7） |
| 低电恢复 | 强制 | 一次 | |
| 失败重试 | 自动 | `{1,5,15,30} s` 退避（`epd_service_display.c:36-43`） | 保留 |

新增 `EPD_REFRESH_MIN_INTERVAL_S`（建议默认 **30–60 s**）：非强制触发在上次物理刷新后该窗口内合并到下一次；强制触发立即执行但同一队列内合并。目的：防止网页/资源/时间交错请求造成连续多次 3–5 s 全刷（每次全刷能耗详见 §5）。

### 4.3 失败重试与 BUSY 超时

- 任一阶段 BUSY 超时（INIT 1 s、全刷 30 s）→ 驱动置 `EPD_PanelBusyError`，服务层清标志、置 `force_full_refresh`、`EPD_LED_OFF`、退避重试（`epd_service_display.c:163-168,206-211,416-426`）。
- `RESET_TRANSFER` 可打断 `EPD_WaitBusy`（`EPD_RequestBusyAbort`）→ 进入图片模式；lite 简化后仍需保留「传图可打断/让出刷新」的单一入口（`epd_clock_refresh_must_yield` 可改为纯 `transfer_active` 判断）。
- 建议增加**连续失败上限**（如 3 次）后进入「等待用户/连接」降级状态，避免无限重试耗电（现状仅依赖退避到 30 s，仍会无限重试）。**[建议新增]**

### 4.4 低电量保护

- ≤2,800 mV：暂停周期刷新（低电保持），网页主动请求仍可刷；每 10–30 s 采样；LED 每 30 s 闪一次（按产品决定是否保留 LED）。
- <2,700 mV：画完最后一帧 → SYSTEMOFF（保留现状语义）。
- lite 简化点：低电轮询由慢拍驱动；`low_battery_screen_active` 状态下跳过跨日刷新但**保留**时间累计，电量恢复后补刷。
- 建议：电压采样加「连续 2 次一致才生效」去抖，避免刷新瞬间掉压误判。

### 4.5 残影与功耗权衡

- 现状日历模式本来就只走全刷（`epd_refresh_kind` 对非时钟模式直接返回 FULL），因此**去掉局刷不改变日历刷新次数与残影特性**；受益的是删掉时钟/待办的高频刷新与 OLD/NEW 缓冲。
- 仅全刷之后：每次刷新都有 3–5 s 黑白闪（用户可见）；设计上通过「每日一次 + 用户操作触发」控制频率，避免白天反复闪。
- 残影风险：每自然日一次全刷足以清除轻度残影；若产品长期不翻页（例如低电保持数周后恢复），恢复时建议先全刷（现状已 `force_full_refresh`）。
- 面板省电：**建议每次全刷完成（不论是否 BLE 连接）都 `drv->sleep()` + `p_epd->epd=NULL`**。现状 `power_down_display` 在「日历模式且连接保持」时为 false（`epd_service_display.c:448-465`），面板不进 DSLP；lite 应统一在刷新尾部 DSLP（面板 RAM 保留画面，下次刷新本来就要重新 init）。**[待实测]** UC8179 POF 未 DSLP 的待机电流。

### 4.6 刷新策略状态机（文字版）

```
IDLE ──request──► QUEUED ──main loop──► GUARD(资源/传输/低电/INIT/断连)
  ▲                                        │
  │                                  跳过或合并
  │                                        ▼
  └──────────── FINISH ◄── REFRESH ◄── DRAW ◄── PANEL_INIT
        │ 失败: force_full + 退避 {1,5,15,30}s
        │ 成功: last_full_clear=ts, retry=0
        ▼
   PANEL_SLEEP(DSLP) + GPIO_UNINIT ──► IDLE
```

---

## 5. 省电状态机、电流估算与广播策略

### 5.1 状态机（lite 目标）

```mermaid
stateDiagram-v2
    [*] --> INIT
    INIT --> ADV_FAST: WDT 就绪/广播启动
    ADV_FAST --> ADV_SLOW: 快速窗口结束(30s)
    ADV_FAST --> CONNECTED: BLE 连接
    ADV_SLOW --> CONNECTED: BLE 连接
    CONNECTED --> TRANSFER: INIT/传图/命令
    TRANSFER --> REFRESH: REFRESH/CLEAR
    REFRESH --> PANEL_SLEEP: 刷新完成
    PANEL_SLEEP --> ADV_SLOW: 断连/继续广播
    CONNECTED --> ADV_SLOW: 断连
    ADV_SLOW --> IDLE_ON: 无需广播/窗口结束(可选)
    IDLE_ON --> ADV_SLOW: 用户唤醒/周期广播窗口(可选)
    IDLE_ON --> SYSTEMOFF: SLEEP 命令/临界电量
    ADV_SLOW --> SYSTEMOFF: SLEEP 命令/临界电量
    SYSTEMOFF --> [*]: GPIO 唤醒(复位)
```

### 5.2 状态电流估算表（**全部为估算，标 ★ 的必须硬件实测**）

| 状态 | 组成 | 估算值 | 依据/待验证 |
| --- | --- | --- | --- |
| `ADV_FAST`（250 ms） | 广播事件电荷 6–11 µC / 0.25 s | **24–44 µA** | q_adv 取自 Nordic DevZone 实测口径（nRF52832 10.85 µC/事件、nRF5340 6.85 µC，见 [DevZone](https://devzone.nordicsemi.com/f/nordic-q-a/56646/nrf52811-vs-nrf52832-current-specs-wake-on-lpcomp)）；nRF52811 ★ |
| `ADV_SLOW`（1 s） | q_adv / 1 s | **6–11 µA** | 同上 ★ |
| `ADV_SLOW`（2 s） | q_adv / 2 s | **3–5.5 µA** | 同上 ★ |
| `CONNECTED`（空闲，无传输） | 连接事件间隔 7.5–15 ms，latency 6 | **50–500 µA**（取决于主从数据节奏） | ★ 需实测；网页任务时会持续通信 |
| `TRANSFER`（96 KB 图片） | 约 400–800 包，连接事件级收发 | 单次约 **0.05–0.2 mAh** 量级 | ★ 实测（连接参数、重传率、RSSI） |
| `REFRESH` | 面板 3.3 V、10–20 mA、3–5 s + MCU 活跃 | 单次 **30–100 mC**（≈0.008–0.03 mAh） | ★ 面板电流/波形时间必须实测 |
| `IDLE_ON`（System ON + RTC） | MCU 1.4 µA（System ON/RTC/无 RAM 保持量级，DevZone 引用）+ RAM 保持/SD 增量 | **1.5–3.5 µA** | ★ 含 S112 与 RAM 保持后实测 |
| `PANEL_SLEEP` | UC8179 DSLP | **<1 µA（估）** | ★ 实测；POF 未 DSLP 时更高 |
| `SYSTEMOFF` | MCU 关断 + GPIO 唤醒检测 | **0.2–0.5 µA** | ★ 数据手册典型 0.3 µA 量级 |
| 外置 Flash 待机（现状） | FM25Q04B standby + SPI 引脚 | **~1–5 µA（估）** | ★ 实测；移除后归零 |
| LED 闪烁（连接/低电） | 100 ms × 2，3.3 V | 每次约 0.5 mA·s | 可选关闭 |

### 5.3 广播策略比较

| 策略 | 平均电流（估算） | 用户可连接性 | 依赖硬件 | 推荐度 |
| --- | --- | --- | --- | --- |
| 现状：250 ms 快速广播 + 120 s 后无限重播 | 24–44 µA | 随时 | 无 | ❌ 最费电 |
| **常驻慢广播 1 s / 2 s**（slow 模式，无超时） | 6–11 / 3–5.5 µA | 随时（发现延迟 ≤1–2 s） | 无 | ✅ **默认推荐** |
| 窗口式：每次唤醒（上电/按键/连接后）广播 2–5 min 后停播 | ≈0.2–0.5 µA 平均 | 需已知窗口，网页要等/重试唤醒 | 唤醒源 | ⚠️ 需产品侧「如何唤醒」方案 |
| 按钮/唤醒脚按需广播 → SYSTEMOFF | 0.3–1 µA 平均 | 按键后 2–5 min 可连 | **必须有按键/唤醒脚** | ✅ 若硬件确认有按键则最佳 |
| 周期窗口：每 5–30 min 广播 30 s | 0.1–1 µA | 连接需等待（最坏数分钟） | 无 | ⚠️ 体验差，谨慎 |

**推荐默认值**（可在 `board/epd_board.h`/配置项里暴露）：
- 广播模式：`ADV_MODE_SLOW_ALWAYS`（默认）；`ADV_MODE_WAKE_WINDOW`（有唤醒脚时启用）；`ADV_MODE_PERIODIC_WINDOW`（可选）。
- 快速窗口：上电/唤醒后 30 s fast（250 ms），随后 slow 1,000 ms（可配 500–3,000 ms），**slow 不设超时**。
- TX 功率：默认 0 dBm 保持不变；可选 −4/−8 dBm（省 10–25% 广播能量，需确认有效距离；**[待确认]** 现有代码未显式设置功率，使用 SDK 默认）。
- 图片来源：`APP_ADV_INTERVAL` 常量建议改名为 ms 语义并显式换算（避免「注释 1 s、实际 250 ms」的歧义）。
- SYSTEMOFF：仅在「显式 SLEEP、临界电量、DFU」使用；**默认不做广播超时自动 SYSTEMOFF**。若确认有唤醒脚，则可开放「图片模式/超时后 SYSTEMOFF」配置。

### 5.4 电池寿命公式与参数位

日均耗电统一用 µA 表示（功耗模型）：

```
I_avg(µA) = I_idle_or_sysoff(µA)
          + q_adv(µC) / T_adv(s)                          // 广播（1 事件/T 秒）
          + I_refresh_avg(µA)                             // 全刷：Q_refresh(mC)*1000*N_day/86400
          + Q_session(µC) * N_conn / 86400                // 每次连接会话
          + I_ext_flash(µA)                               // 现状，lite 移除后为 0

I_refresh_avg(µA) = Q_refresh(mC) * 1000(µC/mC) * N_refresh_per_day / 86400

T_年 = C_batt(mAh) * (1 - aging_annual) / (I_avg(µA) / 1000 * 24 * 365)
```

参数位（★=必须硬件实测；◆=产品/硬件确认后才能定）：

| 参数 | 默认/假设 | 说明 |
| --- | --- | --- |
| `C_batt` ◆ | 300 mAh（**假设，待确认**） | 电池型号/容量/化学（纽扣/锂电）决定一切 |
| `aging`/自放电 ◆ | 每年 1–3% | 长寿命场景下会主导 |
| `I_idle`（System ON+SD+RTC） ★ | 1.5–3.5 µA | 实测（含 RAM 保持、软器件） |
| `I_sysoff` ★ | 0.3 µA | 实测 |
| `q_adv` ★ | 6–11 µC/事件 | 实测单次广播事件电荷（含 3 信道） |
| `Q_refresh` ★ | 30–100 mC/次 | 面板刷新电流 × 时间（含 MCU/SPI） |
| `N_refresh_per_day` ◆ | 1（离线日刷）+ 用户操作次数 | 每次网页刷图/切模式都算一次 |
| `Q_session` ★ | 50–300 µC/次 | 一次连接（校时/小操作） |
| `N_conn_per_day` ◆ | 产品使用频率 | 用户每次打开网页 |
| `I_ext_flash` ★ | 1–5 µA | 现状；lite 移除后为 0 |
| `I_panel_sleep` ★ | <1 µA | DSLP 后实测 |

**场景计算（假设 300 mAh、日刷 1 次、忽略连接；仅示意）**

| 场景 | I_avg 估算 | 日均 mAh | 理论寿命 |
| --- | --- | --- | --- |
| 现状默认（250 ms 常驻广播 + 1 Hz + 外置 Flash 待机 + 3.5 µA 基础） | ≈30–50 µA | 0.72–1.2 | **≈0.7–1.1 年** |
| lite：慢广播 1 s + 30 s tick + 日刷 | ≈8–15 µA | 0.19–0.36 | **≈2.3–4.3 年** |
| lite：慢广播 2 s + 30 s tick + 日刷 | ≈5–9 µA | 0.12–0.22 | **≈3.8–6.8 年** |
| lite：唤醒窗口（平均 1.5 µA）+ 日刷 | ≈2–4 µA | 0.05–0.10 | **≈8–16 年**（自放电/老化主导，需更严谨模型） |
| lite：SYSTEMOFF 深睡（0.3 µA）+ 每周连接一次 | ≈0.5 µA | 0.012 | 电池自放电主导，公式已不适用，需实测长期保持 |

> 结论：在「电池 300 mAh」假设下，**广播策略决定了寿命从 1 年到 4–7 年**；日刷面板能耗与 1 Hz 节拍相对次要。上表只用于方案排序，产品标称寿命必须用实测参数替换。

### 5.5 唤醒源与 SYSTEMOFF 可用性

- nRF52811 SYSTEMOFF 唤醒源只有 **GPIO（SENSE/DETECT）与复位**（DevZone 引用；芯片无 LPCOMP）。
- 当前 `wakeup_pin` 来自配置（默认 0xFF=未用），网页无配置入口；**若硬件无按键/唤醒脚接线，lite 不得把 SYSTEMOFF 作为自动路径**，否则只能拔电池恢复。
- lite 建议：
  - 默认 `ADV_SLOW_ALWAYS`，System ON（RTC 运行），可随时连接；
  - 若硬件确认有唤醒脚：提供 `ADV_MODE_WAKE_WINDOW`：深睡 → 唤醒 → 2–5 min 广播窗口 → 超时回深睡；同时保留「显式 SLEEP 命令」；
  - 深睡前把时间写入内置 Flash（§3.4-5），唤醒后恢复近似日期。

---

## 6. 保留项与体积 / E2E 取舍

| 保留项 | 体积（参考） | 保留理由 | E2E/可靠性影响 | 建议 |
| --- | --- | --- | --- | --- |
| Buttonless DFU + Bootloader 20 KiB + settings | 应用侧 ~0.7–1 KiB；Bootloader/分区不动 | 现场 OTA 升级；lite 功能裁剪频繁，OTA 是必需 | 进入 DFU 会断连并 SYSTEMOFF；APP_VERSION 必须随协议子集升级，旧网页需兼容策略 | **保留**；Web 升级入口目前禁用（`docs/ble-protocol.md:38`），lite 发布时需与 04 一起决定是否打开 |
| 看门狗 60 s | ~0.26 KiB + 32 B RAM | 面板 BUSY/SPI 长等待、异常恢复 | 1 Hz 删除后必须由慢拍喂狗（§3.4）；BUSY 内 500 ms 喂狗保留 | **保留** |
| 电压采样 + 低电/临界 | ~0.3 KiB | 防止过放、提示用户 | ADC 读 VDD 的硬件假设（§1.12）必须确认；建议去抖 | **保留** |
| GATT/时间同步（0x01/0x20/0x21/0x22/0x23） | 小 | 日历正确性的唯一外部校准源；连接即自动校时 | 时间协议语义不能变；`t=` 通知网页只当日志，可精简但需 04 决定 | **保留** |
| 配置读写（14 B） | 改造后 ~0.5–1 KiB | 模式/周起始/唤醒策略/显示偏好 | 换内置 Flash 后需保证掉电原子性、寿命；与会话/断连去抖 | **保留（改造）** |
| 标注读写（0x24/0xA2/0xA8） | ~0.5–1 KiB | 日历能力的一部分；数据小（≤1 KiB） | 内置存储后仍要「先落盘再刷新」；通知背压机制保留 | **保留（迁移存储）** |
| 图片 CRC 分块 + RLE + ACK 重发 | ~1–2 KiB | 传图是 lite 两大功能之一；全图 96 KB 必须可靠传输 | 保留顺序流/重传语义，网页已适配；RLE 减少功耗与时间 | **保留** |
| 日志/BLE 调试 | 可关 | 开发期便利 | 发布关闭 `BLE_LOG_REDIRECT_ALL_NRF_LOG` 可省小体积并减少中断内字符串格式化 | **默认关，调试可开** |
| 动态 UI 布局 / 外置资源维护 | 见 §2 | — | 与「完全不用外置 Flash」冲突 | **删除/静态化** |

**取舍要点**：DFU/WDT/电压/时间/GATT 这些「可靠性保留项」合计仅 1.5–2.5 KiB，但删掉会让 OTA、过放保护、时间同步不可用；在 56 KiB 应用区里应优先裁「时钟/待办/外置资源栈/动态布局」，而不是这些。

---

## 7. 风险与待确认项

| # | 项 | 类型 | 影响 | 建议/待确认 |
| --- | --- | --- | --- | --- |
| R1 | 面板刷新电流/时间、DSLP 电流、广播事件电荷、System ON 电流均无实测 | 硬件实测 | §5 全部寿命估算不可作为产品指标 | 硬件台架实测（万用表/功耗分析仪）：各状态电流 + 单次全刷电荷 |
| R2 | 电池容量/化学/自放电未知 | 硬件/产品 | 寿命年份差异可达数倍 | 用户确认电池型号与容量；更新 §5.4 参数 |
| R3 | ADC 测 **VDD** 是否代表电池电压（有无 LDO）、面板刷新是否拉低 VDD | 硬件 | 低电/临界阈值可能完全失真 | 确认原理图；必要时改分压测电池或软件去抖 |
| R4 | 是否有按键/唤醒脚接线 | 硬件/产品 | 决定能否用 SYSTEMOFF/窗口广播；默认 `wakeup_pin=0xFF` 时自动深睡=无法唤醒 | 用户确认；若无，默认必须常驻慢广播 |
| R5 | 时钟漂移再同步策略（多久校时一次算产品可接受） | 产品 | 离线数周后日期翻页时刻偏差 13–30 min；数月后可能整日偏差 | 明确「网页连接即校时」为唯一机制，或硬件加 LFXO；给出可接受偏差 |
| R6 | 图片模式复位后空白（面板 EN 掉电 + 刷新策略跳过 PICTURE） | 设计/UX | WDT/复位后设备无显示 | lite 启动时若持久模式为图片，应回退显示日历/提示页（需时间或“请连接校时”降级文案） |
| R7 | 内置资源体积（字体 9.6 KiB 等）与 56 KiB 应用区冲突 | 体积 | 可能装不下或被迫砍农历/节日 | 与 03/05 联合定案：字体子集、是否保留农历/节气/节日、是否去动态布局 |
| R8 | 内部 Flash 存储实现（SoftDevice 异步 flash API、掉电原子性、寿命） | 设计 | 配置/标注丢失、启动卡死 | 用 `sd_flash_write/page_erase` 异步状态机 + A/B 双页；写操作串行在主循环；与会话/刷新互斥；10k 擦写寿命评估 |
| R9 | 协议兼容（旧网页/新固件、新网页/旧固件） | 协议 | 旧网页发模式 2–5/资源协议会失败或误操作 | 与 04 定版本号+能力位；lite 固件对所有不支持命令回明确错误码 |
| R10 | 内部 Flash 写期间的看门狗/中断时序（擦除可能 ~100 ms 级） | 实现 | 写失败/超时 | 擦写前后喂狗；避免与面板刷新/传图并发 |
| R11 | SYSTEMOFF 时 GPIO/面板 EN 状态与面板保持电流 | 硬件 | 深睡实测电流可能高于预期 | 实测 SYSTEMOFF 状态下面板与外围电流 |
| R12 | 广播间隔注释与常量不一致（250 ms vs 注释 1 s） | 代码 | 功耗估算/产品预期偏差 | lite 显式以 ms 语义配置；修订现有注释 |
| R13 | 低电量暂停日刷导致日期过时 | 产品 | 长期低电时日历停在上一天 | 明示产品行为或允许低电时每日刷新（功耗取舍） |
| R14 | 去掉 1 Hz 后 `docs/clock-drift` 中「RTC 持续运行」前提变化 | 时间 | 回绕/补偿逻辑需重新验证 | 30 s 慢拍下 24 位回绕与余量数学重新做主机测试（可复用现有 `test_clock_timekeeping` 思路） |

---

## 8. 供 Lead 综合的关键结论（≤15 条）

1. **默认配置下广播永不停止且实际为 250 ms**（`APP_ADV_INTERVAL=400×0.625 ms`，注释 1 s 有误；`wakeup_pin=0xFF` → `on_adv_evt` 无限重播，`main.c:597-621`），这是 lite 最大可省功耗项，估算 24–44 µA。
2. **去掉时钟模式+局刷对日历功耗几乎无损**：日历本来每日一次全刷；删掉的是分钟级刷新、OLD/NEW 局刷（符号级约 2.4 KiB + 512 B RAM）与夜间静默等策略代码。
3. **时间方案推荐混合 (a')**：30 s 慢拍 app_timer（2,880 唤醒/日，≈0.002–0.004 µA，可忽略）+ 保留现有 tick 累计与 −298 ppm 补偿 + BLE 校时；跨日在慢拍内检测，午夜后 ≤30 s 补刷（可选精准午夜 one-shot）。不用改 RTC prescaler。Lead 稿 T1 的 RTC2 8 Hz 方案同样可行，但 **60 s WDT 使它无法真的「一天只唤醒一次」**（需独立心跳喂狗，或改 WDT 策略）；T2（仅 BLE 校时）不可接受（离线不翻页）。
4. **1 Hz 定时器还承担喂狗职责**：直接删除会让 60 s WDT 空闲复位；必须把「喂狗 + 时间累计 + 跨日检测」一起搬到慢拍的主循环任务里（且喂狗保持在主循环上下文以保留看门狗语义）。
5. **SYSTEMOFF 会丢时间**：唤醒=复位、`m_timestamp` 回默认 2025-01-01（`main.c:119`）；无唤醒脚时不可自动深睡。lite 默认不应在广播超时后 SYSTEMOFF；保留显式 SLEEP/临界电量/DFU 路径，如需自动深睡必须先确认硬件唤醒源并在深睡前持久化时间。
6. **仅全刷策略**：触发源=跨日（唯一周期）/连接后校时/模式/标注/配置/传图完成/启动；单槽 latest-wins + 最短间隔（建议默认 30–60 s）+ 失败退避 {1,5,15,30} s + 连续失败上限；每次刷新后无条件面板 DSLP（现状日历连接保持时不 DSLP）。
7. **广播默认建议**：fast 30 s → slow 1–2 s 常驻（6–11 / 3–5.5 µA）；确认有唤醒脚后再上「唤醒窗口→SYSTEMOFF」（平均 1–3 µA）；TX 功率可配 −4/−8 dBm（待实测）。
8. **寿命模型（假设 300 mAh，待确认电池）**：现状 ≈0.7–1.1 年；lite 慢广播 1 s ≈2.3–4.3 年；2 s ≈3.8–6.8 年；唤醒窗口 ≈8–16 年（届时自放电/老化主导）。公式与参数位见 §5.4，所有 ★ 项待硬件实测。
9. **裁剪矩阵主干**：删时钟/局刷、待办、动态 UI 布局的**运行时下发/维护**（如 Lead ADR D5 所述，先保留只读静态 UIR2；预算不足再按 05 后备方案拆解释器）、外置资源维护协议、外置 Flash 栈、离线机制；保留图片 CRC 分块+RLE、日历+标注、DFU、WDT、电压/低电量、GATT/时间同步、配置读写。
10. **体积粗算**：可腾出 ≈10–15 KiB（含动态布局拆除的净收益估算），而内置 fonts+calendar+ui 约 12.2–12.8 KiB（Lead 稿 §5.2 口径）——两者同量级，能否装下取决于字体子集与是否保留农历/节日，必须与 02/03/05 联合冻结。
11. **命令子集建议**：删 `0x00 SET_PINS`、`0x26 RESOURCE`、`0x90 SET_CONFIG`（或收窄）、离线相关；保留 INIT/CLEAR/REFRESH/SLEEP/SET_WEEK_START/SET_MODE/SYNC_TIME_SILENT/SET_ANNOTATIONS/WRITE_BLOCK/QUERY/RESET/SYS_*/CFG_ERASE；`0x20 SET_TIME` 与 `0x23` 重叠可由 04 决定合并。
12. **保留项成本可控**：DFU+WDT+电压+时间/GATT 合计约 1.5–2.5 KiB 应用代码，删掉会失去 OTA/过放保护/校时，不支持为省体积删除。
13. **必须硬件/用户确认**：电池容量与化学、唤醒按键/引脚、VDD 是否直连电池、面板刷新电流与时间、DSLP/System ON/SYSTEMOFF 实测电流、广播事件电荷、是否接受「网页连接才校时」的漂移策略。
14. **主要设计风险**：图片模式复位后空白、内部 Flash 存储的掉电原子性/寿命、旧网页兼容、低电量暂停日刷导致日期过时、时钟漂移累积。
15. **数据口径提醒**：本文所有体积为 LTO 符号级参考、电流为估算模型；BIN 基线 55,932/57,344 B（余 1,412 B）、静态 RAM 9,452+2,048/15,656 B（余 4,156 B）。精确裁剪净收益以 `05-flash-size-spike.md` 实测为准。

---

## 附录 A：证据索引（主要引用）

- 架构总览：`docs/epd-architecture-20261104.md`（分层/面板虚表/预算规则/实测体积）
- 时间与漂移：`docs/clock-drift-20261023.md`（−298 ppm、7 天 180 s、24 位回绕 1,024 s、RTC 常开约束）
- 外置 Flash/内置区：`docs/internal-flash-8k-20261008.md`（分区表 0x27000–0x29000）、`docs/internal-flash-data-inventory-20261005.md`（字体 9,534 B、外部包 size）、`docs/flash-ram-optimization-20261104.md`（唤醒脚 GPIOTE、体积方法）
- 协议：`docs/ble-protocol.md`（命令/通知/低电量/资源会话/传图）
- 待办与标注：`docs/todo-calendar.md`、`docs/ble-protocol.md:146-213`
- 关键代码：`main.c`、`EPD/service/*`、`EPD/app/*`、`EPD/hal/*`、`EPD/driver/*`、`EPD/storage/*`、`GUI/*`（行号见各节）
- 实测体积：`_build/nrf52811_xxaa.out`（`arm-none-eabi-size`：text 55,712 / data 220 / bss 9,232）、`_build/_sym_all.txt`（符号尺寸）

## 附录 B：并行输入依赖

| 文档 | 负责 | 本文依赖/交叉点 |
| --- | --- | --- |
| `02-internal-flash-storage.md` | storage-budget | 8 KiB 内置区记录布局、擦写寿命、配置/标注迁移接口（本文 §1.13/§6/§7-R8 只给需求） |
| `03-calendar-image-pipeline.md` | calendar-image | 固定布局渲染/字体子集/农历节日取舍 → 决定本文 §2 裁剪净体积与 §7-R7 |
| `04-protocol-web-contract.md` | protocol-web | 命令子集、能力协商、APP_VERSION、兼容旧网页 → 冻结本文 §2.2 |
| `05-flash-size-spike.md` | size-spike | 精确裁剪净收益/内置资源成本 → 替换本文 §2.3/§7 的估算区间 |

## 附录 C：与 Lead 设计稿（`docs/lite-firmware-design-20261110.md`）的对齐与差异

> 本文先独立完成，随后对齐 Lead 稿（快照行号可能变化，以 Lead 稿最终版为准）。下表只列差异/需 Lead 决策之处。

| Lead 稿决策 | 本文对应 | 一致/差异 | 建议 |
| --- | --- | --- | --- |
| D1 独立 `lite/` 源码 + 独立构建目标 | §2 矩阵按「保留/裁剪/改造」给出删除边界 | 一致（本文不做构建方案） | 保留旧目标可回退，风险最低 |
| D2/D3 默认资源进 rodata、可变数据进 8 KiB A/B | §2.3/§6/§7-R7/R8 | 一致（本文只给需求与风险） | 预算以 05 校准；注意 §2.3 的「裁剪收益≈内置资源成本」判断 |
| D5 日历版式保留 UIR2 只读数据驱动 | §2.1 #4「改造（去运行期动态下发，保留静态布局）」、§8 #9 | 基本一致 | 本文 §2.3 的「拆解释器 3–6 KiB 净收益」仅作后备（对应 Lead §5.8 备选 2） |
| D6/T1 RTC2 8 Hz + 每日 00:05 单次全刷 | §3.2(d)/§3.3/§3.4 | **需决策**：本文指出 60 s WDT 使「每日只唤醒 1 次」不可直接成立 | 要么保留 ≤60 s 心跳（功耗≈(a')，且多 RTC2 代码），要么接受放宽/改造 WDT；本文默认 (a')，RTC2 为可选优化 |
| D6/T2 仅 BLE 校时 | §3.3 | 一致否定 | T2 会让离线日历停在校时日，不建议 |
| D7「每次更新约 2 s 刷新」 | §4.5 用驱动注释「全刷约 3–5 s」（`UC8179.c:486`） | **数字待实测** | 以 05/硬件实测替换；3–5 s 影响用户可见停顿与能耗估算 |
| D8 新增 `0x25` 标注点阵、删 `0x26`/待办 | §2.2 命令表（本文未含 0x25，属 04） | 互补 | 命令集冻结以 04 为准 |
| D9 `APP_VERSION 0x30`+能力位 | §7-R9 | 一致 | 旧网页 `>=0x21` 会放行 0x30，旧网页侧需兜底提示（Lead 稿已列） |
| D10 三档广播 profile | §5.3 四方案对比 + 推荐默认 | 一致 | 默认值待实测电流与按键确认；本文给出估算排序 |
| Lead 稿未展开：图片模式复位后空白 | §7-R6 | **补充** | lite 启动若持久模式为 PICTURE，应回退日历/提示页 |
| Lead 稿未展开：ADC 读 VDD 的硬件假设 | §1.12/§7-R3 | **补充** | 2.8/2.7 V 阈值仅在电池直连 VDD 时成立 |
| Lead 稿 §1.4 A5 唤醒脚待确认 | §5.5/R4 | 一致 | 无按键时默认必须常驻慢广播，不得自动 SYSTEMOFF |
