# GitHub Pages 网站的 Cloudflare 统计配置教程

GitHub Pages 发布 `html/` 中的控制台、升级页和静态文件。Cloudflare Worker 处理统计请求，D1 持久化去重记录。个人电脑只用于开发、检查和管理发布。统计服务不可用时蓝牙操作仍可使用。

**当前只准备账号时，完成第 1 至 3 步即可。第 4 步会发布云端服务，第 6 步才涉及网站发布。** 本仓库默认留空统计接口，未启用时只显示原有不蒜子计数。

## 1. 确认所需账号和工具

| 项目 | 需要准备什么 |
|---|---|
| GitHub | 继续使用 [YCD12/nRF_EPD](https://github.com/YCD12/nRF_EPD) 和现有 Pages 工作流，无需另建站点 |
| Cloudflare | 可管理 Workers、D1 和定时任务的账号，能在浏览器里完成授权 |
| Windows | 建议使用 PowerShell 7、Node.js 24 LTS 及随附的 npm，电脑只在配置或更新时需要开机 |
| 域名 | 使用 Cloudflare 分配的 `workers.dev` 网址，不需要购买域名或改 GitHub Pages 的 DNS |

项目提供了 [Worker 源码](worker.mjs)、[数据库结构](schema.sql)、[配置模板](wrangler.template.json) 和 [PowerShell 脚本](deploy.ps1)。使用脚本的浏览器授权流程时，无需在网页填写账号 ID、数据库 ID、密码或 API Token。请勿把登录链接、回调地址、令牌或二维码发给他人。

## 2. 在 Cloudflare 确认账号和子域

1. 打开 [Cloudflare 控制台](https://dash.cloudflare.com/)。已有账号就登录，新用户可先[注册](https://dash.cloudflare.com/sign-up)并完成邮箱验证。
2. 选择准备使用的账号，打开 **Workers & Pages**。不需要在这里导入 GitHub 仓库或创建 Pages 项目。
3. 在概览中查看 **Your subdomain**。已有子域请保留，改名可能影响该账号的其他 Worker。如果系统提示首次设置，选择可用前缀并确认。例如前缀为 `my-epd` 时，未来统计地址为 `https://nrf-epd-stats.my-epd.workers.dev/`。这个地址仅作示例。[官方子域说明](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)
4. 在 Workers 列表和 **D1 SQL Database** 列表中检查下表中的名字。如果已有同名资源且不确定归属，请先停止，避免更新其他项目。首次配置时留给脚本创建即可。确认账号套餐、配额与费用符合预期。

| 配置 | 本项目预设 | 用途 |
|---|---|---|
| Worker | `nrf-epd-stats` | 接收统计请求 |
| D1 数据库 | `nrf-epd-stats-db` | 存放去重记录 |
| D1 绑定 | `DB` | Worker 访问数据库 |
| 限流绑定 | `LIMIT`，命名空间 `52811` | 按来源 IP 限流，每个 Cloudflare 位置约 90 次/分钟，避免与其他项目共用命名空间 |
| 定时任务 | `5 16 * * *` | 每天 UTC 16:05，即北京时间次日 00:05，清理过期访客记录 |

## 3. 在电脑上做离线检查

打开 PowerShell，进入仓库根目录。目录不同请替换第一行。以下命令不会发布服务或要求 Cloudflare 登录。

```powershell
Set-Location 'D:\Desk\hema\nRF_EPD'
node --version
Get-Command npm, npx
.\statistics\deploy.ps1
node --check statistics/worker.mjs
node --test tests/test_device_statistics.cjs
```

脚本应出现 `Offline checks passed`，Node 测试应显示 `fail 0`。默认检查覆盖配置名称、文件、绑定、清理计划和接口地址替换。测试使用 Node 内置 SQLite 模拟 D1，无法替代实际云端运行验证。未全局安装 Wrangler 不影响离线检查。

## 4. 日后获准上线时发布统计服务

**以下命令会联网，可能下载 Wrangler 4，并创建或更新云端资源。暂不发布时不要运行。**

```powershell
.\statistics\deploy.ps1 -Deploy
```

1. 脚本会在本地创建 `statistics/wrangler.json`，该文件已由 Git 忽略。后续运行会优先使用它。已有本地配置时，先确认它对应本账号和预期数据库。
2. 默认通过 Wrangler 发起浏览器授权。如果当前终端已设置 `CLOUDFLARE_API_TOKEN`，脚本会使用该环境，跳过浏览器授权。若不确定该变量来自哪个账号，应先停止。
3. 浏览器打开后检查授权应用和权限，确认账号无误再允许。保持 PowerShell 窗口打开，等待网页返回并切回终端。登录回调可能短暂访问本机地址，不影响网站托管位置。[Wrangler 登录说明](https://developers.cloudflare.com/workers/wrangler/commands/general/#login)
4. 如果出现多个可选账号，选第 2 步确认的那个。Wrangler 发布 Worker 并按配置绑定 D1，脚本接着执行 `schema.sql`，再向公开地址发送只读检查。[自动配置资源说明](https://developers.cloudflare.com/changelog/post/2025-10-24-automatic-resource-provisioning/)
5. 看到 `Endpoint verified` 后，运行下方命令，检查改动仅为 `endpoint` 从空字符串变成自己的公开 HTTPS 地址。此时 GitHub 上的网站还没有更新。

```powershell
git diff -- html/js/site_statistics.js
git status --short
```

## 5. 在发布网页前核验后端

在 Cloudflare **Workers & Pages → nrf-epd-stats** 中，检查 **Domains** 下的 `workers.dev` 地址、**Bindings** 中的 D1 数据库，以及定时任务。定时规则按 UTC 执行，生效可能有延迟。[定时任务说明](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

在 **D1 SQL Database → nrf-epd-stats-db → Console** 中逐条执行以下只读查询。首次初始化后前两项通常为 0，第三项应有一行，两个字段均为 0。已经使用过的库会保留原数据。[D1 查询说明](https://developers.cloudflare.com/d1/sql-api/sql-statements/)

```sql
SELECT COUNT(*) AS devices FROM devices;
SELECT COUNT(*) AS today FROM visitors WHERE day = date('now', '+8 hours');
SELECT attempts, successes FROM transfers WHERE id = 1;
```

也可以从 PowerShell 探测接口。把示例子域替换为真实值，保留末尾斜杠。两个请求都不会新增访客或设备记录。

```powershell
$url = 'https://nrf-epd-stats.my-epd.workers.dev/'
$headers = @{ Origin = 'https://ycd12.github.io' }
Invoke-RestMethod -Method Post -Uri $url -Headers $headers -ContentType 'application/json' -Body '{"type":"read","page":"home"}'
Invoke-RestMethod -Method Post -Uri $url -Headers $headers -ContentType 'application/json' -Body '{"type":"read","page":"dfu"}'
```

首页应返回 `today` 和 `connected`。升级页应返回 `today`、`upgraded` 和 `todayUpgraded`。直接在地址栏打开 Worker 发出的是普通 GET，可能得到 403 或 405。

## 6. 日后发布 GitHub Pages

1. 在 [仓库 Pages 设置](https://github.com/YCD12/nRF_EPD/settings/pages)确认 **Build and deployment → Source** 为 **GitHub Actions**。保持现有站点路径不变。
2. 确认 `html/js/site_statistics.js` 只包含公开接口地址。检查待发布提交范围，再按项目流程提交地址变更并发布到 `main`。不要提交本地授权信息或 `statistics/wrangler.json`。脚本没有 Git 提交或推送操作。
3. 查看 [CI and Pages](https://github.com/YCD12/nRF_EPD/actions/workflows/ci.yml) 对应提交的运行结果，确认 **Web and firmware**、**pages**、**deploy** 成功。该流程仅发布网页。单独更新 `statistics/` 不会更新云端 Worker。
4. 访问[控制台](https://ycd12.github.io/nRF_EPD/html/index.html)和[升级页](https://ycd12.github.io/nRF_EPD/html/dfu.html)。打开浏览器开发者工具的 **Network**，筛选 `workers.dev`，刷新页面，确认 POST 返回 200。首次跨域请求可能先出现 OPTIONS 204。

## 7. 线上验收与统计口径

- 在首页打开统计说明。同一浏览器当天刷新或转到升级页，全站访客只记一次。升级页单独统计当天访问过该页的浏览器。北京时间零点换日，00:05 清理往日访客记录。
- 同一名称连接两次只记一台。设备识别使用标准名称 `NRF_EPD_XXXX` 的摘要，同名合并，不能视为真实硬件唯一标识。名称后缀只有 16 位，摘要也不保证不可识别。
- 通过已授权的升级测试核对成功、失败、取消和续传。以 Bootloader 确认全部镜像为写入成功。已开始的失败写入和重试分别算一次尝试。只打开页面、选包或取消选择不计入成功台数。缺少原设备名称的恢复写入只计入成功率。
- `?debug=true` 展示最近读取的型号、协议版本分布及写入成功率。它是公开汇总视图。客户端上报可被伪造，来源限制和限流不能保证数据真实。
- 关闭参与统计并刷新，检查不再发送统计请求。阻断接口时确认蓝牙功能仍可用。离线、节省流量、禁用存储和清除站点数据均可能影响计数。统计从上线开始，无法补回历史记录。

## 8. 故障排查与停用

| 现象 | 检查方法 |
|---|---|
| 找不到 Node 或 npm | 先核对 [Wrangler 运行环境](https://developers.cloudflare.com/workers/wrangler/install-and-update/)，检查 PowerShell 能否找到 Node 和 npm |
| 网页授权后终端没继续 | 确认在同一台电脑完成授权，检查浏览器回调和终端提示，不要转发回调网址 |
| 找不到 workers.dev 地址 | 查看 Worker 的 Domains 和终端发布记录，确认子域已启用。不要把预览网址当作正式接口 |
| 初始化或探测失败 | 先查 Worker 和 D1 是否已经创建，确认 DB 指向正确数据库。探测失败不会自动回滚已发布的服务，避免重复新建 |
| POST 返回 403 | 核对网页来源和接口根路径。切换域名时需一起更新网页来源、Worker 允许的来源和部署脚本的探测来源 |
| POST 返回 429 | 当前来源触发限流，稍后再查。共享出口的用户可能共用额度 |
| POST 返回 500 | 查看 Worker 日志、DB 和 LIMIT 绑定，确认三张表已经建立 |
| 新计数没有显示 | 检查线上脚本是否仍为 `const endpoint = '';`，确认 Pages 发布版本和缓存。前端只对 `https://ycd12.github.io/nRF_EPD/` 启用新统计 |
| 显示破折号 | 检查统计开关、网络、浏览器节省流量设置和请求状态。破折号表示没有收到结果 |

个人可在页面底部 **统计说明与设置** 取消 **参与统计** 并刷新。全站停用新增统计时，将 `endpoint` 恢复为空字符串后重新发布网页。这样会保留不蒜子和已有数据库。若需要同时停用云端服务，另行确认资源归属和数据保留计划。
