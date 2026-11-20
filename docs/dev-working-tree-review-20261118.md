# dev 未提交改动整体 review

日期：2026-11-18。基于 `dev` HEAD `7c7b57c9b0e3630824021ec6d1695acfd5b6ed53` 的工作区；覆盖 Lite 固件、内部存储、扩展协议、网页能力识别及构建清理。原始 review 阶段未修改业务逻辑、提交 Git 或烧录设备，证据位于 `output/dev-review-20261118/`。用户授权后的修复与兼容验证见文末“修复跟进”，产物位于 `output/dev-optimization-20261118/`；以下问题描述保留发现时的状态。

## 结论

双 profile、内部资源 / NVM 后端、面板按操作持有及网页能力分流已经连通，当前标准回归和 GCC 两个 profile 均通过。需要先修三项 P2：不可投递的回复阻止空闲断连、持久化期间重连丢广播查询、连接兼容用例未进入默认测试入口。前两项共同暴露扩展通道在“持久化所有权、连接代次、通知可用性、待发回复”之间的生命周期缺口；建议沿用现有状态和缓冲修复这些边界。

## P2：通知关闭后，待发回复使空闲断连永久失效

- 位置：`EPD/service/epd_service_control.c:217`、`:229`；`EPD/app/lite_broadcast.c:141`；`EPD/service/EPD_service.c:535`。
- 条件：保持 GATT 连接但未开启 / 已关闭 CCCD，设备收到广播 GET，或关闭通知时还有扩展回复待发。
- 路径：通知泵先执行 `lite_broadcast_process()` 产生回复，再因 `is_notification_enabled=false` 提前返回。回复无法投递且不清除；`lite_broadcast_busy()` 持续为 true。空闲判定每轮更新 last_activity，120 秒期限无法到达。年度表回复队列也需一起检查。
- 复现：实际广播模块与生产 idle 判定函数组合模拟，一小时后 `broadcast_busy=1`、`disconnects=0`；清掉该回复后恢复正常断连。通知泵的调用顺序另以生产源码校验，未替换为理想化发送逻辑。证据：`idle_notifications_off.c`、`idle-notifications-off.log`。
- 建议：CCCD 关闭时退还不可投递回复、取消未提交接收会话；已受理 Flash 继续完成。空闲保护应覆盖能够继续推进的工作，不能让失去接收者的回复永久续期。验证关闭 / 重开 CCCD、提交中关闭通知、已提交但未投递 ACK 及断连代次隔离。

## P2：旧连接还在持久化时，新连接的广播查询被丢弃

- 位置：`EPD/app/lite_broadcast.c:55`；网页等待位置 `html/js/main.js:338`。
- 条件：连接 A 发出广播 SET，尚未完成内部 Flash；A 断开，B 快速重连并在旧写入完成前请求广播 GET。
- 路径：断连正确保留已受理写入，但接收入口遇到 `writing` 直接 return，既未排队也未返回 BUSY。旧写入完成后原连接回复被抑制，B 的 GET 也已不存在。网页没有自动重试此查询，30 秒后连接初始化失败。
- 复现：实际 `lite_broadcast.c` 接收 gen=7 的 SET，写入未完成时断连；gen=8 的 GET 到达，随后完成 Flash，回复长度仍为 0。再手动发一次 GET 才获得 gen=8、16 B 回复。证据：`broadcast_reconnect.c`、`broadcast-reconnect.log`。
- 建议：让新连接能够占用一个待处理槽，或返回可重试 BUSY 并在网页实施有界重试；不要修改在途写入的源缓冲 / owner。验证接收槽占用、ACK 堵塞、旧写入成功 / 失败和反复重连。

## P2：新增连接兼容用例仍未接入标准运行器

- 位置：`tests/test_legacy_web_compatibility.cjs:126` 与 `tests/run_host_tests.sh` 的 Node 清单。
- 本轮新增的错误协议代次 / 截断身份、新 Full 初始化、新 Lite 跳过 INIT 和外置资源查询三个用例不在标准脚本中。默认脚本执行 38 个 Node 文件 / 622 项用例；工作区实际有 42 个文件 / 736 项用例。
- 另外三个未纳入的文件是 `test_legacy_ble_transfer.cjs`、`test_legacy_connection_flow.cjs`、`test_resource_archive.cjs`；这三处是既有入口缺口，不全部归因于本轮 Lite 改动。
- 本轮额外执行全部 Node 文件，736 项通过，所以这是持续回归覆盖缺口，并非当前已经失败。
- 建议：统一发现 `tests/test_*.cjs`，或至少补上本轮变化的兼容测试，并明确默认入口与手工回归的覆盖范围。

