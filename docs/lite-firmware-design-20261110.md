# 内置 Flash 低功耗日历/传图固件（lite）设计方案（2026-11-10）

> 历史输入：本稿实施范围已由 [2026-11-11 实施计划](lite-implementation-plan-20261111.md) 取代，包括去除自定义标注/GLY、共享模块双构建及修订的容量/时间恢复规则。下文数字和方案保留供历史分析，不作为当前实施承诺。

> 状态：**设计草案 v0.1（待评审）**。本文只做分析与设计，不改动现有固件源码。
> 目标读者：固件、网页、测试、硬件/产品。
> 数据来源：当前 `dev` 分支代码、`_build/nrf52811_xxaa.out/.map` 实测构建、仓库历史文档与实测资源文件；文末 §15.1 列出关键数字出处。

---

## 0. 结论摘要（先看这里）

1. **可行（56 KiB 够，无需回收 8 KiB 保留区）**：在**不改 Bootloader/SoftDevice/链接脚本、不扩应用区（保持 56 KiB 应用槽）**的前提下，用“内置 Flash（不可变默认资源放应用镜像 rodata + 8 KiB 应用数据区存可变数据）”替代全部外置 Flash 功能。`05-flash-size-spike.md` 用**真实构建 + 符号/指令级归因**量化：基线 55,932/57,344（free 1,412）；裁剪后情景（预期/保守）：保留只读 UIR2 解释器+标注 = 50,313（free 7,031，12.3%）/ 55,274（free 2,070，3.6%）；固定渲染器+标注 = 47,571（free 9,773，17.0%）/ 52,978（free 4,366，7.6%）；固定渲染器且不保留标注 = 44,843（free 12,501，21.8%）/ 50,478（free 6,866，12.0%）。**预期情景全部满足 10% 预留；保守情景要求按 §5.8 后备或把“固定组件表”做到接近重写渲染器的收益**。另实测：内置字模单独上线会溢出 5,648 B（BIN 63,204），**字模必须与 lite 裁剪同版上线**。
2. **功能收敛为两种模式**：`MODE_CALENDAR(1)` 与 `MODE_PICTURE(0)`。删除时钟模式（含每分钟刷新）、局刷（OLD/NEW、局部窗口）、待办（模式 4/5）、动态 UI 布局**更新**、外置资源安装/维护/擦除协议。
3. **数据分层**：
   - 只读默认资源（≈11,354 B）编译进应用 rodata：3 套基础字模 9,534 B + 日历 CAL1 body 1,164 B + 日历固定版式（10 组件）430–550 B + 字体描述/元数据 ≤106 B；**不做通用压缩**（实测 zlib 仅省 1.7 KB，但需 ≥2–4 KB 解压代码 + 32 KiB 窗口 RAM，nRF52811 不可行）。
   - 可变数据（配置/标注/可选子集字模/年度假日表/时间锚点）放 **8 KiB 应用数据区 `[0x27000,0x29000)`**，采用 **A/B 双页追加日志**（页头最后写=提交点；compaction 到另一页；掉电最多丢最后一次未 ACK 保存）；Bootloader 的 `NRF_DFU_APP_DATA_AREA_SIZE=8192` 已实测保证 DFU 升级不擦该区（含单 Bank 原地更新路径的源码核实）。
4. **图片不落盘**：传图链路（`0x30 WRITE_BLOCK` + 可选 RLE + CRC16 + 块 ACK/整层重试 + `0x31 QUERY`/`0x32 RESET`）**协议原样保留**，数据直接写入 UC8179 面板 RAM；图片由墨水屏自保持，掉电/切模式后由网页重发。800×480 BWR 两平面 96,000 B，内置 Flash 无法存储也不必要。
5. **无时钟模式**：删除时钟显示页、7 段绘制、1 Hz 常驻定时器与每分钟刷新；保留“日期”所需的 **30 s 慢拍计时**（同时承担 60 s 看门狗喂狗、RTC tick 累计/ppm 补偿、跨日检测），跨日后 ≤30 s 全刷一次；不使用“每天只唤醒 1 次”的 RTC2 方案（60 s WDT 无法在真正日级休眠下维持）。
6. **仅全刷**：删除局刷全部能力（`init_partial/refresh_partial/diff_push`、OLD/NEW 512 B 缓存、局部窗口、夜间静默）；所有刷新走 UC8179 OTP LUT 全刷（约 3–5 s，[待实测]），以“触发 + 去抖（最短 30–60 s）+ 失败退避 {1,5,15,30} s + 连续失败上限 + 低电保持”替代原刷新策略；每次刷新后统一 `DSLP` + GPIO 释放。
7. **省电优先**：现状默认配置下广播**永不停止且实际间隔 250 ms**（`APP_ADV_INTERVAL=400×0.625 ms`，注释“1 s”有误），估算 24–44 µA，是最大稳态功耗项。lite 默认 **fast 30 s → slow 1–2 s 常驻广播**（6–11 / 3–5.5 µA），确认有按键/唤醒脚后再选“唤醒窗口→SYSTEMOFF”；**不自动 SYSTEMOFF**（nRF52811 只有 GPIO/复位唤醒，无唤醒脚时无法再连接，且会丢时间）。寿命估算（假设 300 mAh）：现状 ≈0.7–1.1 年 → lite ≈2.3–6.8 年（P0），唤醒窗口 ≈8–16 年；所有电流/能量参数待硬件实测。
8. **协议/网页**：图片、时间同步、配置、模式、通知/ACK 基本原样保留（网页 `ble_transfer.js`/`rle.js` 可复用）；**删除 3 个命令**（`0x00 SET_PINS`、`0x21 SET_WEEK_START`、`0x26 RESOURCE` 及内部 12 op，`0x26` 保留 4 B 错误桩让旧网页快速失败），**新增 `0x25 LITE_DATA`**（停等 META/BEGIN/DATA/COMMIT/ABORT，整包 CRC32，槽位双副本原子提交）+ `0xAC` 应答，用于标注子集字模（GLY1）与年度假日表（HOL1）。
9. **版本/能力**：`APP_VERSION` 建议取 **0x50**（需 > 现场可能存在的历史 `0x3F/0x40` 与现线 `0x21`，避免 DFU 降级保护拒绝；若现场审计确认最高为 0x21，可用 0x30）；`NEW_WEB_MIN_FIRMWARE_VERSION` **保持 0x21**；版本特征值 `0x0003` 从 1 B 扩为 4 B `[APP_VERSION, PROTO_GEN=2, CAP_LO, CAP_HI]`，功能判定一律查 16 位能力位（`CAP_LITE=0x0800` 等），不再按版本号分段。
10. **实现形态**：新增独立构建目标 `lite`（新 `lite/` 源码 + 复用 `EPD/hal`/`EPD/driver/UC8179`/`GUI` 底层；旧固件构建与发布保持不变），新增 `build_lite.bat/.sh`、`Makefile.nRF52_lite`、`Keil/EPD-nRF52-lite.uvprojx`、`tools/embed_lite_resources.py`、`tests/run_host_tests_lite.sh`；网页同一站点按能力位切换 lite profile（网页工作量估 **10–15 人日**）。
11. **需产品/硬件确认的决策点**见 §14.1（“无时钟模式”语义、标注是否支持生僻字/子集字模、节假日年度更新、按键/电池/外置 Flash 贴片、图片掉电恢复、DFU 回退与网页单站点策略、`APP_VERSION` 取值）。
12. **并行设计输入**：`docs/design-inputs/01-firmware-trim-power.md`（裁减/省电/时间/刷新）、`02-internal-flash-storage.md`（存储/寿命/预算）、`03-calendar-image-pipeline.md`（日历/字模/传图）、`04-protocol-web-contract.md`（协议/网页）、`05-flash-size-spike.md`（真实体积量化）。本文为综合稿，冲突处以本文决策为准。


---

## 1. 需求解读与目标

### 1.1 需求原文与解读

用户需求（本轮）：

> 基于当前软件功能做个新的固件，目的支持日历和传图相关功能，相关数据都是在内置 flash 上，不依赖外置 flash，disable 外置 flash，省电为主。有相关冲突的软件功能都裁剪，比如无时钟模式，局刷相关能力都去掉，你先分析设计一下。

拆解为设计约束：

| 编号 | 需求 | 设计落点 |
| --- | --- | --- |
| R1 | 新固件 = 现有软件功能的子集 + 新数据通路 | 保留 日历 + 传图；其余功能按“冲突”裁剪 |
| R2 | 相关数据全部在内置 Flash | 不可变默认数据进 rodata；可变数据进 8 KiB 应用数据区；不写外置 Flash |
| R3 | 禁用外置 Flash | 删除 `fm25q04b` 驱动/SPI Flash 初始化/资源协议；板级对未焊接/焊接不用的 Flash 做低漏电处理（§5.6） |
| R4 | 省电为主 | 去 1 Hz/分钟/秒级调度与局刷；广播策略可配；SYSTEM OFF/System ON 低功耗；外设与面板电源管理（§9） |
| R5 | 裁剪冲突功能 | 时钟模式、局刷、待办、动态 UI 布局、资源安装/维护/擦除、todo 字体等（§4） |
| R6 | “无时钟模式” | 删除时钟显示页与每分钟刷新；日期计时采用 30 s 慢拍（低占空比）方案（§8，T1/T2 二选一，推荐 T1） |

| R7 | “局刷相关能力都去掉” | 删除 `init_partial` / `refresh_partial` / `diff_push` / OLD-NEW 缓存 / 局部窗口；只保留全刷（§8.3） |

### 1.2 目标

- **G1 功能**：日历页（月历 + 农历/节气/节日 + 假日/休班标记 + 日期标注 + 今天标记 + 电压/设备信息）与“传图显示”可用；日历数据可离线保持正确跨日。
- **G2 存储**：不使用外置 Flash；全部业务数据在内置 Flash；设备配置/标注/年度假日表可掉电保存；DFU 升级后个人数据保留。
- **G3 功耗**：在典型使用（每天 1 次日历刷新 + 每月若干次连接）下，目标电池寿命接近“只受广播策略限制”的水平；相对当前固件去掉分钟级唤醒/局刷的功耗项。
- **G4 体积**：应用镜像 ≤ 57,344 B（56 KiB 应用槽），并保留 ≥4 KiB 工程余量；静态 RAM + 2 KiB 栈 ≤ 15,656 B。
- **G5 可维护**：同一仓库保留旧固件构建目标；lite 使用独立构建目标/网页 profile；协议尽量复用现有网页传图与校验代码。
- **G6 可测试**：主机 C 单测 + 网页 Node 测试 + 资源逐像素对比 + 模拟 Flash/掉电注入，覆盖新增存储与协议。
- **G7 可升级**：沿用现有 S112 + Secure DFU Bootloader + settings 布局；lite 应用可 OTA，且可从 lite 回刷旧固件（应用级）。

### 1.3 非目标（明确不做）

- 不做时钟显示、分钟级走时、局刷、夜间静默局刷。
- 不做待办事项（模式 4/5）、待办字体、待办调度。
- 不做运行时动态 UI 布局：版式随固件固定，网页只做预览与数据（标注/假日）编辑。
- 不做外置 Flash 资源安装/回读/删除/维护会话（`0x26` 协议整体删除）。
- 不做图片的内置持久化/轮播（容量不允许；见 §5.6）。
- 不改 SoftDevice/Bootloader/分区表/DFU 中间件（除 `APP_VERSION` 与打包脚本参数）。

### 1.4 关键假设（待确认）

- A1：目标硬件仍为 `nRF52811 + 7.5" UC8179 800×480 BWR`（当前主线组合）；新板去掉了外置 Flash 或保留但不使用。
- A2：产品接受“图片不持久化”：掉电/DFU/切换模式后，图片由网页重新发送；面板本身掉电仍保持画面。
- A3：日历功能需要农历/节气/节日与休班标记（沿用现有 CAL1 数据范围，默认 2025–2027，可扩展年份；节假日/调休表允许网页按年更新到内置数据区）。
- A4：日期标注功能保留（最多 64 条、每条标签 ≤9 UTF-8 字节，沿用现有记录上限）；标注文字默认使用内置字模，生僻字通过 GLY1 子集字模补充（v1.1；设备不做任意中文字库解码）。
- A5：是否有用户按键/唤醒脚待硬件确认；本设计同时给出“有按键”和“无按键”两套广播 profile。
- A6：网页控制台允许只维护一套“精简 profile”（lite 设备自动识别）；旧网页连接 lite 设备时功能受限，不作为验收目标。

---

## 2. 现状基线（分析）

### 2.1 硬件与内置 Flash 布局（现状）

| 区域 | 地址范围 | 容量 | 用途 | lite 是否变化 |
| --- | --- | --- | --- | --- |
| MBR / S112 SoftDevice | `0x00000–0x19000` | 100 KiB | 启动 + BLE 协议栈 | 不变 |
| 应用程序 | `0x19000–0x27000` | 56 KiB (57,344 B) | 当前基线镜像 55,932 B（余 1,412 B） | lite 镜像替换，仍 ≤56 KiB |
| 应用数据保留区 | `0x27000–0x29000` | 8 KiB | 当前 `FDS_ENABLED=0`、未使用 | **lite 用作可变数据 NVM** |
| Bootloader | `0x29000–0x2E000` | 20 KiB | Secure DFU | 不变 |
| MBR 参数 / settings 备份 | `0x2E000–0x2F000` | 4 KiB | 升级参数 | 不变 |
| DFU settings | `0x2F000–0x30000` | 4 KiB | 应用校验/版本 | 不变 |

- 应用区上限由 Bootloader 的 `NRF_DFU_APP_DATA_AREA_SIZE=8192`（`SDK/17.1.0_ddde560/dfu/sdk_config.h:1287`）与链接脚本共同约束：DFU 升级应用时擦除到 `0x27000` 为止，**不会擦 `0x27000–0x29000`**，因此该区是 lite 可变数据的安全位置。
- 结论：**不需要改动 Bootloader、链接脚本或 DFU 中间件**；只要 lite 镜像 ≤56 KiB，就与现有产线/OTA 兼容。

### 2.2 外置 Flash 资源布局与使用（现状）

外置 SPI NOR `FM25Q04B`（512 KiB，`EPD/hal/fm25q04b.c`）由 `resource_store` 抽象，分区定义在 `EPD/storage/resource_layout.h`：

| 分区 | 偏移 | 容量 | 内容 | lite 处理 |
| --- | --- | --- | --- | --- |
| 分区表 | `0x00000` | 4 KiB | ERS 分区表 | 删除 |
| 设备配置 | `0x01000` | 4 KiB | `epd_config_t`(14 B) 持久化记录 | 移入内置 NVM |
| 日历标注 | `0x02000` | 4 KiB | 标注记录（16 B 头 + 64×16 B） | 移入内置 NVM |
| 资源更新状态 | `0x03000` | 4 KiB | 资源提交状态 | 删除 |
| 日历资料 | `0x04000` | 16 KiB | CAL1（农历/节气/节日/休班表） | 不可变部分编译进 rodata；假日/调休表移入 NVM |
| UI 布局 | `0x08000` | 64 KiB | UIR2（5 种模式布局/样式） | 日历专用子集编译进 rodata，不可更新 |
| 字模 | `0x18000` | 256 KiB | FPK1（3 基础槽 + 待办/自定义槽） | 3 基础槽编译进 rodata；标注子集字模（GLY1）走内置日志 |
| 待办 | `0x58000` | 4 KiB | TODO 记录 | 删除 |
| 保留 | `0x59000` | 156 KiB | 预留/历史 | 删除 |

默认资源实测体积（`output/external-resources-r1-20261105-234543/`）：

| 文件 | 体积 | 说明 |
| --- | ---: | --- |
| `fonts.ers` | 9,634 B | 3 基础字模原始 BIN 合计 9,534 B（4,315+4,830+389），另加 FPK1/ERS 头 |
| `calendar.ers` | 1,480 B | CAL1，默认年份 2025–2027 |
| `ui.ers` | 2,585 B | UIR2 全 5 模式默认布局；日历专用子集更小 |
| `calendar-annotations.ers` | 76 B | 空标注 |
| `epd-config.ers` | 74 B | 默认配置 |
| `partition-table.ers` | 188 B | 分区表 |
| `todo.ers` | 60 B | 空待办 |

### 2.3 运行架构与功耗现状

当前固件（`main.c` + `EPD/service/*`）的关键运行特征：

1. **常驻 1 Hz 定时器**：`main.c:350-374` 创建重复 `app_timer`（`CLOCK_TIMER_INTERVAL=TIMER_TICKS(1000)`），每秒更新 `m_timestamp` 并调用 `ble_epd_on_timer()`；即使日历模式也每秒醒来一次（`main.c:331-335`）。时间用 RTC tick 差值 + `-298 ppm` 补偿（`main.c:128` 起）对抗 RC 漂移。**该定时器同时是 60 s 看门狗的唯一常态喂狗节拍**，删除它必须重建喂狗/时间累计/跨日检测（§8.2）。
2. **分钟级刷新**：时钟模式（`MODE_CLOCK=3`、`MODE_CLOCK_CALENDAR=2`）每分钟局刷一次，由 `epd_clock_refresh.c`（OLD/NEW 差分、窗口捕获、512 B 缓存）执行；周期全刷 + 夜间静默（`EPD/app/epd_refresh_policy.c`）。这是最大的周期性功耗项之一（CPU/SPI/面板电荷泵）。
3. **每秒/分钟级待办调度**：待办模式在 RAM 中每秒计算显示集合，变化即安排全刷（`docs/todo-calendar.md`）；吸附在 1 Hz 定时器上。
4. **广播策略**：`APP_ADV_INTERVAL=400`（**实际 250 ms**，常量单位 0.625 ms；`main.c:70` 注释“1 s”有误）、`APP_ADV_TIMEOUT_IN_SECONDS=120`；超时后若配置了唤醒脚则停止广播等待 GPIO（`main.c:597-621`），图片模式则 `SYSTEMOFF`；无唤醒脚时无限重新广播（这是当前固件最大的稳态功耗项，估算 24–44 µA）。
5. **图片模式**：`WRITE_BLOCK` 在 BLE 中断上下文直接写面板 RAM（分块 + 可选 RLE + CRC + ACK），完成后全刷并进入 `MODE_PICTURE`；图片不落盘；超时/断开后可按配置进入 `SYSTEMOFF`。
6. **看门狗 60 s**、电池 ADC 采样（2.8 V 低电保持、2.7 V 临界关机）、无按键 DFU、Buttonless DFU、`app_sched` 事件队列、命令队列与显示队列。
7. **100% 依赖外置 Flash**：启动时 `ble_epd_init()` 初始化外置 SPI Flash 并读取配置（`main.c:1079-1082`）；无有效分区表则显示 `NO DATA` 恢复提示；资源缺失时暂停周期刷新。

### 2.4 代码/数据体积现状（nm 实测）

`_build/nrf52811_xxaa.out`（2026-11-10 重建，BIN 55,932 B；`text 55,712 + data 220`；`bss 9,232`）中与 lite 裁剪直接相关的大符号（`arm-none-eabi-nm --size-sort`，十六进制）：

