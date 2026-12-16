// 标签视图创建参数回归 + 预热视图认领路径 + SPA 兜底看门狗（修 v0.2.0 双加载）。
// 后台标签不被 Chromium 节流；加载期底色跟随主题；认领预热视图后经 SPA 内导航瞬时跳转，
// 看门狗用 location.href 探针判定是否生效，未生效才整页加载兜底。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

function setup({ theme = 'dark' } = {}) {
  const created = [];
  const opened = []; // shell.openExternal 录制
  const ops = [];
  // ipcMain 桩：支持 queryWc 的 send→reply 往返（location-href-query → location-href）
  const ipcListeners = {};
  const emitReply = (channel, sender, data) => {
    [...(ipcListeners[channel] || [])].forEach((fn) => fn({ sender }, data));
  };
  const ipcMainStub = {
    on(ch, fn) { (ipcListeners[ch] ||= []).push(fn); },
    removeListener(ch, fn) { ipcListeners[ch] = (ipcListeners[ch] || []).filter((f) => f !== fn); },
  };
  class Wc {
    constructor() {
      this._url = 'https://www.notion.so/';
      this._href = 'https://www.notion.so/'; // location.href（SPA 跳转改这里，不改 getURL）
      this._ready = true;     // spa-ready 探针：标题是否已渲染目标页
      this.cssKeys = 0;
      this._loads = 0;
      this._spaNavUrl = null;
      this._finished = false;  // did-finish-load 已触发（isLoading 用）
      this._inputs = [];       // 注入按键的 keyCode
      this._files = [];        // loadFile 记录（错误页）
      this._title = '';
      this.session = { _downloads: [], downloadURL(u) { this._downloads.push(u); } };
    }
    loadURL(u) { this._url = u; this._loads++; this._finished = false; ops.push('loadURL'); }
    loadFile(p) { this._files.push(p); }
    on(ev, fn) {
      if (ev === 'dom-ready') this._dom = fn;
      if (ev === 'did-finish-load') { this._finish = () => { this._finished = true; fn(); }; }
      if (ev === 'before-input-event') this._bie = fn;
      if (ev === 'did-fail-load') this._fail = fn;
      if (ev === 'did-navigate-in-page') this._navInPage = fn;
      if (ev === 'page-title-updated') this._titleUpdated = fn;
    }
    once(ev, fn) { if (ev === 'did-finish-load') { this._onceFinish = fn; } }
    send(ch, payload) {
      if (ch === 'spa-navigate') this._spaNavUrl = payload;
      else if (ch === 'location-href-query') emitReply('location-href', this, this._href);
      // 浮层探针：默认「无浮层」，让 Quick Find 注入路径走捷径（无 400ms 超时等待）
      else if (ch === 'quick-find-state-query') emitReply('quick-find-state', this, { open: false, anyDialog: false });
      else if (ch === 'spa-ready-query') emitReply('spa-ready', this, { href: this._href, ready: this._ready });
    }
    sendInputEvent(ev) { if (ev && ev.type === 'keyDown') this._inputs.push(ev.keyCode); }
    insertCSS() { return Promise.resolve('k' + ++this.cssKeys); }
    removeInsertedCSS() { return Promise.resolve(); }
    setZoomFactor() {}
    setWindowOpenHandler(fn) { this._openHandler = fn; }
    setBackgroundColor() {}
    isLoading() { return !this._finished; }
    isDestroyed() { return false; }
    getURL() { return this._url; }
    getTitle() { return this._title; }
    focus() {}
    reload() {}
    close() {}
  }
  class WebContentsView {
    constructor(opts) {
      this.webPreferences = opts.webPreferences;
      created.push(this);
      this.webContents = new Wc();
      this.bgColors = [];
    }
    setBackgroundColor(c) { this.bgColors.push(c); }
    setVisible(v) { this.visible = v; }
    setBounds() { ops.push('setBounds'); }
  }
  const attached = []; // 当前窗口实际挂载过的视图序列
  const detached = [];
  const electronStub = {
    WebContentsView,
    shell: { openExternal(u) { opened.push(u); } },
    ipcMain: ipcMainStub,
  };
  const orig = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === 'electron') return electronStub;
    return orig.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve('../src/main/tabs')];
    delete require.cache[require.resolve('../src/main/standby-view')];
    const { createTabs } = orig.call(module, '../src/main/tabs');
    const { createTabManager } = require('../src/main/tab-manager');
    const tabs = createTabs({
      win: { getContentBounds: () => ({ width: 1200, height: 800 }), contentView: { addChildView(v) { attached.push(v); ops.push('add'); }, removeChildView(v) { detached.push(v); ops.push('remove'); } } },
      manager: createTabManager(),
      homeUrl: 'https://www.notion.so/',
      partition: 'persist:test',
      preloadPath: 'preload.js',
      errorPagePath: 'error.html',
      getTitlebarHeight: () => 36,
      getCss: () => '',
      getZoom: () => 1,
      getTheme: () => theme,
      getSlashCommands: () => [],
      onChanged() {}, onEmpty() {}, onTopbarState() {}, onUiFont() {},
      saveFile() {},
    });
    return { tabs, created, opened, attached, detached, ops };
  } finally {
    Module.prototype.require = orig;
  }
}

