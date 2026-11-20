# lite 固件 BLE 协议与网页控制台契约（设计输入 04）

> 任务：`task-4`（协议/网页章节权威输入）｜分支 `dev`｜基线 commit `cd426a1`（工作区干净）
> **2026-11-10 增量**：已按 `docs/design-inputs/02-internal-flash-storage.md` §3.5 与 Lead 草案 D11 修正——GLY1 协议上限 4,080→**1,024 B**（v1.1；8 KiB 日志物理硬上限 1,186 B）、**v1.0 不启用 GLY**、提交语义改为 20 B 记录头 + commit 字（BEGIN 不物理擦页）、LBL1 不采用；见 §2.4.4/§2.4.5/§2.4.8/§7。
> 目标固件：lite = 仅「日历 + 传图」、数据全放内置 Flash（禁用外置 Flash）、无时钟模式（模式集合只剩 图片/日历）、无局刷（仅全刷）、省电优先
> 分析方式：只读源码/文档/测试；未编译、未跑网页测试；未修改任何固件、网页、配置或测试文件
> 约定：本文所有数字均给出来源（`相对路径:行号`）。凡源码/文档无法直接证明的数字（实测耗时、电流、压缩率、工作量）一律标注 **「假设 / 未验证」**；「需要 Lead 决策」的项集中在 §7。

---

## 0. TL;DR（详细论证见后文）

1. 现状协议 = 19 个命令 opcode（`EPD/service/epd_protocol.h:4-24`）+ 9 种二进制通知/ACK（`epd_protocol.h:26-35`）+ 5 类文本/配置通知（`mtu=/t=/v=/14B 配置/ble_log 调试串`）。
2. lite 保留 16 个旧 opcode 并**新增 1 个命令 `0x25 LITE_DATA` + 1 个通知 `0xAC`**；删除 3 个命令（`0x00 SET_PINS`、`0x21 SET_WEEK_START`、`0x26 RESOURCE`，其中 `0x26` 内部 12 个 op 一并删除）。`0x25` 承载 ANNO/GLY1/HOL1 三类小数据；其中 **GLY1 为 v1.1、HOL1 可后续启用，v1.0 不启用 GLY**（Lead D11）。
3. 传图链路（`0x30/0x31/0x32` + RLE + CRC16 + 块 ACK + 整层重试）**原样保留**，是 lite 的核心价值链路；`SET_TIME/SYNC_TIME_SILENT/SET_MODE(0/1)/INIT/CLEAR/REFRESH/SLEEP/GET_CONFIG/SET_CONFIG/SYS_RESET` 保留。
4. 版本方案：`APP_VERSION` 建议升到 `0x30`（与 Lead 草案 `docs/lite-firmware-design-20261110.md:18,210` 一致，见 §3.1；备选 `0x22`/`0x40`），`NEW_WEB_MIN_FIRMWARE_VERSION` **保持 0x21 不变**；版本特征值从 1 B 扩为 4 B：`[APP_VERSION, PROTO_GEN=2, CAP_LO, CAP_HI]`，用 16 位能力位图做 lite 判定，**不再用版本号做功能判定**。
5. GATT 服务/特性 UUID 与 ATT MTU 全部不变（MTU 配置 247 → 特征值可用长度 244，`SDK/17.1.0_ddde560/sdk_config.h:10081-10083`、`EPD/service/EPD_service.h:62`）。
6. 800×480 BWR 两平面 96,000 B：MTU 247 下 **每平面 204 块、两平面 408 块**；RLE **不改变块数**、只减少每包空口字节，典型传图 3–7 s（1 包/15 ms 事件最坏约 7 s，30 ms 连接间隔约 13 s），**假设**。
7. 网页需删除约 480 KB 资源/待办/外置资源代码（`html/js` 合计 782,619 B）；**v1.0 约 7–10 人日**，v1.1 再 +3–5 人日（`glyph_upload.js` + `0x25` 客户端），合计 **10–15 人日（1 人约 2–3 周，假设）**。
8. 旧网页连接 lite 设备：传图/标注/校时/日期模式可用；资源、待办、时钟按钮失败（建议固件对 `0x26` 回一条 4 B 错误通知实现快速失败）。新网页连接旧设备：因读不到 lite 能力位，提示改用旧网页，不发命令。
9. **存储硬约束（任务 02 权威，已并入 §2.4）**：GLY 4,080 B 在 8 KiB 区**不可实现**（双副本 8,200 B > 全区）→ v1.1 协议上限 **1,024 B（≈28 汉字）**、物理硬上限 1,186 B；记录头 20 B + commit 字（BEGIN 写 pending 不擦页、COMMIT 写 `commit=0` 原子提交）；v1.1 镜像 52.6–53.6 KB（余量 6.6–8.3% < 10%）需先回收 1.5–2 KB，且建议 ANNO 64→32 条（寿命 5.5→11 年）。

---

## 1. 现状协议盘点

### 1.1 传输层与 GATT 事实

| 项 | 现状 | 出处 |
| --- | --- | --- |
| 自定义服务 | 128 位基础 UUID + `0x0001` | `EPD/service/EPD_service.h:54-57` |
| 命令/数据特性 | `0x0002`，属性 `write + write_wo_resp + notify`，`SEC_OPEN` | `EPD/service/EPD_service.c:705-723` |
| 版本特性 | `0x0003`，只读 1 字节 `APP_VERSION` | `EPD/service/EPD_service.c:725-735`、`EPD/service/EPD_service.h:58` |
| Web 侧 UUID | `62750001-…` / `62750002-…` / `62750003-…` | `html/index.html` 无、见 `html/js/main.js:1734,1749,1810` |
| SDK ATT MTU 上限 | `NRF_SDH_BLE_GATT_MAX_MTU_SIZE 247` | `SDK/17.1.0_ddde560/sdk_config.h:10081-10083` |
| 有效可用长度 | `max_data_len = att_mtu_effective - 3`；247−3 = **244** | `main.c:764-770`、`EPD/service/EPD_service.h:62` |
| 连接时初值 | 先按 ATT 默认 23 → 20 B；MTU 交换完成后改 244 | `EPD/service/EPD_service.c:218-221`、`main.c:764-770` |
| Data Length Extension | `NRF_SDH_BLE_GAP_DATA_LENGTH 251` | `SDK/17.1.0_ddde560/sdk_config.h:10048-10054` |
| 连接间隔（外设偏好） | min 7.5 ms / max 15 ms，slave latency 6，监督超时 ~4000 ms | `main.c:81-93` |
| 事件长度 | `NRF_SDH_BLE_GAP_EVENT_LENGTH 6`（7.5 ms） | `SDK/17.1.0_ddde560/sdk_config.h:10074-10078` |
| PHY | 连接后接受 `BLE_GAP_PHY_AUTO`（可上 2M） | `main.c:662-675` |
| 广播 | 名称 `NRF_EPD_xxxx`、1 s 间隔、120 s 超时；广播只带名称；服务 UUID 在 scan response | `main.c:68-72`、`EPD/service/epd_advertising.c:52-91` |
| 安全 | 不配对（`PAIRING_NOT_SUPP`），写/通知均 `SEC_OPEN` | `main.c:677-687`、`EPD/service/EPD_service.c:716-721` |

> 结论：lite 不需要改 GATT 结构；只需把版本特征值 `max_len` 从 1 扩到 4（向后兼容，旧网页只用第 0 字节，`html/js/main.js:1811-1814`）。

### 1.2 命令表（现状全量，按 opcode 排序）

字段：请求长度均含命令字节 `[0]`；“处理上下文”指 BLE 写事件 ISR 还是主循环命令队列。紧急命令集合见 `EPD/service/epd_cmd_policy.h:11-21`；普通队列单槽上限 16 B（`EPD/service/EPD_service.h:78-79`）。

| opcode | 名称 | 请求长度 | 语义 | 处理上下文 | 回复/通知 | 网页调用点 |
| --- | --- | --- | --- | --- | --- | --- |
| `0x00` | SET_PINS | 8–9 B | 改 SPI 引脚映射并重开 GPIO、写配置 | 普通队列 | 无 | `main.js:541`（debug 设置驱动） |
| `0x01` | INIT | 2–3 B `[01, model, token]` | 初始化面板；登记后由主循环执行；回传 MTU/时间/电压 | 紧急（仅登记） | `0xA6` 5 B + 文本 `mtu=/t=/v=` | `main.js:542,835,1851` |
| `0x02` | CLEAR | 1–3 B `[02, refresh_flag, token]` | 全屏清屏（内部先切图片模式再 `clear`） | 普通队列 | `0xAB` 4 B（带 token 时） | `main.js:663` |
| `0x03` | REFRESH | 1–3 B `[03, 0, token]` | 面板全刷；传图后触发 | 普通队列 | `0xAB` 4 B（带 token 时） | `main.js:902` |
| `0x04` | SLEEP | 1 B | 面板进睡眠、释放面板实例 | 普通队列 | 无 | `main.js:930`（刷新确认后，写无响应） |
| `0x20` | SET_TIME | 5–7 B | 校时（BE32 UTC + int8 时区 + 可选模式）；限频 10 s；立即刷新 | 普通队列 | 无 | 当前新网页不再调用（改 SET_MODE），仅旧流程/测试 |
| `0x21` | SET_WEEK_START | 2 B | 周起始日 0–6，写配置 | 普通队列 | 无 | 新网页不调用（周起始并入 SET_MODE） |
| `0x22` | SET_MODE | **固定 9 B** `[22, mode, token, week, utc_be32, tz]` | 原子切模式 + 校时 + 立即刷新 | 普通队列 | `0xAA` 4 B | `main.js:578-600` |
| `0x23` | SYNC_TIME_SILENT | 5–6 B | 只校时不刷新 | 普通队列 | 文本 `t=`、`mtu=`（见 `epd_service_cmd.c:283-291`） | `main.js:623-632` |
| `0x24` | SET_ANNOTATIONS | 2 B（读/清）或 6+N（写，N≤238） | 日历标注写入/回读/清除；分片 offset/total | 紧急（ISR 直收） | `0xA2` 分片、`0xA8` 分区 3 | `calendar_annotations.js:646,699,727` |
| `0x26` | RESOURCE | 3+N（N≤241） | 外置 Flash 资源会话（op 0–11，见 §1.7） | ISR 直收 + 主循环处理 | `0xA7` | `resource_installer.js` 等 |
| `0x30` | WRITE_BLOCK | 8+N（N = length−8，MTU 247 时 ≤236） | CRC 分块写面板 RAM / RLE 块 | 紧急（ISR 直收） | `0xA0` 4 B | `ble_transfer.js:258-308` |
| `0x31` | QUERY_STATUS | 1 B | 查询本层传输状态 | 紧急（ISR） | `0xA1` 7 B | `ble_transfer.js:180-217` |
| `0x32` | RESET_TRANSFER | 2 B | 清传输上下文 + 新 session | 紧急（ISR） | 无 | `ble_transfer.js:223-246` |
| `0x90` | SET_CONFIG | 2–15 B（cmd + 1..14 B） | 整包配置写入（14 B 布局）+ 写 Flash + 全刷 | 普通队列 | `0xA8` 分区 2；无独立 ACK | 仅 `main.js:481` 脏标记引用（新网页不主动发） |
| `0x91` | SYS_RESET | 1 B | MCU 复位（断开连接） | 紧急 | 断连 | `main.js:681` |
| `0x92` | SYS_SLEEP | 1 B | MCU `sleep_mode_enter()` | 紧急 | 无 | 无网页调用 |
| `0x93` | GET_CONFIG | 2 B `[93, token]` | 回读已持久化 14 B 配置 | ISR 登记 + 主循环回 | `0xA9` 17 B | `main.js:260`（迁移导出） |
| `0x99` | CFG_ERASE | 1 B | 擦配置（防抖：tombstone 提交完成后复位） | 紧急 | 复位 | 无网页调用 |

模式枚举与合法性：`GUI/GUI.h:7-14`（0 图片 / 1 日历 / 2 分屏时钟 / 3 全屏时钟 / 4 待办+日历 / 5 全屏待办），合法性 `mode <= 5`（`EPD/service/epd_cmd_policy.h:112-116`）。

### 1.3 通知 / ACK 全量

| 首字节 | 长度 | 方向 | 语义 | 出处 |
| --- | --- | --- | --- | --- |
| `0xA0` | 4 B | 设备→网页 | 块 ACK：`[A0, block_id LE16, status]`；status 0 OK / 1 CRC / 2 非法 / 3 从 0 重传 | `epd_service_transfer.c:90-93`、`epd_cmd_policy.h:51-55` |
| `0xA1` | 7 B | 设备→网页 | 传输状态：`[A1, total LE16, received LE16, session, active]` | `epd_service_transfer.c:101-116` |
| `0xA2` | 5+N | 设备→网页 | 标注回读分片：`[A2, offset LE16, total LE16, data]` | `epd_service_cmd.c:336-376`、`GUI/calendar_annotations.h:46-47` |
| `0xA6` | 5 B | 设备→网页 | INIT 完成：`[A6, token, result(0/1), L u16LE]` | `EPD_service.c:362-367` |
| `0xA7` | 4+N | 设备→网页 | 外置资源应答 `[A7, op, token, result, ...]`（lite 只保留错误桩，见 §2.3） | `resource_protocol.h`、`docs/ble-protocol.md:185` |
| `0xA8` | 12 B | 设备→网页 | 记录提交：`[A8, partition, result, 0, revision u32LE, data_crc32 u32LE]`（分区 2=配置、3=标注） | `epd_service_control.c:142-173` |
| `0xA9` | 17 B | 设备→网页 | 配置回读：`[A9, token, result, epd_config_t 14B]` | `epd_service_control.c:175-190` |
| `0xAA` | 4 B | 设备→网页 | 模式确认：`[AA, token, result, mode]` | `epd_service_control.c:110-123` |
| `0xAB` | 4 B | 设备→网页 | 显示完成：`[AB, token, result, CLEAR/REFRESH]` | `epd_service_control.c:110-123`、`epd_service_cmd.c:203-234` |
| 文本 | 变长 | 设备→网页 | 初始 `14 B` 原始配置包；`mtu=<n>` / `mtu=<n> rle=1`；`t=<unix>`；`v=<mV>` | `epd_service_control.c:62-106,209-227`、`EPD_service.c:356-360` |
| 文本 | ≤80 B | 设备→网页 | 调试日志重定向 `ble_log()`：`[SYS]:mtu=..`、`[CMD]:xx/len`、`[EPD]:init/draw/refresh=..` 等 | `main.c:861-913`、`EPD_service.c:569-571,609` |

