# 中国年度节假日表在线获取与同步

日期：2026-11-17。独立网页功能；不修改固件或资源格式。用户确认：连接后提示更新，一键获取并同步；新 Full 与 Lite 都支持。

## 使用

“设备连接”中的“中国年度节假日和调休表”可选择年份、获取预览、导出 JSON，并通过“获取并同步到设备”完成取数、校验、写入和回读。默认年份取中国时区当前年，连接后检查所选年数据，仅展示结果，不自动写设备；可取消“连接后检查”。手动文件导入继续可用。

一键同步会重新获取数据。取数失败、未发布的空占位表、日期/格式错误或设备不支持该年份时不提交新年度表。未列出的普通周末不会自行补成“休”，普通工作日也不会扩展为逐日记录。

## 数据源和边界

使用 [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn) 的公开年度 JSON，优先 GitHub Raw，网络失败时尝试同仓库的 jsDelivr 地址，不需要 GitHub Token。JSON 中 `isOffDay` 转为设备表的 `work = !isOffDay`。页面保留仓库和对应国务院公告链接，使用文本节点显示数据。

该项目按公告标题年份组织文件，因此同时检查所选年 Y 和 Y+1，按实际日期筛选 Y 年记录；下一年度公告对年末安排的更新覆盖较早记录。后继文件由 GitHub Raw 明确返回 404 或为空占位时提示后续重查；后继文件网络失败或格式错误则整体拒绝，防止丢失之前已保存的年末调休。镜像的 404 不能证明上游尚未发布。目标年度缺失或 `papers` / `days` 为空时不生成空覆盖表，也不推算未来调休。

每个源文件限 64 KiB，单地址超时 8 秒，固定两个 HTTPS 来源，支持取消，省略凭据和 Referer。网络获取在设备事务之外进行，连接改变取消旧检查；设备写入前再次确认连接代次。每个页面内的已验证检查结果最多复用一小时，一键同步始终重新取数。

公开数据源不等于国务院直接提供的 JSON API。来源说明、跨年规则及 MIT 许可证见上游 [README](https://github.com/NateScarlet/holiday-cn#readme)、[schema](https://github.com/NateScarlet/holiday-cn/blob/master/schema.json) 和 [LICENSE](https://github.com/NateScarlet/holiday-cn/blob/master/LICENSE)。本功能不嵌入第三方库或年度数据快照。

## 两版同步

- Full：复用 0x26 资源协议、已有事务锁和热更新机制，只回读并修改 CAL1 的 `holiday_year` / `holidays`，不生成默认布局、字体或其他分区。要求有效日历资源、VERIFY 和热更新能力；先完整验证，内容相同不写 Flash，变化时单独增加日历资源版本。提交后完整回读，之后 LEAVE 应用；失败尝试恢复更新前的原始日历包。更新前备份可下载；断连/断电导致恢复未完成时明确报告，不宣称成功。
- Lite：可选适配当前 Lite 的 HOL1 年度表通道，复用既有分块 CRC、提交和完整回读。设备上报的历法窗口为准；只保留一个年度覆盖表，换年会替换原覆盖表。相同内容完整核对后不重复写入。

两版均不能通过节假日表扩大农历/节气支持年份；图片模式保留当前图像，日历模式按原固件行为更新。旧版不支持资源更新的设备仍可获取、导出 JSON，但不发送未知年度表命令。

## 独立提交边界

公共模块为 `china_holidays.js`（取数/校验）、`china_holiday_sync.js`（Full CAL1 同步）和 `china_holiday_ui.js`（交互）。`resource_installer.js` 增加小型事务入口；`main.js` 仅需可选 UI 状态钩子。产品能力和 Lite 保存回调都采用存在性检查，已提交 Full 基线无需 Lite 固件文件也可运行。

Lite 的 `uploadHolidayTableValue` 复用/去重改动属于当前 Lite 工作区后续集成，不纳入提前提交的 Full 基线补丁。独立版本更新网页和离线资源版本，不包含任何 C / Keil / 固件构建改动。独立基线与当前工作区分别验证，生成补丁后再创建独立提交，不把整个脏工作区提交。

## 验证

新增 Node 测试覆盖取数回退、跨年合并、未发布占位表、错误日期/标记、流式大小上限、取消/超时；Full 的范围/容量预检、相同内容不写、完整回读、失败恢复、连接切换和版本边界；UI 的连接提示、显式一键同步、离线导出、无自动写入和旧 Full 兼容。

2026-11-17 实际 GitHub 响应：2026 年 39 条（33 休 / 6 班），2027 年 34 条（29 休 / 5 班），`Access-Control-Allow-Origin: *`；2028 年 Raw 文件为 404。真实获取和解析记录保存在本地 `_build/china_holidays_live/`、`_build/china-holiday-live-fetch.json`。隔离浏览器使用模拟设备回执，仅验证网页交互；不替代真实 BLE/Flash 故障或屏幕验收。

最终软件验证：当前工作区 716 项 Node 网页测试通过；独立 Full 基线 96 项相关测试通过，补丁可对已提交 HEAD 单独应用。两种网页均通过隔离 Chrome 的桌面与 390 px 手机检查、真实 JSON 预览、显式同步适配和缺失年份不写设备检查，无页面脚本错误。日志为 `_build/china_holiday_web_verified.log`、`_build/china-holidays-standalone-tests.log`、`_build/china-holidays-ui-{current,standalone}.log`；截图位于 `output/playwright/china-holidays-20261117/`。本功能未修改或烧录固件，真实设备同步尚未验收。