test('newTab 建视图：backgroundThrottling=false，partition/preload 透传', () => {
  const { tabs, created } = setup();
  tabs.newTab('https://www.notion.so/Page1');
  assert.equal(created.length, 1, '无预热则建新视图冷加载');
  assert.equal(created[0].webPreferences.backgroundThrottling, false, '后台标签必须禁节流');
  assert.equal(created[0].webPreferences.partition, 'persist:test');
  assert.equal(created[0].webPreferences.preload, 'preload.js');
});

test('视图加载底色跟随主题：dark → #191919，light → #ffffff', () => {
  const dark = setup({ theme: 'dark' });
  dark.tabs.newTab('https://www.notion.so/Page1');
  assert.equal(dark.created[0].webPreferences.backgroundColor, undefined);
  assert.deepEqual(dark.tabs.activeView().bgColors, ['#191919']);

  const light = setup({ theme: 'light' });
  light.tabs.newTab('https://www.notion.so/Page2');
  assert.deepEqual(light.tabs.activeView().bgColors, ['#ffffff']);
});

// ── 预热视图认领路径 ──

test('newTab：standby 未就绪时回退冷加载（原路径不回归）', () => {
  const { tabs, created } = setup();
  tabs.newTab('https://www.notion.so/Page1');
  assert.equal(created.length, 1);
  assert.equal(created[0].webContents._url, 'https://www.notion.so/Page1');
  assert.equal(created[0].webContents._loads, 1, '冷加载走 loadURL 一次');
});

test('ensureView：standby 就绪时认领并经 spa-navigate 跳转，不再 loadURL', () => {
  const { tabs, created } = setup();
  tabs.warmStandby();
  const sbWc = created[0].webContents;
  sbWc._dom(); sbWc._finish(); // 推进预热到就绪
  const sbView = created[0];
  created.length = 0;
  tabs.newTab('https://www.notion.so/Page1');
  assert.equal(created.length, 1, '仅 rewarm 建一个后台预热，不为新标签建冷加载视图');
  const active = tabs.activeView();
  assert.strictEqual(active, sbView, '活动视图即被认领的预热视图');
  assert.equal(active.webContents._spaNavUrl, 'https://www.notion.so/Page1', '经 SPA 内导航跳转');
});

test('ensureView：目标已是首页 URL 时不发 spa-navigate', () => {
  const { tabs, created } = setup();
  tabs.warmStandby();
  created[0].webContents._dom();
  created[0].webContents._finish();
  created.length = 0;
  tabs.newTab('https://www.notion.so/');
  assert.equal(tabs.activeView().webContents._spaNavUrl, null, '首页无需 SPA 导航');
});

// ── 看门狗（修 v0.2.0 用 getURL 误判的双加载 bug）──

test('watchdog：SPA 跳转生效（location.href 已变目标）则不再整页加载', async () => {
  const { tabs, created } = setup();
  tabs.warmStandby();
  const sbWc = created[0].webContents;
  sbWc._dom(); sbWc._finish();
  created.length = 0;
  tabs.newTab('https://www.notion.so/Page1');
  const wc = tabs.activeView().webContents;
  // 模拟 Notion 客户端路由已把 location.href 改到目标（getURL 仍为首页）
  wc._href = 'https://www.notion.so/Page1';
  await new Promise((r) => setTimeout(r, 500)); // 越过看门狗首次轮询（200ms）
  assert.equal(wc._loads, 1, 'SPA 生效不应再 loadURL（仅预热时 1 次首页加载）');
  assert.equal(wc._url, 'https://www.notion.so/', 'getURL 仍是首页（SPA 不改 getURL），但页面已在目标');
});

