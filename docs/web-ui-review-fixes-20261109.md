# 网页评审修复 · 批次 1（2026-11-09）

依据 2026-11-09 三路只读评审（`_build/review/web-bugs.md`、`web-ux-a11y.md`、`web-perf-pwa.md`），按“先回归、再快赢、后结构性”的顺序分批修复。本文件记录**批次 1**（低风险快修 + SW 安装容错）。

## 1. 修复清单

### 1.1 最近 UI 改动引入的回归

| # | 问题 | 修复 | 文件 |
| --- | --- | --- | --- |
| R1 | 刷新后从 localStorage 恢复的图片不被 `canvasHasContent()` 识别，“空白画布”提示盖住图片 | `canvasHasContent()` 增加 `paintManager.baseImageData/baseImageUrl/processedBaseImageData` 判断；空白画布仍返回 false | `html/js/main.js:24-32` |
| R2 | 恢复/撤销后 CanvasView（缩放值、空态提示）不同步 | 新增 `refreshCanvasView()` 安全包装，在 restore、undo/redo、旧课表恢复分支后调用 | `html/js/paint.js:119-124,284,354,437,446` |
| R3 | 撤销/重做把手动缩放重置为 auto（MutationObserver 对尺寸赋值的误判） | 记录上一次画布尺寸，只有尺寸真正变化才重置 auto | `html/js/console_ui.js`（MutationObserver 分支） |
| R4 | 手机文档流下切换资源步骤不滚动到新步骤；页脚按钮切步骤后焦点丢失；键盘切步骤 hash 不同步 | `scrollToStep()`：桌面滚内层 viewport，手机滚文档并让出 sticky 步骤条高度；键盘/页脚走 `selectStep(step, true, true)` 并 `focus({preventScroll:true})` | `html/js/console_ui.js`（`initResourceSteps`） |
| R5 | 读取设备/导入备份替换 items 后批量选择残留，旧 id 会静默勾选新行 | 新增 `pruneSelection()`；读取/导入清空选择，`render()` 入口裁剪，`batchRemove` 复用 | `html/js/todo_calendar.js:383-390,445,594,665,728` |

### 1.2 无障碍 / 移动端 / 主题

| # | 问题 | 修复 | 文件 |
| --- | --- | --- | --- |
| A1 | 深色主题首屏闪白（主题由最后的 defer JS 设置，慢网下可闪十几秒） | `<head>` 内联脚本在首绘前按 localStorage/系统偏好写 `html[data-theme]`；CSS 变量改由 `:root[data-theme="dark"]` 生效；`initTheme()` 同步 `meta theme-color`、监听系统主题变化、色值 `#2563eb`/`#101827`；`html` 补深色背景避免 overscroll 白边 | `html/index.html` head、`html/css/main.css:1-30,55`、`html/js/console_ui.js`（`initTheme`） |
| A2 | 421–480px 导航第 5 项被裁切且滚动条隐藏（iPhone 15/16 Pro Max 430/440px） | 新增 `@media (max-width: 480px)` 让 5 项等分一行，移除 420 断点里的重复导航规则 | `html/css/main.css`（导航媒体查询） |
| A3 | 抖动强度/对比度 slider 命中区仅 16px 高（WCAG 2.5.8 AA 24px 不达标） | `input[type=range]` 增加 `min-height: 24px` | `html/css/main.css:78` |
| A4 | 画布缩放 `−/+`、文字粗体 `B`/斜体 `I` 无可访问名 | 补 `aria-label`（保留 `title`） | `html/index.html`（画布缩放条、文字工具） |
| A5 | `#canvasEmptyHint` 固定 `aria-hidden="true"` | 显示/隐藏时同步 `aria-hidden` | `html/js/console_ui.js`（`refreshEmpty`） |
| A6 | Chrome 警告 deprecated `apple-mobile-web-app-capable`；页面缺 description | 补 `mobile-web-app-capable`、`meta description`；`dfu.html` 同步 | `html/index.html`、`html/dfu.html` |