通知序号约定：CCCD 打开后按 `initial_notify` 顺序发 1=配置（14 B 原始）、2=`mtu=`、3=`v=`（`EPD_service.c:600-623`、`epd_service_control.c:209-227`）。网页必须按前缀解析而非依赖顺序（`main.js:1579-1611`），因为调试串可能插队。

**设备名不是通知**：设备名只在 GAP 广播中（`main.c:68,419-444`），固件渲染时用 `sd_ble_gap_device_name_get` 填入 GUI `ssid`（`EPD/service/epd_service_display.c:229-235`）。lite 不需要新增“设备名通知”。

### 1.4 时序与超时（网页 + 固件）

| 环节 | 超时/重试 | 出处 |
| --- | --- | --- |
| INIT 完成确认 | 网页等 30,000 ms | `main.js:493` |
| SET_MODE 确认 | 网页等 45,000 ms | `main.js:494` |
| CLEAR/REFRESH 确认 | 网页等 90,000 ms | `main.js:495` |
| GET_CONFIG 回读 | 网页等 30,000 ms | `main.js:261` |
| 标注回读 | 网页 4,000 ms | `calendar_annotations.js:641-643` |
| 标注提交确认 `0xA8` | 网页等 30,000 ms | `calendar_annotations.js:45` |
| 传图状态查询 | 2,000 ms | `ble_transfer.js:180-197` |
| 传图分层结算 | 150 ms 静置后查询 | `ble_transfer.js:18,479` |
| 传图整层重试 | 3 轮，每轮从块 0 开始 | `ble_transfer.js:16,427-507` |
| GATT 响应栅栏 | 每 N 块一次写响应（默认 20，夹 1–100） | `ble_transfer.js:346-351`、`html/index.html:225-226` |
| 设备端传图空闲清理 | 30 s 无活动清 transfer_ctx | `EPD/service/EPD_service.c:90,392-398` |
| 设备端标注接收超时 | 10 s | `EPD/service/EPD_service.c:89,869-873` |
| SET_TIME 限频 | 10 s（只挡时间） | `epd_service_cmd.c:31-32,255-263` |
| 外置资源会话空闲 | 60 s（lite 删除） | `docs/ble-protocol.md:217` |
| 维修 ENTER 忙重试 | 250 ms 间隔、预算 90 s | `docs/ble-protocol.md:195`、`html/js/font_sync.js:15` |
| 通知拥塞 | `0xA0/0xA1` 单槽 latest-wins，主循环补发 | `epd_service_transfer.c:52-79,271-294`；`EPD_service.h:114-118` |

### 1.5 传图链路（lite 必须原样保留的核心）

包格式（`0x30`，`epd_service_transfer.c:118-242`）：

```
[0]=0x30  [1..2]=block_id:u16LE  [3..4]=total_field:u16LE  [5]=cfg
[6..6+N-1]=payload（原文或自包含 RLE 流）  [最后 2 B]=crc16:u16LE
```

- `total_field` 低 15 位 = 真实块数（1–512），bit15 = 本块是 RLE（`epd_service_transfer.c:151-155`）；每块独立决定，同一层可混用（`ble_transfer.js:456-464`）。
- `cfg` 高半字节 `0x0`=本层首块（发写 RAM 命令）/`0xF`=后续；低半字节 `0xF`=黑白层 / `0x0`=红层（`ble_transfer.js:269-279`、`docs/ble-protocol.md:233`）。
- `crc16` = CCITT 反射（poly `0x8408`、初值 `0xFFFF`），覆盖本块 payload（`epd_service_transfer.c:41-50`、`ble_transfer.js:82-91`）。
- 顺序流：出现空洞/CRC 错/非法块号 → `0xA0 status=3/1/2`，客户端整层从块 0 重传（`epd_cmd_policy.h:89-104`、`epd_service_transfer.c:175-211`）。
- 打开图片模式：当前处于日历模式或面板已睡时，**首块可能先回 RESTART**，由主循环完成面板 init（数十 ms～最坏约 1 s）后从块 0 重传即可（`epd_service_transfer.c:130-149`、`EPD_service.c:264-311`、`docs/ble-protocol.md:236`）。
- RLE 编解码契约：repeat `0x80|(count-3)`（3–130）+1 B；literal `count-1`（1–128）+count B；每块自包含；设备解压缓冲仅 236 B（`html/js/rle.js:27-160`、`EPD/service/epd_rle.h:19-35`）。
- RLE 能力通告：INIT 后 `mtu=<n> rle=1` 后缀；旧固件无后缀时网页必须走原文（`epd_service_control.c:59-73,101-106`、`main.js:1581-1591`、`ble_transfer.js:359-363`）。
- 块上限：`EPD_BLOCK_MAX_COUNT 512`；800×480 单平面 48,000 B 要求 payload ≥94 B（`epd_cmd_policy.h:55,72-87`）；网页端下限 `EPD_MIN_DATA_LEN_FOR_FULL_PLANE = 110`（`main.js:602-621`）。
- 层完成后：`0x31` 查询状态 → 校验 session/total/active → 缺块则整层重发；两层（黑/红）各自独立 session（`ble_transfer.js:382-508`）。
- 传图完成后：网页发 `0x03 REFRESH` 等 `0xAB`，再发 `0x04 SLEEP`（写无响应、失败只记日志），`main.js:894-932`。

### 1.6 标注链路（现状，lite 保留格式）

- 命令 `0x24`（`epd_service_cmd.c:336-376`）：`[1]=0` 写（`[2..3]=offset LE16`、`[4..5]=total LE16`、`[6..]=data`）、`=1` 清空、`=2` 回读。
- 二进制：16 B 头（magic `ANNO` = `0x4F4E4E41`、version=1、record_size=16、count u16LE、reserved[8]=0）+ `count × 16 B` 记录（year u16LE、month、day、flags、label_len、label utf8[9]、reserved）；最多 64 条、label ≤9 字节、总长 ≤1040 B（`GUI/calendar_annotations.h:8-28,42-44`、`calendar_annotations.js:1-20,495-550`）。
- flags：bit0=present、bits1–2 字号（0 跟随/1 小号 9/2 大号 12）、bits3–4 颜色（0 黑/1 白/2 红）、bit5=位置（0 日期下方/1 右上角）（`calendar_annotations.js:101-119`）。
- 回读：设备以 `0xA2` 分片推送，每片数据 ≤ `max_data_len−5` = 239 B，1040 B 约 5 片（`EPD/app/calendar_annotations_tx.c:39-74`；`max_data_len` 由 `EPD/service/EPD_service.c:525` 传入）。
- 提交：写满后落盘并回 `0xA8` 分区 3（含 revision + 业务 CRC32），网页等 30 s（`calendar_annotations.js:665-713`）。
- 网页分片写：`chunk = mtu−6`，MTU 247 时 238 B → 5 片（`calendar_annotations.js:688-706`）。
- 现状落盘 = 外置 Flash 分区 3（`resource_layout.h:12-14`）；lite 改内置 Flash，但**线上格式与 `0xA2/0xA8` 语义不变**。

### 1.7 外置资源协议 `0x26`（lite 全删）

请求 `26 op token ...`，通知 `A7 op token result ...`；多字节小端；停等（收到匹配 op/token 才发下一包）；MTU 247 时数据上限 L=244（`docs/ble-protocol.md:183-221`、`EPD/service/resource_protocol.h:6-15`）。

| op | 名称 | lite 处置 | 说明 |
| --- | --- | --- | --- |
| 0 | STATUS | 删 | 16 B：能力位/ABI/活动分区/会话/已落盘/容量 |
| 1 | READ | 删 | 读外置 Flash |
| 2 | BEGIN | 删 | 分区/长度/CRC32/revision |
| 3 | DATA | 删 | 顺序同步写 |
| 4 | COMMIT | 删 | 整包 CRC + 有效标记 |
| 5 | ABORT | 删 | 放弃事务 |
| 6 | ENTER | 删 | 维护会话（MIG1） |
| 7 | LEAVE | 删 | 重载并激活资源 |
| 8 | RUN_OFFLINE | 删 | 校验后断连运行 |
| 9 | VERIFIED_METADATA | 删 | 完整 CRC 元数据 |
| 10 | BUFFERED_DATA | 删 | 页聚合写 |
| 11 | ERASE | 删 | 按 4 KiB 扇区擦除 |

旧能力位 `RESOURCE_CAP_WRITE/ACTIVATE/OFFLINE/LARGE_PACKETS/VERIFY/BUFFERED_WRITE/ERASE = 1/2/4/8/16/32/64`（`EPD/service/resource_protocol.h:7-15`）只存在于 `0xA7` 应答内部；`0x26` 删除后这些位自然消失，**不与新能力位复用**。

### 1.8 校时 / 模式 / 显示完成 / SLEEP / 系统 / DFU

- `SET_TIME 0x20`：`[1..4]` BE32 UTC 秒 + `[5]` int8 时区（默认 +8）+ `[6]` 可选模式；限频 10 s 只挡时间，模式仍生效；立即刷新（`epd_service_cmd.c:246-281`、`docs/ble-protocol.md:88-101`）。
- `SYNC_TIME_SILENT 0x23`：只写时间戳，回 `t=` 与 `mtu=`（`epd_service_cmd.c:283-291`）。网页连接后自动发（`main.js:1859-1862`）。
- `SET_MODE 0x22`：9 B 原子请求，设备回 `0xAA`；result=0 表示“已接受并安排刷新”，不代表物理刷新结束；result=2 忙（`epd_service_cmd.c:386-424`、`docs/ble-protocol.md:109-128`）。
- 显示完成 `0xAB`：`CLEAR/REFRESH` 3 B 请求才有；在驱动调用与 BUSY 等待返回后由主循环排队发送；result 0 完成、2 忙、5 初始化失败/BUSY 中止/超时（`epd_service_cmd.c:203-234`、`epd_service_control.c:110-123`、`docs/ble-protocol.md:82-86`）。
- `SLEEP 0x04`：面板睡眠并释放面板实例（`epd_service_cmd.c:236-244`）。网页在图片刷新确认后发一次（`main.js:927-932`）。
- `SYS_RESET 0x91` / `SYS_SLEEP 0x92` / `CFG_ERASE 0x99`：复位 / SYSTEMOFF / 擦配置（`epd_service_cmd.c:439-457`）。
- DFU：**Buttonless Secure DFU**，独立服务，不占 EPD 自定义 opcode（`main.c:234-320,404-407,1077`）；签名/降级防护由 Bootloader 配置决定（`tools/dfu_release.py:430-440`）。网页 DFU 目前被硬关闭：`WEB_DFU_ENABLED = false`（`main.js:185`，`html/index.html:47`），`dfu.html` 仍保留实现（`html/js/dfu.js:4-8` 使用 Nordic DFU UUID + `0xFE59`）。
- 调试日志：`ble_log()` 通过 EPD 通知把 `[SYS]/[CMD]/[EPD]` 文本发到网页（`main.c:861-913`、`EPD_service.c:569-571`）。这是现状协议里未被 `docs/ble-protocol.md` 明确描述的一类“隐形通知”，lite 建议默认关闭（见 §5.6 / §2.2）。

### 1.9 14 B 配置布局（线上事实）

`epd_config_t`（`EPD/board/EPD_config.h:12-29`），14 字节：

| 偏移 | 字段 | lite 处置 |
| --- | --- | --- |
| 0–6 | mosi/sclk/cs/dc/rst/busy/bs 引脚 | 固定板级常量，写忽略、读回固定值 |
| 7 | model_id | 固定 lite 面板，写忽略 |
| 8 | wakeup_pin | 保留（省电策略，任务 01） |
| 9 | led_pin | 保留/固定 |
| 10 | en_pin | 保留/固定 |
| 11 | display_mode | **保留，仅允许 0/1** |
| 12 | week_start | **保留，0–6** |
| 13 | full_refresh_minutes | lite 无时钟/局刷 → 固定 0（忽略） |

初始通知直接发这 14 B（无包头），见 `epd_service_control.c:209-213`；`GET_CONFIG` 回 `0xA9`（17 B）。lite 继续用同一 14 B 布局可让旧网页、迁移导出、测试零改动（代价仅 11 B 无意义字段）。

---

## 2. lite 协议子集设计

### 2.1 保留 / 删除 / 新增 opcode 总表