test('watchdog：SPA 未生效（location.href 仍首页）则 1.5s 后整页加载兜底', async () => {
  const { tabs, created } = setup();
  tabs.warmStandby();
  const sbWc = created[0].webContents;
  sbWc._dom(); sbWc._finish();
  created.length = 0;
  tabs.newTab('https://www.notion.so/Page1');
  const wc = tabs.activeView().webContents;
  // location.href 保持首页：模拟 Notion 未拦截程序化点击（SPA 未生效）
  wc._href = 'https://www.notion.so/';
  await new Promise((r) => setTimeout(r, 1900)); // 越过 1.5s 兜底
  assert.equal(wc._loads, 2, 'SPA 未生效应整页加载兜底（首页 1 + 目标 1）');
  assert.equal(wc._url, 'https://www.notion.so/Page1', '兜底后到达目标页');
});

test('setViewsBackground 同步预热视图底色', () => {
  const { tabs, created } = setup({ theme: 'dark' });
  tabs.warmStandby();
  tabs.setViewsBackground('light');
  assert.deepEqual(created[0].bgColors, ['#191919', '#ffffff']);
});

// ── Ctrl+T 回归：before-input-event 的 new-tab 动作必须可调用 ──
// v0.2.2 及更早 before-input-event 里裸调 newTabInteractive()（未定义）→ Ctrl+T 崩溃。
test('Ctrl+T 触发 new-tab 动作不抛 ReferenceError', () => {
  const { tabs, created } = setup();
  tabs.newTab('https://www.notion.so/Page1'); // 建视图并 wire before-input-event
  const wc = created[0].webContents;
  // 活动页设成 file:// 使 newTabInteractive 走 newTab(homeUrl,{search}) 无定时器分支，避免测试挂起
  wc._url = 'file:///error.html';
  assert.doesNotThrow(() => {
    wc._bie({ preventDefault() {} }, { type: 'keyDown', control: true, key: 't' });
  }, 'Ctrl+T 不应抛 ReferenceError');
});

// ── 视图销毁防御：ensureView 重建已销毁视图，避免 addChildView 抛 "destroyed child view" ──
test('ensureView：活动视图已销毁则重建（不抛 destroyed child view）', () => {
  const { tabs, created } = setup();
  tabs.newTab('https://www.notion.so/Page1'); // tab1
  const id1 = tabs.payload().tabs[0].id;
  tabs.newTab('https://www.notion.so/Page2'); // tab2 变活动，tab1 留有视图
  // 模拟 tab1 视图被异常销毁
  created[0].webContents.isDestroyed = () => true;
  created.length = 0;
  assert.doesNotThrow(() => tabs.activateTab(id1), '激活已销毁视图的标签不应抛');
  assert.equal(created.length, 1, '已销毁视图应重建（认领预热或冷加载）');
  assert.equal(tabs.activeView().webContents.isDestroyed(), false, '新视图未销毁');
});

// ── window-open 分流（修 v0.2.10 附件点击误开新标签）──
// 实测：附件点击 window.open('https://www.notion.so/signed/attachment:…')，原逻辑误开新标签
test('window-open：附件签名地址走 session.downloadURL 原地下载，不开标签不外开', () => {
  const { tabs, created, opened } = setup();
  tabs.newTab('https://www.notion.so/Page1');
  const wc = created[0].webContents;
  const url = 'https://www.notion.so/signed/attachment%3Auuid%3A%E8%AE%BA%E6%96%87.doc?table=block&id=x';
  assert.deepEqual(wc._openHandler({ url }), { action: 'deny' });
  assert.deepEqual(wc.session._downloads, [url], '必须原地触发下载');
  assert.equal(created.length, 1, '不得新开标签');
  assert.equal(opened.length, 0, '不得交给外部浏览器');
});

