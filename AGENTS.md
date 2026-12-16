# AGENTS.md

Notion Desktop：notion.so 网页版的 Windows 桌面套壳，Electron 43（BaseWindow + 多 WebContentsView 标签）。私有仓库 LBurny/notion-desktop。

## 常用命令

```bash
npm start            # 开发模式启动（若 node_modules/electron/dist 为空，先 node node_modules/electron/install.js 补二进制）
npm test             # node --test，单元测试在 tests/
npm run dist         # electron-builder 打 NSIS 安装包到 dist/（先杀掉运行中的实例，否则 EBUSY）
                     # 本机直连 GitHub 有 TLS 拦截，下载 NSIS/winCodeSign 会报
                     # "self-signed certificate in certificate chain"（打包中断）；加镜像环境变量即可：
                     # ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ npm run dist
npm run sync-probes  # content.js 探针生成区 ← topbar-actions.js（单一事实源）
ND_PERF=1 npm start  # 输出启动/加载里程碑耗时（[perf] 行）

# 端到端验证（应用需先以 --remote-debugging-port=9222 启动并等页面就绪）
node scripts/cdp-tabs-check.js 9222 "Notion Desktop"

# 顶栏按钮懒挂载抢点（必须启动应用后**立刻**运行，抢在 Share/⋯ 挂出之前点）
node scripts/cdp-topbar-cold-check.js 9222 more

# 渲染层截图预览（产物在 .playwright-mcp/）
npx electron scripts/preview-menu.js [menu|style|settings|tabs]
```

仓库没有 lint/typecheck/formatter 配置（无 eslint/tsconfig/prettier），`npm test`（`node --test`）是唯一自动门禁：改逻辑先补 `tests/` 用例，纯逻辑尽量抽成可单测的函数（多数 src/main 模块顶部就是纯函数 + 底部导出）。

## 结构

```
src/main/       主进程：index.js 只剩装配；结构归口到独立模块——
                tabs.js 视图生命周期与导航（状态机在 tab-manager.js）；
                quick-find-flow.js「新建标签」待命状态机（Quick Find 选中才开标签）；
                quick-find.js 选中结果 URL 归一化（只放行 Notion 应用页）；
                notion-hosts.js Notion 应用页主机白名单单一事实源；
                topbar-relay.js 顶栏动作转发/收藏回读/界面字体探测；
                theme-service.js 主题归口（宽限期/落盘/广播）+ theme-store.js 持久化；
                settings-windows.js 样式/设置子窗口（关闭改隐藏缓存）；hotkey-service.js
                全局快捷键 + hotkeys.js 组合键→accelerator + tab-shortcuts.js 标签按键映射；
                slash-commands.js 斜杠命令（insertText + SendKeys 真实 Enter）；
                style-settings.js 设置清洗+CSS 生成；system-fonts.js 注册表字体枚举；
                request-filter.js 遥测/广告域名黑名单拦截（persist:notion 会话）；
                standby-view.js 预热视图（新标签认领，SPA 内导航瞬时跳转）；
                single-instance.js / menu-position.js / window-state.js / login-item.js /
                close-action.js / window-dark-mode.js——依次负责单实例锁 / 托盘定位 /
                窗口几何落盘 / 开机自启 / 主窗关闭决策 / 深色非客户区；
                css-manager.js 合并 CSS 缓存；perf.js 里程碑观测；debounce.js 防抖
src/preload/    contextBridge 桥：content.js（Notion 页，探针区为生成块）、
                titlebar.js、settings.js、tray-menu.js
src/renderer/   titlebar / tray-menu / style-settings / app-settings 四个渲染页 + error.html；
                shared/base-win.css 子窗口共享基础样式（主题变量/圆角结构/表单行/分区/滚动）；
                shared/i18n.js 中英文字典（UMD），渲染页文案统一走它
assets/         default.css 注入样式；icon.ico/icon.png/tray.png 由
                scripts/render-icon.js 从 build/icon.svg 离屏渲染（ico 内嵌 16–256 七档，
                Windows 按 DPI 自选尺寸，高分屏任务栏/Alt-Tab 不糊；tray.png 32px 同理）
tests/          node:test 单测（新逻辑先写测试）
scripts/        CDP 调试/端到端/截图脚本 + build-preload-probes.js（探针生成器）。
                按现象找看护脚本：cdp-tabs-check（标签）、cdp-sidebar-check（侧栏开关）、
                cdp-topbar-check / cdp-topbar-cold-check（顶栏按钮，后者专测懒挂载抢点）、
                cdp-quickfind-check（Quick Find 浮层）、cdp-slash-check（斜杠命令）、
                cdp-fonts-check（字体选择器的真实叶节点断言）、cdp-host-timing（域名耗时取证）、
                cdp-perf-probe（启动里程碑）、preview-menu（渲染层截图）、render-icon（图标）
```

