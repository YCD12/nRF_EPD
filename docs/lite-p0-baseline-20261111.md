# lite 固件 P0 基线、协议契约与决策记录

日期：2026-11-11。状态：P0 完成（本机可复现基线已记录，契约已冻结供 P1 实现）。
关联计划：[lite-implementation-plan-20261111.md](lite-implementation-plan-20261111.md)。本文件不替代计划，只记录 P0 的**实测证据**和**P1 不可再漂移的接口数值**。

## 1. full 基线（P0 实测）

### 1.1 构建环境

| 项目 | 值 |
| --- | --- |
| 工作区 | `D:\Desk\hema\he-ma_n-rf_-epd` |
| Git HEAD | `cd426a1`（工作区仅 docs 未跟踪） |
| 编译器 | xPack GNU Arm Embedded GCC 9.3.1 (`arm-none-eabi-gcc.exe (xPack GNU Arm Embedded GCC, 64-bit) 9.3.1 20200408`) |
| GCC 路径 | `tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin/` |
| Make | GNU Make 4.4.1（Cygwin，`D:\cygwin64\bin\make.exe`） |
| Python | 3.13.0（`%LOCALAPPDATA%\Programs\Python\Python313`） |
| SoftDevice | S112 7.3.0（`s112_nrf52_7.3.0_softdevice.hex`） |
| Bootloader | `tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex`（57,546 B） |

构建命令（与 `build.bat` 的 make 参数一致；本机验证用）：

```text
make -f Makefile.nRF52_linux nrf52811_xxaa \
  PROJ_DIR=D:/Desk/hema/he-ma_n-rf_-epd \
  SDK_ROOT=D:/Desk/hema/he-ma_n-rf_-epd/SDK/17.1.0_ddde560 \
  TOOLS_DIR=D:/Desk/hema/he-ma_n-rf_-epd/tools \
  GNU_INSTALL_ROOT=D:/Desk/hema/he-ma_n-rf_-epd/tools/windows_tools/gcc/xpack-arm-none-eabi-gcc-9.3.1-1.3-win32-x64/bin/ \
  MAKE=make.exe PASS_LINKER_INPUT_VIA_FILE=0
```

### 1.2 体积与 RAM

| 指标 | 值 |
| --- | --- |
| `.text` | 55,712 B |
| `.data` | 220 B |
| `.bss` | 9,232 B |
| 静态 RAM（data+fs_data+bss） | 9,452 B |
| 栈预留 | 2,048 B（`.stack_dummy`） |
| RAM 预留 | 11,500 / 15,656 B（free 4,156） |
| 应用 BIN | **55,932 B** |
| 应用槽 | 57,344 B（`[0x19000,0x27000)`） |
| Flash free | **1,412 B（2.46%）** |

P2 门槛（计划 §6.1）：目标 ≤51,609 B（10% 余量），绝对底线 ≤53,248 B 且 free ≥4,096 B。当前距离绝对底线还需净减 **2,684 B**，距离目标需净减 **4,323 B**。

### 1.3 可复现性证据

- BIN SHA256：`5DB15CCD5380826C0BF02608A17906411F3C686B6198CDE2A648FD2B00B71D55`
- 干净重建后的 BIN 与本仓库原有 `_build/nrf52811_xxaa.bin`（55,932 B）哈希一致，说明基线可复现。
- ELF SHA256：`F1435BA3CC92A79760FD6E1AF9BA1342D1E07D56018E57FCB5B3E3F339BF5BCE`
- 基线产物保留在 `_build/baseline-full-20261111/`（bin/hex/out/map/build-options/dfu-audit.json）。该目录是构建产物，不提交 Git。

### 1.4 主机测试基线

`build.bat test`（Cygwin bash + host gcc + `_build/host_tests`）通过：`HOST_OK`，exit 0，共 65 个主机测试可执行文件。P1 起每次改动后必须保持通过。

### 1.5 DFU / Bootloader 审计（仓库产物，非现场机）