| 符号 | 大小 | 归属 | lite 处理 |
| --- | ---: | --- | --- |
| `DrawResourceScene` | 6,020 B | UIR2 布局解释绘制（GUI.c） | 保留/裁剪时钟与待办分支（见 §6） |
| `main` | 5,942 B | 启动/调度/BLE 回调内联体 | 重写精简（§11） |
| `epd_execute_command` | 2,328 B | 命令分发（含 todo/资源/标注分支） | 删减分支 |
| `epd_gui_update` | 1,736 B | 刷新调度/低电量/重试 | 精简 |
| `ui_resources_init` | 1,116 B | UIR2 头/组件校验 | 保留（可简化） |
| `resource_font_pack_load` | 1,084 B | FPK1 字模加载 | 保留（改为 rodata 指针） |
| `todo_items_init` / `todo_items_select` / `DrawTodoText` / `todo_text_extent` | 1,004 / 528 / 416 / 228 B | 待办 | **删除** |
| `epd_clock_refresh_try` / `clock_geometry` / `DrawClockFace` / `DrawGUI_ClockOnly` / `ui_resources_clock_geom` | 940 / 518 / 560 / 264 / 236 B | 时钟/局刷 | **删除** |
| `resource_store_begin/commit/read`、`persistent_record_save/load`、`package_info`、`table_validate`、`epd_resources_apply` | 284 / 330 / 184 / 212 / 244 / 196 / 184 / 248 B | 外置资源栈 | **删除/替代** |
| `fm25q04b_init` 等 `fm25q04b_*` | ≥266 B + 其余函数 | 外置 Flash 驱动 | **删除** |
| `UC8179_Init_Partial`、`UC8179_Partial_Diff_Push`、`UC8179_Refresh_Partial`、`UC8179_SetPartialRamArea`、partial LUT | 约 1.0–1.5 KiB | 局刷 | **删除** |
| `calendar_resources_init` | 536 B | CAL1 解析 | 保留（从 rodata 读） |
| `u8g2_SetExternalFont` / `u8g2_font_find_glyph` | 284 / 568 B | 字库解码 | 保留（数据源改 rodata） |
| `LUNAR_SolarToLunar` / `GetJieQi` / `GetJieQiStr` / `transformTime` | 336 / 192 / 204 / 184 B | 农历/节气 | 保留 |
| `s_clock_old_window`（RAM） | 512 B | 局刷 OLD 缓存 | **删除（RAM）** |
| `m_components`（RAM） | 2,048 B | UIR2 组件运行期数组（64 条固定） | 改 const 组件表，RAM 归零 |
| `m_live_words`（RAM） | 1,040 B | 标注记录缓冲 | 保留 |
| `m_items` + `m_todo_ellipsis`（RAM） | 384 + 256 B | 待办 | **删除（RAM）** |

> 说明：LTO 会把被删代码内联到保留函数名下，上表只能给出“直接符号”的保守下界；完整量化见团队输入 `docs/design-inputs/05-flash-size-spike.md`（独立构建 + 符号归因）。裁剪收益与新增内置数据/代码的净预算见 §5.8。

### 2.5 现状与 lite 的冲突点清单

| # | 冲突 | 说明 |
| --- | --- | --- |
| C1 | 外置 Flash 是配置/标注/资源的**唯一**真源 | `ble_epd_init` 依赖它；无资源时进入 `NO DATA` 恢复路径 |
| C2 | 时钟模式 + 局刷 | 分钟唤醒、局刷 LUT/OLD-NEW、夜间静默逻辑，全部与“省电/无时钟/仅全刷”冲突 |
| C3 | 1 Hz 定时器驱动一切 | 时间、刷新、待办、低电量轮询（10 s）都挂在 1 Hz 上 |
| C4 | 待办 | 模式/调度/字体/存储/渲染全链路，与 lite 无关且占 Flash/RAM |
| C5 | 动态 UI 布局 | 布局可被网页修改 → 需要 UIR2 更新、资源协议、维护会话、回读/校验/回滚 |
| C6 | 外置资源协议 `0x26` | 安装/维护/擦除/回读/状态/能力协商，一整条链路可整体删除 |
| C7 | 广播策略与省电 | 默认 1 s 常播或无限重播；无按键/窗口策略建模 |
| C8 | 配置 14 B 字段含 `full_refresh_minutes` 等局刷概念 | lite 需要收敛语义（保留字段体以兼容协议） |

---

## 3. 设计总览

### 3.1 目标架构（文字版数据流）

```
             ┌────────────────────────────── 内置 Flash ──────────────────────────────┐
             │ 应用镜像 (≤56KiB)                         应用数据区 (8KiB, 0x27000)     │
             │  ├─ lite/ 代码（精简 service/power/time）   ┌─ NVM 快照 A (4KiB)        │
             │  ├─ EPD/hal + driver/UC8179（全刷）         │   config / annotations /  │
             │  ├─ GUI 渲染 + 字库/CAL1 解析               │   anno_patches / holidays  │
             │  └─ 默认资源 rodata：                       └─ NVM 快照 B (4KiB)        │
             │       fonts(3槽 9.5KiB) + CAL1 + UIR2(日历)                              │
             └──────────────────────────────────────────────────────────────────────────┘
                       ▲ 读取/校验/原子切换                     ▲ 读写（掉电原子）
                       │                                        │
   BLE(Web Bluetooth) ─┴───────────────┐              ┌─────────┴────────────┐
     ├ 图片传输 0x30/0x31/0x32 (原样)  │              │  lite_internal_log   │
     ├ 时间 0x20/0x23、配置 0x90/0x93  ├──► lite service ──► A/B 追加日志      │
     ├ 标注 blob 0x24 + LITE_DATA 0x25 │        │                             │
     └ 模式 0x22 (仅 0/1)、REFRESH 等  │        ▼                             │
                                        │ 日历渲染（整页）→ 全刷 → 面板睡眠        │
                                        │ 图片数据 → 面板 RAM → 全刷 → 面板睡眠    │
                                        └──────────────────────────────────────┘
```

### 3.2 关键决策摘要（ADR）

| 编号 | 决策 | 主要理由 | 备选/风险 |
| --- | --- | --- | --- |
| D1 | 独立 `lite/` 源码 + 独立构建目标（复用驱动/GUI/字库代码），旧固件目标不动 | 两套固件并行维护、可回退；避免在大文件里堆 `#if` | 构建脚本/Keil 维护成本 +1；共享文件改动需回归两套 |
| D2 | 只读默认资源**编译进应用 rodata 共 ≈11,354 B**（3 套字模 9,534 + CAL1 body 1,164 + 固定版式 550 + 描述/元数据 ≤106）；**不做压缩** | 无外置 Flash 时的天然存储；无磨损；读取快；压缩净收益 <1 KB 且需解压 RAM | 占应用区约 20%，需裁剪代码腾空间（§5.7） |
| D3 | 可变数据放 **8 KiB 应用数据区 `[0x27000,0x29000)`**，**A/B 双页追加日志**（页头最后写=提交点；compaction 到另一页） | Bootloader 声明保护、DFU 不擦（已核实）；追加写寿命被 k 条均摊；掉电最多丢最后一次保存 | 需 `sd_flash_*` 同步写（阻塞 ≤90 ms）、记录大小上限、防抖/去重（§5.3） |
| D4 | 图片**不落盘**，直写面板 RAM；面板自保持 | 96,000 B 两平面无法放入内置 Flash；省 Flash/功耗 | 掉电/切模式后需网页重发；网页需保留原图草稿 |
| D5 | 日历版式改为**编译期固定组件表**（`const lite_component_t[10]`，来自 `resources/ui-layout.json` 过滤 `modes&1`），`GUI.c`/`ui_render.h` 绘制路径与 Lunar.c 不变 | 复用现有渲染/金图/网页预览；删 `ui_resources` 解析器；布局不可更新是 lite 目标 | 布局定制需求只能靠固件版本；组件表由生成脚本产出 |
| D6 | **无时钟模式**：无时钟显示、无 1 Hz/分钟调度；日期计时用 **30 s 慢拍**（同时喂狗/累计 tick/检测跨日） | 与 R4/R6 一致；1 Hz 与 60 s WDT 耦合必须一起搬迁；“每天仅 1 唤醒”的 RTC2 方案无法维持 WDT | 离线漂移靠 ppm 补偿 + BLE 校时；T2（仅校时）为可选关闭慢拍 |
| D7 | **仅全刷**：删除局刷全部能力；以触发/去抖（最短 30–60 s）/退避 {1,5,15,30} s/连续失败上限/低电保持调度 | 简化、可靠、无残影；全刷能量在每日 1 次下可接受 | 每次更新约 3–5 s 面板刷新（[待实测]），用户可感知闪屏 |
| D8 | 协议：保留图片/时间/配置/模式/通知；**删 `0x00/0x21/0x26`**（`0x26` 留 4 B 错误桩）；**新增 `0x25 LITE_DATA` + `0xAC`**（GLY1 子集字模 / HOL1 年度假日） | 网页传图代码零改动；精简链路；`0x25` 通用槽位可承载小数据 | 旧网页连 lite 设备功能受限（能力位/错误桩兜底） |
| D9 | 新 `APP_VERSION` **建议 `0x50`**（需 > 现场可能的 `0x21/0x3F/0x40`，避免 DFU 降级保护拒绝；若审计确认最高 0x21 可用 0x30）；`NEW_WEB_MIN_FIRMWARE_VERSION` 保持 `0x21`；版本特征值 1 B→**4 B `[APP_VERSION, PROTO_GEN=2, CAP_LO, CAP_HI]`**，功能判定只查 16 位能力位 | 明确区分两代固件；能力位替代版本号分段；向后兼容旧网页读第 0 字节 | 现场版本审计未完成前版本号待定；旧网页对高版本会放行但能力不足 → 错误桩/文档兜底 |
| D10 | 广播/休眠三档 profile（常连 / 按需 / 窗口），默认可配置；**不自动 SYSTEMOFF** | 省电与可连接性可权衡；无唤醒脚时 SYSTEMOFF 不可恢复且丢时间 | 最终默认值需功耗实测 + 产品确认 |
| D11 | 标注文字：**v1.0 仅内置字模**（缺字占位）；**v1.1 可选 GLY1 子集字模**（`0x25` 上传，NVM ≤1,024 B，约 28 个典型汉字；v1.1 启用前需先回收 1.5–2 KB 代码空间），不采用“预渲染 1 bpp 点阵”方案 | 复用现有 u8g2/字模生成/渲染/测试链路，风险最低；与 `02` 的 8 KiB 容量约束一致 | 生僻字标注在 v1.0 不可用；GLY1 使镜像 +1–1.7 KB，需在预算内（§5.7/§5.8） |
| D12 | 共享代码用 **`GUI_LITE` 条件编译**（默认 0，旧构建零回归）或按需派生 lite 渲染文件；`epd_panel.h`/`UC8179.c` 保持共享，局刷函数因无引用被 `--gc-sections` 丢弃 | 最小 diff + 双构建回归门禁 | 条件编译点需评审控制数量；Keil 工程需同步宏 |


### 3.3 与现有固件的关系

- 仓库同时保留两条产品线：
  - **现有完整固件**（`0x21`）：外置 Flash + 时钟 + 待办 + 资源安装，继续可构建/可发版；
  - **lite 固件**（新版本号，建议 `0x50`）：内置 Flash + 日历 + 传图。
- 共享代码（不改或小改）：`EPD/hal/EPD_driver.c`、`EPD/driver/UC8179.c`（全刷路径）、`GUI/Adafruit_GFX.c`、`GUI/u8g2_font.c`、`GUI/Lunar.c`、`GUI/calendar_grid.h`、`GUI/calendar_annotations.c`、`GUI/calendar_resources.c`、`GUI/fonts.c`、`GUI/font_geometry.c`、`GUI/GUI.c`（`GUI_LITE` 条件编译）、`SDK/`、Bootloader。
- 新增代码：`lite/`（service、power、time、nvm/internal log、render glue、annotations、image transfer 精简版、config）、生成脚本 `tools/embed_lite_resources.py`、构建脚本 `build_lite.bat/.sh` 与 `Makefile.nRF52_lite`、`Keil/EPD-nRF52-lite.uvprojx`、`tests/run_host_tests_lite.sh`。
- 删除：`EPD/hal/fm25q04b.*`、`EPD/storage/resource_store.*`、`persistent_record.*`、`resource_protocol.*`、`resource_transfer.*`、`resource_crc_flash.*`、`resource_layout.h`（lite 构建不参与）、`GUI/todo_items.*`、`EPD/app/epd_clock_refresh.*`、`epd_clock_window.h` 等（§4）。
- 网页：同一 `html/` 目录，按 4 B 版本特征/能力位切换 lite profile（避免维护第二套站点）；传图模块复用。


---

## 4. 功能范围（保留 / 裁剪 / 改造 / 新增）

### 4.1 功能矩阵

| # | 功能/模块 | 现状 | lite | 处理说明（主要文件） |
| --- | --- | --- | --- | --- |
| F1 | 显示模式 | 0 图片 / 1 日历 / 2 时钟+日历 / 3 时钟 / 4 待办+日历 / 5 全屏待办 | **仅 0 / 1** | `SET_MODE` 收到 2–5 时拒绝（回 `0xAA` 不支持），保持 0/1 数值不变以兼容网页与配置迁移；`EPD_service.c` 模式枚举保留数值 |
| F2 | 日历页渲染 | UIR2 布局 + CAL1 + FPK1 + 标注，数据驱动 | **保留**，布局固定只读 | `GUI/GUI.c`（`DrawResourceScene` 等）、`ui_resources`、`calendar_resources`、`fonts/u8g2_font` 基本沿用 |
| F3 | 日期标注 | 64 条记录、标签 ≤9 B，依赖外置字模补字 | **保留**；落盘改内置日志；文字 v1.0 仅内置字模（缺字占位），v1.1 用 GLY1 子集字模 | ANNO 格式不变；新增 `0x25` GLY1 上传（§6.3） |
| F4 | 农历/节气/节日 | CAL1 外置，年份 2025–2027 | **保留**，CAL1 body 编译进 rodata；年份建议 2025–2029（每年 +11 B） | `calendar_resources.c` 数据源改为常量表，解析逻辑不变 |
| F5 | 休班/调休标记 | CAL1 holidays（单年） | **保留**，改为 NVM `IL_REC_CAL_YEAR`（HOL1 ≤512 B），网页每年更新；内置当年默认表兜底 | `0x25` slot3（HOL1）；缺数据时只少画“班/休”标记 |
| F6 | 今天标记/周末/节日配色 | 由 UIR2 + CAL1 决定 | **保留** | 沿用 |
| F7 | 电压/设备名/同步提示 | UIR2 文字组件 + 通知 | **保留**（降低采样频率） | 沿用广告/状态通知；ADC 采样改为连接时 + 刷新前 + 每日一次 |
| F8 | 图片传输 | `0x30 WRITE_BLOCK` + RLE + CRC16 + ACK + `0x31/0x32`，直写面板 RAM | **原样保留** | 网页 `ble_transfer.js`/`rle.js` 零协议改动；固件侧沿用 `epd_service_transfer.c`（去掉 todo/资源耦合） |
| F9 | 图片模式生命周期 | 传图 → 全刷 → 休眠/广播策略 | **保留**，按 lite 功耗 profile | 图片不落盘；面板自保持（§7） |
| F10 | 时间同步 | `0x20/0x23` + 1 Hz 计时 + ppm 补偿 | **保留命令**，计时改为 30 s 慢拍（T1）；T2（仅校时）可配置 | §8；`main.c` 时钟代码重写 |
| F11 | 配置读写 | `0x90/0x93`，14 B，外置 Flash 持久化 | **保留** 14 B 结构与协议，存内置日志 | 后端改为 `IL_REC_EPD_CONFIG`；语义收敛（`full_refresh_minutes` 失效，引脚仅回读） |
| F12 | 时钟模式 | `MODE_CLOCK*`、7 段绘制、每分钟局刷 | **删除** | `epd_clock_refresh.c`、`clock_layout.h`、`clock_text.h`、`DrawClockFace`、`DrawGUI_ClockOnly`、七段几何 |
| F13 | 局刷（OLD/NEW、局部窗口） | UC8179 寄存器 LUT 差分、`s_clock_old_window`、夜间静默 | **全部删除** | `UC8179.c` partial 系列、`epd_panel.h` 虚表 partial 成员、`epd_refresh_policy` 局刷判定 |
| F14 | 待办 | 模式 4/5、记录、调度、字体、渲染、存储 | **全部删除** | `todo_items.*`、`epd_service_*` todo 分支、`GUI` 待办绘制、字体槽 3、todo 包 |
| F15 | 动态 UI 布局 | UIR2 上传/回读/版本/CRC/热加载 | **删除更新能力**，版式改为编译期固定组件表 | 删资源协议与 `ui_resources` 解析；`GUI.c` 绘制路径不变 |
| F16 | 外置 Flash 资源栈 | FM25Q04B + `resource_store` + 分区表 + ERS 安装/回读/删除 | **删除** | `fm25q04b.*`、`resource_store.c`、`persistent_record.c`、`resource_protocol.c`、`resource_transfer.c`、`resource_crc_flash.c`、`resource_layout.h` 不参与 lite 构建 |
| F17 | 内置资源访问 | — | **新增**：内存字体源（`u8g2_font_source_t{data,read=NULL}`）+ CAL1 常量表访问器 + `const lite_component_t[10]` 版式表 | 改动集中在 `GUI_GetExternalFont()`/`calendar_resources`/`ui_render` 数据入口，**不引入新的资源容器**（§5.2） |
| F18 | 运行时间/调度 | 1 Hz 重复 timer 驱动时间/刷新/待办/低电量轮询 | **删除 1 Hz 常驻 timer**；改 **30 s 慢拍**（喂狗/时间累计/跨日/低电轮询/超时），其余事件驱动 | `main.c`、`epd_service_display.c`（§8.2） |
| F19 | 刷新策略 | 周期/分钟/局刷/夜间静默/去抖/重试 | **仅全刷**：触发 + 去抖 + 重试 + 低电保持（§8.3） | `epd_refresh_policy` 重写为 lite 版 |
| F20 | 广播/休眠 | **实际 250 ms** 广播、120 s 超时、唤醒脚、图片模式 SYSTEMOFF | **三档 profile 可配**（常连/按需/窗口），默认 P0；不自动 SYSTEMOFF | `main.c` 广播模块重写（§9.2） |
| F21 | 看门狗 | 60 s | **保留**（30 s 慢拍喂狗 + 主循环喂狗） | 不变 |
| F22 | 低电量保护 | 2.8 V 保持、2.7 V 关机、LED 30 s 闪烁 | **保留阈值/关机**；LED 闪烁改为可配置（默认关）；采样去抖 | `epd_battery_policy.h`；省掉无谓唤醒 |
| F23 | DFU | Buttonless + Secure Bootloader | **保留** | 不变；`APP_VERSION` 换新（§10.1） |
| F24 | 离线/连接清理 | 资源缺失等待、断连清理、代次校验 | **简化**：无资源等待；保留断连/休眠/模式切换清理 | `epd_offline` 删除或极简 |
| F25 | 设备名/状态通知 | 初始通知（config/MTU/电压/时间）+ 1 B 版本 | **保留**；版本特征值扩为 **4 B + 能力位** | §10.1 |
| F26 | 迁移备份 | `EPD-MIG1`（配置+标注） | **保留**（写入内置日志；子集字模可重新生成） | 网页迁移逻辑保留；OTA 不自动迁移（§5.9） |
| F27 | 主机/网页测试 | 100+ 测试集 | **裁剪 + 新增**（§13） | 删除 todo/时钟/资源安装相关；新增 NVM A/B 掉电、GLY1、能力位、lite 刷新策略测试 |
| F28 | 轻量数据通道 | 无（由 `0x26` 资源协议承载） | **新增 `0x25 LITE_DATA` + `0xAC`**：META/BEGIN/DATA(≤237 B)/COMMIT/ABORT，整包 CRC32，槽位双副本原子提交 | 承载 GLY1 子集字模（slot2）与 HOL1 年度假日（slot3）；标注仍走 `0x24`（§10.2） |

### 4.2 保留项的必要性说明

- **DFU 必须保留**：产品需要 OTA 修复/升级；lite 仍需经过现有 Bootloader；应用槽不变。
- **BLE 图片协议必须保持兼容**：这是网页端最大的一块可复用资产（`html/js/ble_transfer.js` 22 KB + `rle.js`），改协议会同时增加两端风险。
- **CAL1/FPK1/ANNO 格式保留**：现有网页预览、逐像素一致性测试（50 组场景）与固件解析/字库代码可直接复用；只把“数据来源”从外置 Flash 换成 rodata（CAL1/字体）与内置日志（标注）。
- **看门狗/低电量**：电池设备必需；去掉会产生安全/体验风险，且代码量小。
- **时间同步**：日历正确性依赖；`SET_TIME`/`SYNC_TIME_SILENT` 保留，只改计时实现。


