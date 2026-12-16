// 标签页粘合层：视图生命周期、导航跟踪、IPC 状态推送、持久化
// 纯状态逻辑在 tab-manager.js，这里只做 Electron 侧的事
const { WebContentsView, shell, ipcMain } = require('electron');
const { loadTabsFile, saveTabsFile, DEFAULT_MAX_TABS, themeBackground, classifyWindowOpen } = require('./tab-manager');
const { shortcutFor } = require('./tab-shortcuts');
const { createQuickFindFlow } = require('./quick-find-flow');
const { findSlashCommand, runSlashCommand } = require('./slash-commands');
const { createTopbarRelay } = require('./topbar-relay');
const { createStandbyView } = require('./standby-view');
const { notionOriginOf } = require('./notion-hosts');

function createTabs(deps) {
  const {
    win, manager, homeUrl, partition, preloadPath, errorPagePath,
    getTitlebarHeight, // () => number，标题栏高度（随缩放变化）
    getCss, getZoom,
    getHotkeys, // () => settings.hotkeys | null，可配置的标签快捷键（newTab/closeTab）
    getTheme, // () => 'dark' | 'light'，视图加载期底色（防深色主题白闪）
    getSlashCommands, // () => [{ combo, command }]，斜杠命令快捷键配置
    onChanged,   // (payload) => void，payload = { tabs, canAdd }
    onEmpty,     // 最后一个标签被关闭
    onTopbarState, // ({ available, favorited }) => void，顶栏一体化状态推送
    onUiFont,   // (fontFamily) => void，活动页实际生效界面字体（供标题栏跟随）
    saveFile,
  } = deps;

  const records = new Map(); // id → { id, url, title, view: null, cssKey: null, reloaded: false }

  // 新标签/预热视图的"首页"跟随当前工作区域：工作区迁到 app.notion.com 后，
  // www.notion.so 对该账号是未登录状态——预热到那边会停在登录页，认领后只能
  // 整页加载（表现为"先跳登录页再转过去"）。lastHomeOrigin 兜底关掉所有标签后新建。
  let lastHomeOrigin = null;
  function homeFor() {
    const a = manager.active();
    const rec = a ? records.get(a.id) : null;
    const wc = activeNotionWc();
    for (const u of [rec && rec.url, wc && wc.getURL()]) {
      const origin = notionOriginOf(u);
      if (origin) { lastHomeOrigin = origin; return origin + '/'; }
    }
    return lastHomeOrigin ? lastHomeOrigin + '/' : homeUrl;
  }

  // 预热视图：常驻一个已加载首页的 detached 视图，newTab 认领它并经 SPA 内导航瞬时跳转，
  // 避免冷加载整个 Notion SPA。认领后立即重注最新 CSS（修"设置不生效"：预热期间注入的
  // CSS 可能落后于当前设置，watchdog 整页重载也会清空 author CSS）。认领后后台重建。
  let standbyWarmedOnce = false;
  const standby = createStandbyView({
    partition, preloadPath, homeUrl, getHomeUrl: homeFor, getCss, getTheme,
  });
  function warmStandby() { standby.warm(); }

  // 首页尾斜杠差异归一化（认领/SPA 兜底比较 URL 用）
  function normalizeNotionUrl(u) {
    try { return new URL(u).href.replace(/\/$/, ''); } catch { return u; }
  }

  // Quick Find 待命状态机（选中才开新标签的交互）抽至 quick-find-flow.js
  const flow = createQuickFindFlow({
    queryWc, newTab, adoptView, homeUrl, getHomeUrl: homeFor,
    getActiveRec: () => {
      const a = manager.active();
      return a ? records.get(a.id) || null : null;
    },
    findByWebContents,
  });

  // 顶栏一体化（动作转发/收藏回读/页面字体）抽至 topbar-relay.js
  const relay = createTopbarRelay({
    queryWc, getActiveWc: activeNotionWc, onTopbarState, onUiFont,
  });

  // ── preload 探针往返 ──
  // 页面 preload（隔离世界）可同步读 DOM，wc.send/ipcRenderer.send 往返约 1ms；
  // executeJavaScript 在 Electron 43 上往返约 140ms（实测），延迟敏感路径全部走这里
  function queryWc(wc, reqChannel, payload, resChannel, timeoutMs = 400) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ipcMain.removeListener(resChannel, onReply);
        resolve(v);
      };
      const onReply = (e, data) => { if (e.sender === wc) finish(data); };
      const timer = setTimeout(() => finish(null), timeoutMs); // 页面未就绪/preload 未加载 → null
      ipcMain.on(resChannel, onReply);
      try { wc.send(reqChannel, payload); } catch { finish(null); }
    });
  }

  // ── 顶栏一体化活动视图 ──
  // 页面顶栏被 CSS 隐藏，标题栏按钮点击经 preload 在页面内点对应隐藏按钮
  function activeNotionWc() {
    const a = manager.active();
    const rec = a && records.get(a.id);
    const wc = rec && rec.view && rec.view.webContents;
    if (!wc || wc.isDestroyed() || wc.getURL().startsWith('file://')) return null;
    return wc;
  }

  function layout() {
    const { width, height } = win.getContentBounds();
    const active = manager.active();
    const rec = active && records.get(active.id);
    if (rec && rec.view) {
      const tbHeight = getTitlebarHeight();
      rec.view.setBounds({
        x: 0, y: tbHeight,
        width, height: Math.max(0, height - tbHeight),
      });
    }
  }

  function ensureView(rec, { forceCold = false } = {}) {
    // 视图可能因崩溃/异常被销毁：若已销毁则置空重建，避免 attachActive 的 addChildView
    // 拿到已销毁视图抛 "Can't add a destroyed child view"
    if (rec.view && rec.view.webContents && !rec.view.webContents.isDestroyed()) return rec.view;
    rec.view = null; rec.cssKey = null; rec.claimedStandby = false;
    // 原生接管后的原标签必须在真正激活时前台冷建，不能认领已知会
    // 直接挂载空白的 hidden 预热视图。其它新标签仍优先认领 standby。
    const claimed = forceCold || rec.forceCold ? null : standby.claim();
    rec.forceCold = false;
    if (claimed) {
      rec.view = claimed.view;
      rec.cssKey = claimed.cssKey;
      rec.claimedStandby = true; // 延迟挂载只用于预热视图（避免冷加载也被拖慢）
      wireViewEvents(rec);
      const wc = claimed.view.webContents;
      wc.setZoomFactor(getZoom());
      // 认领即重注最新 CSS：预热期间注入的 CSS 可能落后于当前设置（用户改过字体/主题等），
      // 且 watchdog 整页重载会清空 author CSS——这里移除旧 key 重注最新，并注册 dom-ready
      // 重注兜底整页重载，确保新页面的设置样式一定生效（修"新建页设置不生效"）。
      const reinject = () => {
        const pre = rec.cssKey ? wc.removeInsertedCSS(rec.cssKey).catch(() => {}) : Promise.resolve();
        return pre.then(() => wc.insertCSS(getCss(), { cssOrigin: 'author' }))
          .then((k) => {
            rec.cssKey = k;
            const active = manager.active();
            if (active && records.get(active.id) === rec) relay.probeUiFont(rec);
          })
          .catch(() => {});
      };
      reinject();
      wc.on('dom-ready', () => {
        if (wc.isDestroyed()) return;
        reinject();
        wc.setZoomFactor(getZoom());
      });
      standby.rewarm(); // 后台重建预热，保证下一个新标签同样秒开
      if (normalizeNotionUrl(wc.getURL()) !== normalizeNotionUrl(rec.url)) {
        wc.send('spa-navigate', rec.url);
        // 兜底：SPA 跳转改 location.href 但不反映到 webContents.getURL()，用 location.href
        // 探针轮询判定；1.5s 内跳到目标即停，未跳则整页加载兜底（dom-ready 会重注 CSS）
        const target = normalizeNotionUrl(rec.url);
        const t0 = Date.now();
        const poll = async () => {
          if (wc.isDestroyed()) return;
          const href = await queryWc(wc, 'location-href-query', null, 'location-href', 300);
          if (wc.isDestroyed()) return;
          if (normalizeNotionUrl(href) === target) { reinject(); return; } // SPA 生效后再重注一次 CSS 压过新页异步 CSS
          if (Date.now() - t0 >= 1500) { wc.loadURL(rec.url); return; } // 兜底整页加载
          setTimeout(poll, 200);
        };
        setTimeout(poll, 200);
      }
      return claimed.view;
    }
    const bg = themeBackground(getTheme ? getTheme() : 'light');
    // 加载期底色跟随主题：深色主题下默认白底会造成刺眼白闪。
    // 注意：Electron 43 的 WebContentsView 构造选项没有 backgroundColor（传了会被静默忽略），
    // 必须建实例后调用继承自 View 的 setBackgroundColor
    const view = new WebContentsView({
      webPreferences: { partition, preload: preloadPath, backgroundThrottling: false },
    });
    view.setBackgroundColor(bg);
    rec.view = view;
    wireViewEvents(rec);
    // 冷视图必须先由 attachActive 挂载并 layout，再开始加载。实测在 detached 状态
    // 先 loadURL 会被 Chromium 固定判为 hidden，之后即使挂载也只显示视图底色。
    rec.needsColdLoad = true;
    view.webContents.on('dom-ready', () => {
      if (view.webContents.isDestroyed()) return;
      view.webContents.insertCSS(getCss(), { cssOrigin: 'author' })
        .then((k) => { rec.cssKey = k; relay.probeUiFont(rec); })
        .catch(() => { /* 页面重载后注入失败可忽略 */ });
      view.webContents.setZoomFactor(getZoom());
    });
    return view;
  }

  // 设置或自定义 CSS 变化后重刷所有已建视图；活动视图注入完成后复采页面字体
  function reinjectCss() {
    const active = manager.active();
    const activeRec = active ? records.get(active.id) : null;
    forEachView((v, rec) => {
      const wc = v.webContents;
      const pre = rec.cssKey ? wc.removeInsertedCSS(rec.cssKey).catch(() => {}) : Promise.resolve();
      pre.then(() => wc.insertCSS(getCss(), { cssOrigin: 'author' }))
        .then((k) => {
          rec.cssKey = k;
          if (rec === activeRec) relay.probeUiFont(rec);
        })
        .catch(() => {});
    });
    standby.reinjectCss(getCss);
  }

  // Notion 的 document.title 统一带 " | Notion" 后缀，标签条上纯属浪费宽度
  const cleanTitle = (t) => (t || '').replace(/\s*\|\s*Notion$/, '');

  function wireViewEvents(rec) {
    const wc = rec.view.webContents;
    wc.on('page-title-updated', (e) => {
      e.preventDefault(); // 标题只用于标签条，不写成窗口标题
      if (manager.update(rec.id, { title: cleanTitle(wc.getTitle()) })) onChanged();
    });
    // 兜底：初始标题可能先于 page-title-updated 监听就绪
    wc.on('did-finish-load', () => {
      if (manager.update(rec.id, { title: cleanTitle(wc.getTitle()) })) onChanged();
      // 首标签加载完成后才预热，避免与启动首加载抢带宽
      if (!standbyWarmedOnce) { standbyWarmedOnce = true; standby.warm(); }
    });
    const onNav = (_e, isMainFrame, navigatedUrl) => {
      if (isMainFrame === false) return;
      // SPA 导航的事件 URL 最可靠：Notion 客户端路由期间 webContents.getURL()
      // 可能仍是旧页；Quick Find 原生接管时尤其不能把旧 URL 写回新标签。
      const currentUrl = navigatedUrl || wc.getURL();
      // 待命期间原生选中跳转了：flow 消费（当前可见视图改归新标签），否则常规记账
      if (flow.handleNav(rec, currentUrl, wc)) return;
      manager.update(rec.id, { url: currentUrl, title: cleanTitle(wc.getTitle()) });
      // 记住最近一次进入的工作区域，供关掉所有标签后新建/预热兜底
      const origin = notionOriginOf(currentUrl);
      if (origin) lastHomeOrigin = origin;
      onChanged();
      relay.schedulePush();
    };
    wc.on('did-navigate', () => onNav());
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => onNav(_e, isMainFrame, url));
    wc.on('render-process-gone', () => {
      flow.disarmIf(rec);
      if (!rec.reloaded && !wc.isDestroyed()) {
        rec.reloaded = true; // 只自动重载一次，防崩溃循环
        wc.reload();
      }
    });
    wc.setWindowOpenHandler(({ url }) => {
      switch (classifyWindowOpen(url)) {
        case 'auth-popup':
          return { action: 'allow' };
        case 'download':
          // 附件/文件直链：原地触发下载（302 链路会带 Content-Disposition: attachment），
          // 不开标签也不交外部浏览器（v0.2.10 修附件点击误开随机标签）
          wc.session.downloadURL(url);
          return { action: 'deny' };
        case 'notion-page':
          newTab(url, { deferAttach: true });
          return { action: 'deny' };
        default:
          shell.openExternal(url);
          return { action: 'deny' };
      }
    });
    wc.on('did-fail-load', (_e, errorCode, _desc, validatedURL, isMainFrame) => {
      // ERR_ABORTED(-3) 是「导航被中止」，不是加载失败：页面 window.stop()、导航被后续
      // 导航取代、下载/协议处理打断等正常浏览都会出现；按失败处理会把错误页盖到正常
      // 页面上。只有真实网络/协议错误才显示重试页。
      if (errorCode === -3) return;
      if (isMainFrame && typeof validatedURL === 'string' && validatedURL.startsWith('http')) {
        wc.loadFile(errorPagePath);
      }
    });
    wc.on('before-input-event', (e, input) => {
      const s = shortcutFor(input, getHotkeys ? getHotkeys() : null);
      if (s) {
        e.preventDefault(); // 页面收不到这些键，避免与 Notion 编辑器快捷键冲突
        if (s.action === 'new-tab') flow.newTabInteractive();
        else if (s.action === 'close-tab') { const a = manager.active(); if (a) closeTab(a.id); }
        else if (s.action === 'next-tab') nextTab();
        else if (s.action === 'prev-tab') prevTab();
        else if (s.action === 'position') activatePosition(s.position);
        return;
      }
      // 斜杠命令快捷键（用户配置，before-input-event 天然仅前台生效）
      if (!getSlashCommands) return;
      const cmd = findSlashCommand(getSlashCommands(), input);
      if (!cmd) return;
      e.preventDefault();
      // 延迟执行：等用户松开组合键（否则注入的 Enter 会带上未松开的 Ctrl/Shift），
      // 也避免在 input 事件栈里重入输入管线
      setTimeout(() => runSlashCommand(wc, cmd.command), 300);
    });
  }

  function detachOthers() {
    const active = manager.active();
    for (const rec of records.values()) {
      if (rec.view && (!active || rec.id !== active.id)) {
        try { win.contentView.removeChildView(rec.view); } catch { /* 未挂载忽略 */ }
        rec.attached = false;
      }
    }
  }

  function attachActive(options = {}) {
    // 待命标签被切走/关掉时解除待命
    flow.onActiveChanged(manager.active() ? records.get(manager.active().id) : null);
    detachOthers();
    const active = manager.active();
    if (!active) { layout(); return; }
    const rec = records.get(active.id);
    const view = ensureView(rec, options);
    win.contentView.addChildView(view);
    rec.attached = true;
    layout();
    if (rec.needsColdLoad) {
      rec.needsColdLoad = false;
      view.webContents.loadURL(rec.url);
    }
    view.webContents.focus();
    relay.pushNow(); // 切标签即刷顶栏状态，不等导航防抖窗口
  }

  // Quick Find 真实点击已把当前可见视图 SPA 导航到目标：不销毁、不补建，
  // 直接把 rec 对象改归新标签，既有事件闭包也随之继续写新标签。
  // 原标签只留 URL/标题，forceCold 保证以后激活时在 detachOthers 之后前台创建。
  function adoptView(rec, url, wc) {
    if (!rec || !rec.view || rec.view.webContents !== wc) return false;
    const old = { id: rec.id, url: rec.url, title: rec.title };
    const tab = manager.add({ url, title: cleanTitle(wc.getTitle()) });
    if (!tab) return false;

    records.delete(old.id);
    rec.id = tab.id;
    rec.url = url;
    rec.title = cleanTitle(wc.getTitle());
    rec.restoreOnClose = old.id;
    records.set(rec.id, rec);
    records.set(old.id, {
      id: old.id, url: old.url, title: old.title,
      view: null, cssKey: null, reloaded: false, attached: false,
      claimedStandby: false, forceCold: true, restoreOnClose: null,
    });
    manager.update(rec.id, { url, title: rec.title });
    attachActive(); // 同一 View 重排到最上层；不会为原标签创建视图
    onChanged();
    return true;
  }

  // 延迟挂载：新标签先在后台认领预热视图并跳到目标页，等页面渲染就绪才挂上窗口。
  // 直接挂载会把预热视图的旧页面（上一个标签/最近页面）暴露约 300ms，再经历
  // Notion 的空白过渡——用户可见「切换抖动」。延迟挂载期间旧页面保持可见，
  // 挂载瞬间直接显示目标内容。超时兜底照常挂载（宁可慢，不卡住新标签）。
  function attachWhenReady(rec, timeoutMs = 1500) {
    const view = rec.view;
    if (!view) return;
    // 冷加载视图没有"旧页面"可露，立即挂载，保持原有即时反馈
    if (!rec.claimedStandby) { attachActive(); return; }
    const wc = view.webContents;
    const target = normalizeNotionUrl(rec.url);
    // 冷加载（getURL 已是目标）或预热视图本来就在目标页：没有旧页可露，直接挂
    if (normalizeNotionUrl(wc.getURL()) === target) { attachActive(); return; }
    const t0 = Date.now();
    const tick = async () => {
      if (wc.isDestroyed() || rec.attached || rec.view !== view) return;
      const active = manager.active();
      if (!active || active.id !== rec.id) return; // 用户已切走/关掉
      const st = await queryWc(wc, 'spa-ready-query', null, 'spa-ready', 250);
      if (wc.isDestroyed() || rec.attached || rec.view !== view) return;
      const a2 = manager.active();
      if (!a2 || a2.id !== rec.id) return;
      const hrefOk = !!st && normalizeNotionUrl(st.href) === target;
      if ((hrefOk && st.ready) || Date.now() - t0 >= timeoutMs) { attachActive(); return; }
      setTimeout(tick, 30);
    };
    setTimeout(tick, 30);
  }

  function newTab(url = homeFor(), { search = false, deferAttach = false, forceCold = false } = {}) {
    const tab = manager.add({ url, title: '' });
    if (!tab) return null;
    records.set(tab.id, { id: tab.id, url: tab.url, title: tab.title, view: null, cssKey: null, reloaded: false, attached: false, claimedStandby: false });
    const rec = records.get(tab.id);
    if (deferAttach) {
      // 标签立即出现在标题栏，内容视图等就绪后再挂载
      ensureView(rec, { forceCold });
      onChanged();
      attachWhenReady(rec);
    } else {
      attachActive({ forceCold });
      onChanged();
    }
    if (search) {
      const wc = rec.view.webContents;
      const fire = () => flow.trigger(rec.view, { dismissFirst: true });
      // 认领已加载完的预热视图（或极快命中缓存）不会再发 did-finish-load，等它等于永不唤起；
      // 仍在加载的冷加载视图则必须等首帧，否则注入的 Ctrl+K 会被页面丢掉
      if (typeof wc.isLoading === 'function' && !wc.isLoading()) fire();
      else wc.once('did-finish-load', fire);
    }
    return tab.id;
  }

  function destroyRec(rec) {
    if (rec.view) {
      try { win.contentView.removeChildView(rec.view); } catch { /* 未挂载忽略 */ }
      // webContents 可能在认领/崩溃后已不可用（v0.2.0 崩溃点：rec.view.webContents 为 undefined）；
      // 加防护，未持有有效 webContents 时跳过 close，仅清引用
      if (rec.view.webContents && !rec.view.webContents.isDestroyed()) rec.view.webContents.close();
      rec.view = null;
    }
    records.delete(rec.id);
  }

  function closeTab(id, restoreId = null) {
    const rec = records.get(id);
    if (!rec) return;
    restoreId = restoreId || rec.restoreOnClose;
    const r = manager.close(id);
    destroyRec(rec);
    if (r && r.empty) {
      onChanged();
      onEmpty();
      return;
    }
    // 原生接管标签默认回到其来源；普通关闭没有 restoreOnClose，保持原邻居规则。
    if (restoreId) manager.activate(restoreId);
    attachActive();
    onChanged();
  }

  function activateTab(id) {
    if (!manager.activate(id)) return;
    attachActive();
    onChanged();
  }

  function nextTab() {
    if (manager.next()) { attachActive(); onChanged(); }
  }

  function prevTab() {
    if (manager.prev()) { attachActive(); onChanged(); }
  }

  function activatePosition(n) {
    if (manager.activatePosition(n)) { attachActive(); onChanged(); }
  }

  function reorder(ids) {
    if (manager.reorder(ids)) onChanged();
  }

  function restore() {
    const data = loadTabsFile(saveFile);
    if (!data || !manager.restore(data)) return false;
    for (const t of manager.list()) {
      records.set(t.id, { id: t.id, url: t.url, title: t.title, view: null, cssKey: null, reloaded: false, attached: false, claimedStandby: false });
    }
    attachActive(); // 懒加载：只有活动标签会真正建视图加载
    onChanged();
    return true;
  }

  function forEachView(fn) {
    for (const rec of records.values()) {
      if (rec.view && !rec.view.webContents.isDestroyed()) fn(rec.view, rec);
    }
  }

  function findByWebContents(wc) {
    for (const rec of records.values()) {
      if (rec.view && rec.view.webContents === wc) return rec;
    }
    return null;
  }

  // 主题切换时同步所有已建视图的加载底色（下次加载/刷新不再闪白）
  function setViewsBackground(theme) {
    forEachView((v) => v.setBackgroundColor(themeBackground(theme)));
    standby.setTheme(theme);
  }

  return {
    newTab, closeTab, activateTab, nextTab, prevTab, activatePosition,
    reorder, restore, layout, forEachView, findByWebContents, reinjectCss,
    setViewsBackground,
    warmStandby, disposeStandby: standby.dispose,
    topbarAction: relay.topbarAction,
    topbarClickApplied: relay.clickApplied,
    // Quick Find 待命交互门面（实现在 quick-find-flow.js）
    newTabInteractive: flow.newTabInteractive,
    quickFindPicked: flow.picked,
    quickFindDismissed: flow.dismissed,
    activeView: () => {
      const a = manager.active();
      const rec = a && records.get(a.id);
      return rec ? rec.view : null;
    },
    payload: () => ({ tabs: manager.list(), canAdd: manager.size < DEFAULT_MAX_TABS }),
  };
}

module.exports = { createTabs };