`tools/dfu_release.py --audit-only` 对本次应用 HEX + 仓库 8 KiB Bootloader + S112 的结果（完整 JSON 见基线目录）：

```json
{
  "bootloader_layout": {
    "magic": 826559554,
    "version": 1,
    "app_start": 102400,
    "bootloader_start": 167936,
    "app_data_bytes": 8192,
    "settings_backup": 188416,
    "settings": 192512,
    "security_flags": 3
  },
  "secure_dfu": {
    "signed_app_required": true,
    "downgrade_prevention": true,
    "effective_update_mode": "dual-bank-if-space-else-single-bank",
    "external_firmware_slots": 0
  }
}
```

结论：仓库 Bootloader 明确声明 `BLD1` layout v1、`app_data_bytes=8192`（`[0x27000,0x29000)`），应用区 `[0x19000,0x27000)` 不被 OTA 复用。**现场机 UICR/BLD1 仍必须按计划 §9.1 核对后才能写数据区**；本记录只证明仓库产物自洽。

- Bootloader HEX SHA256：`446541722100B923C25DC4B24B423058F3ACF9C88567345BAF459EEDD69E1C3F`
- SoftDevice HEX SHA256：`92BCDC1AA51142ED212BB0DBCDF57093A1BAD391F1CF5ADCA60EFFE14BDB7EC6`
- `dfu_release.py` 默认应用版本 = `APP_VERSION` = `0x21`；可用 `DFU_APPLICATION_VERSION` / `--application-version` 覆盖。

## 2. 冻结契约（P1 实现按此执行）

### 2.1 版本特征 0x0003（shared，full/lite 同一格式）

长度 **4 B**，`max_len=init_len=4`，只读：

| 偏移 | 字段 | 说明 |
| --- | --- | --- |
| 0 | `APP_VERSION` | 保持 `0x21`（P1 开发期 full/lite 相同；最终发布版本留待现场版本审计后由 P6 决定，可用 DFU_APPLICATION_VERSION 覆盖） |
| 1 | `PROTO_GEN` | `1` = 能力协商代次；旧固件无此字节 |
| 2 | `CAP_LO` | 能力位低 8 位 |
| 3 | `CAP_HI` | 能力位高 8 位 |

兼容性：旧网页（新/legacy）一律只读 `getUint8(0)`，长度扩到 4 不改变其读取；它们仍按旧逻辑工作，不会被识别为 lite 专用能力。新网页（P4）按返回长度 1/4 分流。

### 2.2 能力位（16 位，little-endian）

| bit | 名称 | full | lite 目标 |
| --- | --- | --- | --- |
| 0 | `CAP_CALENDAR` | 1 | 1 |
| 1 | `CAP_IMAGE` | 1 | 1 |
| 2 | `CAP_CLOCK_MODES` | 1 | 0 |
| 3 | `CAP_TODO` | 1 | 0 |
| 4 | `CAP_ANNOTATIONS` | 1 | 0 |
| 5 | `CAP_EXTERNAL_RESOURCES` | 1 | 0 |
| 6 | `CAP_PARTIAL_REFRESH` | 1 | 0 |
| 7 | `CAP_EXTERNAL_FLASH` | 1 | 0 |
| 8 | `CAP_INTERNAL_STORAGE` | 0 | 1 |
| 9 | `CAP_HOLIDAY_TABLE` | 0 | 1 |
| 10 | `CAP_BROADCAST_CONFIG` | 0 | 1 |
| 11 | `CAP_TIME_STATUS` | 0 | 1 |
| 12 | `CAP_DFU` | 1 | 1 |
| 13 | 保留 | 0 | 0 |
| 14-15 | 产品类型（0=full，1=lite） | 0 | 1 |

数值：

- full：`0x10FF`
- lite 目标：`0x5F03`；当前 P1 实际公布：`0x5003`（bit 8–11 尚未实现，清零）