### 4.3 删除项的影响评估

| 删除项 | 直接收益 | 风险/缓解 |
| --- | --- | --- |
| 待办 | 代码约 2–4 KB、RAM 约 0.6 KB；周期调度功耗 | 用户可见功能减少；产品需确认。网页隐藏待办入口 |
| 时钟/局刷 | 代码约 2.5–3.5 KB、RAM 0.5 KB；分钟级唤醒与局刷能量 | 无时钟显示；保留“日期”与跨日刷新 |
| 外置 Flash/资源栈 | 代码约 2.5–3.5 KB；SPI 总线占用；BOM/漏电 | 资源更新能力消失；默认资源改由固件提供，网页只更新数据 |
| 动态布局 | 代码/协议约 1.5–2.5 KB；资源更新-回滚复杂度 | 布局不可定制；如产品需要，可作为后续“固件定制版”由构建脚本生成 |
| 1 Hz 定时器 | 每秒唤醒功耗 | 时间/跨日逻辑重写为低频方案（§8），需 RC 漂移/上电时间未知处理 |

---

## 5. 内置 Flash 存储设计

### 5.1 存储分区与职责

| 存储 | 位置 | 容量 | 内容 | 可变性 |
| --- | --- | ---: | --- | --- |
| 应用镜像 | `0x19000–0x27000` | 57,344 B | lite 代码 + 只读默认资源（§5.2） | 仅 DFU 整体替换 |
| 应用数据区 Page A | `0x27000–0x28000` | 4,096 B | 追加日志（§5.3），A/B 之一为 active | 可写 |
| 应用数据区 Page B | `0x28000–0x29000` | 4,096 B | 追加日志的另一副本（compaction 目标） | 可写 |
| MBR/S112 SoftDevice | `0x00000–0x19000` | 100 KiB | 启动 + BLE 协议栈 | 不变 |
| Bootloader | `0x29000–0x2E000` | 20 KiB | Secure DFU | 不变 |
| MBR 参数 / settings 备份 / settings | `0x2E000–0x30000` | 8 KiB | 升级参数、应用校验、版本 | 不变 |

- 外置 Flash（512 KiB）及其分区表/资源分区**不再存在**（§5.4）；原先放在外置 Flash 的数据按“只读 → rodata、可变 → 8 KiB 日志”重新落位。
- 应用链接脚本 `SDK/17.1.0_ddde560/gcc_nrf52.ld:11` 已把应用截止到 `0x27000`，lite 不改链接布局；`0x27000–0x29000` 是 Bootloader 声明的应用数据区（§5.5），应用可写、DFU 不写。

### 5.2 只读默认资源（编译进应用 rodata）

#### 5.2.1 内容与字节预算（权威输入：`02-internal-flash-storage.md` §3.2）

| 内容 | 字节 | 生成来源 | 说明 |
| --- | ---: | --- | --- |
| 3 套基础字模（原样 u8g2 BIN） | **9,534** | `html/resources/fonts/u8g2_font_wqy9_t_lunar.bin` 4,315 + `..._wqy12_t_lunar.bin` 4,830 + `u8g2_font_helvB18_tn.bin` 389 | 不需要 FPK1 目录（外置包 FPK1 额外 56 B 目录可省） |
| 字体描述符/度量 | ≤ 90 | 生成器 | `u8g2_font_source_t` ×3（20 B/个）+ 度量 + 槽表 |
| 日历 CAL1 body（16 个 section 原始数据） | **1,164** | 默认 `calendar.ers`（1,480 B − 32 B ERS − 16 B CAL1 头 − 16×16 B section 表）或 `tools/dist/*.bin` | 与设备现读 CAL1 body 逐字节一致；默认 **2025–2027 = 1,164 B**（若扩到 2025–2029 为 1,458 B，+294 B，需从余量中扣） |
| 日历元数据 | 16 | 生成器 | year_min/max、holiday_year、版本；section 偏移可编译期常量 |
| 固定日历版式（modes&1 的 10 个组件） | 430–550 | `resources/ui-layout.json` 过滤 `modes & 1` | 含组件参数/文本；按 **550** 预算 |
| **合计（预算）** | **11,354 B（取 11,400 含对齐余量）** |  | 占应用区约 19.8% |

> 不含：七段时钟字形、待办字模/几何、UIR2 其余 36 组件、外置 ERS 容器头、`NO DATA` 兜底字形（保留但很小）。
> “固定版式”是 `const lite_component_t[10]`（与现有 `ui_component_t` 同构），不是 UIR2 二进制；`GUI.c`/`ui_render.h` 绘制路径不变（§6.1）。

#### 5.2.2 生成方式（`tools/embed_lite_resources.py`，新增）

1. 输入：`html/resources/fonts/*.bin`、`tools/dist/*.bin`（16 个 CAL1 section 源文件）、`resources/ui-layout.json`、`resources/calendar-data.json`（年份范围可配）。
2. 输出：`EPD/generated/lite_resources.c/.h`（生成文件入库，构建不依赖 Python），形如：

```c
/* 由 tools/embed_lite_resources.py 生成，勿手改 */
const uint8_t g_lite_font_wqy9[4315]  __attribute__((aligned(4))) = { ... };
const uint8_t g_lite_font_wqy12[4830] __attribute__((aligned(4))) = { ... };
const uint8_t g_lite_font_helvb18[389] __attribute__((aligned(4))) = { ... };
const u8g2_font_source_t g_lite_font_sources[LITE_FONT_SLOT_COUNT] = {
    { g_lite_font_wqy9,  sizeof(g_lite_font_wqy9),  NULL, NULL, 1U },  /* read==NULL = 内存字体 */
    { g_lite_font_wqy12, sizeof(g_lite_font_wqy12), NULL, NULL, 1U },
    { g_lite_font_helvb18, sizeof(g_lite_font_helvb18), NULL, NULL, 1U },
};
/* CAL1：16 个 section 常量 + 编译期偏移表；固定日历版式：const lite_component_t[10] */
```

3. `--check`：重新生成并与入库文件逐字节比较（参考 `tools/resource_pack.py:250-267` 的 `generate(..., check=True)`），接入 CI/主机测试（断言 `g_lite_*` 总量在 11,400 ± 128 B）。
4. 对齐/放置：全部 `aligned(4)`，放普通 `.rodata`（链接脚本已有 `.rodata*`），无需改链接脚本；被代码引用即不会被 `--gc-sections` 回收。
5. 字体接入：`u8g2_font_source_t{data, read=NULL}` 已是“内部 Flash 字体”语义（`GUI/u8g2_font.h:95-101`、`GUI/u8g2_font.c:126-145`）；lite 把 `GUI_GetExternalFont()` 改为返回 `&g_lite_font_sources[slot]`，删除 `font_store` 外部加载/读错误缓存路径（可再省几百 B，[假设]）。

#### 5.2.3 不做通用压缩（实测决策）

| 载荷 | 原始 | zlib -9 | PackBits RLE（项目同款） | 结论 |
| --- | ---: | ---: | ---: | --- |
| wqy9 / wqy12 / helvb18 | 4,315 / 4,830 / 389 | 3,672 / 3,860 / 377（合计 82.3%） | 100.8% / 100.7% / 100.5%（反而变大） | 不压 |
| CAL1 载荷 | 1,436 | 902（62.8%） | — | 仅省 ~500 B，不值得引入格式 |
| UIR2 载荷（lite 不存） | 2,541 | 1,181（46.5%） | — | 不适用 |

- nRF52811 只有 24 KiB RAM，无法提供 zlib/inflate 的 32 KiB 历史窗口；自定义静态 Huffman/LZ 需 0.5–1 KB 代码 + 解压 RAM，净省 <1 KB，还增加启动失败面。
- 若预算告急，优先顺序见 §5.8，而不是压缩。

### 5.3 可变数据：8 KiB 应用数据区（A/B 追加日志）

> 权威输入：`02-internal-flash-storage.md` §3.3；本节给出可直接实现的格式与流程。设计目标：掉电原子、寿命足够、代码小、写入时间可预测。

#### 5.3.1 介质约束（决定格式）

| 约束 | 内容 | 出处/说明 |
| --- | --- | --- |
| 页大小/擦除 | 4 KiB/页，`sd_flash_page_erase(page_number = addr/4096)` | `SDK/.../s112/headers/nrf_soc.h:901-930` |
| 写粒度 | `sd_flash_write(dst, src, size_words)`：dst/src 必须 4 B 对齐，长度按 32 位字计，最多一页 | `nrf_soc.h:863-898` |
| SoftDevice 使能 | 写/擦期间 CPU 与射频阻塞，完成事件 `NRF_EVT_FLASH_OPERATION_SUCCESS/ERROR`；完成前源缓冲不得修改 | `nrf_soc.h:867-885` |
| 区域合法性 | S112 只允许写应用 Flash 区；标准 FDS 正是用该 8 KiB 区（UICR bootloader 地址向下取 8 KiB → `0x27000`） | `SDK/.../fds/fds.c:1659-1699`、`nrf_dfu_types.h:132-144` |
| 耐久 | nRF52 Flash **10,000 次擦/写循环**；同一 block 两次擦除间写入次数上限 nWRITE=181（DevZone 官方答复；nRF52811 PS 数值待实机核对 [假设]） | DevZone 15408/11357 |
| 时间 | 页擦除约 2–90 ms、字写约 68–338 µs（nRF52 系列，nRF52811 待实测 [假设]） | 同上 |

> 写入策略：每次保存**只发 1 次** `sd_flash_write`（记录头+载荷连续，≤约 1.1–3.7 KB，远小于一页 1,024 字），每个地址两次擦除之间只写一次（满足 nWRITE=181）。所有写操作串行在**主循环**（非 BLE ISR），写前喂狗；写期间不与图片传输/刷新并发。

#### 5.3.2 页布局与记录格式

```
0x27000 ┌──────────────────────────────────────────────┐ Page A
        │ page header 16 B (offset 0x000)              │ 页头最后写=页提交点
        │ record #0 (20 B hdr + 4B-aligned payload)     │
        │ record #1 ...                                 │ append-only
        │ 0xFF ... 未用                                  │
0x28000 ├──────────────────────────────────────────────┤ Page B
        │ page header 16 B                             │
        │ record #0 ...                                │
0x29000 └──────────────────────────────────────────────┘
```

```c
#define IL_BASE           0x00027000UL
#define IL_PAGE_SIZE      4096U
#define IL_PAGE_A         0U
#define IL_PAGE_B         1U
#define IL_PAGE_ADDR(p)   (IL_BASE + (uint32_t)(p) * IL_PAGE_SIZE)
#define IL_PAGE_MAGIC     0x3153564EUL  /* "NVS1" */
#define IL_RECORD_MAGIC   0x3143534EUL  /* "NSC1" */
#define IL_FORMAT_VERSION 1U

typedef struct {                 /* 16 B，写页头=页提交 */
    uint32_t magic;              /* IL_PAGE_MAGIC */
    uint32_t seq;                /* 单调页序号，越大越新 */
    uint16_t used;               /* 页内已用字节（含 16 B 页头）；未提交=0xFFFF */
    uint16_t state;              /* 0=未提交/擦除中；1=已提交 */
    uint32_t crc;                /* CRC32(前 12 B) ^ 0xFFFFFFFF */
} il_page_header_t;

typedef struct {                 /* 20 B，word aligned；比初版多 commit 字段 */
    uint32_t magic;              /* IL_RECORD_MAGIC */
    uint8_t  type;               /* IL_REC_* */
    uint8_t  flags;              /* bit0 = tombstone */
    uint16_t length;             /* payload 字节数（可为 0=tombstone） */
    uint32_t revision;           /* 每类单调递增，0 保留；保存时 old+1，溢出回 1 */
    uint32_t data_crc;           /* CRC32(payload) ^ 0xFFFFFFFF；length==0 时为 0 */
    uint32_t commit;             /* 0xFFFFFFFF=未提交（pending）；0x00000000=已提交 */
} il_record_header_t;            /* 注意：记录头 20 B，不是 16 B */

enum {
    IL_REC_EPD_CONFIG   = 1,  /* payload = 14 B epd_config_t */
    IL_REC_ANNOTATIONS  = 2,  /* payload = 16..1,040 B ANNO blob（格式不变） */
    IL_REC_FONT_SUBSET  = 3,  /* 可选：GLY1 子集字模包，≤1,024 B（v1.1） */
    IL_REC_CAL_YEAR     = 4,  /* 可选：HOL1 年度节假日/调休覆盖，≤512 B */
    IL_REC_TIME_ANCHOR  = 5,  /* payload = 4 B：上次有效墙钟时间（未校时显示/去抖） */
};
#define IL_ALIGN4(x)          (((x) + 3U) & ~3U)
#define IL_RECORD_TOTAL(len)  (20U + IL_ALIGN4(len))
#define IL_PAGE_PAYLOAD_MAX   (IL_PAGE_SIZE - 16U)  /* 4,080 B */
```

**两条记录写入路径**：

1. **小记录一次写（CONFIG/ANNO/HOL1/TIME）**：`header(20 B, commit=0) + payload + 0xFF 填充` 组装到 4 B 对齐 RAM 缓冲，一次 `sd_flash_write`；写完即已提交（最后一条有效记录胜出）。
2. **GLY1 流式写（`0x25` slot2）**：BEGIN 写 `commit=0xFFFFFFFF` 的 pending 记录头；DATA 帧顺序追加 payload（每帧 ≤1 次写、回 `durable`）；COMMIT 从 Flash 回读 payload 重算 CRC32，校验 `length==total` 后写 `commit=0`（4 B 对齐字）——**写 commit 是唯一原子提交点**。ABORT/超时/断连不写 commit；pending 记录在上电扫描时被忽略（旧记录仍可用），占用的页空间由下一次 compaction 回收（compaction 只重放 `commit==0` 的记录）。
3. **为什么小记录也带 commit**：统一格式/扫描逻辑；单次写场景下 commit 与数据同一次落盘，不增加写次数。

#### 5.3.3 容量核算与 GLY1 上限（含“旧+新双副本”硬约束）

| 记录 | payload 上限 | 记录总大小（20 B 头 + 4 B 对齐） |
| --- | ---: | ---: |
| CONFIG | 14 | 36 |
| ANNOTATIONS（64 条 ANNO v1） | 1,040 | 1,060 |
| FONT_SUBSET（GLY1，v1.1，协议上限 1,024） | 1,024 | 1,044 |
| CAL_YEAR（HOL1） | 512 | 532 |
| TIME_ANCHOR | 4 | 24 |
| **合计（同页共存）** | 2,594 | **2,696 B < 4,080 B ✓** |

**关键约束**：compaction 期间必须同时容纳“旧页（含旧 GLY 记录）+ 新页（含新 GLY）”，即 GLY 需要**双副本空间**。在 ANNO 64 条（1,040 B）+ HOL1 512 B 下，GLY payload 硬上限约 **1,186 B**；因此 `0x25` 的 GLY1 协议上限应为 **1,024 B**（≈28 个典型 WQY12 汉字）而不是初版草案的 2,048/4,080 B。

| 方案 | ANNO | HOL1 | GLY 硬上限 | 推荐协议上限 | 典型汉字数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| **A（v1.1 默认推荐）** | 64 条 1,040 B | 512 B | 1,186 B | **1,024 B** | ≈28 字 |
| B（标注减半换容量） | 32 条 528 B | 512 B | 1,442 B | 1,280 B | ≈36 字 |
| C（年度表仅 rodata，放弃网页更新） | 64 条 | 0 | 1,452 B | 1,280 B | ≈36 字 |
| D（B+C） | 32 条 | 0 | 1,708 B | 1,536 B | ≈43 字 |
| E（坚持 4,080 B） | — | — | 需 ≥9,852 B 数据区 → **不可行** | — | — |

- v1.0 不启用 GLY1（见 D11），8 KiB 区只需 ANNO+HOL1+CONFIG+TIME；v1.1 启用时按方案 A（GLY ≤1,024 B）；若要求更大 GLY，需同时把 ANNO 上限降到 32 条（方案 B/D）。
- 网页必须在生成/上传前按 **1,024 B** 做容量预检并明确提示“生僻字过多，请减少标注条数/生僻字”。

#### 5.3.4 保存 / compaction / 掉电原子性

**追加保存**（主上下文）：
1. 组装 `record = header(20 B) + ALIGN4(payload)`（同一连续 4 B 对齐 RAM 缓冲，一次 `sd_flash_write`；GLY 流式写例外见 §5.3.2）；
2. 若 active 页 `m_page_used + record ≤ 4096`：写记录 → 等 `NRF_EVT_FLASH_OPERATION_SUCCESS` → 更新 RAM `m_page_used`；**不重写页头**（页头只在 compaction 提交时写）；
3. 空间不足 → compaction。

**Compaction（A/B 轮换）**：
1. 目标页 S = 非 active 页；`sd_flash_page_erase(S)`（已擦除可跳过）；
2. 从 active 页收集**每类最新有效且已提交（`commit==0`）的非 tombstone 记录**（配置→标注→字体→年度表→时间锚点；pending 记录丢弃）；
3. 逐条写入 S（偏移 16 起）；
4. 写 S 页头 `magic/seq=active.seq+1/used/state=1/crc` —— **这一步是页提交点**；
5. 回读 S 页头与记录头校验（失败→放弃 S，active 不变，返回 `RS_IO`）；
6. `sd_flash_page_erase(active)`，令 active=S（**两个物理页各擦 1 次**，寿命模型见 §5.3.5）。

**掉电注入结果**：

| 掉电时刻 | 恢复结果 |
| --- | --- |
| 小记录追加写到一半 | 该记录 magic/CRC/commit 非法 → 扫描停止；**只丢本次保存** |
| GLY BEGIN/DATA 中（commit=0xFFFFFFFF） | pending 记录被忽略；旧记录可用；只丢本次上传 |
| GLY COMMIT 写一半 | commit 字段非法 → 忽略新副本；旧记录可用 |
| compaction 第 1–3 步（新页未提交） | S 页头未写/非法 → S 忽略；active 完好 |
| compaction 第 4 步页头写一半 | 页头 CRC/state 非法 → S 忽略；active 完好 |
| 第 5 步校验失败 | 放弃 S；返回错误让上层重试 |
| 第 6 步擦 active 中途 | S 已提交并校验 → 取 S；active 部分擦除 → 忽略 |
| 两页都非法 | 视为首次使用：默认配置（RAM）+ 空标注；首次保存时重建页；**不自动擦除**（保留现场证据） |

**加载算法**：两页读页头 → magic/state/CRC 有效者中取 `seq` 最大为 active；无有效页 → `RS_NOT_FOUND`（用默认值，不立即写）；从偏移 16 顺序扫描记录头，magic 非法/长度越界/`commit!=0`/data_crc 失败 → 停止；同类型后写覆盖先写；tombstone 标记删除。

**防抖/去重**：沿用现有“committed CRC 相同则跳过保存”逻辑（`EPD/app/calendar_annotations_store.c:146-154`）；连续编辑合并为 2 s 防抖；网页端限制保存频率（v1.1 启用 GLY 后尤其重要，见寿命）。

#### 5.3.5 擦写寿命估算（10,000 次/页，修正版）

**修正**：每次 compaction 会擦除**两个物理页各 1 次**（新页写完后擦旧页），不是“每 2 次 compaction 擦 1 页”。设 compaction 后页内空闲空间可容纳 q 次同类追加，则两次 compaction 间可追加 q 次、擦除 2 页次 → **每次保存的擦除量 = 2/(q+1) 页次**（每页约 1/(q+1)）。

| 配置（64 条标注全满、每次保存都是最大记录） | q | 每次保存擦/页 | 1 次/天 | 10 次/天 | 100 次/天 |
| --- | ---: | ---: | ---: | ---: | ---: |
| **v1.0（无 GLY；ANNO 64 + HOL1）** | 2 | 0.333 | **≈82 年** | **≈8.2 年** | ≈0.82 年 |
| v1.1 GLY 1,024 B（ANNO 64） | 1 | 0.5 | ≈55 年 | ≈5.5 年 | ≈0.55 年 |
| v1.1 GLY 1,024 B + ANNO 32 条 | 3 | 0.25 | ≈110 年 | ≈11 年 | ≈1.1 年 |
| 仅配置/小记录（32–36 B/条，q≈100） | 100 | 0.01 | >1,000 年 | >100 年 | >10 年 |

