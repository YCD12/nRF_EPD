# 网页控制台：PWA 安装与离线缓存（2026-11-09）

这轮给控制台补上 PWA 能力，让页面可以“添加到主屏幕”，并在弱网/离线时直接从缓存启动。

## 1. 新增文件

| 文件 | 作用 |
|---|---|
| `html/manifest.webmanifest` | 应用名称、启动页、主题色、192/512 图标、`standalone` 显示模式 |
| `html/icons/icon-192.png`、`icon-512.png` | 与页面品牌一致的蓝色屏幕图标，512 同时作为 maskable 图标 |
| `html/sw.js` | Service Worker：预缓存静态资源、网络优先/缓存回退策略、旧缓存清理 |

## 2. 页面接入

- `index.html` 与 `dfu.html` 的 `<head>` 增加：
  - `manifest.webmanifest`
  - `apple-touch-icon` 和 iOS 添加到主屏幕的 meta
- 两个页面在 `</body>` 前注册 `sw.js`：
  - 仅 `http/https` 且浏览器支持 `serviceWorker` 时注册；
  - `file://` 打开（直接双击 HTML）不会注册，离线能力只在通过 HTTP(S) 访问时生效。

## 3. 缓存策略

- **安装阶段**：预缓存 51 个核心资源（两个页面、主 CSS、全部 JS、资源模板、字模、legacy 页面、图标、manifest）。
- **导航请求**（`request.mode === 'navigate'`）：网络优先，失败时回退缓存；根路径没有缓存时回退到 `index.html`。
- **带版本号的静态资源**（如 `main.css?v=...`）：网络优先，失败时按 `ignoreSearch` 回退到预缓存的无版本副本。
- **其他同源静态资源**：stale-while-revalidate，先返回缓存，同时在后台更新。
- **跨域资源**（字体/统计等外部请求）：不拦截。
- `activate` 时清理同一前缀的旧缓存；新版本通过 `skipWaiting` + `clients.claim` 生效。
- 预缓存或 worker 逻辑变化时，需要同时更新 `sw.js` 中的 `CACHE_VERSION`（当前 `20261109-1`）。

## 4. 验证

- 浏览器注册后 `navigator.serviceWorker.controller` 为已接管状态，缓存中 51 条记录。
- 用 CDP 模拟离线后刷新页面：
  - 标题、H1、导航、画布、主 CSS 背景色均正常；
  - 离线页面完整渲染（见 `_build/ui-audit/pwa-offline.png`）。
- `test_legacy_web_compatibility` 仍确认首个带 `src` 的脚本是 `js/main.js`；网页相关 Node 测试通过。
- 完整 `build.bat test` 通过。

## 5. 使用说明

- 首次在线打开页面后，浏览器会自动安装 Service Worker；之后断网/弱网仍可打开控制台。
- Chrome/Edge 地址栏会显示“安装”入口；iOS Safari 可通过“分享 → 添加到主屏幕”使用。
- 更新页面后，Service Worker 会按新版本缓存并在下一次导航时使用；调试时可打开 DevTools → Application → Service Workers 清理缓存。
- 若部署目录发生变化（例如 GitHub Pages 子路径），manifest 与 `sw.js` 的相对路径会跟随页面目录，无需改代码。

## 6. 后续可选项

- 离线时的数据同步队列（当前设备操作仍需要 BLE 连接，离线只保证页面可用）。
- 图片工作台粘贴剪贴板图片。
- 待办/日期标注“未保存到设备”状态标记。
- 更新提示条（新版本缓存完成后提示用户刷新）。