能力位只描述**当前构建实际提供**的能力。`EPD_TARGET_CAPABILITY_BITS` 保存上表目标，`EPD_IMPLEMENTED_CAPABILITY_MASK` 控制当前可用项，二者交集才对外公布；不能仅凭接口常量已定义就开启未实现的能力。

### 2.3 新增 opcode 分配（全仓库审计通过）

现状：固件 `EPD/service/epd_protocol.h` 与网页 `html/js/main.js` 的 `EpdCmd` 均未使用 `0x25/0x27/0x28..0x2F/0xA3..0xA5/0xAC/0xAD`。因此冻结：

| 名称 | 值 | 用途 |
| --- | --- | --- |
| `EPD_CMD_EXT` | `0x27` | 扩展设置/年度表会话入口（写入共享命令特征） |
| `EPD_RSP_EXT` | `0xAD` | 扩展通道 ACK/响应/状态通知（通知特征） |
| `EPD_RSP_TIME_STATUS` | `0xAC` | `TIME_STATUS` 20 B 响应/通知 |
| `EPD_CMD_LITE_DATA` | `0x25` | **不使用**（旧设计草案编号，保留不复用） |

### 2.4 扩展帧格式（P1 冻结；P1 固件与网页测试向量按此）

请求（写入 `0x0002` 命令特征），通用 5 B 头：

```text
[0] 0x27
[1] op        0=GET, 1=SET, 2=BEGIN, 3=DATA, 4=COMMIT, 5=ABORT
[2] record    1=TIME_STATUS, 2=BROADCAST, 3=HOLIDAY
[3] schema    当前 1
[4] token     1..255 请求；0 保留给设备主动通知
[5..]        op/record 特定字段
```

响应/ACK（通知特征）：

```text
[0] 0xAD
[1] op
[2] record
[3] token     回显请求 token
[4] result    0=OK，非 0 沿用 RS_* 语义
[5..]         record 特定数据
```

约束：完整 ATT value ≤ `min(MTU-3,244)`；P1 固件在普通 16 B 命令队列**之前**分流 `0x27`；同一连接同时只允许一个未完成会话；`TIME_STATUS` 是唯一不包在 `0xAD` 里的响应（见下）。

### 2.5 TIME_STATUS 20 B（0xAC）

固定 20 B；GET 请求为 `[0x27,0,1,1,token]`，响应与主动通知同格式：

| 偏移 | 字段 | 说明 |
| --- | --- | --- |
| 0 | `0xAC` | opcode |
| 1 | `state` | 0=INVALID，1=LAST_KNOWN，2=VALID |
| 2 | `needs_sync` | 0/1 |
| 3 | `has_last_date` | 0/1；无日期时 4..7 填 0，其他字段仍有效 |
| 4-7 | `last_date_local` LE32 | 本地日期的 00:00:00（DEVICE_LOCAL_EPOCH）；禁止填伪造 epoch |
| 8 | `time_basis` | 1=`DEVICE_LOCAL_EPOCH` |
| 9 | `source` | 0=unknown，1=SET_TIME，2=SYNC_TIME_SILENT，3=restored_anchor，4=RTC 连续 |
| 10-11 | `status_generation` LE16 | 单调递增；旧代次不允许倒退 |
| 12 | `token` | GET 回显；主动通知为 0 |
| 13 | `flags` | 保留，0 |
| 14-19 | reserved | 0 |

推送条件：首连接首次 `TIME_STATUS` GET（表明对端支持扩展）后才启用后续主动推送；初始通知三段顺序保持 `14 B 原始 config → mtu 文本 → v 文本`，状态快照排在其后。

### 2.6 内部 NVM 记录预算（A/B 两页，单页 4,096 B）

记录头 20 B（little-endian）：`type u8, schema u8, seq u16, len u16, flags u16, payload_crc32 u32（offset 8）, header_crc32 u32（offset 12，覆盖 0..11 字节）, commit u32（offset 16；0xFFFFFFFF 未提交，0x00000000 已提交）`。页头 16 B：`magic u32('LTN1')（offset 0）, version u32=1（offset 4）, generation u32（offset 8）, commit u32（offset 12）`；页提交字段最后写 0。`lite_store` 的 scan 同时校验 header CRC 和 commit，torn/未知记录不会被追加覆盖。