`scripts/*.js` 里的 `cdp-*-scan/tree/probe/shot` 是排障时的一次性取证脚本，改动逻辑不必维护它们；断言型 `*-check` 脚本要随修复同步更新。

用户数据在 `%APPDATA%/notion-desktop/`（style-settings.json、tabs.json、theme.json、custom.css、window-state.json）。

## 约定与坑

- **IPC**：频道名 kebab-case；同步读取走 sendSync（`get-style-settings`/`get-theme`/`system-fonts`/`system-locale`），修改走 invoke/handle（`style-settings-update`），广播用 `xxx-changed`。
- **Notion 域名白名单只认 notion-hosts.js**：www.notion.so / notion.so / app.notion.com 的判定统一走 `isNotionAppHost` / `notionOriginOf`（quick-find.js、tab-manager.js、tabs.js 都在用），别在新代码里再手写域名列表（历史上漏 app.notion.com 导致 Quick Find 点击被吞、window.open 甩给系统浏览器、预热视图落登录页）。preload 沙箱不能 require，content.js 里的站内判定是等价内联正则，改白名单要两边同步。
- **中文 Windows 编码**：`reg query` 等外部命令输出是 GBK，必须 `TextDecoder('gbk')` 解码，直接 utf8 会乱码。终端日志里的乱码只是显示问题，判断结果看 PASS/FAIL。
- **button 不继承字体**：`<button>` 用 UA 控件字体，需显式 `button { font-family: inherit; }` 才能跟随 body。
- **顶栏按钮懒挂载坑（实测）**：Notion 的开/收侧栏等顶栏按钮在冷加载/标签激活后异步挂载（骨架先出、按钮后到，窗口期实测秒级以上），盲发 `el.click()` 会静默落空（典型症状：☰ 能展开却收不回）。☰ 走 `createSidebarToggleRunner`：按 `.notion-sidebar` 实测 x 选方向 + 点击后轮询状态翻转、未翻则退避重试（约 9s 窗口），gen 闸口防连按互踩；主进程 `topbar-click` 只发动作名，选择器表由 preload 探针区解析（TOPBAR_ACTIONS 也随探针生成进 content.js）。e2e 看护：scripts/cdp-sidebar-check.js（覆盖温热路径与冷激活立即连按路径）。**非开关动作（Share/☆/⋯）同坑（用户报告"点 Share/⋯ 不显示 UI"的根因，v0.2.12）**：顶栏右侧这三个按钮比页面 chrome 更晚挂（实测冷启动 5~13s，慢加载有 >9s），旧代码单次盲点即静默丢弃且不补发；现走 `createTopbarClickRunner`（同一套 gen 闸口 + 退避重试，窗口放宽到约 13s；`isHidden` 在视图转后台/被遮挡时放弃补点，否则浮层会开在后台标签里，切回来莫名多个菜单），点中后回报 `topbar-click-applied`——收藏态要等点击真的落下再回读（`favoriteSettleMs` 固定延时可能早于延后落地的点击，曾读到旧状态）。e2e 看护：scripts/cdp-topbar-cold-check.js（启动应用后立刻抢点，修复前必 FAIL）。
- **Notion 页面行为**：Ctrl+K 是开关（重发前先查 `[role="dialog"] input` 是否已存在）；"Open in desktop app?" 推广条也是 role=dialog 会吞掉注入按键；侧栏开关状态看 `.notion-sidebar` 的 x 坐标（-250 收起 / 0 展开），宽度恒为 270。注入按键在 Notion JS 就绪前会丢失，需带自检的重试。
- **附件/文件点击不得开标签（v0.2.10 实测）**：点附件是 `window.open('https://www.notion.so/signed/attachment:<uuid>:<文件名>?table=block&id=…')`——URL 以 notion.so 开头但 302 到 file.notion.so 且 `Content-Disposition: attachment`，是下载不是页面；旧逻辑按前缀判成页面开了新标签（标签内容是认领的预热视图残留，看起来随机）。window-open 分流归口 tab-manager.js 的纯函数 `classifyWindowOpen`（auth-popup / download / notion-page / external 四类，顺序敏感：`/signed/` 是 www.notion.so 子路径，必须先于页面规则判断；tests/tab-manager.test.js 看护），download 类在 tabs.js 走 `wc.session.downloadURL(url)` 原地下载。保存框要等 302 响应头到达才弹，网络往返属浏览器同款延迟，非套壳引入。
- **渲染层共享逻辑**（font-detect.js、tab-drag.js 等）用 UMD 双导出，浏览器挂 window、Node 走 module.exports 以便测试。
- **Quick Find 原生接管（v0.2.25 实测）**：正常页点 +/Ctrl+T 仍在当前可见页唤起 Quick Find；preload 收到 `quick-find-arm {native:true}` 后只放行站内结果的真实 click/Enter，`picked` 仅确认选中并保持待命，等 `did-navigate-in-page` 再由 `handleNav → tabs.adoptView` 把当前可见视图改归新标签。实测 `historyApi` 约 43ms、标签约 65ms、正文约 261~295ms；裸 `a.click()` 会退化整页加载，即使给普通注入 anchor 发 CDP 可信鼠标也一样，只有 Notion 自己渲染的结果链接带路由逻辑。**待命必须有 overlaySeen 闸口**：加载期重定向不接管；探针确认浮层开过或 preload 报 picked 后的导航才算选中。trigger 的 0~8s 重试阶梯在接管/取消/切标签后必须停轮。错误页回退 `newTab(home,{search:true,forceCold:true})`，结果在已创建的标签内原生导航。**域名白名单必须含 app.notion.com**；normalizePickedUrl 仍保留完整 query/hash，e2e 用 scripts/notion-target.js，别写死 notion.so。e2e 点结果用 CDP `Input.dispatchMouseEvent`，查浮层用 `[role="dialog"] input`，`/json` 排除 sw.js；多个已加载标签可能同时 `visible` 且非零尺寸，活动页选择按 `document.hasFocus() > visible > innerWidth>0`，最终上屏必须用真实 OS 鼠标/CUA 截图复核，DOM `el.click()` 切标签不等于真实激活。
- **原生接管后的原标签懒恢复 + 冷视图加载顺序（v0.2.25 实测）**：adoptView 把旧 rec 置为 `view:null, forceCold:true`，**不在后台/遮挡状态补建视图**；新标签记 `restoreOnClose=旧 id`，关闭即回到来源。原标签实际激活时严格走 `detachOthers → ensureView(forceCold) → addChildView → layout → loadURL`；冷视图在 detached 时先 loadURL 会被 Chromium 固定判 hidden，之后只显示底色，改成挂载布局后才加载即可正常恢复。预热视图也不能未经导航就直接挂成“临时搜索标签”（同样空白），不要复用这条捷径。普通 window.open 新标签仍走 standby + deferAttach：后台 SPA/整页加载到目标、`spa-ready-query` 确认 href 与标题后才挂载；预热首页必须经 homeFor() 跟随当前工作区域，避免 www 登录页。
- **`webContents.sendInputEvent` 致命坑（Electron 43.4.1）**：任何 key 的 sendInputEvent 都会卡死主进程（最小复现已验证）。注入文本用 `wc.insertText`；注入按键用 PowerShell SendKeys（见 src/main/slash-commands.js 的 sendEnterKey）。Notion 的菜单忽略 JS 派发的非可信 keydown。
- **合成 KeyboardEvent 对 Notion 无效（实测）**：JS dispatch 的 keydown/keyup 是不可信事件，Quick Find（Ctrl+K）与浮层 Escape 均不响应；唤键必须走真实输入管线（sendInputEvent / SendKeys）。
- **`executeJavaScript` 延迟坑（Electron 43.4.1，实测）**：主进程 → 页面 executeJavaScript 往返约 140ms（同页面 CDP Runtime.evaluate 仅约 1ms）。延迟敏感的页面交互（顶栏点击、收藏状态、Quick Find 浮层检查、界面字体探测）一律走 preload 探针：`wc.send` + preload 隔离世界同步读 DOM + ipcRenderer 回复，往返约 1ms（tabs.js 的 queryWc + content.js 探针区）。沙箱 preload 无法 require 本地模块，content.js 探针由 `scripts/build-preload-probes.js` 从 topbar-actions.js 生成（标记区间 `[probes:generated begin/end]`）；改探针函数后必须 `npm run sync-probes`，tests/probe-sync.test.js 校验新鲜度（stale 时 CI/测试直接失败）。
- **设置子窗口随页面缩放**：样式/设置窗的宽高都要按 `settingsWindowSize(基准宽, 基准高, zoom, 工作区上限)` 等比放大并 setZoomFactor（只放高度会横向裁剪），打开时和 `applyZoomEverywhere` 里都要同步。configs 里每个 kind 可单独定 width/height（index.js：样式/设置同宽 400 统一回落 baseWidth；高度样式 585=表单 10 行+3 分区头+hint、设置 595=5 分区含启动/语言），未给定宽时回落统一 baseWidth。#form 统一可滚动兜底（shared/base-win.css），新增表单行不必再调基准高度。窗口关闭是**隐藏缓存**（settings-windows.js 拦截 close + hide），重开即显；应用退出（isQuitting）才真正销毁。窗口为 `transparent: true`（不再设 backgroundColor），圆角 4px 与托盘菜单同款。**圆角坑（CSS 背景传播，实测）**：body 的不透明背景会传播到根画布按整窗矩形绘制，把 body 自己的 border-radius 顶掉（四角仍不透明）——所以两页 body 保持 transparent，背景+圆角+overflow:hidden 裁剪放在 `#win` 内层容器（同托盘菜单 #menu 结构），tests/ui-css.test.js 有回归断言。
- **标题栏随页面缩放**：标题栏是独立 WebContentsView，setZoomFactor 与高度（`titlebarHeightForZoom(36, zoom)`）都要同步，否则内容被 36px 固定 bounds 裁剪。标题栏字体跟随的是**页面探测到的界面计算 font-family**（probe 自 `.notion-sidebar`/`.notion-topbar`，即 fonts.ui 效果），不是设置字段——用户字体可能在 custom.css 里；分区改装后标题栏属界面（页签/Share 按钮都是界面），不跟随正文字体。
- **按键注入相关**：`before-input-event` 的 `input.code` 依赖 scancode，SendKeys/远程桌面合成的事件 code 为空，需用 `input.key` 兜底（slash-commands.js 的 KEY_FALLBACK）。Ctrl+Shift+R 是 Chromium 保留键（强制刷新），事件根本到不了 before-input-event，别用作快捷键默认。e2e 里 CDP `Input.dispatchKeyEvent` 触发 before-input-event 的 preventDefault 会卡死 devtools 端点，按键触发一律用真实 SendKeys（cdp-tabs-check.js / cdp-slash-check.js 的 sendKeys），CDP 只做只读断言。Node 的 fetch/http 会卡死 Electron devtools HTTP 服务，`/json` 列表一律 `curl -s -m 8`。
- **悬停 peek 侧栏**：触发区是 `.notion-topbar` 里的 `.notion-open-sidebar` 按钮（页面坐标约 (12,10)）。我们把 topbar 压成 0 高 + `pointer-events:none` 后，必须 `overflow:visible`（0 高 + hidden 会裁剪子元素命中区）并给触发按钮显式 `pointer-events:auto`，否则原生 peek 失灵。该规则同时写进 buildSettingsCss 兜底（custom.css 注入在 default.css 之后，旧副本会覆盖修复）。
- **分区字体选择器必须镜像旧全集（实测根因）**：users 的 custom.css 是旧版 default.css 的副本（排在 default.css 与设置 CSS 之后）。正文文字叶节点由 `[contenteditable="true"]:first-of-type` 这类 **(0,2,0)** 规则命中，而 `.notion-page-content *` 只有 (0,1,0)（`*` 不贡献特异性）——设置字体规则压不过旧副本，表现是「改正文字体只有目录/条目编号等容器变了，真正文字没变」（cdp-fonts-check 带真实叶节点断言防此类假绿）。所以 style-settings.js 的 BODY_SELECTORS/UI_SELECTORS 必须镜像旧版 default.css 全局字体表的完整选择器（同特异性 + 设置 CSS 最后注入 → 稳定覆盖）；想简化选择器前先看这条。**代码块/公式/行内代码正文同款坑（实测，CDP 验证）**：代码正文、行内公式、行内代码都在 `div[contenteditable="true"]` 内，被正文 `!important` 规则压过——`CODE_SELECTORS`/`MATH_SELECTORS` 若只到 `.notion-code-block *` (0,1,0)，代码体/行内代码会落到正文字体（仅语言标签等非 contenteditable 部分生效）。`CODE_SELECTORS` 需镜像 `.notion-code-block div[contenteditable="true"] *` (0,2,1) 覆盖块代码正文，`.notion-page-content .notion-inline-code-container *` (0,2,0) 覆盖行内代码；`MATH_SELECTORS` 行内用 `.katex:not(.katex-display .katex)` 高特异性覆盖。**行内代码真实结构**：Notion 行内代码是 `div.notion-inline-code-container`（**不是 `<code>`，页面里 0 个 code 元素**），内部 `span.notion-enable-hover` 带**内联 `font-family`（等宽，无 !important）**——正文 `!important` 规则压过内联样式，故须用 `!important` 代码规则夺回；行内代码不在 `.notion-page-block` 内（正文最高只到 `.notion-page-content *` 0,1,0 与 `:first-of-type` 0,2,0）。`customFontChain` 已对回退栈去重（`normalizeFontName`），避免用户字体与栈首项重名（如 code=Consolas 与 CODE_FONT_STACK 首项 Consolas）。cdp-fonts-check 的代码探针已镜像真实结构（块代码 contenteditable 嵌套 + 行内代码 `.notion-inline-code-container` 内联 span），并校验页面真实行内代码，改代码/公式选择器后跑该脚本即可防回归。**数据库/集合视图选择器（实测根因）**：整页数据库渲染在 `main.notion-frame` 下、`.notion-page-content` 之外，行/卡片挂 `.notion-collection-item`（看板卡片标题无 contenteditable 祖先，正文选择器全落空，实测落到 ui-sans-serif）——正文组需 `.notion-collection-item, .notion-collection-item *`；视图 chrome（`.notion-collection-view-tab(-button)`/`.notion-collection-view-item-add`/filter/sort 等）归界面组；视图体内非条目元素（看板分组头/表头/空态）用 `.notion-collection-view-body :not(.notion-collection-item):not(.notion-collection-item *)` 排除法归界面。集合内代码与 `.notion-collection-item *` 同特异性 (0,1,0)，需 `.notion-collection-item .notion-code-block *` 等 (0,2,0) 专项夺回等宽（default.css 与 CODE_SELECTORS 双处镜像）。cdp-fonts-check 有集合视图合成探针（collItem/collItemCode/collChrome/collTab）看护。
- **视图加载底色防白闪**：WebContentsView 默认白底，深色主题下新标签/刷新会闪白。**Electron 43 的 WebContentsView 构造选项没有 backgroundColor，传了会被静默忽略**（构造项只有 webPreferences/webContents），必须建实例后调继承自 View 的 `view.setBackgroundColor(themeBackground(getTheme()))`（tab-manager.js 的纯函数）；主题切换时对所有已建视图 `setViewsBackground`。CDP 截图抓的是页面文档（已被 CSS 染深），看不到视图底色层的白闪，验证白闪要看真实屏幕。
- **后台标签防节流**：标签 WebContentsView 的 webPreferences 带 `backgroundThrottling: false`——后台标签不被 Chromium 节流，切回无重绘顿挫；代价是后台 Notion 定时器持续运行（最多 10 标签，实测可接受）。跟页面缩放一样，标签视图职责在 tabs.js 的 ensureView。
- **性能相关约定**：缩放快捷键（每 1%）落盘走 debounce.js 防抖（应用缩放本身即时）；合并 CSS 在 css-manager.js 的 createCssProvider 缓存，custom.css 由 watcher 失效；标签切换后顶栏状态走 topbar-relay.js 的 pushNow（探针约 1ms，不等防抖窗口），导航事件才走 schedulePush 防抖合并。启动耗时量化用 `ND_PERF=1`。
- **e2e/CDP 脚本的标签页坑（实测）**：恢复的后台标签**懒加载**——`/json` 只列已激活/预热视图的 webContents，e2e 要先在标题栏 DOM 点击目标标签激活；预热视图（standby）加载 www.notion.so 会被 Notion 客户端重定向到「最近打开的页面」，URL 看起来像某个真实标签，别认错。取目标一律按"活动视图"筛（`innerWidth > 0 && document.visibilityState === 'visible'`，预热视图是 0x0 + hidden）——cdp-topbar-check.js 曾因 `/json` 顺序抓到预热视图而假红/假绿（弹层断言全落空，☆ 断言时对时错）。`Page.navigate`/`location.href` 改标签 URL 会经 onChanged 400ms 防抖**落盘进 tabs.json**——取证脚本事后必须把标签导航回原 URL；更稳的做法是杀掉实例后直接改 `%APPDATA%/notion-desktop/tabs.json`（先确认 electron 进程全部退出，残留进程的防抖回写会覆盖你的修改）。
- **遥测/广告域名拦截（request-filter.js）**：Notion 页面内嵌的第三方遥测/营销域名（splunkcloud、gist.build、doubleclick、twitter 广告像素等 8 个）在国内网络下单请求挂起 1~10s，实测把 load 事件拖到 22~27s；会话级拦截后冷启动 load 收敛到 ~4s。清单只收**实测拖慢**的纯遥测/广告域，禁止加入 notion.so / app.notion.com 任何子域（aif/exp/identity 等功能域保留）；新增条目须先用 scripts/cdp-host-timing.js 拿到实测依据。
- **子页面设计规范**：新增设置类子页面照现有两页模板——HTML 用 `#win`（背景/圆角/裁剪）+ `#titlebar` + `#form` 结构，先引 `../shared/base-win.css` 再引页面 `style.css`（页面文件只放特有控件，禁止把共享规则复制回页面，tests/ui-css.test.js 有防回潮断言）；表单行 `.row` + `.name`（标签列 92px、控件高 28px、行距 12px），分组用 `.section`（首区 `.first` 无分隔线），多选一用 `.segmented` 分段控件（共享）；UA 原生控件（number 调节钮/滚动条）明暗靠主题块的 `color-scheme`（缺了暗色下 spinner 是白底）；原生弹层控件（select/datalist）不跟主题必须自绘（参照字体下拉）。**文案一律走 i18n**：静态文本/占位符/tooltip 在元素上标 `data-i18n` / `data-i18n-placeholder` / `data-i18n-title`，JS 动态文案用 `window.i18n.t(lang, key)`；字典在 `shared/i18n.js`（UMD），新增 key 中英两条同步加（tests/i18n.test.js 校验 key 集一致）；新渲染页引 `../shared/i18n.js`，语言解析 `resolveLanguage(settings.language, systemLocale())`（auto 时非 zh 系统一律英文），语言切换走 `language-changed` 广播即时重渲染（标题栏随 style-changed 的设置自行解析）。**渲染页共享设置快照的坑**：onLanguage 里必须重新 `settingsApi.get()` 刷新本地 settings，否则另一窗口改过的字段会被本窗之后的 commit 写回旧值。
- **开机静默启动（login-item.js）**：`syncLoginItem(app, enabled)` 写注册表 Run 键（带 `--silent-start` 参数，仅 `app.isPackaged` 时执行，开发态不污染）；`shouldStartHidden` = wasOpenedAtLogin 或 argv 含标记（双保险），为真则 createWindow `show:false` 不弹主窗（托盘/全局快捷键照常）。设置页「启动」分区勾选即存 `launchAtLogin` 并在 `style-settings-update` 里同步登录项。
- **托盘菜单动作分派在 tray-actions.js（纯函数）**：`open` 才 `win.show()`；style/settings 只开子窗口——主窗最小化到托盘时不连带唤醒（曾无条件 `win.show()`，开设置就弹主窗）；分派表由 tests/tray-actions.test.js 看护。
- **安装器的桌面快捷方式（build/installer.nsh，v0.2.13 实测「装完桌面没有图标」）**：`package.json` 里 `createDesktopShortcut: false`（让安装段不建），快捷方式改由自定义完成页的勾选框在 `FinishPageLeave` 创建。**勾选状态存在 `HKCU\Software\<APP_GUID>`**（`INSTALL_REGISTRY_KEY`，不是 `…\Uninstall\<GUID>` 那个键，排障时别看错）。旧值 `DesktopShortcut` 不可信：v0.2.2 完成页两个复选框重叠时可被误点成 0，一旦残留 0 就永久默认不勾选、静默不建（改代码后本机实测注册表就是 0）；现改用 `DesktopShortcutV2`，只认新版写入的 0、其余默认勾选，装完顺手删旧值。两个已知取舍：完成页直接关掉向导不会建（只在 LEAVE 建）；`createDesktopShortcut: false` 会定义 `DO_NOT_CREATE_DESKTOP_SHORTCUT`，electron-builder 卸载段的删除逻辑整段被编译掉，所以 `customUnInstall` 里自己删（`isUpdated` 时保留，升级不删用户图标）。**升级后图标空白（v0.2.18 实测）**：静默安装/跳过完成页不会走 `FinishPageLeave`，exe 被整体替换后 Explorer 仍可能缓存空白文档图标（快捷方式 target 与 exe 内嵌图标均正常）；`customInstall` 在 `$newDesktopLink` 已存在时重建（同 exe 0 号图标 + SetLnkAUMI + `SHChangeNotify`）触发 shell 重读，只在已存在时建、不违背用户取消勾选的选择。tests/installer-nsh.test.js 看护这几点。
- **标题栏变白条 = 标题栏视图被后台节流判 hidden（v0.2.21 实测）**：标题栏 WebContentsView 永远拿不到焦点，窗口失焦或启动时窗口尚未可见，Chromium 会把它的页面判为 `visibilityState:'hidden'` 且不再合成——屏幕上只剩视图背景色（深色主题下是顶部一条白条），标签栏/Share/窗口按钮全部消失；但用 CDP 截该页面完全正常（渲染器没坏，只是不上屏，容易被误判成布局/主题问题）。修法：标题栏 WebContentsView 与标签视图一样设 `webPreferences.backgroundThrottling: false`，并先 `setBounds` 再 `addChildView`（不要以 0×0 挂载）。排查手法：对该页 `Runtime.evaluate('document.visibilityState')`，再用 `titlebarView.setBackgroundColor('#ff0000')` 看白条是否变红即可确认归属。tests/titlebar-view.test.js 看护。
- **关闭窗口=退出程序的退出路径（close-action.js，实测坑）**：`closeAction='quit'` 不能只靠「放行关闭 → `window-all-closed` → `app.quit()`」。托盘菜单窗与缓存的样式/设置窗是**隐藏但未销毁**的 BrowserWindow，它们让 `window-all-closed` 永不触发：主窗消失、进程残留，之后点托盘图标/按显隐键会对已销毁的 `win` 抛 `Object has been destroyed`（Electron 43 已实测复现）。决策归 close-action.js 的 `windowClosePlan`，quit 分支必须主动 `app.quit()`（用 `setImmediate` 避免在 close 事件栈里重入）；托盘/全局快捷键回调统一过 `winAlive()` 闸口。tests/close-action.test.js 看护决策表。
- **公式默认字体优先 Times New Roman**：`pickMathDefaultFont`（font-detect.js）优先返回已装的 Times New Roman（Windows 几乎必装，与正文拉丁字体一致）；未装才回落 Modern 系模糊匹配——名字含 `modern` 才入候选，`math` 仅系内加权（只看 math 会被 Windows 必装的 Cambria Math 抢位，实测坑，占位符曾显示"默认：Cambria Math"）；Times New Roman 与 Modern 系都没装才完全交给 default.css 的 KaTeX_Main。`buildSettingsCss` 第二参数传已装字体表（index.js `getSystemFontsCached` 共享注册表枚举缓存）；用户填入的字体名只 `cleanFontName` 一次（再经 customFontChain 二次 trim 会改变清洗结果）；回退栈 `MATH_FONT_FALLBACKS` 与已选字体 `normalizeFontName` 去重，避免默认 Times New Roman 在链中重复。**行内公式选择器**：`MATH_SELECTORS` 里 `.notion-text-block .katex:not(.katex-display .katex)` (0,4,0) 复用 default.css 同特异性 `:not` 选择器压过 custom.css 旧副本；通用 `.katex:not(.katex-display .katex)` (0,3,0) 覆盖标题/列表/引用/Callout 等其它块里的行内公式（这些块无 custom.css 公式规则，只需压过正文 (0,2,0)）——只覆盖 `.notion-text-block` 会导致非段落块的行内公式落到正文字体。
- **主题探测与持久化**：Notion 账户主题要等 JS 就绪后才打 dark class，启动早期探测恒为 light——持久化（theme.json，theme-store.js）优先于 `nativeTheme.shouldUseDarkColors`（混合模式系统拿到的是浅色）；启动 15s 宽限期内忽略与持久化 dark 冲突的 light 上报，否则 theme.json 被假象污染。加载期白闪双保险：视图 `backgroundColor` + content.js 的 document-start 早期 `<style>html{background:#191919}`（sendSync get-theme 取值，主题反转时摘除）。**`report()` 收到有效主题即便与当前相同也触发 `onApplied`（只在变化时落盘）**：持久化 dark 时启动早期那次 NC 设置可能因窗口尚未就绪而未生效，Notion 上报 dark（窗口已就绪）时需要这次重设机会——否则 Win10 无边框窗口 1px 白边会一直残留（跨机器时序差异根因，曾误判为 DWM 属性号问题）。**主题上报按域名闸口（theme-service.js `isThemeProbeUrl`，实测坑）**：preload 探针跑在所有页面，但 dark class 只有 Notion 应用页（www.notion.so / notion.so / app.notion.com）才打——calendar.notion.so 等姊妹站恒报 light，15s 宽限期后会把全局主题和 theme.json 洗成 light。content.js 按 `location.href` 停发非应用页上报，主进程 `notion-theme-changed` 处理器再按 `e.sender.getURL()` 双保险丢弃。**`nativeTheme.themeSource` 跟随应用主题**（启动一次 + onApplied 每次）：姊妹站（Notion 日历「跟随系统」外观）与任意页面的 `prefers-color-scheme` 按应用主题渲染，混合模式系统（浅色应用偏好）下日历也能吃到深色；Notion 主站用自家 class 主题、不受 media query 影响。**宽限期内被拒的 light 上报由 theme-service 记下、宽限期结束时自行重采**：preload 只在主题**变化**时上报（content.js 的 `last`），那次被拒后若页面一直就是 light 便再无重报机会——不补这一手，持久化 dark + 账户浅色的组合会永久「外壳深、页面浅」（theme-service 的 `schedule/cancel` 可注入以便单测）。
- **单窗口深色非客户区（window-dark-mode.js，跨机器普适性坑）**：消除 Win10 无边框窗口（frame:false）最大化时 DWM 残留的 1px 白边——对窗口 HWND 调 `DwmSetWindowAttribute(DWMWA_USE_IMMERSIVE_DARK_MODE)`，不动系统主题、不影响其他程序。**属性号跨版本变过**：Win10 2004（build 19041+）为 20，更早版本（1909 等）为 19，**先试 20、返回非 0 再退 19**，只发 20 在旧 build 机器上会静默失效。**实现用 koffi 原生 FFI（N-API 预编译）直调**，不走 PowerShell——曾用 `Add-Type` 内联编译 C#，但部分机器上编译失败（受限语言模式 CLM / 缺 csc.exe / 安全软件拦截），`[DwmApi]` 类型不存在、调用抛「找不到类型」非终止错误、返回值留空，白边残留（v0.2.8 弃用）。koffi 是 `dependencies`，原生二进制在 `@koromix/koffi-win32-x64`（optionalDependency），`asarUnpack` 必须含 `node_modules/@koromix/**`（否则 .node 在 asar 里加载失败）。**HWND 传参坑（实测）**：`getNativeWindowHandle()` 返回「存有 HWND 值的 Buffer」，koffi 的 `void*` 参数要指针值本身——`readBigInt64LE(0)` 读 BigInt 再 `koffi.as(n, 'void*')` 转指针，直接传 Buffer 会传成 Buffer 地址（返回 E_HANDLE）。调用点：index.js 窗口创建后一次 + themeService.onApplied 每次**有效上报**（含主题未变的重设）——同 build(19045) 机器一台生效一台不生效的真因曾是 theme-service 重设时机（持久化 dark 时早期 NC 调用因窗口未就绪未生效，Notion 上报 dark 又被"主题未变"去重不重设，v0.2.7 修）。改 koffi 路径必须测 `tests/window-dark-mode.test.js` 的 koffi 用例（含 toPtr 转换）。
- **不要提交**：dist/、node_modules/、.playwright-mcp/、.zcode/、docs/superpowers/（均已 gitignore）。