### 1.3 其它快赢

| # | 问题 | 修复 | 文件 |
| --- | --- | --- | --- |
| Q1 | 裁剪模式 wheel 无条件 `preventDefault`，吞掉 Ctrl/⌘+滚轮浏览器缩放 | Ctrl/⌘ 按下时直接返回，其余行为不变 | `html/js/crop.js:161-166` |
| Q2 | 资源版本号双轨/不一致（`dfu.html` 用 `?v=20261109d`，主页 `f`） | 本轮改动资源统一 `?v=20261109g`，`dfu.html` 与主页对齐 | `html/index.html`、`html/dfu.html` |

### 1.4 Service Worker 安装容错（发布可靠性）

| # | 问题 | 修复 | 文件 |
| --- | --- | --- | --- |
| S1 | 单条 precache 404 即整体 `cache.addAll` 失败 → SW 安装失败、离线能力静默全失 | precache 拆 **CORE 7 项**（严格原子）+ **OPTIONAL 42 项**（`Promise.allSettled`，失败 `console.warn('[sw] precache failed', url)` 不阻断） | `html/sw.js:19-77,79-93` |
| S2 | 离线回退 `ignoreSearch` 直接命中旧的无参副本（可能新 HTML 配旧 JS） | 先 `cache.match(request)` 精确匹配，未命中再 `ignoreSearch`，最后导航回退 index | `html/sw.js:116-135` |
| S3 | `cache.put` fire-and-forget，SW 可能被终止导致缓存写入丢失 | 写入改经 `event.waitUntil`（响应不等待），SWR 命中时后台 revalidate 也保持 | `html/sw.js:112-156` |
| S4 | 预缓存含已无引用的 `js/dfu.js`、`js/dfu_page.js`（约 87KB） | 从 precache 移除，条目 51 → 49 | `html/sw.js` OPTIONAL 列表 |
| S5 | 资源变更后缓存不失效 | `CACHE_VERSION` `20261109-1` → **`20261109-2`**（activate 清旧缓存） | `html/sw.js:14` |

> S1 保留 install 内 `skipWaiting()`。下一批（批次 2）做“新版本可用，点击刷新”提示时，SW 侧只需删除该调用并再次 bump `CACHE_VERSION`，`{type:'SKIP_WAITING'}` 消息处理已保留。

## 2. 版本

- 页面静态资源：`?v=20261109g`（`main.css`、`main.js`、`paint.js`、`crop.js`、`todo_calendar.js`、`console_ui.js`；`dfu.html` 的 `main.css` 同步）
- Service Worker：`CACHE_VERSION = '20261109-2'`，预缓存 49 条（CORE 7 + OPTIONAL 42）

## 3. 验证

### 3.1 自动化测试

- `cmd /c ".\build.bat test"` → **HOST_OK**（全部主机/Web/Python 套件）。
- 新增 `tests/test_review_web_fixes.cjs`：12 用例覆盖 R1/R2/R5/Q1；相关 8 个 Node 套件 209 pass / 0 fail；runner 全部 28 个 Node 文件 516 pass / 0 fail。
- `node --check`：全部改动 JS 与 `sw.js` 通过。
- HTML 结构/ARIA 引用/重复 id/资源存在性静态检查通过；`git diff --check` 无空白错误。

### 3.2 浏览器回归（Chrome 156 headless，本地 HTTP）

数据见 `_build/review/batch1-regression.json`；关键结果：

