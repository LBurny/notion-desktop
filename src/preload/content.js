const { contextBridge, ipcRenderer } = require('electron');

// ── 加载期底色补丁（防白闪）────────────────────────────────
// preload 在文档最早期执行，趁首帧渲染前打上主题底色；
// Notion 启动后自带主题会覆盖同色系背景，主题反转时由 report() 摘除
const EARLY_BG_ID = 'nd-early-bg';
// 覆盖 html/body/#notion-app：Notion 的浅色初始样式打在 body 上，只补 html 会被盖住
const EARLY_BG_CSS = 'html, body, #notion-app { background: #191919 !important; }';
function applyEarlyBg(theme) {
  let el = document.getElementById(EARLY_BG_ID);
  if (theme === 'dark') {
    if (!el) {
      el = document.createElement('style');
      el.id = EARLY_BG_ID;
      el.textContent = EARLY_BG_CSS;
      (document.head || document.documentElement).appendChild(el);
    }
  } else if (el) {
    el.remove();
  }
}
// get-theme 是同步频道，preload 阶段即可拿到主进程已知的主题（含持久化值）。
// document-start 时 documentElement 可能尚未解析出来，用观察器等它出现
(function injectEarlyBg() {
  const t0 = ipcRenderer.sendSync('get-theme');
  if (document.documentElement) { applyEarlyBg(t0); return; }
  const mo = new MutationObserver(() => {
    if (document.documentElement) { applyEarlyBg(t0); mo.disconnect(); }
  });
  mo.observe(document, { childList: true, subtree: true });
})();

function currentTheme() {
  const html = document.documentElement;
  const body = document.body;
  const dark =
    html.classList.contains('dark') ||
    (body && body.classList.contains('dark')) ||
    !!document.querySelector('#notion-app.dark');
  return dark ? 'dark' : 'light';
}

// 主题探针只在 Notion 应用页有效：calendar.notion.so 等姊妹站不打 dark class，
// 探针恒报 light——宽限期后被接受会把全局主题/theme.json 洗成 light（实测坑）。
// 非应用页停发上报（主进程 isThemeProbeUrl 双保险）；早期底色补丁保留，
// 配合 themeSource 让日历等「跟随系统」的姊妹站也吃到应用主题
const THEME_PROBE_RE = /^https:\/\/((www\.)?notion\.so|app\.notion\.com)\//;
const themeProbeEnabled = THEME_PROBE_RE.test(location.href);

let last = null;
function report() {
  const t = currentTheme();
  if (t !== last) {
    last = t;
    applyEarlyBg(t); // Notion 真实主题就绪后校准早期补丁（主题反转时摘除）
    ipcRenderer.send('notion-theme-changed', t);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  if (!themeProbeEnabled) return;
  report();
  const observer = new MutationObserver(report);
  const opts = { attributes: true, attributeFilter: ['class'] };
  observer.observe(document.documentElement, opts);
  if (document.body) observer.observe(document.body, opts);
  // 兜底：主题类若挂在更深层节点，低成本轮询保证不漏
  setInterval(report, 1500);
});

// “新建标签”待命态：原生接管模式放行 Notion 站内结果的真实 SPA 路由；
// 旧兜底模式仍拦截跳转，由主进程另开标签。
let qfArmed = false;
let qfNative = false;
ipcRenderer.on('quick-find-arm', (_e, on) => {
  qfArmed = !!on;
  qfNative = !!(on && on.native);
});

function nativePickAllowed(href) {
  try {
    const url = new URL(href, location.href);
    return /^https:\/\/((www\.)?notion\.so|app\.notion\.com)\//.test(url.href);
  } catch {
    return false;
  }
}

// Notion 的 Quick Find 只在 keydown 目标位于浮层内部时才响应 Escape（实测：
// 焦点在 body 上时可信 Escape 也不关）。选中结果后焦点可能不在输入框，
// 主动把 DOM 焦点放回去（隔离世界 focus() 实测有效），保证主进程注入的
// Escape 能真正关掉浮层
function refocusDialogInput(dlg) {
  const input = dlg && dlg.querySelector('input');
  if (input) input.focus();
}

// 捕获阶段挂在 window 上，先于页面自身的冒泡监听触发
window.addEventListener('click', (e) => {
  if (!qfArmed) return;
  const dlg = e.target && e.target.closest ? e.target.closest('[role="dialog"]') : null;
  if (!dlg) {
    ipcRenderer.send('quick-find-dismissed'); // 点到浮层外：搜索被关掉，解除待命
    return;
  }
  const a = e.target.closest('a[href]');
  const href = a && a.getAttribute('href');
  if (!href) return; // 点在浮层空白处，保持待命
  if (qfNative && nativePickAllowed(href)) {
    ipcRenderer.send('quick-find-picked', href);
    return; // 不取消默认行为：真实结果链接由 Notion 原生 SPA 路由
  }
  e.preventDefault();
  e.stopPropagation();
  refocusDialogInput(dlg); // 让随后的 Escape 落在浮层内，Notion 才会关它
  ipcRenderer.send('quick-find-picked', href);
}, true);