| opcode | 名称 | lite | 理由 |
| --- | --- | --- | --- |
| `0x00` | SET_PINS | **删** | 面板/引脚编译期固定；旧网页 debug 设置会静默无效，但随后 INIT 正常 |
| `0x01` | INIT | 保留 | 连接握手、MTU/时间/电压回传、`0xA6` token 确认；图片模式入口依赖 |
| `0x02` | CLEAR | 保留 | 维护/换图前清屏；仅全刷，符合 lite |
| `0x03` | REFRESH | 保留 | **传图完成后的唯一全刷入口** |
| `0x04` | SLEEP | 保留 | 传图刷新后省电关键动作 |
| `0x05..0x1F` | — | 未用 | 不定义 |
| `0x20` | SET_TIME | 保留 | 旧网页/测试兼容；校时正式路径已是 `0x23/0x22` |
| `0x21` | SET_WEEK_START | **删** | 周起始已并入 `SET_MODE` 第 3 字节与 `SET_CONFIG` 第 12 字节；省一条命令分支 |
| `0x22` | SET_MODE | 保留（仅 0/1） | 日历/图片两模式切换；`2/3/4/5` 回 `0xAA result=1/6` |
| `0x23` | SYNC_TIME_SILENT | 保留 | 连接后自动校时，不触发刷新（省电） |
| `0x24` | SET_ANNOTATIONS | 保留 | 标注写入/回读/清除；格式不变 |
| `0x25` | **LITE_DATA（新）** | **新增** | 轻量用户数据：ANNO / GLY1（v1.1）/ HOL1；见 §2.4 |
| `0x26` | RESOURCE | **删**（保留 4 B 错误桩） | 无外置 Flash；错误桩让旧网页 5 s 超时变快速失败 |
| `0x30/0x31/0x32` | WRITE_BLOCK / QUERY_STATUS / RESET_TRANSFER | 保留 | 传图核心链路 |
| `0x90` | SET_CONFIG | 保留（精简语义） | 只应用 mode/week；引脚/型号/全刷间隔忽略；14 B 兼容布局 |
| `0x91` | SYS_RESET | 保留 | 重启/恢复 |
| `0x92` | SYS_SLEEP | 保留 | SYSTEMOFF 省电路径（可选，网页暂不调用） |
| `0x93` | GET_CONFIG | 保留 | 迁移导出、网页回读 |
| `0x99` | CFG_ERASE | 保留 | 出厂恢复（连同标注/字模一起清） |
| `0x94..0x98,0x9A+` | — | 未用 | 不定义 |
| 通知 `0xA0/0xA1/0xA2/0xA6/0xA8/0xA9/0xAA/0xAB` | 全部保留 | 语义不变 |
| 通知 `0xA7` | 仅保留错误桩 | 4 B `[A7, op, token, 6]`（`RS_INCOMPATIBLE`） |
| 通知 `0xAC` | **新增** | `0x25` 的应答（见 §2.4） |

删除合计 **3 个命令**（`0x00/0x21/0x26`，其中 `0x26` 内部 12 个 op 一并删除），保留 **16 个旧 opcode**，新增 **1 个命令 + 1 个通知**（旧命令总数 19 = 保留 16 + 删除 3）。

### 2.2 保留命令的 lite 语义与实现微调

1. **INIT `0x01`**
   - 请求仍是 `[01, model, token]`；`model` 字节忽略（固定编译期面板），但 `0xA6` 必须回带同一 token 与真实 `L`（`EPD_service.c:362-367` 不变）。
   - 保留 `epd_send_mtu/time/voltage` 三个文本通知（`EPD_service.c:356-360`）；`mtu=` 继续带 ` rle=1`。
   - 面板初始化 + 切图片模式沿用现有主循环 worker（`EPD_service.c:313-368`）；无时钟模式后 `epd_switch_from_clock_mode` 可退化为 `epd_ensure_display`（`epd_service_cmd.c:61-87`）。
2. **CLEAR/REFRESH**：只保留 token 3 B 请求 + `0xAB`；无 token 的旧请求仍接受但不发确认（保持线上兼容）。
3. **SLEEP**：保留；面板睡眠后 `force_full_refresh = true`。
4. **SET_MODE**
   - 仍校验长度 `== EPD_MODE_REQUEST_SIZE`（9）、token、week ≤6、时间字段（`epd_service_cmd.c:386-395`）。
   - 合法集合改为 `{0, 1}`；`2..5` → `epd_command_ack(..., RS_INVALID)`（旧网页能收到“未被接受”而不是超时）。也可回 `RS_INCOMPATIBLE(6)` 表达“固件不支持该模式”，两者都行，**建议 6**。
   - 删除 todo 字体校验分支（`epd_service_cmd.c:396-405`）。
5. **SYNC_TIME_SILENT**：保留（含回 `t=`/`mtu=`）。
6. **SET_TIME**：保留实现，但去掉“可带模式”的兼容分支？——**建议保留**（10 行内），避免旧网页/测试回归；模式合法性仍用 0/1。
7. **SET_CONFIG 精简**
   - 线上仍是 cmd + 14 B；固件只认 `display_mode`（仅 0/1）、`week_start`（0–6），其余字节丢弃/校验固定值。
   - 仍走持久化记录 + `0xA8` 分区 2 + 强制全刷；这是“配置写入确认”的既有通道，无需新增 ACK。
   - 可选优化（不推荐 v1）：新增 3 B 紧凑写 `[mode, week, flags]`，网页少发 11 B；收益可忽略。
8. **GET_CONFIG**：`0xA9` 17 B 布局不变；固定字段写板级默认值。
9. **CFG_ERASE**：保留语义为“清除配置 + 标注 + 字模包 + 复位”；比现状多清两个 lite 用户数据槽（任务 02 定布局）。
10. **SYS_SLEEP/SYS_RESET**：不变。

### 2.3 删除项与兼容处理

| 删除项 | lite 设备收到的行为 | 兼容处理 |
| --- | --- | --- |
| `0x00 SET_PINS` | 未知命令静默忽略（现 `default: break`，`epd_service_cmd.c:514`） | 旧网页 debug “设置驱动”会误报成功，但随后 INIT 成功；文档标注 |
| `0x21 SET_WEEK_START` | 同上 | 网页改用 `SET_MODE`/`SET_CONFIG`；旧网页本就不调用 |
| `0x26 RESOURCE` | **回 4 B `0xA7` 错误桩**：`[A7, req[1], req[2], RS_INCOMPATIBLE]` | 旧网页资源面板由 5 s 超时变为即时失败，连接初始化流程继续（`resource_installer.js:446-461` 的 `refreshOperation` 内部 catch） |
| `0x26` 内部 12 op | 同上（含 ENTER/STATUS） | 旧网页待办/资源保存会失败并显示错误；不会死锁连接 |
| 模式 2/3/4/5 | `0xAA result=6` | 旧网页显示“未被设备接受，请稍后重试”（`main.js:598`） |
| 待办/时钟/UI 布局/外置资源 | 无对应命令，回到“功能不存在” | 产品文案/导航移除（见 §4） |

> 错误桩实现成本约 20–40 B Flash（解析 `length≥3` 回 4 B），换旧网页一次 5 s 超时与潜在误判，值得保留。若 Lead 决定“旧网页不支持 lite，见错即弃”，可省掉该桩（旧网页每次连接多等 5 s）。

### 2.4 新增命令 `0x25 LITE_DATA` 与 `0xAC` 应答

#### 2.4.1 目标与边界

- 替代外置资源协议中“字体分区 7 整包更新”（现状见 `html/js/font_sync.js:7,40-136`、`docs/web-font-generation.md:50-60`）与“标注 ERS 资源通道”。
- 传输层通用，承载三类轻量小数据（**v1.0 只实现 ANNO 走 `0x24` 的既有路径，GLY1 为 v1.1、HOL1 可后续启用**）：
  - **slot `0x01` = ANNO** 标注 blob（≤1,040 B；v1 网页仍走 `0x24`，本槽保留兼容/未来统一）；
  - **slot `0x02` = GLY1** 子集字模包（≤1,024 B，v1.1；Lead D11 决定 v1.0 不启用 GLY）；
  - **slot `0x03` = HOL1** 年度节假日/调休表（≤512 B，F5；Lead 草案采用此槽承载，可后续启用）。
- 单包 DATA 帧 ≤237 B；整包上限按 slot 区分：**ANNO ≤1,040 B**（小记录一次写）、**HOL1 ≤512 B**、**GLY1 ≤1,024 B（v1.1，流式写）**。GLY1 更小是因为它与高频更新的 ANNO 共用同一 4 KiB 页，必须留出“旧+新记录可共存”的追加余量（`docs/design-inputs/02-internal-flash-storage.md` §3.3.6/§3.5.2）。写入次数：GLY1 约 5 帧、总写次数 ≤20（协议约束）；掉电只可能丢“最新一次上传”，旧数据保持可用。
- **容量硬约束**：见 §2.4.4/§2.4.8 与 `docs/design-inputs/02-internal-flash-storage.md` §3.5（后者为权威）；协议上限不等于 8 KiB 数据区的布局承诺。

#### 2.4.2 请求帧（小端；`op=1..4` 必带 token；除 DATA 外请求 4–15 B）

```
[0]   = 0x25
[1]   = op
[2]   = token（8 位，网页每帧递增；设备原样回显）
[3]   = slot（0x01=ANNO / 0x02=GLY1 / 0x03=HOL1；其余 → RS_INVALID）
```

| op | 名称 | 请求体（op 之后） | 请求总长 | 应答（`0xAC` 通知） | 语义 |
| --- | --- | --- | --- | --- | --- |
| 0 | META | 无（`[25 00 token slot]`） | 4 B | `[AC 00 token result revision:u32LE length:u32LE data_crc:u32LE]` 16 B | 查询槽位最新**已提交**记录；`result=4`（NOT_FOUND）表示空槽，其余字段为 0；crc 与网页 CRC32 多项式一致 |
| 1 | BEGIN | `slot, total:u32LE, crc32:u32LE, version:u8, rsv:u8[2]` | 15 B | `[AC 01 token result]` 4 B | 开始写：校验容量/CRC/版本；写 `commit=0xFFFFFFFF` 的 pending 记录头（**不物理擦页**，见 §2.4.4）；`result=2` 表示已有事务或面板刷新占用 |
| 2 | DATA | `offset:u32LE, data[≤237]` | 7+N ≤244 B | `[AC 02 token result durable:u32LE]` 8 B | 顺序写；`offset` 必须等于已收字节数；重复 offset 幂等回 OK；`offset>received` → INVALID |
| 3 | COMMIT | `slot` | 4 B | `[AC 03 token result revision:u32LE crc32:u32LE]` 12 B | 校验已收长度 == total、整包 CRC32；写提交标记（原子）；失败保留旧槽 |
| 4 | ABORT | `slot` | 4 B | `[AC 04 token result]` 4 B | 放弃事务（旧数据不变） |
| 5..255 | 保留 | — | — | `[AC op token RS_INVALID]` | 未来扩展 |

结果码复用 `rs_result_t`（`EPD/storage/resource_store.h:15-18`）：0 OK、1 INVALID、2 BUSY、3 CRC、4 NOT_FOUND、5 IO、6 INCOMPATIBLE、7 WRITE_PROTECTED，语义不新造枚举。

#### 2.4.3 时序（停等）与超时

```mermaid
sequenceDiagram
    participant W as 网页
    participant D as lite 固件
    W->>D: 0x25 op0 META slot=2
    D-->>W: 0xAC result=4（空槽）
    W->>D: 0x25 op1 BEGIN slot=2 total=≤1,024B crc32
    D-->>W: 0xAC OK
    loop 每 237 B（约 5 片）
        W->>D: 0x25 op2 DATA offset=data
        D-->>W: 0xAC OK durable
    end
    W->>D: 0x25 op3 COMMIT slot=2
    D-->>W: 0xAC OK revision crc32
```

- 严格停等：网页收到匹配 `op+token` 的 `0xAC` 才发下一帧；同一帧重试必须复用 token（幂等，参照 `0x26` 的既有约定，`docs/ble-protocol.md:185`）。
- 设备侧超时：BEGIN 后 10 s 无 DATA、或 DATA 间隔 >10 s → 自动 ABORT 并释放会话；断连立即 ABORT。网页侧单帧超时 5 s、重试 3 次；会话总预算 60 s。
- 通知拥塞：`0xAC` 是请求-应答类通知，用与 `0xA8` 相同的“单槽 latest-wins + 主循环补发”机制（`EPD/service/EPD_service.h:150-153`、`epd_service_control.c:142-173`），不得与 `0xAA/0xAB` 共槽。
- 处理上下文：`0x25` 帧 15–244 B，**不能走 16 B 普通命令队列**；采用与 `0x24` 相同的“ISR 收帧（≤256 B 暂存）→ 主循环写内置 Flash → 主循环回 `0xAC`”模式（参照 `EPD/app/calendar_annotations_store.c:68-104`、`EPD_service.c:544-588`）。原因：nRF52 NVMC 写期间 CPU 从 Flash 取指受阻，不能把 237 B 编程放进 BLE ISR。
- 互斥：`0x25` 事务期间拒绝显示写（`WRITE_BLOCK`/`CLEAR`/`REFRESH`）与 `0x24` 写，回对应错误；`SET_MODE`/校时可排队。

#### 2.4.4 掉电 / 断连边界（协议级承诺，与任务 02 对齐）

**落盘语义（权威 = `docs/design-inputs/02-internal-flash-storage.md` §3.5.1/§3.3.3）**：固件使用 **20 B 记录头（含 commit 字：`0xFFFFFFFF`=pending / `0`=已提交）**。BEGIN 写 pending 头 → DATA 逐帧追加落盘并回 `durable` → COMMIT 从 Flash 回读重算整包 CRC32、校验 `length==total` 后写 `commit=0`（4 B 对齐字）作为唯一原子提交点。**不要求每次 BEGIN 物理擦页**——擦除只发生在页满 compaction 时；协议不得依赖“BEGIN 后旧副本物理消失”。

| 时点 | 掉电/断连后的设备状态 | 网页可观测结果 |
| --- | --- | --- |
| BEGIN 后、COMMIT 前 | pending 记录被忽略；**旧记录继续可用** | 重连后 META 仍返回旧 revision/data_crc |
| commit 字写入前一刻 / 写一半 | pending 或记录校验失败 → 忽略 | 同上；网页重传 |
| `commit=0` 写入后、`0xAC` 送达前 | 新记录已生效（**原子提交点**） | 重连后 META 返回新 revision/data_crc；网页跳过重传 |
| 事务中的断连 / 超时 | 自动 ABORT（等同 op4），不写 commit | 重连后 META 旧值；网页按 data_crc 决定是否重传 |
| 标注（`0x24`）与字模（`0x25`）之间 | 两者独立提交（各自记录/commit） | 上传顺序固定为“先字模 COMMIT → 再标注 `0x24`”，保证标注生效时字模已就绪 |