| 检查 | 结果 |
| --- | --- |
| 深色系统偏好首帧 | `html[data-theme]=dark` 在 90ms 设置，首次绘制 112ms（主题**先于首绘**）；`meta theme-color=#101827`、`html` 背景 `rgb(16,24,39)`、`color-scheme: dark` |
| 浅色偏好刷新 | 主题 29ms < 首绘 40ms；切换按钮写入 `localStorage=light`，`meta=#2563eb` |
| 深色偏好刷新 | 主题 34ms < 首绘 44ms，无闪白 |
| 撤销/重做不重置缩放 | 手动 120%（480px）后 `restoreFromHistory(0)`，仍为 120% / 480px |
| 清除画布后空态提示 | `hidden=false`、`display=flex`、`aria-hidden=false`、`canvasHasContent()=false` |
| 资源步骤键盘 | ArrowRight 后 `location.hash=#externalResources/send`、选中 send、焦点在对应 tab |
| 导航 430/440px | `scrollWidth=clientWidth`（无横向滚动）、5 项全可见、单行高 58px |
| 手机步骤切换 | 390×844：scrollY 2041 → 394；目标步骤标题在 sticky 条下方（top 99 > 条高 90）；hash/焦点同步 |
| Service Worker | `controller=activated`、缓存 `epd-console-20261109-2`；控制下 reload 后缓存 79 条（49 预缓存 + 30 个带 `?v=` 键，说明 `waitUntil` 写入生效） |
| 控制台 | 0 error / 0 warning / 0 网络失败 |

### 3.3 独立复现

- 复用评审探针 `_build/review/web-bugs-probe9.mjs`（真实“导入图片 → 刷新”路径）：修复前 `hasContent=false`、提示覆盖；修复后 `afterReload.hasContent=true`、`hintHidden=true`、`display:none`、`aria-hidden=true`。
- SW 三场景实验（`_build/review/sw_hardening_test.mjs`，23/23 checks）：非核心 404 仍安装成功（缓存 48 条 + `[sw] precache failed` 告警）；核心 404 按预期安装失败；离线 index/dfu 正常。

## 4. 本批未做（留待批次 2/3）

- 页面“新版本可用，点击刷新”提示（waiting 态 + `controllerchange` reload）与 SW 侧移除自动 `skipWaiting`。
- 首访重复下载（页面 `?v=` 与 precache 无参两套 URL）、precache/版本号统一生成。
- 设备选择弹窗迁原生 `<dialog>`（焦点管理 + 背景滚动锁）。
- 首屏 29 个 defer JS 懒加载 / CSS 拆分 / 工作区按需挂载 / 画布位图 IndexedDB。
- 离线目录 URL（`/legacy/`）与 404 页、iOS/不支持 BLE 的前置提示、manifest `id`/`screenshots`、Ctrl+V 粘贴、待办“未保存到设备”徽标、SW 缓存键增长清理、样式化三方统计开关。

---

# 批次 2（2026-11-09）

## 5. 修复清单

### 5.1 PWA 更新体验与缓存可靠性

| # | 内容 | 实现 | 文件 |
| --- | --- | --- | --- |
| U1 | 新版本不再静默接管：SW 去掉 install 内自动 `skipWaiting`，新 worker 停留在 `registration.waiting` | install 只做 CORE/OPTIONAL 预缓存；`{type:'SKIP_WAITING'}` 消息处理保留；activate 保留 `clients.claim()` + 旧缓存清理 | `html/sw.js` |
| U2 | 页面“新版本可用”横幅 | `console_ui.js` 新增 `initServiceWorker()`：`updateViaCache:'none'` 注册、`updatefound`/`waiting` → 显示 `#swUpdateBanner`；`script` 标签内联注册删除；`visibilitychange`/`online`/每小时主动 `reg.update()` | `html/js/console_ui.js`、`html/index.html`、`html/css/main.css` |
| U3 | 用户确认后刷新、稍后保留待更新 | “立即刷新”→ `waiting.postMessage(SKIP_WAITING)` → `controllerchange` → 自动 reload；“稍后”隐藏横幅但 waiting 保留（下次打开再提示） | 同上 |
| U4 | 统一资源版本 + 版本化预缓存，消除首访重复下载 | `ASSET_VERSION` 单一版本串；sw.js 用 `asset()` 预缓存与页面完全相同的 `?v=` URL；页面 30 个脚本/样式与 `dfu.html` 统一到同一版本 | `html/sw.js`、`html/index.html`、`html/dfu.html` |
| U5 | 预缓存瘦身 | 条目 49 → 40（CORE 7 严格 + OPTIONAL 33 容错）；移除 `legacy/*` 9 项（约 211KB），旧固件页改由运行时 SWR 缓存；缓存键不再膨胀（版本化 URL 与预缓存同键，控制下 reload 后仍 40 条） | `html/sw.js` |