- 典型使用（1 次/天、非全满标注）寿命 >50–100 年；**“64 条全满 + 每天 10 次编辑”**是保守上界 v1.0 ≈8.2 年。
- v1.1 启用 GLY 会放大 ANNO 擦除（q 2→1），建议同时把 **ANNO 上限从 64 降到 32 条**（11 年 @10 次/天）或网页侧做保存节流/去重。
- 禁止在 8 KiB 区存放接近 4 KiB 的单条记录（GLY 强制 ≤1,024 B 即此约束）；日历/刷新只读 RAM 数据，不产生擦写；空闲不写不擦。

#### 5.3.6 并发与实时性

- 所有写/擦在主循环执行；写期间 `sd_flash_*` 阻塞 CPU 与射频 ≤90 ms（页擦），可能错过 1 个 BLE 连接事件 → 只在空闲窗口（命令处理完成、无刷新/传图）执行，写前 `app_feed_wdt()`。
- 与图片传输互斥：`0x25` 事务/保存期间拒绝 `WRITE_BLOCK/CLEAR/REFRESH`；`SET_MODE`/校时可排队。
- 断连/掉电：`0x25` 会话自动 ABORT；日志写入的单条记录要么完整要么丢弃（§5.3.4）。

### 5.4 外置 Flash 的软件禁用与板级处理

- **软件**：lite 构建不编译 `fm25q04b.c`、`resource_store.c`、`persistent_record.c`、`resource_protocol.c`、`resource_transfer.c`、`resource_crc_flash.c`；不初始化外置 Flash 的 SPI 外设/GPIO；面板 SPI 不受影响（外置 Flash 使用独立 SPI1，见 `EPD/hal/fm25q04b.c:12-16` 与 `EPD/hal/EPD_driver.c:29-30`）。
- **配置**：`epd_config_t` 14 B 结构保持不变（网页/迁移/DFU 兼容）；引脚字段在 lite 中“只读默认/仅回读”，实际生效值来自编译期板级配置；`display_mode` 仅允许 0/1；`full_refresh_minutes` 语义取消（保留字节，写 0）。
- **板级**：推荐新 BOM **不贴** FM25Q04B（省成本/省漏电）。若板上仍贴片：CS 需上拉或由软件保持高电平、SPI 其余引脚保持默认输入/低电平，避免芯片悬空漏电/误动作；`en_pin`/面板电源保持现有语义。
- **验证**：删除后确认 UC8179 初始化/刷新/温度读取时序无变化（只是减少调用方，不改面板 SPI 初始化代码）；用功率计对比拆除前后待机电流。

### 5.5 与 Bootloader / DFU / settings 的互操作（已核实）

| 核实点 | 结论 | 证据 |
| --- | --- | --- |
| 应用数据区容量 | `NRF_DFU_APP_DATA_AREA_SIZE=8192` | `SDK/17.1.0_ddde560/dfu/sdk_config.h:1287` |
| DFU 区结束地址 | `DFU_REGION_END = bootloader_start − 8192 = 0x29000 − 0x2000 = 0x27000` | `nrf_dfu_types.h:134-152` |
| 预编译 8k Bootloader 实际布局 | BLD1：app_start=0x19000、bootloader_start=0x29000、**app_data_bytes=8192**、settings=0x2F000、security_flags=3 | `tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex` 解析、`_build/...-release.json:19-28` |
| 当前镜像的 DFU 路径 | bank0 镜像 55,932 B → bank1 起点 `align(0x26A7C)=0x27000`，缓存空间 0 → **单 Bank 原地更新**（写回 0x19000 起，≤57,344 B） | `nrf_dfu_utils.c:87-104,140-198` + `release.json` |
| OTA 是否擦 8 KiB 区 | **不擦**：所有写/擦目标 ≤ `0x27000` | 同上 + `tools/dfu_release.py:24-31,413-447` |
| Bootloader 可升级性 | 应用 OTA **不能**更新 Bootloader（`release.json` `application_only_ota_updates_bootloader: false`） | `release.json:56` |
| 结论 | **无需改 Bootloader、无需改链接脚本/分区/UICR**；lite 只是使用一段本就保留、当前闲置的区域 | — |

**风险**：现场设备的实际 Bootloader 版本/布局未必与仓库预编译 8k 镜像一致（历史版本 `NRF_DFU_APP_DATA_AREA_SIZE` 可能是 12 KiB/默认 3 页，此时 `0x27000` 可能被当成 DFU 缓存区）。发布前必须：读回 UICR/设备信息确认 Bootloader 版本与配对 SHA；产线统一 SWD 烧写 8k 组合固件；不满足的设备先升级 Bootloader。

### 5.6 图片是否需要内置存储（结论：不存）

| 项 | 数值 | 说明 |
| --- | ---: | --- |
| 单平面 1 bpp | 48,000 B | 800×480/8 |
| BWR 双平面 | **96,000 B** | 是 8 KiB 数据区的 11.7 倍 |
| 日历/文字页双平面 RLE（236 B 块） | 11,596–14,099 B | 实测 `_build/host_tests/ui_render/*`：仍 >8,192 B |
| 竖条纹/棋盘/噪声最坏 RLE | 49,221 B | 完全放不下 |
| zlib 参考（文字页） | 4,130–4,663 B | 理论可进 8 KiB，但需 32 KiB 窗口/数 KB 解压代码，nRF52811 24 KiB RAM 不可行 |
| 4× 降采样（200×120）双平面 | 6,000 B | 勉强可放但占 3/4 用户区、损失精度，不推荐 |

**结论：图片直写面板 RAM，不落盘**；面板自身掉电保持画面；设备掉电/切模式/DFU 后由网页重发。网页保留最近图片草稿（现有 `localStorage.canvasState`）并在 UI 明示“图片不在设备内保存、不可回读”。例外：允许 app rodata 放 ≤数 KB 的固定开机图（可选，v1.1）。

### 5.7 镜像与 RAM 预算

> 权威输入：`05-flash-size-spike.md`（真实构建 + 符号级 nm 合计 + `addr2line` 逐指令归因 26,913 采样 + 一次内置字模真实实验）。`02-internal-flash-storage.md` §4.2 的 line-table 估算作为交叉校验（其净裁剪 14.9–16.6 KB 对应 05 的保守~预期区间）。

#### 5.7.1 基线（实测复现）

| 项 | 数值 |
| --- | --- |
| BIN（text+data） | **55,932 B / 57,344 B（free 1,412，2.5%）** |
| text / data / bss | 55,712 / 220 / 9,232 |
| 静态 RAM + 2 KiB 栈 | 9,452 + 2,048 = 11,500 / 15,656（余 4,156） |
| 历史对照 | worktree 重建 `ff643f1`（= `1e94124^`）得 55,916 B，与 `docs/epd-architecture-20261104.md` §5 一致；当前 +16 B 来自 1e94124 服务层修复 |
| 归因口径 | nm 符号合计 55,602 B（+330 匿名串/对齐 = BIN）；符号级把 5,869 B 内联代码记在 `main` 名下 → 用指令级归因修正（main.c 6,991→1,122、GUI 20,040→21,076、service 8,492→9,564、storage 4,291→4,768） |

#### 5.7.2 可裁剪/新增（05 指令级口径）

| 项 | 预期 | min–max |
| --- | ---: | ---: |
| 外置 Flash 驱动（含共享 SPI 驱动不随删部分） | 1,390 | — |
| 外部字体路径（font_store 等） | 902 | — |
| 资源存储层（resource_store/persistent_record/crc） | 4,928 | — |
| 资源协议 + 维护/擦除 | 2,450 | — |
| 待办 | 3,424 | — |
| 时钟 + 局刷（含 7 段 560） | 4,024 | — |
| 动态 UI 解释器 | 3,096 | — |
| 模式/ACK/NO-DATA/残差 | 884 | — |
| **可裁剪合计**（任务口径=固定渲染） | **21,098** | 17,250–22,964 |
| 新增：内置字模 | 9,534（实测精确） | — |
| 新增：CAL1 payload | 1,436（.ers 1,480） | — |
| 新增：UIR2 日历专用子集/固定组件表 | ~1,200–1,700 | 02 口径 430–550（按 10 组件估算） |
| 新增：lite 代码（内置日志/sd_flash/时间/GLY1 等） | 约 +1.2–1.5 KB（±） | — |

**关键真实实验**：`GUI_INCLUDE_INTERNAL_FONTS=1 GUI_USE_EXTERNAL_FONTS=0` 在默认链接脚本直接溢出 5,648 B；扩大测量区后 BIN 63,204（+7,272；符号对账 +9,534/−2,543/+173/+102，bss −216）→ **内置字模单独上线必超槽，必须与 lite 裁剪同版**。

#### 5.7.3 预算情景（vs 57,344）

| 情景 | 预期 BIN / free | 保守 BIN / free | 说明 |
| --- | --- | --- | --- |
| **S1** 保留只读 UIR2 解释器 + 标注（限界方案） | **50,313 / 7,031（12.3%）** | 55,274 / 2,070（3.6%） | 最接近现渲染代码；保守情景低于 4 KiB 最低线 |
| **S2** 固定渲染器（重写/裁剪解释器）+ 标注 | **47,571 / 9,773（17.0%）** | 52,978 / 4,366（7.6%） | 工作量/像素回归风险高；推荐的目标上限 |
| **S3** 固定渲染器 + 不保留标注 | 44,843 / 12,501（21.8%） | 50,478 / 6,866（12.0%） | 功能退让，仅作后备 |

**验收门槛**：
1. `BIN = text + data ≤ 51,609 B` 为**通过线**（10% 余量）；`≤52,350 B` 为**可接受线**（8.7%）；任何情况下 **free ≥4,096 B**；
2. `tools/check_flash_budget.py` 口径（limit 57,344、reserve 4,096）；
3. map 中 `g_lite_*` 符号总量在 **11,354 ± 128 B**（02 口径；05 的 UIR2 子集上限 1,700 B 需在生成后核实）；
4. 静态 RAM + 2 KiB 栈 ≤ 15,656 B（05/03 估算 static 约 5.2–5.9 KB，余 ≥7.7 KB；栈高水位需实机验证）；
5. 误差：LTO 二次优化使净回收再少 3%–8%（−600~−1,700 B）；新增代码 ±1.2–1.5 KB；Keil AC6 比 GCC 小约 1.7 KB 但需独立构建验证。

> **决策建议**：P2 先做“固定组件表 + 复用现有绘制函数”的实构建（介于 S1/S2 之间），目标落 S2 预期区间；若保守情景 <4 KiB，再按 §5.8 处理（更接近 S2 的收益，而不是直接重写渲染器）。

**双口径交叉校验（02 vs 05）**：`02` 的 line-table 估算给出 v1.0 目标 BIN **51,563 B（余 5,781，10.1%）**、保守 **52,350 B（余 4,994，8.7%）**，其通过线同为 ≤51,609 B，需净裁剪 ≥15,677 B；与 `05` 的 47.6–50.3 KB“预期”区间存在约 2–4 KB 差异（归因方法、渲染器裁剪范围、新增代码估算不同）。两个口径的共同结论：**56 KiB 可行，但余量处于 4–10 KB 量级，必须在 P2 用真实“删文件构建”的 lite 原型定案**（size-spike 建议每次实验约 25 s，可把估算换成实测）。
**v1.1 预算**：GLY1（≤1,024 B）+ `0x25` 全状态机 + 覆盖表查字约 **+1.5–2 KB** 代码；`02` 估算启用后余量降到 **6.6–8.3%**，因此 v1.1 上线前需先回收 1.5–2 KB（优先按 §5.8-1/2 或减少时钟/待办残差），否则只能维持 v1.0 的“仅内置字模”标注能力。

#### 5.7.4 RAM 预算

| 项 | 现状（B） | lite 变化（B） | 说明 |
| --- | ---: | ---: | --- |
| `s_gfx_buffer`（GFX 页缓冲） | 1,400 | 0 | 保留（MCU 从不持有 96 KB 整帧，69 页逐页写） |
| `m_gui_gfx` | 672 | 0 | 保留 |
| `m_components`（UIR2 组件数组） | 2,048 | **−2,048**（改 const 组件表） | 固定版式完全放 rodata |
| `m_live_words`（标注 blob） | 1,040 | 0 | 保留（≤64 条） |
| `s_clock_old_window` | 512 | **−512** | 局刷 OLD 缓存删除 |
| 待办 `m_items` + `m_todo_ellipsis` | 640 | **−640** | 删除 |
| 外置资源/传输双 244 B 缓冲 + font cache | ≈1,000 | **≈−1,000** | 删除 |
| 内置日志/字体源/GLY1 覆盖表等 | 0 | **+200…+400** | |
| 静态 RAM 合计 | 9,452 | **约 5.2–5.9 KB（05 实测口径）** | + 2 KiB 栈后余 ≥7.7 KB |


### 5.8 后备方案（镜像超预算时，按优先级）

1. **把“固定组件表 + 复用现有绘制函数”做到接近 S2 的收益**（删 UIR2 解释器/自定义样式绘制分支；预计从 S1 的 50.3 KB 降到 ≈48–49 KB），避免直接重写渲染器。
2. **日历 body（1,164–1,458 B）下沉到 8 KiB 数据区出厂预置**（容量换尺寸；需产测/发布工具配合，且日志页要预留空间）。
3. **重写日历渲染为固定版式专用绘制**（预计再省 3–6 KB，但工作量/像素回归风险高）。
4. **字体子集化/裁剪**：WQY9 的 ASCII 与 WQY12 有重叠需求时裁一套；或重新生成更小的日历专用字模（收益 <1 KB，不推荐作为主要手段）。
5. **推迟 GLY1 子集字模（v1.1 再上）**：省 +1.5–2 KB 代码与 1,024 B 可变容量约束；v1.1 启用前需先回收 1.5–2 KB。
6. **回收 8 KiB 应用数据区扩到 60/64 KiB 应用**：**不推荐**。05 已核算：60 KiB（回收 4 KiB）需要新 Bootloader（20,380/20,480 仅余 100 B）、SWD 首升级、旧 Bootloader 不能 OTA >56 KiB；64 KiB 代价更大，且可变数据无处安放。


### 5.9 旧数据迁移（OTA 边界）

- OTA 升级不会执行旧固件代码，外置 Flash 中的旧配置/标注**不会自动迁移**；8 KiB 区历史内容（可能是旧 FDS 残留）与 lite 日志格式不兼容。
- 迁移方案：网页在 DFU 前读回旧配置/标注备份（`GET_CONFIG 0x93` + 标注 `0x24` 回读），DFU 后由网页重新下发；发布说明明示。若要求“无感迁移”，需旧固件先发一个“导出到 8 KiB”的过渡版本（成本高，不建议）。
- 8 KiB 区首次读取严格按 magic/CRC 校验；非 0xFF 但格式不符 → 视为无有效数据（不自动擦除）。
- lite → 旧固件 OTA 回退受 DFU 降级防护限制（lite 版本更高），只能 SWD full HEX（会擦用户数据）；发布说明写明。

## 6. 日历子系统设计

### 6.1 版式：固定组件表 + 复用现有渲染路径

**决策 D5**：lite 不新写一套 C 渲染器，而是把现有 `GUI.c`（`DrawResourceScene`）绘制路径、`ui_render.h`、金图/逐像素测试整体复用，只把版式从“运行时 UIR2 资源”改成“编译期固定组件表”：

- 日历模式（modes bit0）默认 **10 个组件**：年月标题、星期栏、月历网格、干支/生肖、农历月日/周数、电压、SSID、分隔线、同步提示等（`resources/ui-layout.json` 过滤 `modes & 1`，实际 10 个/约 240 行文字与网格）。
- 生成脚本把过滤结果写成 `const lite_component_t[10]`（与现有 `ui_component_t` 同构；含参数/文本常量），编译进 rodata（约 430–550 B）。
- 运行时删除 `ui_resources.c` 的 UIR2 解析/版本/CRC/更新路径；`GUI.c` 的绘制函数签名与分页机制不变，组件访问入口改为读固定表。
- 网页端资源编辑器保留“预览”用途（网页读取同一份 `resources/ui-layout.json` 渲染预览），但发送布局的入口在 lite profile 中隐藏/禁用（无 `0x26`）。

**收益**：避免重写渲染器与重做金图测试（`DrawResourceScene` 约 6 KB 的绘制逻辑基本保留，仅去掉时钟/待办分支与解释器入口）；代价是布局不可用户定制（非 lite 目标）。

### 6.2 数据来源与不可变/可变划分

| 显示元素 | 数据来源 | 存储位置 | 更新方式 |
| --- | --- | --- | --- |
| 年月、星期、公历日、今天标记、周末/节日配色 | 时间 + 固定组件表 + 内置常量 | 应用 rodata（版式）+ RAM（时间） | 每日跨日/校时后全刷 |
| 农历月/日、干支、生肖、节气、节日名称 | CAL1（农历年表、春节表、节气位图、节日表、名称表） | 应用 rodata（不可变，默认 2025–2029） | 随固件版本；不运行时更新 |
| 休班/调休标记（班/休） | `IL_REC_CAL_YEAR`（HOL1：year:u16 + count:u8 + entries[count]×2 B） | 内置日志（可变，≤512 B） | `0x25` slot3 网页按年更新；内置当年默认表兜底 |
| 日期标注文字/角标/红点/颜色 | 标注记录 blob（ANNO v1：16 B 头 + 64×16 B） | 内置日志 `IL_REC_ANNOTATIONS`（≤1,040 B） | `0x24` + “保存到设备” |
| 标注生僻字 | GLY1 子集字模包（u8g2 记录，≤1,024 B） | 内置日志 `IL_REC_FONT_SUBSET` | `0x25` slot2（v1.1；先字模后标注） |
| 电压、设备名/SSID、同步提示 | 运行时数据 | RAM | 连接/刷新时更新 |

**CAL1 年份范围策略**：农历年表每年约 4 B、春节表 4 B、节气位图 3 B，年份扩展成本约 11 B/年；**默认内置 2025–2027（body 1,164 B，对应 11,354 B 预算）**；若产品要求 2025–2029（5 年）则 body 1,458 B（+294 B），从预算余量中扣。超出范围年份：日历仍显示公历，农历/节气内容留空（降级而非错误）。

**节假日/调休为什么必须可变**：调休安排每年由官方发布、不可预测；内置会很快过期。HOL1 记录建议上限 2 年 × ~128–200 B（≤512 B）；网页端在 lite profile 中提供“年度假日/调休表”编辑与发送；设备校验 `year` 与记录条数，缺少当年数据时只是不画“班/休”角标。内置 2026 年默认表（39 条×2 B≈78 B）作为出厂兜底。


### 6.3 日期标注：ANNO v1 + 内置字模（v1.0）/ GLY1 子集字模（v1.1）

**问题**：现有方案把任意中文标注所需的字形“补”进外置 `fonts.ers` 的基础字模槽（网页动态补字）。lite 的基础字模是只读 rodata，不能增量补字；而外置整包 FPK1 ≈9.7 KB 放不进 8 KiB 日志区。

**方案比较**（权威输入：`03-calendar-image-pipeline.md` §3.2、`04-protocol-web-contract.md` §2.4）：