> 实现要求/约束（交给任务 02，本文只承诺协议语义）：
> - **容量**：GLY 的实际上限由 8 KiB 日志的“旧记录 + 新记录可共存”约束决定，**不是 4,080 B**：ANNO 64 条 + HOL1 512 B 时硬上限 **GLY ≤1,186 B**；ANNO 32 条时 1,442 B；HOL1 固化 rodata 时 1,452 B（`02 §3.5.2:445-450`）。**v1.1 推荐协议上限取 1,024 B**（`02 §3.5.2:517,524`）。
> - **META** 直接返回最新已提交记录的 revision/length/data_crc；CRC 多项式与网页一致（`0xEDB88320`、初值/终值异或 `0xFFFFFFFF`）。
> - **RAM**：GLY 流式写只需 244 B 帧缓冲 + 256 B CRC 扫描缓冲，**不需要 4 KB 整包 RAM**（`02 §3.5.1:509`）。
> - **v1.0 不启用 GLY**（Lead D11，`docs/lite-firmware-design-20261110.md:217`）：8 KiB 区只放 ANNO+HOL1+CONFIG+TIME，ANNO 保持 64 条；GLY 作为 v1.1 增量。

#### 2.4.5 GLY1 子集字模包格式（slot 0x02）

```
偏移 长度 字段
0    4    magic 'GLY1' = 0x31594C47（小端）
4    1    version = 1
5    1    target_font_slot：1 = WQY12（日历字），0 = WQY9（保留），2 = HELV（保留）
6    1    record_count：0..128（0 = 清空槽位；受 ≤1,024 B 总长约束，实际约 ≤28 个典型汉字）
7    1    flags：bit0=允许覆盖已有码位（默认 0 = 只做增量）
8    2    header_size = 16（u16LE）
10   2    record_bytes = payload_len − 16（u16LE）
12   4    reserved = 0
16   ...  record_count 条 u8g2 线上字形记录（与 FPK1 内字体记录格式完全一致）：
         [0..1] codepoint u16BE（必须 > U+00FF，拒绝 ASCII/0）
         [2]    record_size u8（3..255）
         [3..]  u8g2 geometry 位域 + 压缩点阵（由 html/js/font_builder.js 的 encodeRecord 生成，
                与 GUI/fonts.c / GUI/u8g2_font.c 的读取路径相同）
```

- 尺寸上限：`16 + Σ record_size ≤ 1,024 B`（**v1.1 协议上限**，由 8 KiB 日志联合预算决定，见 §2.4.4/§2.4.8；任务 02 的硬上限 1,186 B 留出余量）。超出时网页拒绝并提示“生僻字过多，请减少标注条数/生僻字”。
- 典型容量：WQY12 的 CJK 字形记录平均 **35.1 B**（对 `html/resources/fonts/u8g2_font_wqy12_t_lunar.bin` 头 + 132 个 unicode 记录解析所得；最大 54 B、最小 8 B）→ 1,024 B 可容纳约 **28 个**典型汉字（1,008 B 记录区），最坏约 **18 个** 54 B 大字形。网页容量预检必须按 **1,024 B** 拦截（`02 §3.5.2:524`）。
- 基线：固件内置基础字模 = 3 个 BIN 共 4,315 + 4,830 + 389 = **9,534 B**（`html/resources/fonts/`），其中 WQY12 已有 **132 个** unicode 字形、WQY9 已有完整 ASCII A–Z/a–z/0–9（解析见附录 B）。标注 label ≤9 B UTF-8（中文 ≤3 字），64 条最坏 192 个不同汉字 → 约 6.7 KB 增量，**远超 1,024 B 协议上限/1,186 B 硬上限**；网页必须“缺字检查 + 容量预检 + 明确失败或占位”，不能假设永远装得下。若 v1.1 启用 GLY，建议同时把 **ANNO 上限 64→32 条**（寿命 5.5→11 年，`02 §3.5.3:463`）。
- 生成路径复用：`EPDWebFonts.gatherMissing(fonts, requests)` 找缺字、`extendFonts` 生成点阵、`encodeRecord` 出记录（`html/js/font_builder.js:31-108`、`docs/web-font-generation.md:38-44`）——**不新造字形格式**。
- 设备侧消费（交任务 03）：基础字模仍在 rodata；GLY1 作为“覆盖表”在 `u8g2_font` 查字前先查，未命中回落基础字模；渲染层需要处理的只是“缺字时绘制占位框”（现状已有占位逻辑，`GUI/u8g2_font.h:95-113` 的 `u8g2_font_source_t` 可扩一个 overlay 源）。

#### 2.4.6 为什么标注仍走 `0x24` 而不是 `0x25` 统一承载

1. `0x24` 已具备写入/回读/清除/落盘确认（`0xA2/0xA8`），旧网页、`tests/test_calendar_annotations_web.cjs`、迁移导出都依赖它；改用 `0x25` 需要重写回读分片与旧网页降级，收益为 0。
2. 标注的最大风险是“写一半掉电暴露半包”，现有实现已有“中断恢复只登记、主循环重载”的处理（`docs/ble-protocol.md:174`）；lite 只需把落盘位置换成内置 Flash。
3. 因此 §2.1 把 `0x24` 保留、`0x25` 服务 GLY1（v1.1）/HOL1/未来小数据；slot 字节已预留 ANNO 槽位，但 v1 不迁移标注路径（收益为 0）。

#### 2.4.7 与 Lead 草案“标注点阵（预渲染位图）”方案的关系

Lead 草案 F3 曾提出“标注文字改为网页预渲染 1bpp 小点阵，设备不做任意中文字库解码”（`docs/lite-firmware-design-20261110.md:69,232`）。**2026-11-10 对齐结论：不采用 LBL1**——Lead 草案 D11 已决定“v1.0 仅内置字模、v1.1 可选 GLY1 子集字模，不采用预渲染 1bpp 点阵”（`docs/lite-firmware-design-20261110.md:217`）；任务 02 复核 LBL1 64 条 ×40–60 B ≈2.6–3.8 KB，同样超过 8 KiB 日志的 GLY 硬上限（1,186 B），需 ≤32 条 + 压缩才可能落到 1,280 B（`docs/design-inputs/02-internal-flash-storage.md` §3.5.2）。因此本文最终按 **GLY1 单一路线**实施；下表与 payload 仅作历史备选存档、不实施。

| 维度 | GLY1（本文推荐） | 标注点阵 LBL1（Lead 草案方向） |
| --- | --- | --- |
| 网页生成 | 复用 `font_builder.extendFonts/encodeRecord` 现有能力 | 需新增“按设备固定标签框渲染整条标签位图” |
| 设备渲染 | 沿用 `u8g2_font` 查字路径 + overlay，复用字模缓存 | 新增 blit 贴图路径（直接画点阵） |
| 容量（64 条最坏 192 个不同 CJK） | 约 6.7 KB，**超 4 KB 槽**（需限容/减条数） | 每条整条标签点阵约 40–60 B × 64 ≈ 2.6–3.8 KB，**更省** |
| 改字号/位置/颜色 | 随标注 flags 立即生效，无需重传 | 需重传该条点阵 |
| 缺字影响 | 同字的所有标注一起失效 | 仅缺字那条回退占位/符号 |
| 设备代码/测试 | overlay 查字 + 少量渲染适配 | 新 blit + 新渲染，但可删字模 overlay 复杂度 |

若 Lead 选择 LBL1，`0x25` **传输层（META/BEGIN/DATA/COMMIT/ABORT/CRC/掉电边界）完全不变**，只把 slot `0x02` 的 payload 换为：

```
LBL1 包：
  16 B 头：magic 'LBL1' = 0x314C424C（小端）、version=1、count:u8（≤64）、flags:u8、
           header_size u16LE=16、bitmap_bytes u16LE、reserved[4]=0
  count × 12 B 记录：year u16LE、month u8、day u8、flags u8（同 ANNO：present/字号/颜色/位置）、
                     bitmap_offset u16LE、bitmap_len u8、reserved u8
  bitmap 区：每条标注的整条标签 1bpp 位图（宽=设备固定标签框宽、高=字号），4 B 对齐
```

**结论：采用 GLY1，LBL1 不实施**（Lead D11 + 任务 02 容量复核）。`0x25` 传输层（META/BEGIN/DATA/COMMIT/ABORT/CRC/掉电边界）与最终方案无关，即使未来恢复 LBL1 也不需要改传输层。

#### 2.4.8 与任务 02 的联合预算结论（2026-11-10，权威 = `docs/design-inputs/02-internal-flash-storage.md` §3.5）

| 项 | 结论 | 出处 |
| --- | --- | --- |
| GLY 4,080 B | **8 KiB 区不可实现**：仅双副本 2×(20+4,080)=8,200 B > 全区；“旧+新”共存下 ANNO 64 条 + HOL1 512 B → GLY 硬上限 **1,186 B**（ANNO 32 条 1,442 B；HOL1 固化 rodata 1,452 B） | `02 §3.5.2:511,517,443-450` |
| v1.1 协议上限 | **1,024 B**（≈28 个典型 WQY12 汉字），网页按此预检；硬上限 1,186 B 留出追加余量 | `02 §3.5.2:517,524` |
| v1.0 | **不启用 GLY**（Lead D11）；8 KiB 区 = config + ANNO 64 条 + HOL1 512 B + TIME；ANNO 64 条寿命：10 次/天最坏 ≈8.2 年 | Lead D11 `:217`；`02 §3.5.3:462` |
| v1.1 寿命 | GLY 1,024 B + ANNO 64 条：0.5 擦/保存 → 10 次/天 ≈5.5 年；建议 ANNO 降到 32 条 → ≈11 年 | `02 §3.5.3:463` |
| v1.1 Flash 前置 | 新增 +1.0–2.0 KB → BIN 52.6–53.6 KB，余量 6.6–8.3% < 10% 目标；需先回收 1.5–2 KB 才能启用 GLY | `02 §4.2:606-614` |
| HOL1 slot | slot `0x03`，payload ≤512 B（记录 532 B），每年 1–2 次写；rodata 保留默认年表兜底 | `02 §3.5.4:546-552` |
| 提交语义 | 20 B 记录头 + commit 字；BEGIN 写 pending 头（不擦页）、DATA 追加、COMMIT 写 `commit=0` 原子提交；扫描忽略 pending | `02 §3.3.3:351-364` |

**给 Lead 的 v1.0/v1.1 分期建议**：v1.0 按 D11 不带 GLY（网页缺字用占位框/提示），先打通“日历+标注+内置日志+能力位+传图”；v1.1 在真实构建满足 `BIN ≤52,350 B（8.7%）`、目标 `≤51,609 B（10%）` 后再启用 GLY1（1,024 B）+ 可选 ANNO 32 条。**需修正 Lead 草案中 GLY1 ≤2,048 B 的数字**（`docs/lite-firmware-design-20261110.md:412,431,649`）：应为 **1,024 B 协议上限 / 1,186 B 物理硬上限**。

### 2.5 命令队列 / 紧急命令策略调整（lite）

| 命令 | 现状 | lite 建议 |
| --- | --- | --- |
| INIT | 紧急（只登记，主循环执行） | 不变 |
| WRITE_BLOCK/QUERY/RESET/标注/SYS_*/CFG_ERASE | 紧急（ISR 直收） | 不变；`0x25` 按 §2.4.3 走独立 ISR 收帧 + 主循环落盘 |
| SET_MODE/SET_TIME/SYNC_TIME_SILENT | 普通队列（2 槽 ×16 B） | 不变；`SET_WEEK_START` 删除后少一条入队路径 |
| CLEAR/REFRESH/SLEEP | 普通队列 | 不变（显示串行化依赖队列） |
| `0x26` | ISR 直收 + 主循环 | 替换为 4 B 错误桩直回 |
| `ble_log` 文本通知 | 每条命令 1–3 条 | **默认关闭**（`BLE_LOG_REDIRECT_ALL_NRF_LOG 0`，`EPD/board/EPD_config.h:4-6`），需要诊断时编译期打开 |

---

## 3. 版本 / 能力协商

### 3.1 新 `APP_VERSION` 取值建议

- 现状 `APP_VERSION = 0x21`（`EPD/service/EPD_service.h:51`），`dfu_release.py` 默认把 `APP_VERSION` 当 DFU 应用版本（`tools/dfu_release.py:41,74-96,99-110`），Bootloader 开启降级防护（`tools/dfu_release.py:430-440`，测试断言 `NRF_DFU_APP_DATA_AREA_SIZE == 8192`，`tests/test_dfu_release.py:305`）。
- **推荐 `APP_VERSION = 0x30`（lite）**（与 Lead 草案 `docs/lite-firmware-design-20261110.md:18,210` 一致），理由：
  1. 必须 > 已发布 `0x21` 才能 DFU 升级；`0x30` 给旧主线 `0x22–0x2F` 留出 hotfix 版本号空间，避免两条线版本号冲突；
  2. 旧网页门槛是 `>= 0x21`（`main.js:1-11,1820-1827`），`0x30` 仍然通过，不会把 lite 设备误判为“旧固件”；
  3. lite 的功能判定**不再依赖版本号**，而依赖能力位（见 §3.2），版本号只承担 DFU 排序与展示。
- 备选：旧主线若确认冻结不再发版，可用最小的 `0x22`；若预计旧主线还要占用 `0x30–0x3F` 段，则 lite 改用 `0x40`。三者对网页/协议行为没有差异，只影响 DFU 版本排序。
- **`NEW_WEB_MIN_FIRMWARE_VERSION` 保持 `0x21` 不变**。理由：它同时是“旧版网页跳转边界”（`main.js:1820-1827`、`docs/ble-protocol.md:32-38`）与全部固件能力判断入口；把它提到 0x30 会把现存的完整版 0x21 设备全部推进 legacy 页，属于回退。lite 判定改为“能力位含 CAP_LITE”。

### 3.2 版本特征值扩为 4 字节 + 能力位图

版本特征值 `0x0003`（只读）从 1 B 扩为 4 B（`EPD/service/EPD_service.c:725-735` 的 `max_len/init_len` 改 4）：

| 字节 | 字段 | 说明 |
| --- | --- | --- |
| 0 | `APP_VERSION` | lite = `0x30`；旧网页 `getUint8(0)` 继续可用（`main.js:1811-1813`） |
| 1 | `PROTO_GEN` | 1 = 旧完整协议；**2 = lite 协议** |
| 2 | `CAP_LO` | 能力位 bit0–7 |
| 3 | `CAP_HI` | 能力位 bit8–15 |