首版最大有效快照（payload）：

| 记录 | type | payload | 含 20 B 头并向上四字节对齐 |
| --- | --- | --- | --- |
| CONFIG | 1 | 14 B | 36 B |
| BROADCAST | 2 | 5 B（mode/interval/version/flags） | 28 B |
| TIME_ANCHOR | 3 | 9 B（local_date/time_basis/source/validity/generation） | 32 B |
| HOLIDAY | 4 | ≤748 B（16 B 包头 + 366×2 B） | 768 B |
| META/FORMAT | 5 | 8 B | 28 B |

合计快照 892 B（每条记录占用为 align4(20 + payload)，含尾部填充；下一记录必须四字节对齐）；页头 16 B；整理预算保留 512 B；单页追加预算 `4096-16-892-512 = 2,676 B`。2026-11-15 已接入 `LITE_STORE_SNAPSHOT_BYTES`/`LITE_STORE_COMPACTION_SLACK` 编译期断言、逐类型长度上限及运行期写入不跨页检查；512 B 是容量预算余量，不是每次整理的提前触发水位。

锚点写入模型（计划 §6.3.1）：正常模型 26 次/24 h × 32 B = 832 B/天，以追加预算估算约 3.2 天整理一次。修正旧稿：当前实现每次整理只擦目标页一次，旧页在未来轮换时才擦，不是每次擦两页。长期均衡轮换时每页平均约分摊一半整理次数；这不构成最坏擦除率证明。P3 还需纳入配置/年表写入、装箱浪费、复位和失败重试，按模拟器输出的最大单页日擦除次数及目标器件保证值计算寿命，不套用通用 10k 保证。

RAM 分项预算（P1 冻结数量级，P2 实测）：NVM 写 staging ≤772 B（HOLIDAY 记录含头，4 B 对齐）；扩展接收帧 ≤244 B；扩展回复/重发 ≤64 B；HOLIDAY 校验 staging 与 NVM staging 为同一缓冲；TIME_STATUS/TIME_ANCHOR 状态 ≤64 B。新增静态 RAM 合计 ≤1,144 B（772＋244＋64＋64；同一年度表缓冲只计一次），P1 起在 `memory` 目标输出中核算。

### 2.7 lite 默认值与迁移

- lite 默认 `display_mode = MODE_CALENDAR (1)`；full 保持 `MODE_CLOCK_CALENDAR (2)`。
- 读到 full 时代或非法模式（2..5、>5）→ 映射到 `MODE_CALENDAR`，不进入未编译渲染路径；配置校验在共享 `epd_config_apply` 的 profile hook 中拒绝，不能只靠 `SET_MODE` handler。
- `wakeup_pin` 单一真源 = `epd_config_t.wakeup_pin`（14 B 配置 byte 8，默认 0xFF）；新网页通过 `SET_CONFIG 0x90` 写入；`SET_PINS 0x00` 不写该字段。切入按需广播前必须校验：0..31 且不等于面板引脚/外置 Flash（P0.12/13/14/15）/已禁用资源引脚。
- `CFG_ERASE 0x99`：清基础配置 + 广播配置 + 恢复默认日历/持续广播；不擦 HOLIDAY/TIME_ANCHOR/整页 NVM。
- 完整断电 INVALID；WDT/软复位/DFU/System OFF 唤醒：有合法锚点 → LAST_KNOWN（恢复最后保存日期、冻结跨日、needs_sync），无锚点 → INVALID；只有成功校时进入 VALID。

### 2.8 共享构建宏（P1 落地）