### 5.2 设备选择弹窗无障碍

| # | 内容 | 实现 | 文件 |
| --- | --- | --- | --- |
| D1 | 自定义 `div[role=dialog]` → 原生 `<dialog>` | `showModal()` 打开、原生 `cancel`(Esc)/`close()` 关闭、`::backdrop` 承担遮罩+模糊；无 `showModal` 的极老浏览器保留 overlay 回退 | `html/index.html`、`html/js/main.js`、`html/css/main.css` |
| D2 | 焦点管理 | 打开聚焦首个候选（空列表聚焦“取消”）、Tab 显式环绕不越出弹窗、关闭后焦点还原触发按钮 | `html/js/main.js` |
| D3 | 滚动锁 | 打开时快照并锁定 html/body `overflow`，关闭还原；移动端滚轮/触摸不再滚动背景 | `html/js/main.js`、`html/css/main.css` |

### 5.3 测试护栏

- 新增 `tests/test_service_worker_assets.cjs`（7 用例）：页面资源版本统一、`ASSET_VERSION` 与页面 `?v=` 一致、`CACHE_VERSION` 格式、precache 40 条与页面资产/磁盘文件完全对齐、无 legacy、install 无 `skipWaiting`、页面更新横幅接线、manifest 图标存在。
- 新增 `tests/test_review_dialog_modal.cjs`（6 用例）：原生 showModal 焦点/滚动锁、Esc/cancel、遮罩、空列表、无 showModal 回退、旧 DOM stub 不抛错。
- `tests/run_host_tests.sh` 收录 `test_review_web_fixes`、`test_review_dialog_modal`、`test_service_worker_assets`（Node 测试 30 个文件）。

## 6. 版本（当前）

- 页面资源：`?v=20261109i`（`index.html` 30 处、`dfu.html` 1 处，含 `main.css`）
- `html/sw.js`：`ASSET_VERSION='20261109i'`、`CACHE_VERSION='20261109-4'`、预缓存 **40 条**（CORE 7 + OPTIONAL 33）
- 发版规则：`ASSET_VERSION`、页面 `?v=`、`CACHE_VERSION` 三者必须同步 bump（有 `test_service_worker_assets.cjs` 兜底）。

## 7. 验证

| 检查 | 结果 |
| --- | --- |
| 全量测试 `cmd /c ".\build.bat test"` | **HOST_OK** |
| Node 测试 | 30 个文件全绿（含新增 7 + 6 用例） |
| 首访传输（CDP + 服务端日志） | 41 个唯一 URL 各 1 次、0 重复；887,760 B raw / 258,264 B gzip（旧方案 1,912,568 B / 529,701 B → **-53.6% raw / -51.2% gzip**） |
| 更新横幅端到端（`_build/review/batch2-update-banner.mjs`） | 8/8：升级前横幅隐藏 → 新 worker waiting 且横幅出现 → “立即刷新”后 controllerchange+reload、新缓存生效、旧缓存删除、横幅消失 → 再次升级后“稍后”仅隐藏横幅、waiting 保留；0 console error |
| 弹窗（`_build/review/web-bugs-dialog-probe.mjs`） | 打开 display:flex/焦点在弹窗内、Tab 8 次不越界、选中/Esc/遮罩均单次 resolve 且焦点还原 `#connectbutton`、空列表聚焦“取消”；移动端 390×844 打开前/后 scrollY 均 500（锁滚）、关闭还原 auto/visible、底栏 bottom 对齐、长设备名换行；深/浅色截图正常 |
| 批次 1 回归重跑 | 主题首绘、导航 430/440 不裁切、手机步骤切换、撤销保缩放、空态提示全部保持通过；SW `controller=activated`、缓存 `epd-console-20261109-4` **40 条**（无版本化键膨胀） |
| 静态检查 | `git diff --check` 无空白错误；`node --check` 全部改动 JS/sw.js 通过；HTML 结构/ARIA/资源引用检查通过 |