## P3：仅改唤醒脚、重复提交配置仍登记一次全刷

- 位置：`EPD/service/epd_service_cmd.c:515`。
- `cmd_set_config()` 每次都设置 force_full_refresh 并调用强制刷新，即使只改变 wakeup_pin，或配置与当前完全相同。内部存储去重可以省 Flash 写入，不能省面板刷新。共用网页启用按需广播时正是通过 SET_CONFIG 保存唤醒脚。
- 生产命令处理器模拟：只改唤醒脚登记 1 次强制日历刷新；重复相同配置后累计 2 次。证据：`config_refresh.c`、`config-refresh.log`；这里只统计刷新请求，不冒充实测电流。
- 这是 Full 既有语义在 Lite 中沿用造成的优化机会。建议 Lite 按显示相关差异决定刷新；Full 行为保留，失效屏幕 / 日期变化 / SYNC 清除等恢复路径不能一起跳过。

## 已知未收口的发布条件

1. GCC Lite BIN 53,004 B，距离 ≤51,609 B 的 10% 目标还差 1,395 B；相对 ≤53,248 B 的 4 KiB 硬底线仅有 244 B 增长空间。修复时继续检查真实 map 和符号，不能只按源码行数估算容量。
2. `main.c:589` 在 SDK 广播启动成功前即调用 `lite_broadcast_applied()`，启动仍使用 fatal 检查。架构 review 已记录此项，本轮不将它包装成新发现或已复现的实机故障；实际参数应在启动成功后发布，并补暂时性错误策略。
3. 实际功耗 / RAM 峰值、现场 DFU、Full/Lite 互刷及完整真机故障矩阵仍待验收。年度表真机测试与软件回归不能代替这些条件。
4. `_build_review_full/` 仍未被忽略，包含生成产物。整理提交时应排除它，同时纳入真正必需的未跟踪 Lite 源码、profile、生成资源和工程文件，避免只提交 tracked diff 后出现缺文件。

## 本轮验证

| 项目 | 结果 |
| --- | --- |
| 标准 C / Node / Python / 生成器回归 | `HOST_OK`；`host-tests.log` |
| 全部 Node 网页测试 | 736 / 736，0 失败；`all-web-tests.log` |
| GCC Full BIN / 静态 RAM | 55,996 B / 9,452 B；Flash 余量 1,348 B |
| GCC Lite BIN / 静态 RAM | 53,004 B / 5,428 B；Flash 余量 4,340 B |
| IRQ 与 Lite 符号检查 | 6 个强 IRQ；Lite 无待办 / 时钟显示 / 局刷 / 外置 Flash / font_store 实现或重复 CAL1 blob |
| 锁文件清理 | 标准入口包含上一轮清理测试；Windows 符号链接用例受权限限制跳过，其余通过 |

Full SHA256：`4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`。

Lite SHA256：`1FDCDC527B4D2640658E437E011C09AB5E15E6FEF07AAD5E579287030C9A29B9`。

两者与实施进度 §13 最近一次已验证构建记录相同；不将其说成与最初 P0 或未改动 dev 固件完全相同。详细指标在 `measurements.json`，编译日志为 `full-build.log` / `lite-build.log`。本轮未重编 Keil 或写入设备，没有新增微安 / 续航承诺。

## 修复跟进：Full / Lite 兼容优先

用户授权按以上分析优化，并要求两个 profile 均可正常运行。本轮围绕扩展通道的回复接收者、持久化所有权和配置刷新触发源修复，没有新增协议字段、扩展缓冲或更改 Full 的产品行为。