旧固件该特性只有 1 B：新网页读到长度 <4 → 视为“非 lite” → 走“请使用旧网页”提示（§3.5），不发任何命令。旧网页读 4 B 只取第 0 字节，完全兼容。

**能力位图（16 位，建议值）**：

| bit | 宏 | 值 | 含义 | lite 是否置位 |
| --- | --- | --- | --- | --- |
| 0 | `CAP_IMAGE` | 0x0001 | WRITE_BLOCK/RLE/CRC16/块 ACK/QUERY/RESET | ✅ |
| 1 | `CAP_RLE` | 0x0002 | RLE 块解码（与 `mtu=… rle=1` 同步） | ✅ |
| 2 | `CAP_CALENDAR` | 0x0004 | 日历页 + `SET_MODE(1)` | ✅ |
| 3 | `CAP_ANNOTATIONS` | 0x0008 | `0x24` + `0xA2/0xA8` | ✅ |
| 4 | `CAP_GLYPHS` | 0x0010 | `0x25` GLY1 子集字模 | **条件：v1.1 置位，v1.0 不置位**（网页据此显示缺字占位） |
| 5 | `CAP_CONFIG` | 0x0020 | `0x90/0x93/0xA9` | ✅ |
| 6 | `CAP_DISPLAY_ACK` | 0x0040 | `0xAB` 显示完成 | ✅ |
| 7 | `CAP_MODE_ACK` | 0x0080 | `0xAA` 模式确认 | ✅ |
| 8 | `CAP_INIT_ACK` | 0x0100 | `0xA6` INIT 确认 | ✅ |
| 9 | `CAP_SLEEP_CMD` | 0x0200 | `0x04` 面板睡眠 | ✅ |
| 10 | `CAP_DFU` | 0x0400 | Buttonless DFU 服务存在 | ✅ |
| 11 | `CAP_LITE` | 0x0800 | 无外置 Flash 的 lite 布局（**新网页必须校验**） | ✅ |
| 12 | `CAP_LOW_BATTERY` | 0x1000 | 电压通知 + 低电保护 | ✅（任务 01 决定） |
| 13 | `CAP_SYS_CONTROL` | 0x2000 | `0x91/0x92/0x99` | ✅ |
| 14 | `CAP_WEEK_START` | 0x4000 | `SET_MODE` 第 3 字节/SET_CONFIG 第 12 字节有效 | ✅ |
| 15 | 保留 | 0x8000 | 0 | — |

与旧 `RESOURCE_CAP_*` 的关系：旧位只出现在 `0xA7` 应答里，`0x26` 删除后不再出现；**不复用、不重新编号**，避免旧网页误读。若后续有第二个外部数据通道，再在 bit15 之上（新增字节）扩展。

### 3.3 网页版本/能力判定逻辑（替换现状）

现状：`main.js:1-11` 定义唯一门槛，所有能力分支都走 `EpdFirmwarePolicy.isNewFirmware(appVersion)`（`getWireCommand`、`confirmDisplay`、标注、资源、待办、SLEEP…共 10+ 处）。

lite 新逻辑（`EpdFirmwarePolicy` 保留为唯一策略对象）：

```js
const NEW_WEB_MIN_FIRMWARE_VERSION = 0x21;   // 保持：旧网页跳转边界
const LITE_PROTO_GEN = 2;
const CAP = { IMAGE:0x0001, RLE:0x0002, CALENDAR:0x0004, ANNOTATIONS:0x0008,
              GLYPHS:0x0010, CONFIG:0x0020, DISPLAY_ACK:0x0040, MODE_ACK:0x0080,
              INIT_ACK:0x0100, SLEEP:0x0200, DFU:0x0400, LITE:0x0800,
              LOW_BATTERY:0x1000, SYS:0x2000, WEEK:0x4000 };
// readVersionCharacteristic() 返回 {appVersion, protoGen, caps}
// isNewFirmware(v)   —— 保留旧语义（v >= 0x21）用于“要不要跳 legacy 页”
// isLite(ver, caps)  —— caps & CAP.LITE 且 protoGen >= 2；新页只服务 isLite
// has(cap)           —— 所有具体功能判断只查 caps，不再查版本号
```

同时删除：`getWireCommand()`（`main.js:400-411`，旧命令编号映射）、`legacyConfigDirty` 迁移脏标记（`main.js:474-487`）、`ble_transfer.js` 的旧状态位图分支（`ble_transfer.js:148-172,324-332`）与 `getWireCommand` 依赖。`tests/test_protocol_sync.py:27-42` 的“`fw_version == web_min == 0x21`”断言需改为：`web_min == 0x21`、`lite_version = 0x40`、能力位图常量在固件/网页各只有一处定义且值一致。

### 3.4 旧网页 → 新 lite 设备（降级矩阵）

旧网页（当前 `html/` 部署版，门槛 0x21）连接 lite 设备时：

| 旧网页功能 | lite 设备响应 | 用户可见结果 | 可接受性 |
| --- | --- | --- | --- |
| 读版本 / INIT / 文本通知 | 正常 | 连接成功、显示版本 `0x30` | ✅ |
| 自动静默校时 `0x23` | 正常 | 正常 | ✅ |
| 标注回读 `0x24 op=2` / 保存 | 正常（`0xA2/0xA8`） | 正常 | ✅ |
| 传图（CRC/RLE/RESTART/QUERY）+ REFRESH + SLEEP | 正常 | 正常 | ✅ |
| 日历模式按钮（mode 1） | 正常 | 正常 | ✅ |
| 时钟/待办模式（2/3/4/5） | `0xAA result=6` | “未被设备接受，请稍后重试” | ⚠️ 文案误导但无副作用 |
| 设备资源工作区 `refresh()`（`0x26 op=0`） | 4 B `0xA7 … INCOMPATIBLE` | 5 s 内显示“读取失败”，连接继续 | ⚠️ 可接受（比 5 s 超时好） |
| 待办工作区保存/读取 | `0x26` 失败 | 报错 | ⚠️ |
| 迁移导出 `GET_CONFIG` | `0xA9` 正常 | 正常 | ✅ |
| 清屏 / 重启 | 正常 | 正常 | ✅ |
| debug 设置驱动 `SET_PINS`+INIT | `SET_PINS` 静默忽略，INIT 正常 | 日志可能误报成功 | ⚠️ 仅 debug 模式 |
| 网页 DFU | 已禁用（`WEB_DFU_ENABLED=false`） | “开发中” | ✅ |

**建议**：在旧网页发布说明/固件文档中声明“lite 设备请使用新版网页”；不强制阻断（保留传图/标注可用是最大兼容收益）。

### 3.5 新网页 → 旧设备

- 新网页读到版本特征 1 B（无 caps）或 `CAP_LITE` 未置位 → **不发 INIT/任何命令**，弹窗“此网页仅支持 lite（日历+传图）固件，请使用 `legacy`/原版网页”，并提供跳转链接（沿用现有 `showLegacyFirmwareDialog` 结构，`main.js:1056-1065`）。
- 这样新网页可以删除全部旧固件兼容分支（`getWireCommand`、legacy bitmap、`legacyConfigDirty`），显著简化 `main.js`/`ble_transfer.js`。
- 旧固件用户的“升级到 lite”只能通过 DFU（版本必须 >0x21，见 §6）；网页升级入口当前禁用，是否开放由 Lead 决策（§7）。

### 3.6 GATT / MTU 是否变化

| 项 | 是否变化 | 说明 |
| --- | --- | --- |
| 服务 UUID `0x0001` / 命令特性 `0x0002` | **不变** | 新旧网页共用同一发现路径（`main.js:1732-1753`） |
| 版本特性 `0x0003` | **变**（1 B → 4 B） | 向后兼容；旧网页只读第 0 字节 |
| 特性属性/安全 | 不变 | 仍 `SEC_OPEN`、写+写无响应+通知 |
| ATT MTU | **不变**（247 配置，协商上限 247，L=244） | 传图/标注/`0x25` 分片都按 L−帧头计算 |
| Data Length / 事件长度 / 连接参数 | 不变 | 对传图吞吐有利，不额外改 |
| 广播数据/名称 | 不变 | 设备名仍来自 GAP（`main.c:68,419-444`） |
| 新增 GATT 服务 | 不需要 | 能力位放版本特性，避免多一个发现步骤 |

> 唯一需要同步的固件侧改动：`epd_service_init()` 的 `app_version` 局部变量与 `max_len/init_len`（`EPD_service.c:696,725-735`）。ATT 属性表 1408 B（`sdk_config.h:10086-10088`）余量足够 +3 B。

---

## 4. 网页改造范围

### 4.1 模块保留 / 删除 / 新增（含现状字节数）

| 文件 | 现状 | 处置 | 说明 |
| --- | --- | --- | --- |
| `html/js/main.js` | 2,509 行 / 102,835 B | **大幅改造** | 删 todo/resource/迁移/旧固件分支；保留连接、版本/能力、INIT、校时、模式、标注、图片发送、日志、设备选择、DFU 禁用入口 |
| `html/index.html` | 641 行 / 72,061 B | **大幅改造** | 删待办工作区、资源工作区、驱动/引脚 debug、时钟模式按钮；保留设备连接、日历/图片工作台、日期标注、日历代办之外的预览 |
| `html/js/ble_transfer.js` | 550 行 / 22,213 B | 保留并简化 | 只留 CRC16/块发送/`0xA0/0xA1`/RESTART/整层重试/栅栏；删旧固件 bitmap 与 `getWireCommand` 兼容 |
| `html/js/rle.js` | 160 行 / 5,922 B | **保留** | 编解码与固件一致 |
| `html/js/calendar_annotations.js` | 765 行 / 31,667 B | 保留并改保存路径 | 编辑器/预览/pack/unpack/`0xA2/0xA8` 全部保留；`ExternalResourceInstaller.ensureFonts` 改为新的 GLY1 上传（`calendar_annotations.js:674-681`，**v1.1**）；v1.0 缺字用占位框并提示 |
| `html/js/dithering.js` / `crop.js` / `paint.js` / `paint_schedule.js` | 15,714 / 8,892 / 67,324 / 31,874 B | **保留** | 图片内容产线；`paint_schedule.js` 若产品确认“课表”属图片创作可保留（不涉及设备协议） |
| `html/js/font_builder.js` | 30,576 B | **裁剪保留** | 保留 `gatherMissing/extendFonts/encodeRecord`（`font_builder.js:31-108`），删除 ERS/资源项目管理相关 |
| `html/js/font_sources.js`（`ui_tools/`） | 6,512 B | **保留** | 系统字体/TTF 缺字生成依赖 |
| `html/js/font_sync.js` | 176 行 / 10,118 B | **删除**（逻辑并入新模块） | 现状 `ensure()` 完全依赖 `0x26`（`font_sync.js:7,40-136`） |
| **新增** `html/js/glyph_upload.js` | — | **新增（v1.1）** | GLY1 生成 + `0x25` 停等上传 + META 跳过 + 容量预检（**1,024 B**），预计 300–450 行；v1.0 不需要该模块 |
| `html/js/resource_installer.js` | 1,058 行 / 60,103 B | **删除** | 外置资源安装/维护/擦除全部移除 |
| `html/js/resource_store.js` | 254 行 / 14,808 B | **删除**（或仅留 CRC32 工具放 `glyph_upload.js`） | `0xA7/0x26` 客户端 |
| `html/js/resource_builder.js` | 350 行 / 21,047 B | **删除**（CAL1/UIR2 编码不再需要上传） | 预览所需的固定日历/布局数据改为只读内嵌 |
| `html/js/resource_editor.js` | 480 行 / 30,839 B | **删除** | 资源工作区 UI |
| `html/js/resource_archive.js` | 3,365 B | **删除** | 资源 ZIP 归档 |
| `html/js/todo_calendar.js` + `todo_sync.js` | 60,091 + 10,092 B | **删除** | 待办裁剪 |
| `html/js/ui_tools/*`（10 个文件，合计约 132 KB） | — | **大部分删除** | 保留 `font_sources.js`（字体生成）与必要预览器；`ui_data/ui_model/ui_preview/resource_*/default_fonts/font_store_tool/resource_pack/resource_project/resource_draft` 删除或最小化 |
| `html/js/console_ui.js` | 825 行 / 37,530 B | 裁剪保留 | 导航/工作区切换/日志/连接状态；删待办与资源面板联动 |
| `html/js/dfu.js` + `dfu_page.js` + `html/dfu.html` | 74,826 + 12,124 B + 192 行 | **保留不动**（当前禁用） | 若 lite 开放 OTA，只需换包/版本说明；不属协议章节 |
| `html/js/site_statistics.js` / `html/404.html` / `html/legacy/**` | — | 不变 | legacy 页继续服务 <0x21 设备 |
| `html/sw.js` | 224 行 / 8,899 B | 更新清单/版本 | 见 §4.5 |
| `html/resources/fonts/*.bin` | 389 + 4,830 + 4,315 = **9,534 B** | **保留（网页侧只读预览副本）** | 固件内置同一份数据；网页预览解码 BIN 需要它 |
| `html/resources/default-project.json` | 19,341 B | **裁剪** | 只保留日历/布局/基础字模的预览模型；删除待办、UIR2 上传相关字段 |

`html/js` 现状合计 **782,619 B**；其中 `index.html` eager 加载的 16 个脚本合计 **466,950 B**（本任务统计）。按上表估算：原样保留约 136 KB（图片产线 + `font_sources`）、裁剪保留约 150 KB（main/console_ui/calendar/ble_transfer/font_builder）、新增约 12–15 KB，合计约 **290–310 KB（约 -60%）**，删除约 **470–490 KB**。

### 4.2 页面 / 导航 / UI 入口