| 方案 | 说明 | 可变容量 | 代码/复杂度 | 渲染一致性 |
| --- | --- | --- | --- | --- |
| A. 仅内置字模（v1.0 默认） | 只允许基础字模已覆盖的字符（WQY12 132 汉字 + ASCII），缺字画占位框 | 0 | 最小 | 好（与现状字库一致） |
| **B. GLY1 子集字模（v1.1，推荐启用）** | 网页生成缺失字符的 u8g2 记录（复用 `font_builder.encodeRecord`），经 `0x25` 上传到内置日志；设备查字时先查覆盖表再回落基础字模 | **≤1,024 B**（16 B 头 + 记录；WQY12 平均 35.1 B/字 → 约 28 个典型汉字；受 8 KiB 页双副本约束，§5.3.3） | 中（+1–1.7 KB 代码；复用现有字库路径） | 好（与网页预览同一字形格式） |
| C. 预渲染 1 bpp 点阵（LBL1） | 每条标注一张小点阵，设备直接 blit | ~1,800 B（≤30–40 条） | 中（新增 blit 绘制路径与像素回归） | 好，但需另做金图验证 |
| D. 内置固定大字符集 | 内置常用汉字表 | 需要额外 10–100 KB | 小 | 差（容量不够） |

**决策**：v1.0 用 **A**（先打通日历/标注/存储链路，缺字用占位符）；v1.1 启用 **B（GLY1）**，不采用 C（避免新增绘制路径与像素回归，且 u8g2 记录格式与现有字体/网页生成器完全一致）。若产品在 v1 就要求任意中文标注，则 v1 直接带 GLY1，并从 §5.7 余量中扣减 +1–1.7 KB（见 §14.1-Q2b）。

**标注记录（ANNO v1，不变）**：16 B 头（magic `ANNO`、version=1、record_size=16、count）+ 每条 16 B（year:u16、month:u8、day:u8、flags:u8（present/字体 9|12/颜色/位置）、label_len:u8、label:UTF-8[9]、reserved）；≤64 条、标签 ≤9 UTF-8 字节（约 3 汉字）。落盘位置由外置分区 3 改为内置日志 `IL_REC_ANNOTATIONS`；**协议仍走 `0x24` + `0xA2`/`0xA8`**。

**GLY1 子集字模包（v1.1；`0x25` slot2）**：

```c
/* 整包（≤1,024 B，受 8 KiB 页双副本约束） */
typedef struct {
    uint32_t magic;        /* 'G' 'L' 'Y' '1' = 0x31594C47 */
    uint8_t  version;      /* 1 */
    uint8_t  target_font;  /* 1 = WQY12（日历字）；0/2 预留 */
    uint8_t  record_count; /* 0..64（0 = 清空覆盖表） */
    uint8_t  flags;        /* bit0 = 允许覆盖基础字模已有码位 */
    uint16_t header_size;  /* 16 */
    uint16_t record_bytes; /* payload_len − 16 */
    uint32_t reserved;     /* 0 */
    /* 之后：record_count 条 u8g2 线上字形记录（与 FPK1 内记录格式一致）：
       [0..1] codepoint u16BE（>U+00FF，拒绝 ASCII/0）
       [2]    record_size u8
       [3..]  u8g2 geometry 位域 + 压缩点阵（rle/位域由 font_builder.encodeRecord 生成） */
} gly1_header_t;
```

- 容量：`16 + Σ record_size ≤ 1,024`（约 28 个典型 WQY12 汉字）；超出由网页拒绝并提示“标注生僻字/条数过多”。
- 设备消费：`u8g2_font` 查字前先查“覆盖表”（NVM 内存映射，u8g2 记录格式可直接解析）；未命中回落基础字模；缺字绘制占位框（现有占位逻辑保留）。
- 一致性：网页**先上传 GLY1 COMMIT，再发送标注 `0x24`**，保证标注生效时字模已就绪；更换标注导致字符集变化时重算并只传缺字。
- 上传：`0x25 LITE_DATA`（META/BEGIN/DATA/COMMIT/ABORT 停等，整包 CRC32，槽位双副本原子提交；§10.2）。

**网页端**：复用现有 `calendar_annotations.js` 编辑模型与 `font_builder.js` 缺字检测/`encodeRecord`/Canvas 栅格化（`docs/web-font-generation.md` 流程），新增 `glyph_upload.js` 客户端做 `0x25` 上传与容量预检。

### 6.4 渲染与刷新路径（仅全刷）

```
刷新请求（跨日/校时/模式/标注/配置/启动）
  → 去抖/合并（单槽 latest-wins + 最短间隔 ≥30–60 s）
  → 电压守卫（低电保持时跳过周期刷新，用户操作仍允许）
  → EPD_GPIO_Init（EN 上电稳定 50 ms）→ UC8179 init + 温度读取
  → DrawGUI 分页渲染（Adafruit_GFX 静态页缓冲，逐页写 DTM1/DTM2）
  → UC8179 全刷（OTP LUT，PON→DRF→BUSY→POF）
  → 成功后 last_full_clear=ts、清重试；失败置位 + 退避重试
  → 面板 DSLP + GPIO 释放（每次刷新后统一执行，含保持连接时）
```

- **RAM**：`Adafruit_GFX` 静态页缓冲（`s_gfx_buffer` 约 1.4 KB）与 `m_gui_gfx`（约 0.7 KB）沿用；**不需要 96 KB 整帧**（三色 7 行/页、整屏 69 页逐页写）。`m_components` 由 64 条固定数组改为 const 组件表（省约 2 KB RAM）。
- **BWR 三色**：沿用现有双平面写 RAM 顺序（DTM1 黑/白、DTM2 红，各 48,000 B）；图片模式同。
- **刷新耗时**：面板帧写 RAM 约 96 ms（SPI 8 MHz，两层 96 KB）+ 渲染 CPU + 面板全刷约 3–5 s（`UC8179.c` 注释，[待实测]）；每次全刷是用户可感知的闪屏，必须限制触发频率。
- **去抖**：非强制请求最小间隔建议 30–60 s；同一次连接内的多个强制请求合并为一次（显示队列 latest-wins）。
- **失败重试**：退避 {1, 5, 15, 30} s（沿用现状），增加连续失败上限（如 3 次）后等待用户/连接，避免无限重试耗电。

### 6.5 显示一致性规则

- **今天标记与跨日**：只有“设备本地日”变化才触发周期全刷；跨日检测在 30 s 慢拍内完成（午夜后 ≤30 s 补刷）。
- **校时**：`SET_TIME` 后若“本地日”或“小时”变化，强制全刷一次（合并去抖）；`SYNC_TIME_SILENT` 静默校时若跨日，允许补刷一次。
- **模式切换**：日历 ↔ 图片切换强制全刷（避免残影/错误内容）。
- **标注/配置/假日/字模更新**：全部“先落盘、后刷新”；同一次连接内合并；GLY1 先于标注提交。
- **未校时状态**：上电后若时间来自内置日志锚点（可能已过期）或默认值，显示日历的同时显示“SYNC TIME”提示组件（固定版式中保留该校时提示组件），连接网页后自动校时并清除；若模式持久值为图片但内部无图（复位/掉电后），启动显示日历降级页而不是空白面板（对应 fw-trim 风险 R6）。


---

## 7. 图片子系统（传图 → 显示 → 保持）

### 7.1 保持现有协议与数据流

| 项 | 现状 | lite |
| --- | --- | --- |
| 传输命令 | `0x30 WRITE_BLOCK`（`[cmd][id:2][total:2, bit15=RLE][cfg:1][payload][crc16:2]`） | 不变 |
| 分块 | 载荷 ≤ 236 B（MTU 247 − 3 − 8）；总块数按 `ceil(48,000/236)=204`/层 | 不变 |
| 分层 | 黑/白层 `cfg layer=0x0F`，红层 `0x00`；block0 first 标志 | 不变 |
| 校验/重传 | 每块 CRC16-CCITT；流式顺序，缺块整层重传；`0x31 QUERY_STATUS` / `0x32 RESET_TRANSFER` | 不变 |
| RLE | 网页按块压缩，总块字段 bit15 标记；固件解压后写面板 RAM | 不变 |
| ACK | `0xA0` 块应答（含 RESTART/INVALID），`0xA1` 状态 | 不变 |
| 落盘 | 无（直写 UC8179 DTM1/DTM2） | 无 |
| 完成 | 网页发 `0x03 REFRESH` → 面板全刷 → 进入 `MODE_PICTURE` | 不变（刷新策略改 lite 版） |

- 800×480 BWR 两平面原始数据 96,000 B；按 204 块/层、2 层共 408 块，理论空口时间约 3–8 s（7.5–15 ms 连接间隔 + 网页节奏），单次传输能量估算 0.05–0.2 mAh（含连接开销，[待实测]）。
- RLE 对照片类抖动图压缩率有限，但可减少空口字节与传输时间；保留其**可选**语义（网页只在压缩更小时置位）。

### 7.2 图片生命周期与省电

1. 网页连接 → 发送图片层数据 → 设备写面板 RAM（期间暂停 GUI 刷新/日历调度）。
2. 网页发 `REFRESH` → 全刷 → 进入 `MODE_PICTURE`（配置持久化：写 NVM 的 config record，与其他脏数据合并一次提交）。
3. 断开/超时后按 lite 广播 profile 进入 idle（**不再自动 SYSTEMOFF**，除非硬件确认有唤醒脚且配置开启）。
4. 图片模式期间**不安排**日历跨日刷新（面板内容为图片，无 MCU 侧像素可重绘）；跨日计时仍继续，等切回日历模式时补一次全刷。
5. 掉电/复位/DFU 后：面板保持旧图；若配置仍为 `MODE_PICTURE`，设备不做重绘（无图数据），网页端提示“图片未在设备内保存，请重新发送”；如需可配置“复位后回日历页”策略（默认建议回日历，避免用户看到旧图误以为已更新）。

### 7.3 图片内容来源（网页侧保留范围）

- 保留：图片选择/裁剪（`crop.js`）、抖动（`dithering.js`）、画板（`paint.js`）、BWR 双平面生成、增量传输/重试（`ble_transfer.js`/`rle.js`）。
- 精简：待办/资源相关入口从 lite profile 隐藏；图片工作台保留“最近图片草稿”，提示“设备不保存图片”。
- 图片尺寸固定 800×480（与面板一致），旋转/缩放沿用网页现有逻辑。

---

## 8. 无时钟模式：时间、跨日与仅全刷策略

### 8.1 “无时钟模式”的定义

- **删除时钟显示**：无 `MODE_CLOCK` / `MODE_CLOCK_CALENDAR`，无 7 段数字、无每分钟刷新、无 `epd_clock_refresh`。
- **保留“日期”能力**：日历页需要正确的本地日期（跨日翻页、今天标记）。这是“无时钟显示”与“无走时”的区别。
- **两种可选实现**（产品需确认，见 §14-Q1）：
  - **T1（推荐，日历产品默认）**：30 s 慢拍计时 + ppm 补偿 + BLE 校时，离线可自动跨日（午夜后 ≤30 s 内全刷一次）；
  - **T2（极致省电/时钟无关产品）**：完全不维持走时，仅在 BLE 连接校时后刷新；离线期间日期停在最后一次校时日。
- 本设计以 **T1** 为默认实现（T2 可由配置位关闭慢拍；代码结构相同）。

### 8.2 T1 实现要点（复用现有时间算法，降低改写风险）

1. **删除 1 Hz 重复定时器**；新建 **30 s 重复 `app_timer`**（`APP_TIMER_TICKS(30000)`，16,384 Hz 下约 49 万 ticks，<2³² 无溢出）：
   - ISR 仅投递 `app_sched` 事件（不在 ISR 里做逻辑）；
   - 工作函数内执行：RTC tick 差值累计（沿用 `clock_update_locked()` 的 24 位回绕 + 亚秒余量算法）、`-298 ppm` 补偿、`m_timestamp` 更新、**跨日判断**、低电轮询、标注接收超时检查；
   - **喂看门狗放在主循环上下文**（保留“主循环卡死仍复位”的语义），30 s 节拍对 60 s WDT 有 2× 余量。
2. **24 位 RTC 回绕**：prescaler 不变（16,384 Hz，回绕 1,024 s）；30 s 采样间隔 < 回绕周期，安全余量约 34×。
3. **跨日刷新**：慢拍检测到 `timestamp/86400` 变化 → 强制全刷日历（唯一周期刷新）；可选“精准午夜 one-shot”（把下一次唤醒精确排到本地 00:00:0x，成本小，可后加）。
4. **校时**：保留 `0x20 SET_TIME` / `0x23 SYNC_TIME_SILENT`；`set_timestamp()` 后重算慢拍相位；跨日/小时变化触发全刷（合并去抖）。
5. **漂移管理**：RC ±500 ppm（实测 −298 ppm ≈ 25.7 s/天、3 min/周）；软件补偿只修平均频偏；产品应保证“网页连接即自动校时”，建议 ≥1–2 周连接一次，把午夜翻页偏差控制在分钟级；若要求更严需硬件加 LFXO（预留配置项）。
6. **时间持久化（建议）**：显式 SYSTEMOFF/临界关机/校时后，把 `timestamp()` 写入内置日志 `IL_REC_TIME_ANCHOR`（4 B；日常不写，避免无意义擦写）。上电时若日志有锚点则恢复（误差 = 关机时长，至少日期不离谱），并显示“未校时”提示；无锚点用默认 2025-01-01 兜底。注意 `GPREGRET/GPREGRET2` 与 Buttonless DFU 的占用冲突（参考 `main.c:245`）。

### 8.3 仅全刷刷新策略

| 触发源 | 是否强制 | 去抖/合并 | 备注 |
| --- | --- | --- | --- |
| 跨日（慢拍） | 强制 | 每自然日仅一次（`last_full_clear/86400` 比较） | 唯一周期刷新 |
| BLE 校时/模式切换 | 强制 | 同一次连接内 latest-wins 合并 | |
| 标注/假日/配置更新 | 强制 | 先落盘后刷新，同连接合并 | |
| 图片 `REFRESH/CLEAR` | 强制 | 与 GUI 刷新共用 `is_refreshing` 互斥 | 不经 GUI 渲染 |
| 启动/复位 | 强制 | 上电 1 次 | 未校时显示降级提示 |
| 低电恢复 | 强制 | 一次 | |
| 失败重试 | 自动 | {1,5,15,30} s 退避 + 连续失败上限 | |

- 非强制请求加最小间隔（默认 30–60 s）；强制请求立即执行但同队列内合并。
- **删除**：分钟/周期局刷、夜间静默（01:00–05:59 转局刷）、`epd_refresh_kind()` 的 FULL/PARTIAL 选择、`init_partial/refresh_partial/diff_push`、`s_clock_old_window`。
- **面板省电**：每次全刷完成（不论是否保持连接）统一 `drv->sleep()`（DSLP）+ GPIO 释放；当前固件在“日历模式且连接保持”时不 DSLP，lite 应统一（[待实测] 待机电流差异）。
- **残影**：仅全刷本身就含清残影；长期不刷（低电保持数周）后恢复时强制全刷。

---

## 9. 省电设计

### 9.1 状态机

```mermaid
stateDiagram-v2
    [*] --> INIT: 上电/复位
    INIT --> ADV_FAST: 初始化完成（WDT/时钟/NVM 就绪）
    ADV_FAST --> ADV_SLOW: 30 s 快速窗口结束
    ADV_FAST --> CONNECTED: BLE 连接
    ADV_SLOW --> CONNECTED: BLE 连接（常驻慢广播 profile）
    CONNECTED --> BUSY: INIT/传图/命令/全刷
    BUSY --> CONNECTED: 完成
    CONNECTED --> ADV_SLOW: 断开/超时
    ADV_SLOW --> IDLE_ON: 可选（窗口/按需 profile：停止广播）
    IDLE_ON --> ADV_SLOW: 唤醒脚/定时窗口
    ADV_SLOW --> SYSTEMOFF: 显式 SLEEP 命令 / 临界电量 / DFU
    IDLE_ON --> SYSTEMOFF: 显式 SLEEP / 临界电量 / DFU
    SYSTEMOFF --> [*]: GPIO 唤醒（复位）
```

### 9.2 广播/休眠三档 profile（默认值建议）

| Profile | 行为 | 平均电流（估算） | 可连接性 | 适用硬件 |
| --- | --- | --- | --- | --- |
| **P0 常连**（默认，无按键） | 上电 fast 30 s（250 ms 间隔）→ slow 1–2 s 常驻，不超时、不自动 SYSTEMOFF | 6–11 µA（1 s）/ 3–5.5 µA（2 s） | 随时（发现 ≤2 s） | 无唤醒源 |
| **P1 按需**（有按键） | 按键/事件唤醒 → fast 30 s → slow 2 min → 停播并保持 System ON（RTC 继续）或 SYSTEMOFF；每日跨日自动唤醒刷新 | ≈0.2–1 µA + 日刷 | 按键后 2–5 min | 有唤醒脚 |
| **P2 窗口**（无按键但可接受等待） | 每 5–30 min 广播 30 s | 0.1–1 µA | 连接需等待（最坏数分钟） | 无唤醒源、极致省电 |

- lite 默认 **P0**；`wakeup_pin` 配置有效且硬件确认后可选 P1/P2；`SLEEP` 命令/临界电量/DFU 仍可进入 SYSTEMOFF。
- **不自动 SYSTEMOFF**：nRF52811 只有 GPIO/复位唤醒；无唤醒脚时自动深睡将无法再被网页连接（且时间丢失）。SYSTEMOFF 前必须持久化时间（§8.2-6）。
- 广播参数改为显式 ms 语义（当前 `APP_ADV_INTERVAL=400` 实际为 250 ms，注释“1 s”有误，`main.c:70`）；可配置 fast/slow 间隔、TX 功率（0/−4/−8 dBm）、超时；fast 之后 slow 不设超时（P0）。
- 设备名/广播数据保持 `NRF_EPD_xxxx`；连接参数保持 7.5–15 ms / latency 6 / timeout 4 s（连接空闲时靠 latency 省电）。

### 9.3 外设与面板电源管理

| 项 | 现状 | lite |
| --- | --- | --- |
| 外置 Flash | 启动初始化 + 待机（估 1–5 µA） | 删除驱动/初始化；BOM 不贴片（推荐）；若保留芯片需 CS 上拉/驱动高电平防漏电 |
| EPD 电源 EN | 刷新时上电、结束释放 | 保留；刷新后 `DSLP` + EN 关断 |
| SPI | EPD + Flash 共用 | 仅 EPD；刷新结束释放 GPIO |
| LED | 低电 30 s 闪烁、连接提示 | 默认关闭；可配置“仅在开机/错误时闪一次” |
| ADC 电压采样 | 1 Hz/10 s 轮询 | 连接时 + 刷新前 + 每日一次（低电时改 10–30 s 慢拍） |
| 日志/RTT | 发布关闭（`NRF_LOG_ENABLED=0`），调试可开 | 保留发布关闭；调试构建可开 |
| 看门狗 | 60 s | 保留，慢拍喂狗 |
| SoftDevice | 常开 | 保留（BLE 功能必需）；离线时 LFCLK 校准开销已计入基础电流 |

### 9.4 电池寿命模型

```
I_avg(µA) = I_idle_or_on + q_adv(µC)/T_adv(s)
          + Q_refresh(mC)×1000×N_refresh_per_day/86400
          + Q_session(µC)×N_conn_per_day/86400
          + I_ext_flash(µA)                 // lite = 0
T_year = C_batt(mAh)×(1-aging) / (I_avg(µA)/1000×24×365)
```

| 参数 | 假设/估算 | 状态 |
| --- | --- | --- |
| `C_batt` | 300 mAh（示例） | ◆ 硬件确认 |
| `I_idle`（System ON + SD + RTC） | 1.5–3.5 µA | ★ 实测 |
| `q_adv`（单次广播事件） | 6–11 µC | ★ 实测 |
| `T_adv` | P0 slow 1 s / 2 s | 可配 |
| `Q_refresh`（单次全刷） | 30–100 mC（0.008–0.03 mAh） | ★ 面板实测 |
| `N_refresh/day` | 1（跨日）+ 用户操作 | ◆ 产品 |
| `Q_session`（一次连接） | 50–300 µC（小操作）；传图 0.05–0.2 mAh | ★ 实测 |
| `I_sysoff` | 0.3 µA | ★ 实测 |