## 8. 已知取舍 / 留待批次 3

- `legacy/*` 不再预缓存：旧固件用户**离线**首次打开 legacy 页不可用（在线访问一次后由 SWR 缓存）；如需要可改回按需预取。
- 滚动锁使用 html/body inline overflow 快照-还原；若未来弹窗打开期间其它脚本改动 overflow，关闭时可能覆盖。
- Tab 环绕依赖当前可聚焦元素顺序（隐藏元素用 offsetParent 过滤），后续新增固定浮层需复核。
- 批次 3 待做：首屏 29 个 defer JS 懒加载 / CSS 拆分 / 工作区按需挂载 / 画布位图 IndexedDB / 离线目录 URL 与 404 页 / iOS 无 BLE 前置提示 / manifest `id`+`screenshots` / Ctrl+V 粘贴 / 待办“未保存到设备”徽标 / 三方统计开关与缓存键策略细化。

---

# 批次 3（2026-11-09）

## 9. 修复清单

### 9.1 首屏性能：资源工作区脚本懒加载

| 内容 | 实现 |
| --- | --- |
| 首屏脚本 29 → 16 | 13 个资源工作区脚本（resource_archive、ui_preview、resource_defaults、default_fonts、font_store_tool、resource_pack、font_builder、font_sources、resource_project、resource_draft、font_sync、resource_installer、resource_editor）移入 `<script type="application/json" id="lazyScriptManifest">`，不再阻塞首屏 |
| 按需加载 | `console_ui.js` 新增懒加载器：首次进入待办/日历/设备资源任一工作区时，按声明顺序动态插入 `<script>`（`async=false` 保序、带相同 `?v=`），面板 `aria-busy`/`inert` + “正在加载工作区工具…”提示；完成后自动刷新工作区、调用 `rebindResourceInstaller()`；失败可重试并 toast |
| 效果 | 首访唯一 URL 41 → **25**（24 预缓存 + sw.js）；传输 **887,760 B → 647,334 B raw / 258,264 B → 171,205 B gzip**（相对最初 1,912,568 B / 529,701 B：**-66.2% raw / -67.7% gzip**）；首屏 JS 源 ≈669KB → ≈380KB；懒加载脚本在线打开一次后进入 SW 运行时缓存，之后离线可用 |
| 取舍 | 13 个脚本不预缓存：**离线首次**使用待办/日历/资源工作区需先在线打开一次；懒加载发生在设备已连接后会二次 `ExternalResourceInstaller.bind()`（重建 client，待真机验证） |

### 9.2 离线语义：404 页与导航回退路由

- 新增 `html/404.html`（同风格、无脚本、预缓存）。
- `sw.js` 导航回退顺序：精确 `cache.match` → 路径含 `/legacy/` 时回 `./legacy/index.html` → 应用页（`/`、`/index.html`、`/dfu.html`）→ 缓存 404 页（构造 `status:404`，并把页面内相对 `href/src` 改写为基于 scope 的绝对 URL）→ 抛错。
- 实测：离线未知路径返回 404 页（status 404、样式正常）；legacy 在线访问一次后离线 `/legacy/` 与 `/legacy/index.html` 正常；离线 `/`、`/index.html`、`/dfu.html` 正常。

### 9.3 PWA 富安装