## GitHub 与发布

- 本机直连 GitHub 有 DNS 污染/TLS 拦截；仓库已配 `http.proxy=http://127.0.0.1:7890`（本地 Clash）。API 调用用 `curl --proxy http://127.0.0.1:7890`。
- 推送用每命令级 Basic 头，token 只在 `$GH_TOKEN` 环境变量，**绝不写进 git 配置/远程 URL/文件**：
  `B64=$(echo -n "x-access-token:$GH_TOKEN" | base64 -w0); git -c http.extraheader="Authorization: Basic $B64" push origin main`
- 推送后必须 `ls-remote` 验证（拦截连接会谎报 "Everything up-to-date"）。
- **发布流程**：package.json 升版本 → `npm run dist` → 写 `docs/releases/vX.Y.Z.zh-CN.md`（中文说明）→ commit + tag + push → API 建 release → 上传 `dist/Notion Desktop Setup X.Y.Z.exe` → 清理临时文件（如 release-body.json）。
- **发行版命名规范**：release 标题用 `Notion Desktop vX.Y.Z`（带产品名，不是裸 `vX.Y.Z`）；附件名 `Notion.Desktop.Setup.X.Y.Z.exe`（点分、无空格、不带 v）。
- **release 说明中英文结构**：正文仅英文，首行 `English | [中文说明](https://github.com/LBurny/notion-desktop/blob/main/docs/releases/vX.Y.Z.zh-CN.md)`；中文全文放 docs/releases/vX.Y.Z.zh-CN.md（对应文件首行反向链接 release 页）。不要把中文段落直接塞进 release 正文。

## 文档

- README.md 仅英文；中文说明在 docs/README.zh-CN.md。改 README 时两边同步。
- `.zcode/plans/`（以及历史上可能存在的 `docs/superpowers/plans/`）有设计与排障记录（仅本地，已 gitignore），改标签/Quick Find/标题栏相关逻辑前值得一读。