| 场景（示例 300 mAh） | 估算 I_avg | 理论寿命 |
| --- | ---: | ---: |
| 现状（250 ms 常播 + 1 Hz + 外置 Flash + 日刷） | ≈30–50 µA | ≈0.7–1.1 年 |
| lite P0（slow 1 s + 30 s 慢拍 + 日刷） | ≈8–15 µA | ≈2.3–4.3 年 |
| lite P0（slow 2 s + 30 s 慢拍 + 日刷） | ≈5–9 µA | ≈3.8–6.8 年 |
| lite P1（唤醒窗口，平均 1.5 µA + 日刷） | ≈2–4 µA | ≈8–16 年（自放电/老化主导，公式仅示意） |
| lite SYSTEMOFF 深睡 + 每周一次连接 | ≈0.5 µA | 自放电主导（需长期实测） |

> 结论：**广播策略是电池寿命的第一主导项**，其次是连接/传图会话；每日一次全刷和 30 s 慢拍相对次要。产品标称寿命必须用实测参数替换 ★ 项。

### 9.5 功耗测量计划（设计验收的一部分）

1. 各状态电流：System ON idle（广播关/1 s/2 s/250 ms）、连接空闲（各 latency）、传图、全刷、DSLP、SYSTEMOFF、外置 Flash 拆除前后对比。
2. 单次全刷电荷（面板+MCU+GPIO）与单次传图会话电荷：用源表/功耗分析仪积分。
3. RC 漂移：连续 7–14 天离线记录与标准时间偏差（沿用 `docs/clock-drift-20261023.md` 方法）。
4. 电池寿命实测：或按测量参数代入 §9.4 公式。
5. 温度影响：低温下电池内阻/面板刷新电流变化对低电阈值与刷新的影响。

---

## 10. BLE 协议与网页控制台

> 权威输入：`docs/design-inputs/04-protocol-web-contract.md`（字节级帧格式、时序、降级矩阵、逐文件测试影响）。本节给出冻结决策与摘要。

### 10.1 版本与能力协商

#### 10.1.1 APP_VERSION 取值

- 约束：必须 **> 已发布版本** 才能通过 DFU 降级防护升级；同名/同版本会造成歧义或拒绝。
- 现场可能存在历史版本 `0x3F/0x40`（旧完整固件）与当前统一版本 `0x21`。因此建议 **`APP_VERSION = 0x50`**（0x41 以上均可），理由：
  1. 高于所有历史/当前版本，OTA 升级不会被降级保护拒绝；
  2. 给旧完整线 `0x22–0x3F` 留出 hotfix 空间，两条线互不冲突；
  3. lite 功能判定**不再依赖版本号**（见能力位），版本号只承担 DFU 排序与展示。
- 备选：若现场版本审计确认最高只有 `0x21`，可用 `0x30`（`04` 建议值）；两者对网页/协议行为无差异。**发布前必须完成现场版本审计**。
- `NEW_WEB_MIN_FIRMWARE_VERSION` **保持 `0x21` 不变**（它同时是旧网页跳 legacy 页的边界；提高会把现网 0x21 完整固件全部推进 legacy）。lite 判定 = 能力位 `CAP_LITE` + `PROTO_GEN>=2`。

#### 10.1.2 版本特征值从 1 B 扩为 4 B

特性 `0x0003`（只读）原为 1 B `APP_VERSION`，lite 改为 4 B：

| 字节 | 字段 | 说明 |
| --- | --- | --- |
| 0 | `APP_VERSION` | lite = `0x50`；旧网页 `getUint8(0)` 继续可用 |
| 1 | `PROTO_GEN` | 1 = 旧完整协议；**2 = lite 协议** |
| 2 | `CAP_LO` | 能力位 bit0–7 |
| 3 | `CAP_HI` | 能力位 bit8–15 |

- 旧固件该特性只有 1 B：新网页读到长度 <4 → 视为“非 lite” → 提示使用旧网页，不发命令。
- 旧网页读 4 B 只取第 0 字节，完全兼容。
- GATT 服务/特性 UUID、属性、安全、ATT MTU（247→L=244）、广播名称、连接参数**全部不变**；唯一改动是版本特性长度（ATT 属性表余量足够 +3 B）。

#### 10.1.3 能力位图（16 位）

| bit | 宏 | 值 | 含义 | lite |
| --- | --- | --- | --- | --- |
| 0 | `CAP_IMAGE` | 0x0001 | WRITE_BLOCK/RLE/CRC16/块 ACK/QUERY/RESET | ✅ |
| 1 | `CAP_RLE` | 0x0002 | RLE 块解码（与 `mtu=… rle=1` 同步） | ✅ |
| 2 | `CAP_CALENDAR` | 0x0004 | 日历页 + `SET_MODE(1)` | ✅ |
| 3 | `CAP_ANNOTATIONS` | 0x0008 | `0x24` + `0xA2/0xA8` | ✅ |
| 4 | `CAP_GLYPHS` | 0x0010 | `0x25` GLY1 子集字模（v1.1 置位） | 条件 |
| 5 | `CAP_CONFIG` | 0x0020 | `0x90/0x93/0xA9` | ✅ |
| 6 | `CAP_DISPLAY_ACK` | 0x0040 | `0xAB` 显示完成 | ✅ |
| 7 | `CAP_MODE_ACK` | 0x0080 | `0xAA` 模式确认 | ✅ |
| 8 | `CAP_INIT_ACK` | 0x0100 | `0xA6` INIT 确认 | ✅ |
| 9 | `CAP_SLEEP_CMD` | 0x0200 | `0x04` 面板睡眠 | ✅ |
| 10 | `CAP_DFU` | 0x0400 | Buttonless DFU 服务存在 | ✅ |
| 11 | `CAP_LITE` | 0x0800 | 无外置 Flash 的 lite 布局（**新网页必须校验**） | ✅ |
| 12 | `CAP_LOW_BATTERY` | 0x1000 | 电压通知 + 低电保护 | ✅ |
| 13 | `CAP_SYS_CONTROL` | 0x2000 | `0x91/0x92/0x99` | ✅ |
| 14 | `CAP_WEEK_START` | 0x4000 | `SET_MODE` 第 3 字节/`SET_CONFIG` 第 12 字节有效 | ✅ |
| 15 | 保留 | 0x8000 | 0 | — |

- 旧 `RESOURCE_CAP_*` 只出现在 `0xA7` 应答里，`0x26` 删除后不再出现；**不复用、不重新编号**，避免旧网页误读。
- 网页侧：`isNewFirmware(v)` 仅用于“是否跳 legacy 页”；`isLite(ver,caps)` 与 `has(cap)` 负责全部功能判定。

### 10.2 命令集（lite 冻结）

#### 10.2.1 保留 / 删除 / 新增

| opcode | 名称 | lite | 说明 |
| --- | --- | --- | --- |
| `0x00` | SET_PINS | **删** | 引脚编译期固定；旧网页 debug 设置静默无效，随后 INIT 正常 |
| `0x01` | INIT | 保留 | `[01, model, token]`；`model` 忽略；回 `0xA6`（token/status/MTU）+ 文本 `mtu=`/`t=`/`v=`；图片模式入口依赖 |
| `0x02/0x03` | CLEAR/REFRESH | 保留 | 全刷；带 token 时回 `0xAB` |
| `0x04` | SLEEP | 保留 | 面板 DSLP；面板睡眠后 `force_full_refresh=true` |
| `0x20` | SET_TIME | 保留 | 旧网页/测试兼容；限频 10 s |
| `0x21` | SET_WEEK_START | **删** | 周起始并入 `SET_MODE` 第 3 字节/`SET_CONFIG` 第 12 字节 |
| `0x22` | SET_MODE | 保留，仅 0/1 | 固定 9 B；mode 2–5 回 `0xAA result=6`（INCOMPATIBLE） |
| `0x23` | SYNC_TIME_SILENT | 保留 | 连接自动校时，不触发刷新（省电） |
| `0x24` | SET_ANNOTATIONS | 保留 | 写入/回读/清除；ANNO 格式不变；落盘改内置日志 |
| `0x25` | **LITE_DATA（新）** | **新增** | 子集字模 GLY1 / 年度假日 HOL1 轻量上传；见 §10.2.2 |
| `0x26` | RESOURCE | **删**（保留 4 B 错误桩） | `[A7, req[1], req[2], RS_INCOMPATIBLE(6)]`，让旧网页 5 s 超时变快速失败 |
| `0x30/0x31/0x32` | WRITE_BLOCK/QUERY_STATUS/RESET_TRANSFER | 保留（原样） | 传图核心链路 |
| `0x90` | SET_CONFIG | 保留（语义收窄） | 14 B 兼容布局；只应用 `display_mode`(0/1)、`week_start`；引脚/型号/全刷间隔忽略 |
| `0x91/0x92/0x99` | SYS_RESET/SYS_SLEEP/CFG_ERASE | 保留 | `CFG_ERASE` 连标注/GLY1/HOL1 一起清 |
| `0x93` | GET_CONFIG | 保留 | 回读 14 B（固定字段写板级默认值） |
| 通知 `0xA0/A1/A2/A6/A8/A9/AA/AB` | 全部保留 | 语义不变 |
| 通知 `0xA7` | 仅错误桩 | 4 B |
| 通知 `0xAC` | **新增** | `0x25` 应答 |

#### 10.2.2 `0x25 LITE_DATA` 帧与状态机

```
[0] = 0x25
[1] = op (0=META 1=BEGIN 2=DATA 3=COMMIT 4=ABORT)
[2] = token（网页每帧递增，设备原样回显）
[3] = slot（0x02=GLY1 子集字模；0x03=HOL1 年度假日；其余 RS_INVALID）
[4..] = op 参数
```

| op | 请求（总长） | 应答 `0xAC`（长度） | 语义 |
| --- | --- | --- | --- |
| 0 META | 4 B | `[AC 00 token result revision:u32 crc32:u32 length:u32]`（16 B） | 查询槽位已提交版本；`result=4`（NOT_FOUND）=空槽 |
| 1 BEGIN | 15 B（total:u32, crc32:u32, version:u8, rsv:u8[2]） | `[AC 01 token result]`（4 B） | 校验容量/CRC/版本；擦除非活动副本；`result=2`=忙 |
| 2 DATA | 7+N，N≤237 | `[AC 02 token result durable:u32]`（8 B） | 顺序写（offset 必须等于已收字节数；重复 offset 幂等） |
| 3 COMMIT | 4 B | `[AC 03 token result revision:u32 crc32:u32]`（12 B） | 校验长度=total + 整包 CRC32；写提交标记（原子）；失败保留旧槽 |
| 4 ABORT | 4 B | `[AC 04 token result]` | 放弃事务（旧数据不变） |

- **停等**：网页收到匹配 `op+token` 的 `0xAC` 才发下一帧；重试复用 token（幂等）。设备超时：BEGIN 后 10 s 无 DATA/DATA 间隔 >10 s → 自动 ABORT；断连立即 ABORT。网页单帧超时 5 s、重试 3 次、会话预算 60 s。
- **上下文**：`0x25`/`0x24` 均在 BLE ISR 只做收帧缓存（≤256 B），**主循环**写内置 Flash 后回 `0xAC`/`0xA8`（nRF52 写 Flash 时 CPU 取指受阻，不能在 ISR 里编程）。
- **互斥**：`0x25`/`0x24` 事务期间拒绝 `WRITE_BLOCK/CLEAR/REFRESH`；`SET_MODE`/校时可排队。
- **槽位格式**：
  - `slot 0x02 = GLY1`：16 B 头（magic/version/target_font/record_count/flags/header_size/record_bytes/reserved）+ u8g2 记录（格式同 FPK1，复用 `font_builder.encodeRecord`），整包 ≤1,024 B（约 28 个典型汉字；受 8 KiB 页“旧+新双副本”约束，见 §5.3.3）。
  - `slot 0x03 = HOL1`：`{year:u16, count:u8, reserved:u8, entries[count]×u16LE}`（每 entry：高 4 bit 月、低 8 bit 日、bit12 起 work 标记，沿用 CAL1 holidays 编码），≤512 B。
- **提交语义与内置日志一致**（§5.3.2）：BEGIN 写 `commit=0xFFFFFFFF` 的 pending 记录头并落 payload（**不物理擦页**，旧记录始终可用）；COMMIT 从 Flash 回读整包重算 CRC32、校验 `length==total` 后写 `commit=0`（唯一原子提交点）；扫描忽略 pending；META 返回最近已提交记录的 `revision/length/data_crc`。协议不要求“BEGIN 后旧副本物理消失”。
- **掉电边界**：BEGIN 后/COMMIT 前掉电 → 旧槽继续可用；COMMIT 写入后 → 新槽生效；网页重连后先 META 按 `revision/crc32` 决定是否重传。
- **顺序**：先 GLY1 COMMIT，再发送标注 `0x24`，保证标注生效时字模已就绪。
- **v1.1 前置条件**：①Flash 预算：+1.0–2.0 KB → 余量降到 6.6–8.3%（<10% 目标），启用前需先回收 **1.5–2 KB**；②寿命：GLY 1,024 B + ANNO 64 条时“每天 10 次编辑”最坏 ≈5.5 年，建议同时把 **ANNO 上限 64→32 条**（≈11 年）或网页侧节流。

### 10.3 通知 / ACK（lite）

| 首字节 | 长度 | 语义 | lite 变化 |
| --- | --- | --- | --- |
| `0xA0` | 4 B | 块 ACK（block_id/status 0 OK、1 CRC、2 非法、3 RESTART） | 不变 |
| `0xA1` | 7 B | 传输状态（total/received/session/active） | 不变 |
| `0xA2` | 5+N | 标注回读分片 | 不变（数据源改内置日志） |
| `0xA6` | 5 B | INIT 完成（token/result/MTU） | 不变 |
| `0xA7` | 4 B | 资源应答错误桩 | 仅错误桩 |
| `0xA8` | 12 B | 记录提交（分区/结果/revision/data_crc） | 不变（分区 2=配置、3=标注；GLY1/HOL1 用 `0xAC`） |
| `0xA9` | 17 B | 配置回读 | 不变 |
| `0xAA` | 4 B | 模式确认（token/result/mode） | result=6 表示不支持的模式 |
| `0xAB` | 4 B | 显示完成（token/result/CLEAR|REFRESH） | 不变 |
| `0xAC` | 4–16 B | `0x25` 应答 | 新增 |
| 文本通知 | 变长 | `mtu=<n> rle=1`、`t=`、`v=`、初始 14 B 配置、`ble_log` 调试串 | **`ble_log` 默认关闭**（`BLE_LOG_REDIRECT_ALL_NRF_LOG=0`，省代码与中断内格式化；调试构建可开） |

### 10.4 兼容性矩阵（旧/新网页 × 旧/lite 设备）

| 组合 | 行为/建议 |
| --- | --- |
| **旧网页 → lite 设备** | 传图/标注回读/校时/日历模式/清屏/重启/GET_CONFIG 可用；资源、待办、时钟模式失败（`0x26` 回 4 B INCOMPATIBLE 快速失败；模式 2–5 回 result=6）；`SET_PINS` 静默忽略。发布说明写明“lite 设备请使用新版网页”，但不强制阻断（保留传图/标注是最大兼容收益） |
| **新网页 → 旧设备** | 读到版本特征 1 B（无 caps）或 `CAP_LITE` 未置位 → 不发任何命令，弹窗“请使用旧版网页”并给跳转链接（沿用现有 `showLegacyFirmwareDialog`） |
| **旧网页 → 旧设备** | 完全不变（旧固件/旧网页继续工作） |
| **新网页 → lite 设备** | 精简 profile：日历/图片/标注+字模/假日/设置/DFU 状态；隐藏时钟/待办/资源安装入口 |

### 10.5 网页控制台改造范围

- **保留并复用**：`ble_transfer.js`（22 KB）、`rle.js`、`dithering.js`、`crop.js`、`paint.js`、`font_builder.js`（缺字检测/记录编码）、`font_sources.js`、`index.html` 的图片工作台与日历标注 UI 骨架、`sw.js`（PWA，需升版本）。
- **改**：`main.js`（102 KB）增加 lite profile 分支/路由，删除资源安装/待办/时钟入口与旧固件兼容分支（`getWireCommand`、legacy bitmap、`legacyConfigDirty`）；`calendar_annotations.js`（31.7 KB）改为内置存储语义 + GLY1 联动；`index.html`（72 KB）精简导航/资源页；`ble_transfer.js` 删除旧固件状态位图分支；`sw.js` 更新预缓存清单与版本。
- **新增**：`glyph_upload.js`（`0x25` 客户端 + 容量预检）、HOL1 年度假日表编辑器、`0xAC` 应答处理、能力位识别/降级提示。
- **删除（lite 打包/加载可移除）**：`todo_calendar.js`（60 KB）、`todo_sync.js`、`resource_installer.js`（60 KB）、`resource_store.js`、`resource_editor.js`、`resource_builder.js`、`resource_archive.js`、`font_sync.js`、`ui_tools` 大部分（合计约 470–490 KB）。
- **默认基础字模**：网页保留三份 BIN（9,534 B）仅用于预览解码；不再随资源包发送（固件内置同一份）。
- **工作量估计**：**v1.0 约 7–10 人日 + v1.1（GLY1/`0x25`）3–5 人日，合计 10–15 人日**（`0x25` 客户端 3–4、main/index 裁剪 4.5–6、测试 2–3；[假设]，v1.1 以 Flash 预算达标为前提）。
- **发布**：同一站点按能力位分支；`sw.js` 缓存版本递增；建议“先加新测、再删旧测”（§13）。

### 10.6 传图空口效率与重传策略

- MTU 247 → L=244；`WRITE_BLOCK` 载荷 ≤236 B；每平面 `48,000/236 = 204` 块、两平面 **408 块**。
- RLE **不减少块数**，只减少每包空口字节：抖动照片收益 <5%，文字/白底可省 50–85%；保留 RLE（省电/弱信号鲁棒性），但不承诺“快几倍”。若未来要显著提速需协议演进（每包多块/更大 raw chunk），v1 不做。
- 估算传图 **3–7 s（典型）**、最坏约 13 s（30 ms 连接间隔、1 包/事件），传图+全刷约 6–12 s，能量约 0.02–0.04 mAh（[假设]，需实测）。
- 保留：块 CRC16 + `0xA0` 状态、整层 3 轮重试（从块 0）、`0x31 QUERY_STATUS`、GATT 响应栅栏（每 20 块）；删除旧固件 bitmap 状态分支；**不做跨连接断点续传**（面板 RAM 内容不可信，整层重发可接受）。
- 图片必须为 **threeColor 双平面**（BW 单平面会残留旧红平面，v1 禁止）；尺寸固定 800×480。

### 10.7 DFU / 发布 / 回退

- `APP_VERSION` 同时是 DFU 应用版本；lite 生成 `*-v0x50-ota.zip` / `*-full.hex` / `*-settings.hex` / `release.json`；Bootloader/SoftDevice/settings 布局不变。
- lite 发布需移除 `RESOURCE_PACKAGES`/`PERSONAL_RECORD_PACKAGES` 与资源打包钩子（`dfu_release.py`），保留 `app_data_bytes==8192` 断言。
- OTA 回退：降级防护会拒绝把 lite 回退到旧版本；回退只能 SWD full HEX（会擦 8 KiB 用户数据区）。发布说明写明。

## 11. 软件架构与构建

### 11.1 目标目录结构

```
lite/                          # 新增（lite 专用，约 8–10 个 .c）
├─ main.c                      # 入口：初始化、主循环、30 s 慢拍、广播 profile
├─ lite_service.c/.h           # BLE 事件路由、命令分发、通知/ACK、模式、工作队列
├─ lite_transfer.c/.h          # 图片分块（CRC16/RLE/ACK/QUERY/RESET，算法沿用）
├─ lite_power.c/.h             # 广播三档 profile、状态机、SYSTEMOFF 决策
├─ lite_time.c/.h              # 30 s 慢拍、RTC tick 累计/ppm、跨日、时间锚点
├─ lite_internal_log.c/.h      # 8 KiB A/B 追加日志（sd_flash_*、页头/记录/compaction/掉电恢复）
├─ lite_config.c/.h            # 14 B 配置语义与内置日志绑定
├─ lite_annotations.c/.h       # ANNO blob + GLY1 覆盖表查询（替代 persistent_record 后端）
├─ lite_refresh.c/.h           # 仅全刷调度（触发/去抖/合并/退避/低电）
└─ gen/lite_resources.c/.h     # 生成：默认资源常量（字体/CAL1/固定版式/默认配置）
```