test('window-open：file.notion.so / S3 直链同样分流下载', () => {
  const { tabs, created } = setup();
  tabs.newTab('https://www.notion.so/Page1');
  const wc = created[0].webContents;
  wc._openHandler({ url: 'https://file.notion.so/f/f/uuid/file.doc' });
  wc._openHandler({ url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/uuid/f.pdf?X-Amz-Signature=x' });
  assert.equal(wc.session._downloads.length, 2, '两条文件直链都应触发下载');
  assert.equal(created.length, 1, '不开新标签');
});

test('window-open：Notion 页面仍开新标签，外链仍 shell.openExternal', () => {
  const { tabs, created, opened } = setup();
  tabs.newTab('https://www.notion.so/Page1');
  const wc = created[0].webContents;
  assert.deepEqual(wc._openHandler({ url: 'https://www.notion.so/Page2' }), { action: 'deny' });
  assert.equal(tabs.payload().tabs.length, 2, 'Notion 页面照常开标签');
  wc._openHandler({ url: 'https://github.com/readdig/readdig' });
  assert.deepEqual(opened, ['https://github.com/readdig/readdig'], '外链交系统浏览器');
  assert.equal(wc.session._downloads.length, 0, '外链不得误触发下载');
});

test('window-open：登录弹窗仍放行 allow', () => {
  const { tabs, created } = setup();
  tabs.newTab('https://www.notion.so/Page1');
  const wc = created[0].webContents;
  const url = 'https://accounts.google.com/o/oauth2/auth?client_id=1';
  assert.deepEqual(wc._openHandler({ url }), { action: 'allow' });
});

// ── Ctrl+T 回落路径：认领已加载的预热视图后必须立刻唤起 Quick Find ──
// newTab(url,{search}) 旧实现只挂 once('did-finish-load')；认领的预热视图已经加载完
// （且目标就是首页，不触发 SPA 跳转），该事件永远不会再来 → 新标签开了但搜索浮层不弹。
test('newTab({search})：认领已加载视图后立即唤起 Quick Find', async () => {
  const { tabs, created } = setup();
  tabs.warmStandby();
  created[0].webContents._dom();
  created[0].webContents._finish(); // 预热就绪
  tabs.newTab('https://www.notion.so/Page1'); // 认领预热 → 后台重建（created[1]）
  created[1].webContents._dom();
  created[1].webContents._finish(); // 第二个预热也就绪
  // 直接验证 newTab({search}) 的温热路径；错误页 forceCold 回退由 quick-find-flow 单测看护。
  tabs.newTab('https://www.notion.so/', { search: true });
  const wc = tabs.activeView().webContents;
  assert.strictEqual(wc, created[1].webContents, '新标签应认领预热视图');
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(wc._inputs.includes('k'), `认领已加载视图后必须注入 Ctrl+K，实际注入: ${wc._inputs.join(',') || '无'}`);
});

test('newTab({search})：冷加载视图不提前注入（等首帧加载完）', () => {
  const { tabs } = setup();
  tabs.newTab('https://www.notion.so/Page1');
  const active = tabs.activeView().webContents;
  active._url = 'file:///error.html'; // 触发回退路径；无预热 → 冷加载
  tabs.newTabInteractive();
  const cold = tabs.activeView().webContents;
  assert.notStrictEqual(cold, active, '冷路径应新建视图');
  assert.equal(cold.isLoading(), true, '新视图仍在加载');
  assert.deepEqual(cold._inputs, [], '加载完成前不得注入按键');
});

// ── did-fail-load：被中止的导航不是加载失败 ──
// ERR_ABORTED(-3) 在正常浏览中频繁出现（页面 window.stop、导航被后续导航取代、
// 下载/协议处理中断等）。只按 isMainFrame 判失败会把错误页盖到正常页面上。
test('did-fail-load：ERR_ABORTED(-3) 不显示错误页，真实网络错误才显示', () => {
  const { tabs, created } = setup();
  tabs.newTab('https://www.notion.so/Page1');
  const wc = created[0].webContents;
  wc._fail({}, -3, 'ERR_ABORTED', 'https://www.notion.so/Page2', true);
  assert.deepEqual(wc._files, [], '被中止的导航不得加载 error.html');
  wc._fail({}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://www.notion.so/Page3', true);
  assert.deepEqual(wc._files, ['error.html'], '真实失败才显示错误页');
});
// 工作区迁移后，新标签/预热视图的首页要跟随活动页域，避免预热视图落在 www 登录页
test('newTab 默认首页跟随活动页工作区域（app.notion.com 不回 www）', () => {
  const { tabs, created } = setup();
  tabs.newTab('https://app.notion.com/p/Page1');
  tabs.newTab();
  assert.equal(created.length, 2);
  assert.equal(created[1].webContents._url, 'https://app.notion.com/');
});

test('关掉所有标签后 newTab 仍用上次进入的工作区域', () => {
  const { tabs, created } = setup();
  const id1 = tabs.newTab('https://app.notion.com/p/Page1');
  const id2 = tabs.newTab(); // 无参调用记录 lastHomeOrigin
  tabs.closeTab(id2);
  tabs.closeTab(id1);
  tabs.newTab();
  assert.equal(created[created.length - 1].webContents._url, 'https://app.notion.com/');
});

// 新标签延迟挂载：认领预热视图后先让它后台跳到目标页，渲染就绪才挂上窗口，
// 避免先露出预热视图的旧页面（实测约 300ms 的切换抖动）
test('newTab(deferAttach)：目标未渲染就绪前不挂载，就绪后瞬间挂载', async () => {
  const { tabs, created, attached } = setup();
  tabs.newTab('https://app.notion.com/p/Page1');
  assert.equal(created.length, 1);
  assert.deepEqual(attached, [created[0]]);

  tabs.warmStandby();
  assert.equal(created.length, 2);
  const standby = created[1];
  standby.webContents._finish(); // 预热完成（可被认领）
  await new Promise((r) => setTimeout(r, 10));

  tabs.newTab('https://app.notion.com/p/Page2', { deferAttach: true });
  const claimed = created[1];
  assert.equal(attached.length, 1, '目标未就绪前旧页面保持可见');

  claimed.webContents._ready = false;
  claimed.webContents._href = 'https://app.notion.com/p/Page2';
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(attached.length, 1, 'href 已到但标题未就绪仍不挂载');

  claimed.webContents._ready = true;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(attached.length, 2, '就绪后挂载');
  assert.equal(attached[1], claimed);
});

test('newTab(deferAttach)：冷加载视图没有旧页可露，立即挂载', () => {
  const { tabs, created, attached } = setup();
  tabs.newTab('https://app.notion.com/p/Page1', { deferAttach: true });
  assert.equal(created.length, 1);
  assert.deepEqual(attached, [created[0]]);
});

async function nativePick(tabs, wc, path) {
  tabs.newTabInteractive();
  await tabs.quickFindPicked(wc, path);
  const url = new URL(path, wc.getURL()).href;
  wc._navInPage({}, url, true);
  return url;
}

test('原生接管：复用可见视图；原标签激活时才前台冷建，不认领 hidden 预热页', async () => {
  const { tabs, created } = setup();
  const sourceId = tabs.newTab('https://app.notion.com/p/Source');
  const sourceView = tabs.activeView();
  const sourceWc = sourceView.webContents;
  sourceWc._title = 'Source | Notion';

  tabs.warmStandby();
  const standby = created[1];
  standby.webContents._finish();
  const before = created.length;

  const targetUrl = await nativePick(tabs, sourceWc, '/p/Target');
  const state = tabs.payload().tabs;
  assert.equal(state.length, 2);
  const targetId = state.find((t) => t.active).id;
  assert.notEqual(targetId, sourceId);
  assert.equal(state.find((t) => t.id === targetId).url, targetUrl);
  assert.strictEqual(tabs.activeView(), sourceView, '新标签直接接管已显示的视图');
  assert.equal(created.length, before, '接管时不得创建原标签补位视图，也不重建 standby');

  tabs.activateTab(sourceId);
  assert.notStrictEqual(tabs.activeView(), standby, '原标签不得认领已知会空白的 hidden 预热页');
  assert.notStrictEqual(tabs.activeView(), sourceView, '原标签获得自己的前台视图');
  assert.equal(tabs.activeView().webContents._url, 'https://app.notion.com/p/Source');
  assert.equal(created.length, before + 1, '只在原标签真正激活时创建一个视图');
});

test('原生接管：关闭新标签默认回到它的来源标签', async () => {
  const { tabs } = setup();
  const sourceId = tabs.newTab('https://app.notion.com/p/Source');
  const sourceWc = tabs.activeView().webContents;
  await nativePick(tabs, sourceWc, '/p/Target');
  const targetId = tabs.payload().tabs.find((t) => t.active).id;
  tabs.closeTab(targetId);
  assert.equal(tabs.payload().tabs.find((t) => t.active).id, sourceId);
  assert.equal(tabs.activeView().webContents._url, 'https://app.notion.com/p/Source');
});

test('closeTab(id, restoreId)：取消搜索后恢复指定来源，而非关闭后的任意邻居', () => {
  const { tabs } = setup();
  const a = tabs.newTab('https://app.notion.com/p/A');
  const b = tabs.newTab('https://app.notion.com/p/B');
  tabs.newTab('https://app.notion.com/p/C');
  tabs.activateTab(b);
  const pending = tabs.newTab('https://app.notion.com/');
  tabs.closeTab(pending, b);
  const state = tabs.payload().tabs;
  assert.equal(state.find((t) => t.active).id, b);
  assert.equal(state.some((t) => t.id === a), true, '其它标签不受影响');
});

test('冷视图必须在挂载并完成布局后才 loadURL，避免后台加载导致永久 hidden', () => {
  const { tabs, ops } = setup();
  tabs.newTab('https://app.notion.com/p/Cold', { forceCold: true });
  const loadAt = ops.indexOf('loadURL');
  const addAt = ops.indexOf('add');
  const boundsAt = ops.indexOf('setBounds');
  assert.notEqual(loadAt, -1);
  assert.notEqual(addAt, -1);
  assert.notEqual(boundsAt, -1);
  assert.ok(addAt < loadAt && boundsAt < loadAt, `实际顺序: ${ops.join(' -> ')}`);
});