window.addEventListener('keydown', (e) => {
  if (!qfArmed) return;
  // 输入法组合中（中文拼音/日文等）的 Enter/Escape 是「提交候选/取消候选」，
  // 不是选中结果/关闭浮层：误判会在打字时直接开新标签，或把刚待命的流程解除
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    // 只有搜索浮层（带输入框）真的开着才算用户主动取消；
    // 主进程预热时会送 Escape 关其它浮层（如推广条），那种不算
    if (document.querySelector('[role="dialog"] input')) {
      ipcRenderer.send('quick-find-dismissed');
    }
    return; // 不拦截，让 Notion 自己关浮层
  }
  if (e.key !== 'Enter') return;
  const dlg = document.querySelector('[role="dialog"]');
  if (!dlg) return;
  const sel = dlg.querySelector('[aria-selected="true"] a[href]') || dlg.querySelector('a[href]');
  const href = sel && sel.getAttribute('href');
  if (!href) return; // 结果不是链接形态则放行，主进程有导航兜底
  if (qfNative && nativePickAllowed(href)) {
    ipcRenderer.send('quick-find-picked', href);
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  refocusDialogInput(dlg);
  ipcRenderer.send('quick-find-picked', href);
}, true);

// ── 主进程探针：顶栏点击 / 收藏状态 / Quick Find 状态 / 页面字体 ──
// 隔离世界可同步读 DOM，wc.send 往返约 1ms，取代 executeJavaScript
//（Electron 43 上约 140ms）。探针函数由 scripts/build-preload-probes.js 生成
//（单一事实源：src/main/topbar-actions.js），修改后须运行 npm run sync-probes。
// [probes:generated begin]
// 本区块由 scripts/build-preload-probes.js 生成，勿手改。
// 改探针逻辑请改 src/main/topbar-actions.js 后运行 npm run sync-probes
const TOPBAR_ACTIONS = {"sidebar":{"toggle":true,"openSelectors":[".notion-open-sidebar",".notion-topbar [aria-label=\"Lock sidebar open\"]",".notion-topbar [aria-label=\"Open sidebar\"]"],"closeSelectors":[".notion-sidebar [aria-label=\"Close sidebar\"]"],"selectors":[".notion-open-sidebar",".notion-topbar [aria-label=\"Lock sidebar open\"]",".notion-topbar [aria-label=\"Open sidebar\"]",".notion-sidebar [aria-label=\"Close sidebar\"]"]},"share":{"selectors":[".notion-topbar-share-menu",".notion-topbar [aria-label=\"Share\"]"]},"favorite":{"selectors":[".notion-topbar-favorite-button",".notion-topbar [aria-label=\"Favorite\"]",".notion-topbar [aria-label=\"Favorited\"]"]},"more":{"selectors":[".notion-topbar-more-button",".notion-topbar [aria-label=\"Actions\"]"]}};
const UI_FONT_SELECTORS = [".notion-sidebar",".notion-topbar",".notion-breadcrumb"];
function pickTopbarButton(root, selectors) {
  for (const sel of selectors) {
    const el = root.querySelector(sel);
    if (el) return el;
  }
  return null;
}
function sidebarStateOf(root) {
  const sb = root.querySelector('.notion-sidebar');
  if (!sb || typeof sb.getBoundingClientRect !== 'function') return null;
  return sb.getBoundingClientRect().x > -125 ? 'open' : 'closed';
}
function createSidebarToggleRunner({ pickTopbarButton, sidebarStateOf, getRoot, sleep, isHidden = () => false, maxAttempts = 12 }) {
  let gen = 0;
  return async function toggleSidebar(cfg) {
    const myGen = ++gen;
    const wantOpen = sidebarStateOf(getRoot()) !== 'open'; // null（未渲染）按收起→目标开
    const sels = wantOpen ? cfg.openSelectors : cfg.closeSelectors;
    const flipped = () => {
      const s = sidebarStateOf(getRoot());
      return wantOpen ? s === 'open' : s === 'closed';
    };
    for (let n = 0; n < maxAttempts; n++) {
      if (myGen !== gen || isHidden() || flipped()) return;
      const el = pickTopbarButton(getRoot(), sels);
      if (el) el.click();
      await sleep(Math.min(250 + n * 200, 900)); // 按钮可能尚未挂载，退避重试（总窗口约 9s）
    }
  };
}
function createTopbarClickRunner({ pickTopbarButton, getRoot, sleep, isHidden = () => false, maxAttempts = 16 }) {
  let gen = 0;
  return async function clickTopbarAction(cfg) {
    const myGen = ++gen;
    for (let n = 0; n < maxAttempts; n++) {
      if (myGen !== gen || isHidden()) return false; // 又按了一次 / 视图已不可见：本次作废
      const el = pickTopbarButton(getRoot(), cfg.selectors);
      if (el) { el.click(); return true; }
      await sleep(Math.min(250 + n * 200, 900)); // 按钮可能尚未挂载，退避重试（总窗口约 13s）
    }
    return false;
  };
}
function favoriteStateOf(root, selectors) {
  const el = pickTopbarButton(root, selectors);
  if (!el) return null;
  if (el.querySelector('svg.starFill')) return true;
  if (el.querySelector('svg.star')) return false;
  return null;
}
function quickFindStateOf(root) {
  return {
    open: !!root.querySelector('[role="dialog"] input'),
    anyDialog: !!root.querySelector('[role="dialog"]'),
  };
}
function uiFontOf(root, getComputedStyle) {
  for (const sel of UI_FONT_SELECTORS) {
    const el = root.querySelector(sel);
    if (!el) continue;
    const font = (getComputedStyle(el).fontFamily || '').trim();
    if (font) return font;
  }
  return null;
}
function spaNavigate(doc, url) {
  if (!url || !/^https:\/\/((www\.)?notion\.so|app\.notion\.com)\//.test(url)) return false;
  if (!doc || !doc.createElement || !doc.body) return false;
  const a = doc.createElement('a');
  a.href = url;
  a.style.display = 'none';
  doc.body.appendChild(a);
  a.click();
  doc.body.removeChild(a);
  return true;
}
// [probes:generated end]

// 侧栏开关：状态感知 + 效果校验重试（按钮懒挂载时盲点会静默落空）。
// 每 webContents 一个执行器实例，gen 闸口在生成函数内部。
const sidebarToggle = createSidebarToggleRunner({
  pickTopbarButton, sidebarStateOf,
  getRoot: () => document,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  // 视图转后台即停止补点：切走的标签在后台反复点 ☰/收钮会改掉共享的侧栏状态
  isHidden: () => document.visibilityState !== 'visible',
});

// 非开关动作（Share/☆/⋯）：同样重试到按钮挂载（冷启动实测按钮比窗口晚 5~10s 才到，
// 期间点空既不弹浮层也不补发）；点中才回报主进程——收藏态要等点击真的落下再回读。
// 视图转后台即放弃补点：否则浮层会开在后台标签里，切回来时莫名多一个菜单
const topbarClick = createTopbarClickRunner({
  pickTopbarButton,
  getRoot: () => document,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  isHidden: () => document.visibilityState !== 'visible',
});

ipcRenderer.on('topbar-click', (_e, action) => {
  const cfg = TOPBAR_ACTIONS[action];
  if (!cfg) return;
  if (cfg.toggle) { sidebarToggle(cfg); return; }
  topbarClick(cfg).then((clicked) => {
    if (clicked) ipcRenderer.send('topbar-click-applied', action);
  });
});

ipcRenderer.on('topbar-favorite-query', (_e, selectors) => {
  if (!Array.isArray(selectors)) return;
  ipcRenderer.send('topbar-favorite-state', favoriteStateOf(document, selectors));
});

ipcRenderer.on('quick-find-state-query', () => {
  ipcRenderer.send('quick-find-state', quickFindStateOf(document));
});

ipcRenderer.on('ui-font-query', () => {
  ipcRenderer.send('ui-font', uiFontOf(document, window.getComputedStyle));
});

// 普通新标签认领预热视图后尝试经 Notion 客户端路由跳转（注入隐藏锚点点击）；
// 当前 Notion 对裸锚点可能整页导航；Quick Find 普通选中走真实结果链接的原生 SPA + 可见视图接管。
// 仅 Notion 应用页 URL（notion.so / app.notion.com），非法由探针侧拒绝；整页加载兜底在主进程侧。
ipcRenderer.on('spa-navigate', (_e, url) => { spaNavigate(document, url); });

// SPA 跳转改 location.href 但不反映到 webContents.getURL()，主进程据此判定跳转是否生效。
ipcRenderer.on('location-href-query', () => { ipcRenderer.send('location-href', location.href); });

// 延迟挂载探针：SPA 跳到目标后，Notion 会先清空内容再渲染（标题短暂为 "Notion"）。
// 主进程等 href 命中且标题就绪后才把视图挂上窗口，避免新标签先露出预热视图的旧页面。
ipcRenderer.on('spa-ready-query', () => {
  const title = document.title || '';
  ipcRenderer.send('spa-ready', {
    href: location.href,
    ready: title !== '' && title !== 'Notion',
  });
});

contextBridge.exposeInMainWorld('notionDesktop', {
  retry: () => ipcRenderer.send('retry-load'),
});