共享（lite 构建复用，尽量零改动）：

- `EPD/hal/EPD_driver.c`（SPI/GPIO/BUSY/ADC/LED；不编译 `fm25q04b.c`）
- `EPD/driver/UC8179.c`（全刷/写 RAM/温度/DSLP；partial 函数无人引用被 `--gc-sections` 丢弃；lite 用独立 `epd_model_t`，partial 指针 NULL）
- `GUI/Adafruit_GFX.c`、`u8g2_font.c`、`Lunar.c`、`fonts.c`、`font_geometry.c`、`calendar_grid.h`、`calendar_annotations.c`、`calendar_resources.c`、`GUI/ui_render.h`
- `GUI/GUI.c`：单份代码 + `GUI_LITE` 条件编译（默认 0，旧构建零回归；lite 构建去掉时钟/待办分支、固定组件表入口、GLY1 覆盖表查字）。若评审认为条件编译点过多，备选 `lite/gui_lite.c` 派生的最小渲染器。
- `SDK/`、Bootloader（不改）

删除（不参与 lite 构建）：`fm25q04b.*`、`resource_store.*`、`persistent_record.*`、`resource_protocol.*`、`resource_transfer.*`、`resource_crc_flash.*`、`resource_layout.h`、`todo_items.*`、`epd_clock_refresh.*`、`epd_clock_window.h`、`epd_offline.h`、`ui_resources.c`（解析器；只保留固定组件表/渲染入口）、`font_store.c`（外部加载路径）。

### 11.2 模块依赖与关键接口

```
main
 ├─ lite_service ──► lite_transfer / lite_refresh / lite_annotations / lite_config
 │        └────────► GUI（日历渲染）/ UC8179 driver
 ├─ lite_time ─────► lite_internal_log（时间锚点）
 ├─ lite_power ────► HAL（GPIO/EPD EN）/ SoftDevice（广播/连接）
 └─ lite_internal_log ◄── lite_config / lite_annotations / lite_time
GUI ──► lite_resources（内存字体/CAL1 常量/固定组件表）+ u8g2/Lunar/GFX 底层
```

```c
/* lite_internal_log.h：8 KiB A/B 追加日志（§5.3） */
rs_result_t il_load(void);                              /* 扫描两页，选有效页/恢复 */
const uint8_t *il_get(uint8_t type, uint16_t *len);     /* 只读映射：配置/标注/GLY1/HOL1/时间 */
rs_result_t il_put(uint8_t type, const uint8_t *data, uint16_t len); /* 追加（主循环） */
rs_result_t il_delete(uint8_t type);                    /* tombstone */

/* lite_time.h */
uint32_t lite_time_now(void);
void lite_time_set(uint32_t wall_clock);
bool lite_time_day_rolled(void);                        /* 消费一次 */
void lite_time_tick_30s(void);                          /* 慢拍工作：累计/ppm/跨日/低电轮询 */

/* lite_annotations.h */
bool lite_anno_load(void);                              /* ANNO v1 校验后装载 live buffer */
const uint8_t *lite_anno_blob(uint16_t *len);
bool lite_glyph_lookup(uint16_t codepoint, const uint8_t **record, uint8_t *record_size);

/* lite_refresh.h */
void lite_refresh_request(lite_refresh_reason_t reason);
void lite_refresh_process(void);                        /* 主循环：去抖/守卫/执行 */
```

### 11.3 构建目标

| 目标 | 入口 | 输出 | 版本 | 说明 |
| --- | --- | --- | --- | --- |
| 旧完整固件 | `build.bat` / `build.sh`（不变） | `_build/`、`output/` | `0x21` | 保持可构建可发布 |
| **lite 固件** | 新增 `build_lite.bat` / `build_lite.sh` | `_build_lite/`、`output/lite-*` | **`0x50`** | 独立输出目录，避免与旧构建互相清理 |
| Keil lite | 新增 `Keil/EPD-nRF52-lite.uvprojx`（单 Target 独立工程） | `Keil/_build_lite/` | `0x50` | 参照现有“拆成单 Target 工程”经验，避免 uVision 合并 Target 的 bug |
| 主机测试（lite） | `tests/run_host_tests_lite.sh`（或 `run_host_tests.sh --lite`） | `_build_lite/host_tests/` | — | 复用现有测试框架/桩，裁剪 todo/clock/resource 用例、新增 lite 用例 |

- 链接脚本/应用区沿用 `SDK/.../gcc_nrf52.ld`（`FLASH ORIGIN=0x19000, LENGTH=0xE000`）；`check_flash_budget.py` limit 57,344，另加 lite 门槛（§5.7.3）。
- 构建宏（建议）：`-DEPD_LITE=1 -DAPP_VERSION=0x50 -DNRF_LOG_ENABLED=0 -DGUI_LITE=1 -DBLE_LOG_REDIRECT_ALL_NRF_LOG=0`；旧构建不定义。
- 双构建回归门禁：任何共享文件改动必须同时通过旧固件 build+host tests（CI 矩阵）。
- DFU：`tools/dfu_release.py` 支持版本覆盖；lite 生成 `*-v0x50-full.hex`/`-ota.zip`/`-settings.hex`/`release.json`；移除资源包相关发布项。
- 不建议使用 `gcc_nrf52_debug.ld`（84 KiB，会覆盖 8 KiB 数据区与 Bootloader）做任何存储相关测试/量产。

### 11.4 资源生成工具链

新增 `tools/embed_lite_resources.py`（可重复、`--check`、生成物入库）：

| 输入 | 处理 | 输出 |
| --- | --- | --- |
| `html/resources/fonts/u8g2_font_{wqy9,wqy12,helvB18}*.bin` | 原样 3 套字模（不打包 FPK1 目录）+ 描述符 | `g_lite_font_*[]` / `g_lite_font_sources[]` |
| `tools/dist/*.bin`（16 个 CAL1 section）或默认 `calendar.ers` | 年份范围可配（默认 2025–2029），生成 section 常量 + 元数据 | `g_lite_cal_*` / `lite_cal_meta_t` |
| `resources/ui-layout.json` | 过滤 `modes & 1` 组件（10 个），生成含参数/文本的固定组件表 | `const lite_component_t[10]` |
| 默认配置 / 2026 默认假日表 | C 常量 | `lite_default_config` / 默认 HOL1 |
| 上述全部 | 4 B 对齐、CRC/大小统计、`--check` 逐字节比较 | `lite/gen/lite_resources.c/.h` |

- 生成物入库（便于评审与可重复构建），CI/主机测试执行 `--check` 并断言 `g_lite_*` 总量 11,354 ± 128 B（§5.7.3）。
- 网页预览仍用 `resources/ui-layout.json` 与三份基础字模 BIN（同一数据源，逐像素一致性测试沿用）。
- lite 发布链不再调用 `build-external-resources.*`、`tools/resource_pack.py`、`tools/epd_resources.bin`（旧完整固件仍保留）。
- 网页“生成资源”能力在 lite profile 中不再用于布局/字模安装；保留“标注+GLY1+HOL1 上传”数据生成。

### 11.5 体积/RAM 门槛（真实构建口径，详见 §5.7 与 `05-flash-size-spike.md`）

| 门槛 | 值 | 检查 |
| --- | --- | --- |
| 镜像 BIN（text+data） | **通过 ≤51,609 B（10% 余量）；可接受 ≤52,350 B（8.7%）**；最低 ≥4 KiB 余量 | `tools/check_flash_budget.py` + lite 专用检查 |
| 只读资源占位 | 11,354 ± 128 B（字模 9,534 精确 + CAL1 1,436 + 版式 550 + 描述/元数据 106） | map `g_lite_*` 符号求和 |
| 静态 RAM + 2 KiB 栈 | ≤15,656 B；预期 static ≈5.2–5.9 KB（05 实测口径），余量 ≥7.7 KB | map/.bss + 栈预留；栈高水位实机验证 |
| 旧固件回归 | 原 build + host tests 全绿 | CI 矩阵 |

**05 的真实构建结论（已实测，替代此前估算）**：

- 基线 HEAD 复现 BIN 55,932 / 57,344（free 1,412）；在独立 worktree 重建 `ff643f1` 得 55,916，与仓库架构文档一致（当前 +16 B 来自 1e94124 服务层修复）。
- **内置字模单独上线必超槽**：`GUI_INCLUDE_INTERNAL_FONTS=1 GUI_USE_EXTERNAL_FONTS=0` 实验 → 默认脚本溢出 5,648 B，扩大测量后 BIN 63,204（+7,272；符号对账 +9,534/−2,543/+173/+102）→ **字模必须与 lite 裁剪同版上线**。
- 情景（预期/保守，vs 57,344）：
  | 情景 | 预期 BIN / free | 保守 BIN / free |
  | --- | --- | --- |
  | S1 = 保留只读 UIR2 解释器 + 标注（D5 口径） | 50,313 / 7,031（12.3%） | 55,274 / 2,070（3.6%） |
  | S2 = 固定渲染器 + 保留标注 | 47,571 / 9,773（17.0%） | 52,978 / 4,366（7.6%） |
  | S3 = 固定渲染器 + 不再保留标注 | 44,843 / 12,501（21.8%） | 50,478 / 6,866（12.0%） |
- 预期情景全部满足 10% 预留；**S1 的保守情景 <4 KiB**，需在 P2 实构建后按 §5.8 处置（首选：把“固定组件表 + 保留绘制函数”做到接近 S2 的收益，而不是重写渲染器）。
- 误差：LTO 二次优化使实际净回收比毛额少约 3%–8%（−600~−1,700 B）；新增代码 ±1.2–1.5 KB；Keil AC6 比 GCC 小约 1.7 KB，但需独立实测，不能直接套用 GCC 余量。


---

### 11.6 代码组织、分支与构建策略（对"宏 / 分支 / 复制源码"的确认）

**结论：采用"混合方案"——单仓单主线 + 双构建目标 + lite 新目录 + 共享文件少量集中宏；不以长期分支或复制共享源码作为交付形态。**
分支仅用于开发期隔离（feature branch 合回 `dev`）；网页为**单套代码、同一部署**，按 4 B 版本特征值 + 能力位区分设备代际。

#### 11.6.1 三种候选方案对比

| 方案 | 优点 | 缺点 | 本项目的适用性 |
| --- | --- | --- | --- |
| **A. 当前代码加宏改逻辑** | 单树、单处修复、共享改动天然同步 | 大功能裁剪（删时钟/待办/资源协议、换数据源）用 `#ifdef` 会严重污染代码；两套路径都要编译/测试；易出"旧固件被误改"回归 | **只作为局部手段**：仅用于少量必须分叉的共享文件（GUI.c/epd_panel 等），宏默认 0，集中管理、数量受控 |
| **B. 单独建分支修改** | 隔离彻底、开发期互不干扰 | 长期双分支必然漂移；共享 bugfix 需 cherry-pick 两份；同一网页/同一发布需要两分支协调；测试回归翻倍；不符合"公共部分要同时支持"的诉求 | **只作为开发流程**：`feature/lite-fw` 短期分支 → 合并 `dev`；不维护长期 `lite` 分支 |
| **C. 复制源码 + 新编译路径** | lite 改动自由、互不影响 | 共享部分要改两处（直接违背"公共部分同时支持"）；bug/优化双份；体积与测试双份；LTO 与代码评审成本高 | **不复制任何共享文件**；但"lite 专属新文件"放新目录（`lite/`）并新增独立编译路径——这是**新增**而非复制 |
| **推荐：混合（C 的新目录 + A 的少量宏 + B 的短分支流程）** | 共享单份、lite 专属隔离、两构建并行可回归、网页单套 | 需要严格的共享边界与 CI 门禁 | ✅ 采用 |

#### 11.6.2 源码边界规则

1. **共享（单份源码，不复制）**：`SDK/`、Bootloader、`EPD/hal/EPD_driver.c`、`EPD/driver/UC8179.c`（全刷/写 RAM/温度/DSLP）、`GUI/Adafruit_GFX.c`、`GUI/u8g2_font.c`、`GUI/Lunar.c`、`GUI/calendar_grid.h`、`GUI/calendar_annotations.c`、`GUI/calendar_resources.c`、`GUI/fonts.c`、`GUI/font_geometry.c`、`GUI/ui_render.h`、`html/`。
2. **共享但允许少量条件编译**（宏默认 0 → 旧构建行为/BIN 不变）：`GUI/GUI.c`（`GUI_LITE`：去掉时钟/待办绘制分支、固定组件表入口、GLY1 覆盖表查字）、必要时 `EPD/hal/epd_panel.h`（partial 能力位）。**每个文件的条件编译点预算 ≤10 处，超出需评审改走适配层**。
3. **lite 专属新增（`lite/` 目录）**：`main.c`、`service`、`transfer`、`power`、`time`、`internal_log`、`config`、`annotations`、`refresh`、`gen/lite_resources.c`（生成）。这些文件不进入旧固件构建。
4. **lite 构建排除（不是复制，是 SRC 列表排除）**：`main.c`（旧）、`EPD/service/*`、`EPD/storage/*`、`EPD/hal/fm25q04b.*`、`GUI/todo_items.*`、`EPD/app/epd_clock_refresh.*`、`epd_offline.h`、`ui_resources.c`（解析器）等。
5. **适配层优先于宏**：数据来源差异用接口收敛（内存字体源 `u8g2_font_source_t{data,read=NULL}`、CAL1 常量访问器、固定组件表访问、刷新策略 vtable），让共享渲染代码在两套固件下都只是"换数据提供者"，减少 `#ifdef`。

#### 11.6.3 构建与产物（两套并行）

| 目标 | 入口 | 输出 | 版本 | 说明 |
| --- | --- | --- | --- | --- |
| 旧完整固件 | `build.bat` / `build.sh`（**不改**） | `_build/`、`output/` | `0x21` | 现场存量固件维护 |
| lite 固件 | 新增 `build_lite.bat/.sh` + `Makefile.nRF52_lite` | `_build_lite/`、`output/lite-*` | **`0x50`** | 独立输出目录；同一链接脚本/应用槽 ≤56 KiB |
| Keil | 新增 `Keil/EPD-nRF52-lite.uvprojx`（单 Target 独立工程） | `Keil/_build_lite/` | `0x50` | 沿用"拆单 Target 工程"经验，避免 uVision 合并 Target 的 bug |
| 主机测试 | `tests/run_host_tests_lite.sh`（或 `run_host_tests.sh --lite`） | `_build_lite/host_tests/` | — | 复用现有框架/桩，增删 lite 用例 |

- 宏（建议）：`-DEPD_LITE=1 -DGUI_LITE=1 -DAPP_VERSION=0x50 -DNRF_LOG_ENABLED=0 -DBLE_LOG_REDIRECT_ALL_NRF_LOG=0`；旧构建不定义（默认 0）。
- DFU/Bootloader/SoftDevice/settings 共用，仅应用镜像不同；产物命名 `*-v0x50-*` vs `*-v0x21-*`。

#### 11.6.4 网页共用与版本区分

- **单套 `html/`、同一部署**，不复制第二份站点。
- 版本特征值 `0x0003` 从 1 B 扩为 **4 B `[APP_VERSION, PROTO_GEN, CAP_LO, CAP_HI]`**（旧网页只读第 0 字节，天然兼容）：
  - `APP_VERSION` 仅用于展示/DFU 排序/旧网页 legacy 边界（`NEW_WEB_MIN_FIRMWARE_VERSION` 保持 `0x21` 不变）；
  - `PROTO_GEN=2` + `CAP_LITE` 判定 lite；其余功能全部查 16 位能力位（`CAP_IMAGE/CAP_CALENDAR/CAP_ANNOTATIONS/CAP_GLYPHS/...`）。
- 网页行为：lite → 精简 profile（日历/图片/标注/假日/设置）；旧设备 → 现行完整 profile；新网页连旧设备 → 提示改用旧网页、不发命令；旧网页连 lite 设备 → 传图/标注/校时可用，资源/待办/时钟快速失败（`0x26` 错误桩）。
- 预览共用：`resources/ui-layout.json` 与三份基础字模 BIN 同时在网页与固件生成器中使用（同一数据源）。
- 发布：`sw.js` 缓存版本随页面更新；新特性（`0x25`/GLY1）由能力位 gate，后端无需双站点。

#### 11.6.5 公共修改的"同时支持"机制（强制门禁）

1. **共享文件改动 = 两套都要过**：CI 矩阵同时跑 `旧 build + 旧 host tests` 与 `lite build + lite host tests`；任何共享文件改动必须两边全绿才可合并。
2. **旧构建 BIN 变化审查**：共享文件改动若导致旧固件 BIN 变化，PR 必须说明原因（预期：除新增分支外为 0 B）；`test_build_config_parity.py` 等契约测试保持通过。
3. **宏默认 0 + 开关集中**：共享文件新增行为默认关闭；宏定义集中在 build/Makefile/`lite` 配置头，不允许散落魔法宏。
4. **禁止**在共享文件里"为 lite 直接删代码"（旧固件仍需要）；改为适配层/`#if GUI_LITE` 包裹。
5. **代码评审 checklist**：属于共享/专属/排除哪类？改动是否影响旧固件 BIN/行为？是否有双构建与双测试证据？条件编译点是否超预算？
6. **测试资产共享**：`test_gui_render.c` 金图、字库/农历/标注测试用同一份源码跑两套固件配置（lite 路径用固定版式重出金图）；网页 Node 测试单套。

#### 11.6.6 分支与发布流程

- 开发：从 `dev` 拉 `feature/lite-fw` 短分支 → 按 P1→P6 提交 → 合回 `dev`（同一 commit 可构建两种固件）。
- 发布：不管分支与否，**同一提交 + 两个构建目标**产出 `0x21`（旧）与 `0x50`（lite）两套固件；网页同一部署。
- 禁止：长期维护 `lite` 分支作为产品线（会与主线漂移）；把共享文件复制到 lite 分支再各自演进。
- 若未来出现"产品分叉到无法共用"（如换 MCU/换屏），再按独立仓库/长期分支评估，属另行决策。

#### 11.6.7 该策略的代价与风险

| 项 | 影响 | 缓解 |
| --- | --- | --- |
| 共享文件条件编译点 | 可读性/回归风险 | 预算 ≤10 处/文件；优先适配层；双构建 CI |
| 双构建/双测试 | CI 时间与维护成本 | 输出目录隔离；测试脚本参数化；共享测试资产 |
| lite 构建 SRC 列表维护 | 易漏/错加文件 | Makefile/Keil/`test_build_config_parity.py` 三处一致性检查；新增/删除文件必须同步 |
| 版本/能力位兼容 | 旧网页误操作 | 错误桩 + 能力位 gate + 发布说明 + 旧/新网页降级矩阵测试 |
| 宏与适配层混淆 | 数据源分叉 | 共享渲染只看接口；lite 专属实现放 `lite/` |

---

## 12. 实施计划（分阶段）