- `EPD_PROFILE_FULL=1` / `EPD_PROFILE_LITE=1` 二选一（profile makefile 传入），`epd_features.h` 编译期校验。
- 功能开关集中在 `EPD/app/epd_features.h`（`EPD_FEATURE_*`），业务文件只允许经该头判断；每文件 feature 条件块遵守计划 §5.1 的 ≤10 处上限。
- P1 输出目录：full 维持 `_build/`（兼容现有 build.bat/Keil 后处理），lite 使用 `_build_lite/`；P6 发布流程再统一为 `_build/full/`、`_build_lite/` 并更新所有脚本引用。
- Keil：full 工程不动；lite 使用独立单 Target `Keil/EPD-nRF52-lite.uvprojx`，P1 后半段生成并与 GCC lite 宏/源列表做 parity 校验。

## 3. P0 结论与待办

已完成：full 基线可复现、DFU/Bootloader 仓库审计、主机测试基线、版本/能力/opcode/帧/NVM/默认值契约冻结。

仍未完成（不阻塞 P1，但阻塞发布）：

1. 现场机 UICR/BLD1/Bootloader 版本读回与升级回退验证（计划 §9.1 Gate）。
2. 最终发布版本号（APP_VERSION / DFU version）与 lite 版本策略：先保持 `0x21`，现场版本审计后由 P6 定稿。
3. 电池模型、唤醒引脚有效电平/接线、外置 Flash CS 上拉与供电实测。
4. 时钟/待办/标注/外置资源实际裁剪后的体积与 RAM 实测（P1/P2）。

P1 实施顺序：双 profile 构建 → `epd_features.h`/`epd_ext_protocol.h` → 4 B 版本特征/能力位 → lite 型号表/全刷虚表 → 共享文件拆分清单与条件块 → 独立 Keil 工程 → NVM/RAM 预算表。每步保持 full 构建和主机测试通过。

### 本轮 review 修正

能力位编号及 lite 目标掩码 0x5F03 保留；截至 2026-11-14 固件实际对外掩码为 0x5C03，开放日历、传图、DFU、TIME_STATUS、广播设置和 lite 产品标识。内部存储后端已实现，但年度表及完整存储能力尚未验收，不宣告对应能力位。

### 2.9 广播 record=2 实装补充（2026-11-14）

> 2026-11-18 修订：Full(0) / Lite(1) 不支持按需唤醒，mode=1 仅属于产品类型 3。Lite 对该 SET 返回 5 B RS_INCOMPATIBLE，旧记录保留间隔并恢复常驻，下一次显式保存才写回 mode=0；GET / SET 帧长和 schema 不变。网页须同时校验类型 3 与广播能力位，类型 3 暂显示“类型 3”，不新增该类型的固件构建。下文窗口 / GPIO 规则作为未来类型 3 的协议保留。

5 B 数据体为 `[mode, interval_lo, interval_hi, schema=1, flags=0]`，mode=0 常驻、1 按需；间隔单位 0.625 ms，范围 32–16384，默认 1600。按需窗口 120 s。

- GET 请求 `[27,0,2,1,token]`，16 B 回复 `[AD,0,2,token,result,saved(5),applied(5),pending_apply]`。
- SET 请求 `[27,1,2,1,token,body(5)]`，持久化完成后 14 B 回复 `[AD,1,2,token,result,revision_LE32,crc_LE32,pending_apply]`。
- 错误回复 5 B `[AD,op,2,token,result]`；上述 opcode 为十六进制，token 非零。同连接串行请求；网页先按 AD 分流，避免将 14 B ACK 误判为原始配置。
- 参数在下一次开始广播时应用。保存与实际值分别回读；按需请求必须先保存有效唤醒 GPIO，碰撞或未持久化拒绝。断连后的在途提交继续完成，但不向新连接投递旧 ACK。

### 2.10 年度表 record=3 实装（2026-11-15）

请求公共头 `[27,op,3,schema=1,token]`，回复公共头 `[AD,op,3,token,result]`；opcode 为十六进制，token 非零；错误码沿用 `RS_OK=0/INVALID=1/BUSY=2/CRC=3/NOT_FOUND=4/IO=5/INCOMPATIBLE=6`。全部多字节字段 little-endian。