- 删除导航项：`待办事项`（`html/index.html:53`）、`设备资源`（`index.html:55`）。
- 删除工作区：`#todoWorkspace`（`index.html:321-377`）、`#externalResources`（`index.html:417-571`）。
- 删除设备控制按钮：`时钟+日历`（`index.html:117`）、`待办+日历`（118）、`全屏待办`（119）、`全屏时钟`（120-121）、debug 驱动选择/引脚（69-94）。
- 保留/调整：`日历模式`（116）保留；新增“图片模式”按钮或保持“发图即进入图片模式”（现状隐式，`main.js:739-941`）。
- 保留工作区：设备连接（`index.html:58-98`）、设备控制（99-132，仅日历/清屏/重启/日志）、图片工作台（143-320）、日期标注（378-414）。
- 快速开始文案（133-141）改为“连接 → 校时 → 编辑标注/图片 → 发送”。
- 页脚版本号 `APP_VERSION`（`main.js:168,2453`）继续用于网页自身缓存提示，与固件版本解耦。

### 4.3 精简后工作流

```mermaid
flowchart TD
    A[打开页面] --> B[连接设备]
    B --> C{读 0x0003 版本特征}
    C -- 无 CAP_LITE --> C1[提示仅支持 lite 固件/链接旧网页，不发送命令]
    C -- 有 CAP_LITE --> D[开通知 → INIT 0x01 → 0xA6]
    D --> E[收 mtu=244 rle=1 / 14B 配置 / v=]
    E --> F[0x23 静默校时]
    F --> G[0x93 GET_CONFIG → 0xA9，同步模式/周起始]
    G --> H{用户操作}
    H -- 编辑日期标注 --> I[本地编辑 + 预览]
    I --> J[v1.1: 生成缺字 GLY1 → 0x25 上传 → META 校验；v1.0: 缺字占位并提示]
    J --> K[0x24 写标注 → 0xA2/0xA8]
    K --> L[若当前非日历模式：0x22 SET_MODE(1) → 0xAA]
    H -- 传图 --> M[选图/裁剪/dither/预览]
    M --> N[确保 L≥110 · 0x32 RESET_TRANSFER]
    N --> O[0x30 黑白层 204 块 → 0x31]
    O --> P[0x30 红层 204 块 → 0x31]
    P --> Q[0x03 REFRESH → 0xAB]
    Q --> R[0x04 SLEEP]
    R --> S[结束/断开]
    L --> S
```

关键点：

- 连接后不再读取设备字体包/资源包（删除 `ExternalResourceInstaller.refresh()`，`main.js:1874-1877`）。
- 标注保存前不再“上传整包字体资源”：v1.1 为“缺字检查 → GLY1 ≤1,024 B → `0x25` 提交 → 再写标注”；v1.0 直接写 `0x24`，缺字占位并提示用户减少生僻字。
- 传图前检查 `L ≥ EPD_MIN_DATA_LEN_FOR_FULL_PLANE(110)`（`main.js:602-621`），不足时提示“MTU 不足，无法传 800×480”。
- 传图后默认不主动切回日历（保持图片模式，面板自保持+睡眠最省电）；用户点“日历模式”再 `SET_MODE(1)`。

### 4.4 基础字模 / 日历资料改由固件内置后，网页还要做什么

| 数据 | 固件侧（任务 02/03） | 网页侧 lite 职责 |
| --- | --- | --- |
| 3 个基础字模 BIN（9,534 B） | 编译进 rodata，渲染直接读 | **预览仍需解码**：保留 `html/resources/fonts/*.bin` 只读副本（或 base64，`ui_tools/default_fonts.js` 现状 13,027 B），用现有 `font_builder.readFont` 渲染预览 |
| 日历资料 CAL1（节气/农历/节假日/年范围） | 编译进 rodata（任务 03 给最终格式） | 预览需要同一份数据：保留精简后的 `default-project.json` 日历模型；**不做上传**。若固件/网页数据版本可能漂移，建议在能力位之外再暴露一个 `CAL_REV`（见 §7 待确认） |
| UIR2 布局 | lite 固定版式，编译进固件（任务 03） | 网页预览用同一固定布局常量（JS 版），不再编辑/上传布局 |
| 用户标注 ANNO | 内置 Flash，`0x24/0xA2/0xA8` | 编辑/保存/回读，格式不变 |
| 用户子集字模 GLY1（v1.1） | 内置 Flash 记录，`0x25/0xAC` | 缺字检查、生成、上传、**1,024 B 容量预检**；本地 localStorage 缓存“上次上传的 data_crc”用于跳过；v1.0 不做，缺字占位 |
| 用户配置（14 B） | 内置 Flash，`0x90/0x93/0xA8` | 校时/周起始/模式；迁移导出保留 `EPD-MIG1` 字段（`main.js:269-315`）可选 |
| 图片 | 不落盘（面板自保持） | 保留本地草稿/历史（现状 `localStorage` canvasState），提示“设备重启/断电图会丢，需重发”（任务 03 建议） |

> 结论：网页**不再生成或上传任何 ERS 资源包**；只保留“预览所需只读数据 + 两种用户数据通道（标注、子集字模）”。

### 4.5 PWA / `sw.js` 缓存与版本

- `ASSET_VERSION` 与 `CACHE_VERSION` 必须同步 bump（`html/sw.js:1-31`，测试 `tests/test_service_worker_assets.cjs:100-106`），并同步 `html/index.html` 所有 `?v=`（`index.html:29,623-638`）与 `html/dfu.html`。
- `CORE_PRECACHE` 保留 `index.html/manifest/图标/css/main.css/js/main.js/js/console_ui.js`（`sw.js:35-43`）。
- `OPTIONAL_PRECACHE` 删除已删模块，加入 `glyph_upload.js`、`font_builder.js`、`font_sources.js`、`calendar_annotations.js`、`ble_transfer.js`、`rle.js`（`sw.js:51-69`）。
- 删除 `lazyScriptManifest`（`index.html:620-622`）与懒加载逻辑（`main.js` 中 `lazyScriptManifest` 相关代码）：lite 页面不再有资源/待办工作区，模块数少到可直接 eager 加载，减少白屏与离线不确定。
- `CACHE_PREFIX`/`legacy` 导航回退逻辑保留（`sw.js:125-159`），旧设备用户仍可离线打开 legacy 页。
- 网页自身版本号（`main.js:168` `APP_VERSION='2.3.3'`）建议提升到 3.0.0 并在页脚显示；与固件 `APP_VERSION=0x30` 解耦。

### 4.6 工作量估计（假设，需 Lead 按人力修正）

| 工作项 | 人日（假设） |
| --- | --- |
| `main.js` 裁剪/能力判定/工作流重排 | 3–4 |
| `index.html` + `console_ui.js` 导航/面板裁剪 | 1.5–2 |
| `calendar_annotations.js` 保存路径改造 + 预览 | 1–1.5 |
| 新增 `glyph_upload.js`（GLY1 生成 + `0x25` 客户端 + 1,024 B 预检/跳过；**仅 v1.1**） | 3–4 |
| `ble_transfer.js` 简化 / `rle` 对齐 | 0.5–1 |
| 删除模块、`sw.js`/PWA/版本、`legacy` 隔离 | 1 |
| 网页测试改造 + 新增（见 §6.5） | 2–3 |
| 联调/回归（实机） | 1–2 |
| **v1.0 小计（不含 GLY1/`0x25`）** | **7–10 人日** |
| **v1.1 增量（GLY1 + 容量/寿命预检 + 额外测试）** | **+3–5 人日** |
| **合计** | **10–15 人日（1 人约 2–3 周）**，且 v1.1 以 Flash 预算达标（§2.4.8）为前提 |

---

## 5. 传图空口效率

### 5.1 MTU 与分块事实

- SDK 配置 ATT MTU 上限 **247**（`SDK/17.1.0_ddde560/sdk_config.h:10081-10083`），外设主动设置 `nrf_ble_gatt_att_mtu_periph_set(..., 247)`（`main.c:921-924`）；协商成功后特征值可用长度 `L = 244`（`main.c:764-770`、`EPD_service.h:62`）。
- 网页 `mtusize` 输入框实际记录的就是 L=244（`main.js:1581-1591`、`ble_transfer.js:389-393`），**不能再减 3**（`docs/flash-web-performance-review-20260930.md:39`）。
- 每块 `WRITE_BLOCK` = 8 B 头（命令+块号+总数字段+cfg+CRC16）+ payload；网页取 `chunk = L − 8 = 236`（`ble_transfer.js:410`），正好凑满 244 B 一次 ATT 写。
- 800×480 BWR：每平面 `800×480/8 = 48,000 B`，两平面 **96,000 B**（`main.js:860-875` 的 `threeColor` 分层；`html/js/dithering.js` 输出 1bpp 打包）。

### 5.2 块数（RLE 开 / 关都相同）

| 项 | 数值 | 计算 |
| --- | --- | --- |
| 每平面块数 | **204** | `ceil(48000 / 236) = ceil(203.39)`；203 块满 47,908 B + 最后 92 B（ATT 写 100 B） |
| 两平面总块数 | **408** | 204 × 2 |
| 块上限 | 512/层 | `EPD_BLOCK_MAX_COUNT`（`epd_cmd_policy.h:55`），204 ≤ 512 |
| 原始 ATT 载荷合计 | **99,264 B** | 96,000 + 408×8 |
| RLE 开时 | **块数不变（204/层）** | 网页先按固定 236 B 原始块切分，再对每块决定是否 RLE（`ble_transfer.js:449-464`）；RLE 只让该块 ATT 写变短，不合并块 |
| 栅栏写（带响应） | **约 22 次** | 每 20 块 + 每层最后一块（`ble_transfer.js:466-470`） |
| 往返命令 | RESET/层 ×2 + QUERY/层 ×2 | `ble_transfer.js:422,487` |

**重要结论**：在 MTU 247 下 RLE **不减少块数/包数**，只减少每包字节数；本实现的收益上限是“空口字节比例”，不是“传输时间成比例”（详见 §5.5）。

### 5.3 传输时长估算（假设 / 未验证）

模型：`T ≈ ceil(408 / P) × CI + 22 × (≈1.5×CI) + 命令开销`，P = 每个连接事件可发满长包数，CI = 连接间隔。协议栈数据长度 251、事件长度 7.5 ms 支持多包/事件（`sdk_config.h:10048-10078`）；实际 P 由中心设备（浏览器/OS/手机）决定。

| 场景 | CI | P | 纯块发送 | +栅栏/命令 | 估算总传图 |
| --- | --- | --- | --- | --- | --- |
| 手机 Chrome 典型 | 15 ms | 2 | 3.06 s | +0.6–1.0 s | **3.7–4.1 s** |
| 桌面 Chrome 保守 | 30 ms | 1 | 12.24 s | +1.2–1.6 s | **13.4–13.8 s** |
| 桌面 Chrome 2M PHY | 15 ms | 3 | 2.04 s | +0.5–0.8 s | **2.5–2.8 s** |
| 理想（2M，7.5 ms，6 包/事件） | 7.5 ms | 6 | 0.51 s | +0.2–0.4 s | **0.7–0.9 s（理论下界）** |
| 典型汇总（推荐引用） | — | — | — | — | **3–7 s** |

- 网页侧 `writeValueWithoutResponse` 连续写，受宿主栈缓冲与连接事件约束；上表不包含面板刷新（`0x03` 后 2–3 s，`README.md:134` 记录 3 色刷约 2–3 s）。
- 因此一次完整“传图 → 全刷”约 **6–10 s**（不含用户编辑与连接时间），**假设**；实机需在 `output/` 记录实测（`docs/flash-web-performance-review-20260930.md:158` 已有建议的测量项）。
- 传输失败的代价：整层重试最多 3 轮（`ble_transfer.js:16,427-435`），最坏 3 倍时间；RESTART 首块等待约数十 ms～1 s（`docs/ble-protocol.md:236`）。

### 5.4 能量占比估算（假设 / 未验证）

假设：传输期间 BLE+MCU 平均 **4–8 mA @3.0 V**（含无线电 TX/RX 与主循环），面板全刷期间 **10–20 mA @3.0 V**，刷新 2–3 s：

| 阶段 | 时间（假设） | 平均电流（假设） | 能量 |
| --- | --- | --- | --- |
| 传图 96,000 B（3–7 s） | 3–7 s | 4–8 mA | **36–168 mJ** |
| 面板全刷 | 2–3 s | 10–20 mA | **60–180 mJ** |
| 一次完整图片更新 | 5–10 s | — | 约 **96–348 mJ** |

→ 传图能量约为全刷的 **20%–100%（典型），参数取极值时可能超过全刷**（同量级，**不能忽略**）；典型参数下占一次完整图片更新能量的 **25%–50%**。若把连接保持、调试日志通知、栅栏等待算进去，占比还会上升。**需要实测**：nRF52811 电流取 datasheet（`docs/datasheets/nRF52811_PS_v1.2.pdf`）与实际板级电源；面板电流取屏厂规格。以上仅用于设计排序，不用于承诺续航。

### 5.5 RLE 在 MTU 247 下的真实收益（关键分析）

每包空口时间 ≈ 固定开销（前导/接入地址/头部/IFS/ACK，约 0.15–0.4 ms） + 字节时间（1M 约 8 µs/B，2M 约 4 µs/B）。按 244 B 满包 + 压缩后 r∈(0,1]：

| 内容类型 | 每块压缩后比例 r（假设） | 总数据字节 | 相对空口时间（近似） | 结论 |
| --- | --- | --- | --- | --- |
| 不压缩（照片/噪声 dither） | 1.00 | 99,264 | 1.00 | 基线 |
| 抖动照片（RLE 几乎无收益） | 0.95 | 94,464 | ~0.97 | RLE 收益 <5% |
| 文字/UI/大面积白 | 0.40 | 41,664 | ~0.50 | 省 ~50% 空口 |
| 纯色/空白图 | 0.05 | 8,064 | ~0.15–0.25 | 省 75–85% |

（r 为“压缩后更小才用”后的逐块实际比例，`ble_transfer.js:456-464`；空口时间近似把固定开销按 2M/1M 取 0.15–0.4 ms/包、字节 4–8 µs/B 估算，**假设**。）