| 原问题 | 已实施处理 | 回归依据 |
| --- | --- | --- |
| CCCD 关闭后扩展回复永久占用 busy | Lite 未开启通知时不受理 EXT；关闭 CCCD 与断连共用 transport cancel。取消接收会话和待发回复，已受理 Flash 操作继续由主循环完成 | 生产 `on_write` / `epd_service_on_write` / idle 判定；实际广播模块与年度表 broker 的提交中取消用例，含相同连接代次 |
| 旧广播 SET 写入期间重连 GET 丢失 | 沿用已有单槽接收缓存排队；前次写入完成后处理，保留 candidate / NVM 源缓冲与旧 ACK 代次隔离 | 写入成功 / 失败后新代次 GET、新 SET 排队、源缓冲不被覆盖、取消后无遗留回复 |
| 默认入口漏跑网页兼容用例 | 自动发现 `tests/test_*.cjs`，并发上限 2 | 原漏跑的 legacy 连接 / 传图 / 能力与资源归档测试纳入标准入口 |
| 唤醒脚 / 相同配置触发 Lite 全刷 | Lite 配置变更按面板相关差异决定强刷；唤醒脚变化不退还面板 GPIO / SRAM；仍调用正常定时判定及原持久化入口 | Lite 相同配置、唤醒脚、full-only 间隔无强刷；跨日 / 重试、周起始日 / 引脚 / 模式正常刷新；Full 保留重复配置强刷和唤醒脚变更退还硬件的原行为 |
| 审核构建目录易被误提交 | 精确忽略 `/_build_review_full/` | 未删除已有产物，也未忽略 Lite 源码或配置 |

定向 C / Python 回归已通过。最终 GCC 构建（文本 / 初始化数据 / BSS 均从工具链读取）：

| Profile | BIN | 静态 RAM | 应用 Flash 余量 | 相对本次修改前 |
| --- | ---: | ---: | ---: | --- |
| Full | 55,996 B | 9,452 B | 1,348 B | BIN 与基线逐字节一致 |
| Lite | 53,084 B | 5,428 B | 4,260 B | BIN +80 B；静态 RAM 不变 |

Full SHA256：`4E3967030C691CF9C7947C198753FA550174143FBCA1DF18C812362566171575`。

Lite SHA256：`11BBCB92EDF3A75503B66CD61CF450D4062B52E679B9C761D1FEB039E083B782`。

两种构建均通过 6 个强 IRQ 检查，Lite 禁用业务 / 外置 Flash 符号检查通过。Lite 满足 4 KiB 最低余量，距 53,248 B 上限仅剩 164 B，仍未达到 51,609 B 的 10% 目标。Full 的 4 KiB 余量警告是修改前已有情况，本轮没有加重。

标准入口网页回归 736 / 736 通过；完整 C / Python / 生成器回归 `HOST_OK`，Windows 符号链接清理用例因权限跳过 1 项，其余通过；`git diff --check` 通过。日志与产物在 `output/dev-optimization-20261118/`，`measurements.json` 记录容量 / 哈希并断言 Full 与基线 BIN 相等、Lite 至少保留 4 KiB。没有重编 Keil、提交 / 推送或写入设备；真机功耗、RAM 峰值、现场 DFU 等未收口条件继续保留，不能用软件回归或 Full BIN 一致替代真机全功能验收。

### 提交前版本与文档收尾

随后检查确认 Lite 网页集成仍沿用 HEAD 的网页 / 缓存版本。用户授权后，将页面显示版本更新为 v2.3.11，构建日期更新为 2026-11-18；三份页面的资源查询版本和 Service Worker `ASSET_VERSION` 同步更新至 `20261118a`，`CACHE_VERSION` 更新至 `20261118-1`。补齐 README 的 Full / Lite 编译说明，并更新进度文档顶部指引。历史记录保留其当时版本。

收尾后的全部网页回归 736 / 736、双 profile 配置一致性 16 项、协议及生成资源 / Keil 工程 / 网页模板 / UI codec 校验均通过，`git diff --check` 通过。详情见 [实施进度 §17](lite-p1-progress-20261111.md#17-2026-11-18-网页版本与提交前文档收尾)，网页日志为 `output/dev-precommit-20261118/web-tests.log`。本轮无固件输入变化，未重新烧录或发布；可以按开发里程碑整理提交，正式发布验收条件继续保留。