- HOL1：16 B 头 `[magic='HOL1'(4),schema=1,reserved=0,year u16,count u16,total u16,entries_crc32 u32]`，随后 count×2 B。entry 为 `ordinal_day_1_based | (work ? 1<<9 : 0)`，高 6 位为零，严格按日序升序且无重复；检查闰年/年份范围，count≤366、总长≤748 B。CRC32 为 IEEE reflected 0xEDB88320，初值/末异或均 0xFFFFFFFF。
- BEGIN（op=2）：追加 year/count/total 各 u16、整包 CRC32 u32；成功回复头 + received u16（7 B）。相同 token/元数据的 BEGIN 不清空进度；其他在途会话 BUSY。
- DATA（op=3）：追加 offset u16、length u8、正文 CRC16 u16、正文。CRC16-CCITT-FALSE，poly=0x1021、init=0xFFFF。总帧≤244 B；MTU20 时每帧正文≤10 B。仅接受连续数据或已接收范围内完全相同的重发，成功回复 received u16（7 B）。
- COMMIT（op=4）：无附加字段，验证长度、格式和整包 CRC，内部 NVM type4 成功后回复头 + revision u32 + 整包 CRC32 u32（13 B）；成功 COMMIT 可同连接同 token 重试且不重复写 Flash。新 token 上传与已保存表长度、CRC、逐字节内容完全相同时，也直接返回已保存 revision/CRC，不写 Flash、不触发日历刷新。失败 5 B；断连不撤销已接受的提交，但丢弃旧 ACK/幂等缓存。
- ABORT（op=5）：无附加字段，回复 5 B。未提交会话也在 30 s 无活动后释放；Flash 提交中返回 BUSY。
- 30 s 会话到期及 NVM 完成结果的提取独立于 HVX 是否可发送；已有回复被背压阻塞时仍释放到期 staging/已完成 NVM owner，并按提交结果触发日历更新。提交结果另以最多 13 B 的延迟回复槽保留，不覆盖先前回复；断连清除延迟回复，不能投递给新连接。
- GET（op=0）：无附加字段返回 20 B：头 + min_year u16 + max_year u16 + saved_year u16 + saved_length u16 + saved_crc32 u32 + revision u16 + upload_pending u8。无保存表时 saved 字段为零；允许范围来自生成 CAL1，目前为 2026–2027。
- GET 带 offset u16：回复头 + offset u16 + total u16 + 最多 11 B 正文（总长≤20 B），网页逐段读完整表并核对 CRC。旧的重试通知必须匹配当前 GET/DATA 偏移。
- 网页 JSON 为 `{"year":2027,"days":[{"date":"2027-01-01","work":false}]}`；最多 366 项，同一年度完整覆盖，未列日期不显示休/班。样例仅展示格式，正式数据由用户提供。读回导出同一 JSON 结构。

当前实际能力位为 `0x5E03`（增加年度表 bit9）；完整存储维护接口 bit8 仍不宣告。

### 2.11 保存元数据与内置资源口径补充（2026-11-15）

- 基本配置保存失败的 A8 仍携带本次失败尝试的 revision/CRC，供网页匹配事务；已持久化配置的 revision/CRC 另行保留。后续设置回已保存内容时，去重 ACK 必须使用已持久化元数据。广播配置同样只在 NVM 成功后更新已保存元数据，失败回复保持原 5 B 格式。
- 生成器 1.1.0 保留标准 CAL1 1,425 B 作为格式校验/测试参考，lite 运行时仅链接紧凑数据 1,153 B 和 16×6 B 只读索引。加上固定组件 320 B、参数/文本 228 B，运行时资源本体为 1,797 B。生成文件的 `BUILTIN_CALENDAR_PAYLOAD_BYTES=1,973` 是标准 CAL1 加组件的序列化口径，不能作为当前 lite 链接占用；最终以 map 为准。链接符号检查禁止 lite 含参考 `builtin_calendar_cal1_blob`，避免重复占用。