| 阶段 | 目标 | 主要工作 | 验收标准 | 依赖 | 规模 |
| --- | --- | --- | --- | --- | --- |
| **P0 设计冻结** | 本文评审通过、决策点确认 | 评审会；冻结功能矩阵/协议/预算/版本号 | 决策记录（§14.1）签署；`APP_VERSION`/GLY1 范围确定 | — | S |
| **P1 存储底座** | 内置 Flash 存储可用 | `embed_lite_resources.py` + `lite_internal_log` + 主机测试（RAM 模拟 Flash、掉电注入每个写/擦边界、compaction、损坏恢复、加速寿命） | host 测试全绿；掉电注入 0 数据丢失；资源常量 `--check` 通过；`sd_flash_*` 实机写一次验证 | — | M |
| **P2 最小可点亮** | lite 固件启动并显示日历（无外置 Flash） | `lite/main` + `lite_time`（30 s 慢拍）+ `lite_power`（P0 profile）+ 精简 service（仅模式 0/1、无标注/图片）；构建目标/Keil 工程/尺寸报告 | BIN 达门槛（§5.7.3）；**实测尺寸落在 05 的 S1/S2 预期区间**（预期 free 7.0–9.8 KB）；日历页全刷正确；启动不再初始化外置 Flash；旧固件构建 diff 为空 | P1 | L |
| **P3 日历数据闭环** | 标注/假日/校时/跨日可用 | `lite_annotations`（ANNO 落盘、`0x24` 改介质）、HOL1（`0x25` slot3）、校时/跨日/去抖/低电保护；v1.0 标注仅内置字模 | 标注上传→落盘→全刷→回读一致；跨日 ≤30 s 刷新；低电保持不刷；HOL1 更新生效 | P1/P2 | M |
| **P3.5 GLY1（可选，视预算）** | 任意中文标注 | `0x25` 全状态机 + GLY1 覆盖表查字 + 网页 `glyph_upload.js` | 生僻字标注可显示；容量超限明确拒绝；字模/标注顺序保证一致 | P3 | M |
| **P4 传图与协议** | 图片链路 + 协议裁剪 | `lite_transfer`（沿用算法）、INIT/REFRESH/ACK、删除命令/错误桩、4 B 版本+能力位、DFU 打包 | 传图全流程（含 RLE/重传/断连恢复）通过；DFU lite↔旧固件；旧网页降级矩阵符合 §10.4 | P2 | M |
| **P5 网页 lite profile** | 网页联调完成 | 能力识别、精简导航、标注+GLY1 生成、HOL1、图片流程复用、PWA 版本 | 网页 E2E：连接→校时→标注/GLY1→发送→传图→断开；旧网页降级提示 | P4 | L |
| **P6 验证与发布** | 可量产的 lite 固件 | 功耗实测与参数回填、7–14 天长稳/漂移、DFU/掉电/低电、尺寸收敛、发布包与文档 | 寿命估算达标（用实测参数）；全量回归绿；`release.json` 审计通过 | P1–P5 | M |

> 关键路径：P1 → P2 → P4/P5。P3.5 作为“预算允许则上”的可选阶段（若 P2 实测余量 <2 KB 则推迟）。
> 建议先做 **P2 的真实构建尺寸验证**（size-spike 的 lite 原型），再投入 P3+ 功能开发；若尺寸不达标，先执行 §5.8 后备方案。

---

## 13. 测试与验证计划

### 13.1 主机 C 测试

| 测试 | 覆盖 | 处置 |
| --- | --- | --- |
| 内置日志（新） | A/B 页选择、页头/记录 magic/CRC、追加/compaction、**掉电注入**（每个写/擦边界）、双页损坏回退、tombstone、容量边界、0/1/64 条标注、加速寿命（1 万次） | 新增；用 RAM 数组模拟 Flash（写=按位与、擦=0xFF），stub `sd_flash_write/page_erase` 并注入 SOC 完成事件 |
| lite 时间（改） | 30 s 慢拍、24 位回绕（1024 s）、ppm 补偿、跨日边界、校时相位、时间锚点恢复 | 由 `test_clock_timekeeping*` 派生 |
| lite 刷新策略（改） | 触发/去抖/合并/退避/连续失败上限/低电保持 | 由 `test_refresh_policy`、`test_clock_refresh*` 裁剪 |
| 标注/GLY1（改/新） | ANNO blob 校验、GLY1 包校验/容量、覆盖表查字回落、缺字占位、字模-标注顺序 | 由 `test_calendar_annotations*`、`test_dynamic_font*` 派生 |
| 日历渲染（改） | 固定版式金图像素（含节假日/标注/未校时）、与网页逐像素一致 | 由 `test_gui_render` 派生 lite 场景（金图按新固定布局重出） |
| 农历/节气（保留） | `test_lunar`、`test_calendar_*` | 复用 |
| 传图/RLE（保留） | CRC16/块状态/RLE 解码/重发 | 现有 `test_rle*` 等复用 |
| 构建/布局（改） | lite BIN 门槛、IRQ 强符号、build config parity、资源常量 `--check`/大小断言 | 扩展 `test_application_build.py`、`test_build_config_parity.py` |
| 旧固件回归 | 原 `run_host_tests.sh` 全绿 | 不改旧测试（共享文件改动时强制） |

### 13.2 网页 Node 测试

- 保留：`test_ble_lifecycle.cjs`（连接/INIT/传图/重试/RESTART/SLEEP/SYS_RESET/时间包相关项）、`test_legacy_ble_transfer.cjs`（传图部分）、`test_rle*`、`test_image_workspace.cjs`、`test_paint_*`、`test_dither*`、`test_font_builder.cjs`（去掉 ERS/资源包相关）、`test_font_sources.cjs`、`test_legacy_connection_flow.cjs`（不变）。
- 改：`test_ble_lifecycle.cjs`（删资源安装/待办模式/旧命令编号；加 4 B 版本、CAP_LITE 判定、`0x25/0xAC` 全流程、GLY1 容量、模式 2–5 被拒、SLEEP 幂等，目标 ~45–50 项）；`test_legacy_web_compatibility.cjs`（加能力位断言）；`test_calendar_annotations_web.cjs`（`0x25` GLY1、容量预检、掉电重传）；`test_service_worker_assets.cjs`（新预缓存清单/版本）；`test_protocol_sync.py`（`web_min=0x21`、`lite_version=0x50`、能力位常量双边一致、`0x25/0xAC`）。
- 删除：`todo_calendar_web`、`todo_sync`、`todo_*`、`resource_*`（web 侧 6 个）、`font_sync` 等（旧固件路径保留旧测试可不动；lite profile 下跳过）。
- 新增：lite profile 识别/降级、HOL1 编辑器、GLY1 生成与上传、lite 日历预览逐像素一致、旧网页→lite 设备的错误提示。

### 13.3 构建 / DFU / 发布

- lite 构建：`build_lite.bat/.sh` 成功、BIN/静态 RAM 报告达标、`-v0x50-full.hex`/`ota.zip`/`settings.hex`/`release.json` 齐全。
- DFU：旧固件↔lite 应用级互刷（Bootloader/SD/settings 不变）；升级后内置日志数据保留；签名/降级防护/`app_data_bytes==8192` 断言通过。
- 旧固件 build+host tests 全绿（共享文件改动门禁）。

### 13.4 实机验证

1. **存储**：写入/擦除期间拔电（每个边界）、反复保存/compaction、双页损坏恢复、OTA 前后数据保留。
2. **显示**：日历页（标注/GLY1/HOL1/未校时提示/今天标记）、图片页；全刷波形与视觉质量；DSLP 后画面保持。
3. **功能**：传图（RLE 开/关、断连续传、重传）、标注/GLY1/HOL1 上传与回读、校时/跨日（含跨月/跨年）、低电/临界关机、SLEEP/唤醒、DFU。
4. **功耗**：§9.5 各状态电流与单次事件电荷；拆除外置 Flash 前后对比；广播 profile 对比。
5. **长稳**：7–14 天离线漂移与每日跨日；反复连接/传图/DFU 后内置日志一致性。
6. **兼容**：旧网页连 lite 设备（不阻塞、不误写）；新网页连旧设备（提示并拒绝）；现场 Bootloader 版本核对。

---

## 14. 风险与待确认项

### 14.1 必须由用户/产品/硬件确认的决策点

| # | 决策点 | 选项/建议 | 影响 |
| --- | --- | --- | --- |
| Q1 | “无时钟模式”的确切含义 | **A（推荐）**：去掉时钟显示/分钟刷新，保留日期计时与离线跨日（30 s 慢拍）；**B**：完全不做离线走时，仅 BLE 校时（T2） | A 日期离线正确；B 最省电但离线日期会停在校时日 |
| Q2 | 日期标注是否保留 | **保留（推荐）**：ANNO v1 不变 + 落盘内置日志 | 影响 1,040 B 可变容量、网页工作量、日历功能完整度 |
| Q2b | 标注是否必须支持内置字模之外的生僻字 | **v1.0 不支持（推荐先上）→ v1.1 加 GLY1**（≤1,024 B，约 28 汉字；且 v1.1 启用前需先回收 1.5–2 KB 代码空间）；若 v1 必须支持，则镜像 +1.5–2 KB，需从 §5.7 余量扣除 | 影响版本节奏/预算 |
| Q3 | 节假日/调休更新方式 | **HOL1 网页按年更新（推荐，≤512 B）** + 内置 2026 默认表；或仅内置固定年份（会过期） | 影响 `0x25` slot3 与网页编辑器 |
| Q4 | 硬件：是否有按键/唤醒脚；电池型号/容量；外置 Flash 是否仍贴片 | 决定广播 profile 默认值（P0/P1）、SYSTEMOFF 可用性、寿命估算、板级低漏电处理；BOM 建议不贴 Flash | 硬件/产品确认 |
| Q5 | 图片是否需掉电/切模式后恢复 | **不恢复（推荐，网页重发）**；恢复需外置 Flash 或更大内部存储，与需求冲突 | 产品体验/存储 |
| Q6 | 是否保留 DFU 与旧固件回退；网页是否只维护新版精简控制台 | 保留 DFU（推荐）；网页单站点按能力位分支（推荐）；回退仅 SWD | 发布/维护策略 |
| Q7 | `APP_VERSION` 取值 | **建议 `0x50`**（高于历史 0x3F/0x40 与当前 0x21）；若现场审计确认最高 0x21 可用 0x30 | DFU 升级/降级防护 |
| Q8 | 现场 Bootloader 是否为 8 KiB 应用数据区版本 | 必须读回 UICR/BLD1 核对；不满足先 SWD 升级 Bootloader | 否则 OTA 可能擦 0x27000 用户区（风险 R2） |
| Q9 | 日历年份范围与 SSID/干支显示 | 年表 2025–2029（+22 B vs 2027）；SSID/干支是否显示（固定版式组件取舍） | 数据容量/版式 |

### 14.2 技术风险登记（含缓解）

| # | 风险 | 影响 | 缓解 |
| --- | --- | --- | --- |
| R1 | lite 镜像超出 56 KiB（只读资源 11.35 KB 与裁剪收益同量级；05 实测预期余量 7–9.8 KB，但保守情景 S1 仅 2.07 KB） | 无法沿用现 Bootloader/产线布局 | P2 先做真实构建；门槛 ≤51,609 B（10%）/≤52,350 B（8.7%）；不足按 §5.8 后备（做好“固定组件表+复用绘制”逼近 S2 收益 > 渲染器重写 > 日历表下沉 > 字模裁剪 > 推迟 GLY1） |
| R2 | **现场 Bootloader 不一定是 8 KiB 数据区版本** | 若旧 Bootloader 把 0x27000 当 DFU 缓存区，OTA 会擦用户数据 | 发布前读回 UICR/BLD1/配对 SHA 核对；产线统一 SWD 烧写 8k 组合；不满足先升级 Bootloader |
| R3 | 共享文件（GUI.c/epd_panel.h/UC8179.c）改动影响旧固件 | 旧固件回归 | `GUI_LITE` 条件编译默认 0 + 双构建 CI 门禁；必要时 lite 独立派生文件 |
| R4 | 内置 Flash 擦写与 SoftDevice 异步 API 的掉电原子性 | 配置/标注丢失、启动卡死 | A/B 追加日志 + 页头最后写 + CRC 回读 + 掉电注入测试；写只在主循环、写前喂狗 |
| R5 | Flash 写/擦阻塞 ≤90 ms 造成 BLE 连接事件丢失 | 偶发断连 | 只在空闲窗口写；避免传输/刷新期间写；必要时延长连接间隔 |
| R6 | 无硬件实测的功耗/电池寿命估算失真 | 产品标称寿命不可信 | §9.5 测量计划；发布前必须实测 |
| R7 | RC 漂移导致离线日期/翻页时刻偏差 | 日历显示错误 | 软件 ppm 补偿 + 要求定期 BLE 校时；必要时加 LFXO |
| R8 | 图片模式复位/掉电后空白或旧图误导 | 体验问题 | 启动回退日历降级页（§6.5/§7.2）；网页提示“图片不可恢复” |
| R9 | 旧网页连 lite 设备误操作 | 兼容性投诉 | 能力位 + 错误桩 + 发布说明；旧网页不阻塞连接 |
| R10 | 低电阈值基于 VDD 测量的硬件假设 | 过放/误判 | 硬件确认 ADC 采样点；连续两次一致才生效 |
| R11 | 删除外置 Flash 后板上残留芯片漏电/悬空 CS | 待机电流偏高 | BOM 不贴片（推荐）；或 CS 上拉/软件驱动高电平；实测对比 |
| R12 | 8 KiB 可变区容量不足 | 标注/字模受限 | 容量上限写入文档（§5.3.3）；GLY1 ≤1,024 B、HOL1 ≤512 B；v1.1 可把 ANNO 降 32 条换 GLY 容量/寿命 |
| R13 | 网页改造量大（main.js 103 KB + 资源链路 ~480 KB） | 进度风险 | lite profile 最小侵入（入口裁剪 + 复用传图模块）；先加新测再删旧测；分阶段 P5 |
| R14 | GLY1 覆盖表查字/缺字回退实现复杂 | 标注显示错误/回归 | 复用现有 `u8g2_font` 占位逻辑与 `font_builder` 记录格式；P3.5 可独立开关；容量预检在网页侧 |
| R15 | 年度节假日固化/更新链路 | 次年“班/休”过期 | HOL1 网页年度更新 + 内置当年默认；发布说明 |
| R16 | OTA 不迁移旧外置数据 | 升级后配置/标注丢失 | 网页 DFU 前备份、DFU 后重发；发布说明（§5.9） |
| R17 | LTO 二次优化/Keil AC6 与 GCC 体积差异 | 预算偏差 ±1.7 KB | 以真实构建为准；双工具链分别验收；预留 ≥4 KiB 余量 |


### 14.3 待验证的技术假设（来自并行输入的 ★/[未验证] 项）

- 面板全刷时间/电流、DSLP 电流、System ON 基础电流、广播事件电荷、单次传图会话电荷（★ 必须硬件实测）。
- nRF52811 Flash 真实耐久/擦写时间；`sd_flash_page_erase/write` 在 S112 下对 0x27000 区的写入权限（原型阶段实机写一次验证）。
- 现场 Bootloader 的 `app_data_bytes`/DFU 区域（必须读回核对）。
- UIR2 过滤后固定组件表的实际字节数/渲染结果；金图需按新布局重出。
- 图片传输在 MTU 247/连接参数下的实际时长与失败率；RLE 实际收益。
- 8 KiB 内日志页擦除对 BLE 连接稳定性的影响（`sd_flash_*` 阻塞窗口）。
- `APP_VERSION=0x50` 与现场版本/DFU 降级防护的实际兼容性（取决于 Q7/Q8）。
- 05 的 S1/S2/S3 情景来自符号/指令级归因 + 一次内置字模实验，**尚未做“删除文件真构建”的 lite 原型**；建议冻结前补该实验（每次约 25 s）把预期换成实测。
- Keil AC6 比 GCC 小约 1.7 KB，需独立构建验证。

---

## 15. 附录

### 15.1 关键数据出处

| 数据 | 出处 |
| --- | --- |
| 基线 BIN 55,932 B / 57,344 B、静态 RAM 9,452+2,048 / 15,656 | `_build/nrf52811_xxaa.out` 重建 + `tools/check_flash_budget.py` |
| 内置 Flash 分区（SD 100 KiB / app 56 KiB / 8 KiB 数据区 / Bootloader 20 KiB / settings 8 KiB） | `docs/internal-flash-8k-20261008.md`、`SDK/.../gcc_nrf52.ld`、`Keil/EPD-nRF52-ac6.sct` |
| `NRF_DFU_APP_DATA_AREA_SIZE=8192`、BLD1 `app_data_bytes=8192`、DFU 单 Bank 原地更新 | `SDK/17.1.0_ddde560/dfu/sdk_config.h:1287`、`nrf_dfu_types.h`、`nrf_dfu_utils.c`、`tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex`、`_build/...-release.json` |
| 外置 Flash 分区与默认资源体积（fonts 9,634 / calendar 1,480 / ui 2,585 等） | `EPD/storage/resource_layout.h`、`output/external-resources-r1-20261105-234543/` |
| 基础字模 BIN 4,315 / 4,830 / 389、CAL1 body 1,164 B、UIR2 2,541 B（46 组件，mode1 10 个） | `html/resources/fonts/*.bin`、`tools/dist/*.bin`、`resources/ui-layout.json`、`_build/host_tests/ui_render/*` |
| 标注记录格式/上限（ANNO v1：16 B 头 + 64×16 B） | `GUI/calendar_annotations.h` |
| 传图协议/MTU/RLE/块数 | `EPD/service/epd_service_transfer.c`、`html/js/ble_transfer.js`、`SDK/.../sdk_config.h:10081-10083` |
| 时间/漂移/ppm（−298 ppm ≈25.7 s/天） | `docs/clock-drift-20261023.md`、`main.c:128` |
| 广播现状（实际 250 ms、120 s 超时、唤醒脚/SYSTEMOFF） | `main.c:70-73,384-392,597-621,1032-1115` |
| 模式/刷新/局刷现状 | `EPD/service/EPD_service.c`、`EPD/app/epd_refresh_policy.c`、`EPD/app/epd_clock_refresh.c` |
| nRF52 Flash 10,000 次擦写/页、sd_flash 对齐/阻塞语义 | DevZone 15408/11357、`SDK/.../nrf_soc.h:863-930`（nRF52811 具体值待实测） |
| 裁减/省电/时间/刷新细节 | `docs/design-inputs/01-firmware-trim-power.md` |
| 存储布局/寿命/预算细节 | `docs/design-inputs/02-internal-flash-storage.md` |
| 日历/字模/传图细节 | `docs/design-inputs/03-calendar-image-pipeline.md` |
| 协议/网页契约细节 | `docs/design-inputs/04-protocol-web-contract.md` |
| 真实体积归因/预算 | `docs/design-inputs/05-flash-size-spike.md`（已实测：符号归因 + 内置字模实验 + S1/S2/S3 情景） |

### 15.2 相关文件索引

- 固件入口/调度：`main.c`、`EPD/service/*`
- 面板驱动/HAL：`EPD/hal/EPD_driver.c`、`EPD/hal/epd_panel.h`、`EPD/driver/UC8179.c`
- 应用策略：`EPD/app/*`、`EPD/board/*`
- 存储：`EPD/storage/*`
- 渲染/字库/日历：`GUI/*`
- 网页：`html/`（`js/main.js`、`js/ble_transfer.js`、`js/calendar_annotations.js`、`js/font_builder.js`、`js/ui_tools/*`）
- 工具/构建：`Makefile.nRF52_linux`、`build.bat`、`tools/resource_pack.py`、`tools/dfu_release.py`、`tests/`
- 历史设计：`docs/epd-architecture-20261104.md`、`docs/todo-calendar.md`、`docs/ble-protocol.md`、`docs/internal-flash-*.md`

### 15.3 术语

| 术语 | 含义 |
| --- | --- |
| lite 固件 | 本项目新增的“内置 Flash、日历+传图、无时钟、无局刷、低功耗”固件变体 |
| CAL1 / FPK1 / ANNO / UIR2 / ERS | 日历资料 / 字模 / 标注记录 / UI 布局 / 外置资源包 格式 |
| 内置日志（IL） | 8 KiB 应用数据区中的 A/B 双页追加日志（`NVS1` 页头 + `NSC1` 记录头） |
| GLY1 / HOL1 | 子集字模包 / 年度节假日覆盖包（`0x25` slot2/slot3） |
| T1 / T2 | 无时钟模式下的两种时间实现：30 s 慢拍（离线跨日）/仅 BLE 校时（T2 可配置） |
| P0/P1/P2 | 广播功耗 profile：常连 / 按需 / 周期窗口 |
| 能力位（CAP） | 4 B 版本特征中的 16 位能力位图，网页据此判定 lite 与具体功能 |