- `manifest.webmanifest` 新增 `"id": "./"` 与 `screenshots`：`icons/screenshot-wide.png`（1280×800，wide）、`icons/screenshot-narrow.png`（390×844，narrow），中文 label；PNG 不进 precache、首访不请求；`getInstallabilityErrors=[]`、`errors=[]`。

### 9.4 交互 / 无障碍 / 隐私

| 内容 | 实现 |
| --- | --- |
| iOS / 不支持 BLE 前置提示 | `main.js` 检测 `navigator.bluetooth` + 安全上下文；不支持时在设备连接面板顶部插入可关闭提示条（iOS/iPadOS 全浏览器不支持，改用 Android Chrome/桌面 Chrome、Edge，HTTPS/localhost；图片与待办编辑仍可用），禁用连接/重连按钮并加 title，`preConnect()/reConnect()` 守卫不抛错；支持环境无提示 |
| 安装器重绑定钩子 | `main.js` 暴露 `window.rebindResourceInstaller()`（连接中且新固件时重新 bind `epdCharacteristic`），懒加载完成后由 console_ui 调用，连接成功路径复用同一逻辑 |
| 待办“未保存到设备”徽标 | `todo_calendar.js` 记录 `_savedRevision`，新增 `hasUnsavedChanges()` / `markDeviceSynced()`；本地编辑后显示 `.todo-unsaved-badge[role=status]`，成功 `saveTodo`/`readTodo` 后隐藏 |
| Ctrl+V 粘贴图片 | 图片工作台内从剪贴板读取图像文件（隐藏工作区或输入框内忽略），复用拖放校验、更新文件名并刷新 CanvasView |
| 三方统计加载策略 | 仅在 `load` 后 idle 加载；离线或 `saveData` 时不加载（2026-11-10 修正：见 §9.5，busuanzi 计数依赖 Referer，`referrerPolicy=no-referrer` 无效已移除） |

### 9.5 访客统计修正（2026-11-10）

| 项目 | 实现 |
| --- | --- |
| 对比度 | 去掉 `index.html` 统计行内联 `opacity:.8`：浅色下 11px 文本从 **3.37:1** 提升到 **5.01:1**（≥4.5:1 AA）；深色 5.64:1 不变 |
| 移除无效隐私声明 | `site_statistics.js` 删除 `referrerPolicy=no-referrer` 及相关注释。busuanzi 在自身 JSONP `<script>` 上固定 `no-referrer-when-downgrade`，实测 loader 请求无 Referer、计数请求仍带完整页面 URL；且接口无 Referer 直接返回 `Bad Request`，页面无法既隐藏 URL 又计数。代码注释与本文档如实记录该限制；真正隐私控制需统计开关（仍列为后续项） |
| DFU 独立统计 | `dfu.html` 引入 `site_statistics.js`；页脚改为 **升级次数**（busuanzi `page_pv`，只统计升级页 URL 自身的打开次数），不再复用 `site_pv/site_uv`，与首页 host 级总量独立；统计页脚移出 `hidden inert` 的工作台，放在页面底部，启用工作台后仍然保留 |
| 测试 | 新增 `tests/test_site_statistics_pages.cjs`（4 用例：首页对比度/页脚标记、DFU `page_pv` 独立计数、页脚不在隐藏工作台内、loader 不设置 referrerPolicy）；`tests/test_site_statistics.cjs` 补 3 个用例（离线、saveData、正常连接不覆盖 referrer） |
| 版本 | 页面资源 `?v=20261109k`；`ASSET_VERSION='20261109k'`、`CACHE_VERSION='20261109-6'`；预缓存仍为 24 条（无新增资源） |

> 统计口径：升级页每打开一次 `page_pv` +1，作为**升级尝试次数**的近似值（busuanzi 没有事件上报能力）。若需要只统计“成功升级”，需自建计数接口或改用可自托管的分析服务。