建议：**保留 RLE**（省电与弱信号重试鲁棒性、代码已存在且测试完善），但：
- 不要向用户承诺“RLE 让传图快几倍”；
- 若未来要显著减少包数（提升吞吐/降功耗），需要协议演进：每 ATT 写携带多个原始块、或把 raw chunk 增大到 >236 B（需固件解压缓冲 + RAM + `EPD_RLE_MAX_BLOCK` 调整）——**v1 不做**，列入后续。

### 5.6 重传 / 续传取舍

| 机制 | 现状 | lite 建议 |
| --- | --- | --- |
| 块 CRC16 + `0xA0` 状态 | 有 | **保留** |
| 顺序流整层重试（3 轮，从块 0） | 有 | **保留**（成本低、覆盖 RESTART/空洞/CRC） |
| `0x31 QUERY_STATUS` 校验 session/total/active | 有 | **保留**（层完成确认，成本 7 B 通知） |
| GATT 响应栅栏（每 20 块） | 有 | 保留（默认 20；页面可调 1–100 的 debug 输入建议删除或固定 20） |
| 跨连接断点续传 | 无（函数名 `sendImageWithResume` 只是兼容名，`docs/ble-protocol.md:209`） | **不做**：掉电/断连后面板 RAM 内容不可信，且需持久化进度与面板状态；整层重发 3–7 s 可接受 |
| 旧固件 bitmap 状态（`0xA1` 变长） | 有（`ble_transfer.js:148-172,324-332`） | **删除**（新网页不支持旧固件） |
| 图片落盘/断电重显 | 无（面板自保持） | 不做（8 KiB 数据区放不下 96 KB；任务 02 已建议不存图） |

---

## 6. 兼容性与发布

### 6.1 DFU / OTA

- `APP_VERSION` 同时是 DFU 应用版本：`tools/dfu_release.py:41,74-96`，可用 `DFU_APPLICATION_VERSION` / `--application-version` 覆盖（`:99-110`）。lite 用 `0x30` → 生成的包名/初始化包版本自动跟随（`:518-581`）。
- Bootloader：单 Bank 应用 + 8 KiB 应用数据保留区（`NRF_DFU_APP_DATA_AREA_SIZE=8192`，`tools/dfu_release.py:430-440`、`tests/test_dfu_release.py:305`）；**升级不擦用户数据区**（内置 Flash 上的标注/字模/配置必须落在该区，交任务 02）。
- 安全性：签名应用 + 降级防护（`tools/dfu_release.py:430-440`）；测试断言 full HEX 与 settings 区间（`tests/test_dfu_release.py` 中的 `full_*` 审计）。
- 发布产物（`:518-581`）：`<stem>-ota.zip`（仅应用，nrfutil 签名，可网页/SWD DFU）、`<stem>-settings.hex`、`<stem>-full.hex`（SD+bootloader+app+settings 合并，SWD 刷写）、`release.json` 审计清单。
- lite 改动：
  - `RESOURCE_PACKAGES` / `PERSONAL_RECORD_PACKAGES`（`tools/dfu_release.py:47-57`）在 lite 发布中应清空或删除（无外置 Flash、无 ERS 资源包）；`DFU_RESOURCES_DIR` 相关 Makefile 钩子（`tests/test_dfu_release.py:534-536`）移除。
  - full/ota 审计逻辑不变；`app_data_bytes == 8192` 断言保留（lite 数据区依赖它）。
  - `tools/resource_pack.py`、`build-external-resources.*`、`tools/epd_resources.bin` 退出 lite 发布链（保留在仓库历史/旧主线）。

### 6.2 旧固件回退

- DFU 降级防护（Bootloader 配置）会拒绝 `fw_version` 低于设备已存版本的包（`tools/dfu_release.py:77-83`）。lite 设备（0x30）**不能用 OTA 回退** 到 0x21 完整版。
- 回退手段：
  1. SWD 刷 `*-full.hex`（含 SD/Bootloader/settings；通常需整片擦除，**8 KiB 用户数据会丢**）；
  2. 若必须保数据回退，需要 Bootloader 关闭降级防护或重新签一个“回退桥”固件（版本 >0x30 但行为等同旧版），**不建议**；
  3. 发布说明中写明“lite 为单向前进，回退需 SWD”。
- 若 Lead 选择 `APP_VERSION=0x22`，同理（0x22 > 0x21）；但 `0x22` 需先确认旧主线不再发版（§3.1）。

### 6.3 网页缓存版本

- 部署 `html/` 整个目录（含 `legacy/`）不变；`sw.js` 版本 bump + `activate` 清旧 cache（`sw.js:91-99`）；页面保留“有新版本，刷新后生效”横幅（`index.html:612-618`、`main.js` 对应逻辑）。
- 已安装旧 PWA 的用户可能仍缓存旧 `main.js`：旧页面连接 lite 设备时按 §3.4 降级（可接受），连新网页发布说明建议“强刷/等待 SW 更新”。

### 6.4 测试影响清单

> 只列协议/网页相关；宿主 C/Python 测试与固件裁剪相关的完整清单由任务 01/05 汇总。数量为当前 `^test(`/`def test_` 计数（本次只读统计）。

| 测试文件 | 现状规模 | 处置 |
| --- | --- | --- |
| `tests/test_ble_lifecycle.cjs` | 853 行 / 39 项 | **改 + 删 + 增**：保留连接/INIT 30 s/模式 ACK/显示 ACK/传图/重试/RESTART/SLEEP/SYS_RESET/时间包；删约 8 项（`external resource installer`、todo 模式、`getWireCommand` 旧编号、旧固件边界 `appVersion<0x21`）；新增约 10 项（4 B 版本解读、CAP_LITE 判定、非 lite 拒连、SLEEP 仅一次、模式 2–5 被拒；`0x25` META/BEGIN/DATA/COMMIT/幂等/掉线 + GLY1 容量预检为 **v1.1** 用例）。目标 ~45–50 项 |
| `tests/test_legacy_ble_transfer.cjs` | 279 行 / 13 项 | **删/重写**：它测的是当前 `ble_transfer.js` 的旧固件 bitmap/边界兼容（`fixture()` 直接加载 `html/js/ble_transfer.js`），旧固件支持被移除后，5–7 项删除，其余并入新的传图测试 |
| `tests/test_legacy_connection_flow.cjs` | 423 行 / 17 项 | **不变**（只加载 `html/legacy/**`，`test_legacy_connection_flow.cjs:148,270-275`） |
| `tests/test_legacy_web_compatibility.cjs` | 331 行 / 16 项 | **改**：边界/跳转/DFU 禁用文案断言保留；新增 CAP_LITE/版本特性 4 B 断言；“per-version opcode”类断言删除 |
| `tests/test_calendar_annotations_web.cjs` | 576 行 / 27 项 | **改**：编辑器/pack/unpack/`0xA2`/`0xA8` 断言保留（v1.0 即可）；`ensureFonts`/`0x26` 相关改为 `0x25` GLY1（**v1.1**）；新增容量预检、META 跳过、掉电重传（v1.1） |
| `tests/test_font_sync.cjs` | 232 行 / 13 项 | **删**（`font_sync.js` 删除），其“缺字检测/合并/容量”断言迁入新的 glyph 测试 |
| `tests/test_font_builder.cjs` | 465 行 / 23 项 | **保留大部分**；删除 ERS/资源包相关；新增 GLY1 记录流编码断言（**v1.1**） |
| `tests/test_font_sources.cjs` | 11 项 | 保留 |
| `tests/test_resource_web.cjs` | 1,166 行 / 59 项 | **删**（`0x26`/资源安装器删除） |
| `tests/test_resource_builder.cjs` / `test_resource_erase.cjs` / `test_resource_recovery.cjs` / `test_resource_timing.cjs` / `test_resource_archive.cjs` / `test_resource_draft.cjs` | 32/10/8/5/5/… 项 | **删**（外置资源链路整体移除） |
| `tests/test_todo_calendar_web.cjs` / `test_todo_sync.cjs` / `test_todo_*.py` / `test_todo_items.c` | 63/18/… 项 | **删**（待办裁剪） |
| `tests/test_service_worker_assets.cjs` | 186 行 / 6 项 | **改**：`EAGER_COUNT/LAZY_COUNT/PRECACHE_TOTAL/CORE_COUNT/OPTIONAL_COUNT`（`:19-23`）随新清单更新；若删 `lazyScriptManifest`，相关测试项删除；`ASSET_VERSION`/`CACHE_VERSION` 断言保留 |
| `tests/test_protocol_sync.py` | 50 行 | **改**：`fw_version == web_min == 0x21` 断言（`:27-43`）拆为 `web_min == 0x21` + `LITE_VERSION == 0x30`；能力位图在固件头/网页各一处定义且值一致；新增 `0x25/0xAC` 同步断言；删除 todo 模式/`MODE_TODO` 断言（`:44-49`） |
| `tests/test_rle.cjs` | 14 项 | 保留 |
| `tests/test_rle_transfer.cjs` | 192 行 / 5 项 | 保留（RLE 能力/混用/CRC 与块数语义不变），可补充“块数不随 RLE 变化”断言 |
| `tests/test_ble_lifecycle.cjs` 中 `test_image_workspace.cjs`（13 项）/`test_paint_*`/`test_ui_tools.cjs` | — | 图片产线保留，测试保留 |
| `tests/test_dfu_release.py` | 571 行 / 31 项 | **改**：资源包清单（`RESOURCE_PACKAGES`/`PERSONAL_RECORD_PACKAGES` 相关用例）改为“lite 无资源包”；`default_application_version()` 断言改为 lite 版本（`:477-488` 需同步）；full/ota/settings/审计断言保留 |
| `tests/test_dfu_layout.cjs` / `test_dfu_resume.cjs` / `test_dfu_transport.cjs` | 12/12/9 项 | **不变**（网页 DFU 禁用的实现保留） |
| `tests/test_cmd_policy.c` | 121 行 | **改**：模式合法集合 {0,1}、删除命令集合、`0x25` 不适用（新命令不在 cmd_policy） |
| `tests/test_calendar_annotations.c` | 346 行 | **保留**（ANNO 格式不变；若落盘改内置 Flash，store 相关 C 测试改 stub） |
| `tests/test_resource_store.c` / `test_resource_erase.c` / `test_resources_reload.*` / `test_font_store.c` / `test_u8g2_external_cache.c` | 795/123/… 行 | **删/改**：外置 Flash 驱动与 ERS 存储移除后，对应宿主测试删除；字模读取改内置覆盖表后新增 `test_glyph_overlay.c` |
| `tests/test_application_build.py` / `test_build_config_parity.py` | 178/212 行 / 8/8 项 | **改**：Makefile 源文件清单（删 fm25q04b/resource_*/todo_*，加 glyph store/0x25 模块） |
| `tests/test_service_lifecycle.py` / `run_host_tests.sh` | 207/188 行 | **改**：fixture 拼接的 .c 列表随模块删除调整 |
| 新增测试 | — | v1.0：`test_lite_caps.cjs`（版本特性 4 B 解析/降级矩阵）、`test_lite_storage_powerloss.c`（20 B 记录头 + commit 原子性，交任务 02 模式）；v1.1：`test_lite_protocol.cjs`（`0x25` 客户端状态机/字节格式/超时/1,024 B 预检）、`test_glyph_overlay.c`（GLY1 解析+覆盖查字+缺字回退） |

> 规模提醒：被删/改的协议相关测试约 **1,600+ 行**（`test_ble_lifecycle` 853 + `legacy_ble_transfer` 279 + `calendar_annotations_web` 576 等），需要安排一轮集中改造；建议以“先加新协议测试、再删旧模块测试”的顺序保持 CI 绿。

---

## 7. 风险与待确认项

| # | 风险 / 待确认 | 影响 | 建议 / 需要谁决定 |
| --- | --- | --- | --- |
| 1 | 子集字模容量：64 条标注最坏 192 个不同 CJK ≈6.7 KB，而任务 02 的物理硬上限仅 **1,186 B**、v1.1 协议上限 **1,024 B（≈28 字）** | 极端用户无法保存全部生僻字 | 网页强制“缺字/容量预检”并明确失败或占位；v1.1 建议 ANNO 64→32 条（寿命 5.5→11 年）；**不再讨论 4 KB/6 KB 槽（物理不可行）** → **Lead + 任务 02/03 决策** |
| 2 | 任务 02 的内置 Flash 布局/寿命：8 KiB 区需同时容纳 config+ANNO(≤1,060 B 记录)+HOL1(≤532 B)+TIME+可选 GLY(≤1,044 B 记录)，且“旧+新记录同页共存” | GLY 上限与 ANNO 寿命互相挤压 | **已由任务 02 定案**：20 B 记录头 + commit 字；硬上限表见 §2.4.8；寿命由 ANNO 编辑频率决定（64 条+GLY 10 次/天≈5.5 年，32 条≈11 年）→ 采用其结论，勿按 4,080 B 设计 |
| 3 | GLY1 渲染消费方式未定：u8g2 overlay 查字 vs 重编码整字体 | 若选整字体替换，WQY12 整包 ~8.4 KB 超出 8 KiB 数据区 | 推荐 overlay（新增 `u8g2_font_source` 覆盖源，`GUI/u8g2_font.h:90-113` 已预留 source 抽象）→ **任务 03 决策**（Lead D11 已倾向 overlay 路线） |
| 4 | `0x25` 固件实现成本：ISR 收帧 + 256 B 暂存 + 主循环 NVMC 写 + `0xAC` 可靠槽 + 掉电测试 | 约 +1–2 KB Flash / +300 B RAM（**未验证**，需 size-spike 复核） | 任务 05 在 lite 预算里核对；若超预算，退化为“只支持字模槽 + 更小包” |
| 5 | 旧网页降级矩阵无法阻止误点被删功能（仅错误码/超时） | 用户看到“失败/未被接受”文案 | 发布说明 + 新版网页；建议保留 §2.3 的 `0x26` 错误桩；**产品/Lead 决策** |
| 6 | `APP_VERSION=0x30` vs `0x22`/`0x40` | DFU 版本排序、回退策略 | 推荐 0x30（与 Lead 草案一致）；旧主线留 0x22–0x2F，若旧线要占 0x30 段则用 0x40；**Lead 决策** |
| 7 | MTU 不足（<113，L<110）时 800×480 无法传图（>512 块） | 少数浏览器/系统下传图不可用 | 网页明确提示并禁止发送（`main.js:602-621` 已有下限）；是否放宽块上限（改 RAM/时间）由任务 01/03 评估 |
| 8 | 传图时间/能量数字全部是估算 | 省电结论可能偏差 | 实机测 4 个场景（15/30 ms、1M/2M、RLE 开/关），记录到 `output/`；**任务 01/05 实测** |
| 9 | 调试日志 `ble_log` 产生额外通知（现状连每次命令都发 `[CMD]`） | 传图/标注期间 HVX 拥塞、功耗 | lite 默认关闭 `BLE_LOG_REDIRECT_ALL_NRF_LOG`（`EPD/board/EPD_config.h:4-6`）；诊断版保留 |
| 10 | 网页预览的日历/字模数据与固件内置版本可能漂移 | 预览与实机不一致 | 建议 `PROTO_GEN` 之外再暴露 `CAL_REV`/`FONT_REV`（放能力位之后的扩展字节或 `GET_CONFIG` 保留字节）→ **待定** |
| 11 | 网页 DFU 当前禁用（`WEB_DFU_ENABLED=false`） | lite 升级只能 SWD/第三方工具 | 是否开放 OTA 页由产品决策；开放时 `dfu.js` 无需协议改动，但发布包名/版本说明需更新 |
| 12 | 回退只能 SWD，且 full HEX 会擦 8 KiB 数据区 | 用户标注/字模丢失 | 发布说明中明确；如必须保数据回退，需 Bootloader 策略变更（不建议） |
| 13 | 网页大改（-60% 代码）与测试集中改造 | 回归窗口 | 分批：先能力位/降级（低风险），再删模块，最后换 `0x25`；每批跑 `test_ble_lifecycle.cjs` + PWA 测试 |
| 14 | 旧主线是否继续发版（0x22–0x3F 占用） | 版本号规划 | **Lead/发布负责人确认** |
| 15 | lite 是否保留 `SET_TIME/SYS_SLEEP/CFG_ERASE/0x21` 等低价值命令 | Flash/测试面积 | 本文建议：`SET_TIME/SYS_SLEEP/CFG_ERASE` 保留、`SET_WEEK_START` 删除；**Lead 可一次性裁剪** |
| 16 | 8 KiB 数据区竞争：Lead 草案 F5 的“年度节假日/调休表”也要落同一 NVM（`docs/lite-firmware-design-20261110.md:234`） | 直接压缩 GLY 可用上限（HOL1 512 B 已计入 1,186 B 硬上限） | **已由任务 02 定案**：HOL1 走 slot `0x03`、≤512 B，rodata 保留默认年表兜底；预算表见 §2.4.8 |
| 17 | v1.1 启用 GLY 的 Flash 预算前置：新增 +1.0–2.0 KB → BIN 52.6–53.6 KB，余量 6.6–8.3% 低于 ≥10% 目标（`02 §4.2:606-614`） | v1.1 达不到项目余量门槛 | 先在渲染器/日历表下沉等备选中回收 1.5–2 KB，再启用 GLY；否则 GLY 继续推迟（不要压缩 ANNO/掉电语义） |
| 18 | Lead 草案仍写 GLY1 ≤2,048 B（`docs/lite-firmware-design-20261110.md:412,431,649`），与任务 02 的 1,024 B/1,186 B 冲突 | 设计文档自相矛盾、网页预检写错 | **以 02 §3.5 为准修正为 1,024 B 协议上限 / 1,186 B 硬上限**；已在本文件 §2.4.5/§2.4.8 统一 |

---

## 附录 A：关键数字出处

| 数字 | 值 | 出处 |
| --- | --- | --- |
| ATT MTU 配置 / 有效 L | 247 / 244 | `SDK/17.1.0_ddde560/sdk_config.h:10081-10083`；`main.c:764-770`；`EPD_service.h:62` |
| Data Length | 251 | `sdk_config.h:10048-10054` |
| 事件长度 | 6（7.5 ms） | `sdk_config.h:10074-10078` |
| 连接参数 | 7.5–15 ms / latency 6 / 4000 ms | `main.c:81-93` |
| 传图块上限 | 512 | `EPD/service/epd_cmd_policy.h:55` |
| 传图块头/CRC | 8 B / CRC16 CCITT 0x8408 | `epd_service_transfer.c:41-50,118-160` |
| RLE 解压上限 | 236 B | `EPD/service/epd_rle.h:19-20` |
| 标注最大 | 64×16 B + 16 B = 1040 B | `GUI/calendar_annotations.h:20-28` |
| 标注 label | ≤9 B UTF-8 | `GUI/calendar_annotations.h:25` |
| 配置结构 | 14 B | `EPD/board/EPD_config.h:12-29` |
| 初始通知 | 14 B 配置 → mtu= → v= | `EPD/service/EPD_service.c:600-623`；`epd_service_control.c:209-227` |
| 基础字模 | 4,315 + 4,830 + 389 = 9,534 B | `html/resources/fonts/*.bin` 文件大小 |
| WQY12 字形数 / 记录均值 | 132 个 unicode / 35.1 B | 本任务只读解析（附录 B 方法） |
| 800×480 单平面 | 48,000 B | 800×480/8 |
| 每平面块数 | 204 | ceil(48000/236) |
| Web 临时超时 | INIT 30 s / MODE 45 s / DISPLAY 90 s | `html/js/main.js:493-495` |
| 标注回读/提交超时 | 4 s / 30 s | `html/js/calendar_annotations.js:641-643,45` |
| 资源请求超时 | 5 s（激活期 90 s） | `html/js/resource_store.js:7,110,136-146` |
| 网页 JS 总量 | 782,619 B（eager 466,950 B） | `html/js` 递归文件大小（本任务统计） |
| 网页模块行数 | main 2,509 / index 641 / calendar 765 / ble_transfer 550 | 本任务统计 |
| lite 数据区 | 8 KiB `[0x27000,0x29000)` | `tools/dfu_release.py:24-40`、`tests/test_dfu_release.py:305` |
| APP_VERSION 现状 | 0x21 | `EPD/service/EPD_service.h:51` |
| 网页门槛现状 | 0x21 | `html/js/main.js:1-11` |

## 附录 B：基础字模解析方法（可复算）

只读脚本（Python，本任务执行）：按 u8g2 23 B 头解析 `html/resources/fonts/*.bin`——字节 0=glyph_cnt、1=bbx_mode、2–8=位宽参数、9–16=几何（8×int8）、17–22=三个 **大端** u16 表偏移；ASCII 表记录 `[code u8, size u8]`，Unicode 表记录 `[code u16BE, size u8]`。结果：

| 文件 | 字节 | glyph_cnt | ASCII 记录数 | Unicode 字形 | Unicode 记录 min/avg/max |
| --- | --- | --- | --- | --- | --- |
| `u8g2_font_helvB18_tn.bin` | 389 | 18 | 18/18/1 | 0 | 4/19.5/34 B（ASCII） |
| `u8g2_font_wqy12_t_lunar.bin` | 4,830 | 142 | 10/10/76 | 132（U+2103..U+9F99） | 8/35.1/54 B |
| `u8g2_font_wqy9_t_lunar.bin` | 4,315 | 228 | 63/31/20 | 132 | 9/24.4/29 B |

→ GLY1 容量估算（**v1.1 协议上限 1,024 B**）：`(1024−16)/35.1 ≈ 28` 个典型 WQY12 CJK 字形，最坏 `1008/54 ≈ 18` 个；任务 02 的物理硬上限 1,186 B 对应约 33 个典型字形（留出 ANNO 追加余量后的值，`02 §3.5.2:517`）。4,080 B/115 字的旧估算已作废。

---

## 8. 供 Lead 综合的关键结论（≤15 条）

1. **协议差距不是瓶颈**：现状 `0x30/0x31/0x32` + RLE + CRC16 + 块 ACK + 整层重试链路完整且已被 `tests/test_ble_lifecycle.cjs`（39 项）覆盖，lite **原样保留**，无需改协议。
2. **lite opcode 表**：保留 16 个旧 opcode（`INIT/CLEAR/REFRESH/SLEEP/SET_TIME/SET_MODE/SYNC_TIME_SILENT/SET_ANNOTATIONS/WRITE_BLOCK/QUERY_STATUS/RESET_TRANSFER/SET_CONFIG/SYS_RESET/SYS_SLEEP/GET_CONFIG/CFG_ERASE`），删除 3 个命令（`SET_PINS/SET_WEEK_START/0x26` 及其内部 12 个 op），**新增 `0x25 LITE_DATA` + `0xAC` 应答**；完整表见 §2.1。
3. **新增通道字节级已给**：`0x25` 停等（META/BEGIN/DATA/COMMIT/ABORT），帧头 7 B、DATA ≤237 B、整包 CRC32；落盘语义按任务 02 = 20 B 记录头 + commit 字（BEGIN 写 pending、COMMIT 写 `commit=0` 原子提交，不物理擦页）。GLY1（**v1.1**）包 16 B 头 + u8g2 记录（复用 `font_builder.encodeRecord`），**协议上限 1,024 B（≈28 个典型汉字；8 KiB 物理硬上限 1,186 B）**；**v1.0 不启用 GLY（Lead D11），缺字占位**。
4. **标注仍走 `0x24`**（ANNO 16 B 头 + 64×16 B 记录，`0xA2/0xA8` 不变），只把落盘从外置 Flash 改内置 Flash；`0x25` 只服务子集字模，先字模后标注保证引用一致。
5. **版本建议**：`APP_VERSION = 0x30`（与 Lead 草案一致；备选 0x22/0x40）；`NEW_WEB_MIN_FIRMWARE_VERSION` **保持 0x21**；版本特征 `0x0003` 扩为 4 B `[APP_VERSION, PROTO_GEN=2, CAP_LO, CAP_HI]`，16 位能力位图（`CAP_LITE=0x0800` 等，见 §3.2），**功能判定只查 caps，不查版本号**。
6. **GATT/MTU 不变**：服务/特性 UUID、属性、安全、ATT MTU 247（L=244）、广播名称、连接参数全部沿用；唯一改动是版本特性长度 1→4 B。
7. **降级策略**：旧网页→lite 设备：传图/标注/校时/日期模式可用，资源/待办/时钟失败（建议 `0x26` 回 4 B `A7 … INCOMPATIBLE` 快速失败）；新网页→旧设备：读不到 `CAP_LITE` 即提示改用旧网页、不发命令。
8. **传图数字**：800×480 BWR 两平面 96,000 B → **每平面 204 块、共 408 块**（MTU 244、chunk 236），栅栏带响应约 22 次；RLE **不减少块数**，只减少每包空口字节。估算传图 **3–7 s（典型）**、最坏 ~13 s（30 ms/1 包），完整“传图+全刷”约 6–10 s（**假设，需实测**）。
9. **RLE 结论**：保留（省电/鲁棒性），但在 MTU 247 下对抖动照片收益 <5%、对文字/白底可省 50–85% 空口；若想显著提速需“每包多块/更大 raw chunk”的协议演进，**v1 不做**。
10. **重传/续传**：保留块 CRC/整层 3 轮重试/QUERY_STATUS；**不做跨连接断点续传**（修 `sendImageWithResume` 命名误导即可）。
11. **网页改造清单**：删 `todo_*.js`、`resource_installer.js`、`resource_store.js`、`resource_editor.js`、`resource_builder.js`、`font_sync.js`、`ui_tools` 大部分（合计约 480 KB）；改 `main.js`(102.8 KB)、`index.html`(72.1 KB)、`calendar_annotations.js`(31.7 KB)、`ble_transfer.js`(22.2 KB)、`sw.js`；新增 `glyph_upload.js`；保留 `rle/dithering/crop/paint/font_builder/font_sources` 与三份基础字模 BIN（9,534 B，预览用）。
12. **网页工作量估计**：v1.0 约 **7–10 人日**；v1.1（GLY1/`0x25` 客户端 3–4 人日 + 额外测试）再 **+3–5 人日**；合计 **10–15 人日（1 人约 2–3 周，假设）**，且 v1.1 以 Flash 预算达标为前提。
13. **固件成本与前置**：`0x25` 状态机 + GLY 覆盖查字约 **+1.0–2.0 KB Flash / +300 B RAM**（未验证）；8 KiB 日志记录上限：config 36 B、ANNO ≤1,060 B、GLY ≤1,044 B、HOL1 ≤532 B、TIME 24 B。**v1.1 镜像 52.6–53.6 KB、余量 6.6–8.3% < 10% 目标，需先回收 1.5–2 KB 才能启用 GLY（任务 02 §4.2）**。
14. **发布/DFU**：`APP_VERSION=0x30` 自动成为 DFU 版本（降级防护生效），产物仍是 `*-ota.zip` + `*-full.hex` + `*-settings.hex` + `release.json`；lite 发布需移除 `RESOURCE_PACKAGES/PERSONAL_RECORD_PACKAGES` 与资源打包钩子；OTA 回退到 0x21 被拒，回退需 SWD full HEX（会擦 8 KiB 用户数据区）。
15. **测试改造量**：协议/网页相关约 1,600+ 行测试需删/改（`test_ble_lifecycle.cjs` 39 项改到 ~45–50 项、`legacy_ble_transfer` 删、`calendar_annotations_web` 改、`resource_*/todo_*` 删、`test_protocol_sync.py` 改、`test_service_worker_assets.cjs` 改），并新增 `0x25/GLY1/能力位/掉电` 测试；建议“先加新测、再删旧测”。

---

*本文档为 task-4 唯一产物，仅覆盖协议/网页契约；日历渲染与字模消费细节见任务 03，内置 Flash 布局见任务 02，固件裁剪/省电见任务 01，Flash/RAM 量化见任务 05。*