## 10. 最终版本

- 页面资源：`?v=20261109k`（index.html 16 个脚本 + main.css；dfu.html 的 main.css 与 site_statistics.js；404.html 的 main.css）
- `html/sw.js`：`ASSET_VERSION='20261109k'`、`CACHE_VERSION='20261109-6'`、预缓存 **24 条**（CORE 7 + OPTIONAL 17）
- 发版规则：`ASSET_VERSION`、页面 `?v=`、`CACHE_VERSION` 三者必须同步 bump；`tests/test_service_worker_assets.cjs` 校验页面/预缓存/磁盘一致性、懒加载清单、404、manifest screenshots。

## 11. 验证汇总

| 检查 | 结果 |
| --- | --- |
| `cmd /c ".\build.bat test"` | **HOST_OK** |
| Node 测试 | 32 个文件全绿（含批次 1–3 新增：`test_review_web_fixes` 16、`test_review_dialog_modal` 6、`test_service_worker_assets` 6、`test_site_statistics_pages` 4） |
| 懒加载回归（`_build/review/batch3-lazy.mjs`） | **13/13**：首屏仅 16 个首屏脚本、13 个懒加载脚本 0 请求、懒加载全局对象缺失；首次进待办加载 13 个脚本（当时 `?v=20261109j`）并解除 inert；资源工作区可用；`Ctrl+V` 粘贴成功（`pasted.png`，canvas 有内容）；SW 已控制且懒加载脚本已进运行时缓存、404 页已预缓存；0 console error |
| SW 批次 3（`_build/review/sw_batch3_test.mjs`） | **29/29**：24 条预缓存；离线 index/根/dfu 200；未知路径 404 页；legacy 在线一次后离线可用；manifest 可安装；首访 25 个唯一 URL 各 1 次、0 重复 |
| 更新横幅（批次 2 脚本重跑） | **8/8**（waiting → 横幅 → 刷新切缓存 → 稍后保留） |
| 批次 1 回归重跑 | 主题首绘、430/440 导航、手机步骤滚动、撤销保缩放、空态提示全部通过；SW `epd-console-20261109-5` 正常（当时版本） |
| 弹窗 / 徽标 / 无 BLE 提示 | 弹窗 CDP 探针通过；徽标 dirty→save/read→clean（Node 测试）；无 BLE 环境提示条可见、按钮禁用、`preConnect()` 安全返回 |
| 访客统计（2026-11-10，`_build/review/stats-probe2.json`、`stats_probe2.mjs`，拦截伪造数据） | 首页浅色/深色统计正常显示、无横向溢出、无 console error；浅色对比度 **5.01:1**、深色 **5.64:1**；DFU 页请求 1 次 loader + 1 次 JSONP，页脚显示“升级次数 18 次”取自 `page_pv`，`site_pv/site_uv` 容器与标记均为 0；隐藏工作台内无统计标记；移动端 390px 仍按设计隐藏首页统计（请求与计数照常） |
| 静态检查 | `git diff --check` 无空白错误；`node --check` 全部 JS/sw.js 通过；HTML 结构/ARIA/资源引用检查通过 |

## 12. 未做 / 后续建议

- CSS 按工作区拆分、工作区 DOM 按需挂载（首屏 1160 节点）：收益与回归风险比不高，暂缓。
- 画布位图从 localStorage 迁移 IndexedDB（每次编辑同步写 base64）：独立改动，建议单独验证。
- SW 缓存键增长治理（懒加载脚本运行时缓存键会随版本累积，`CACHE_VERSION` 升级时清理）。
- 三方统计开关 UI、真机 iOS/Android 浏览器与 PWA 安装回归、真机 BLE 懒加载二次 bind 验证。
- 访客统计若要精确到“成功升级/实际升级事件”，busuanzi 的 `page_pv` 只能近似“打开升级页次数”，需换成可自托管的计数（Umami/自建 API）或增加统计开关。
