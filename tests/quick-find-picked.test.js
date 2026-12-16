// quickFindPicked 原生接管回归：picked 只标记选中，真正的 did-navigate-in-page
// 到达后才把当前可见视图改归新标签；不得 Escape、goBack 或后台补建原标签。
//
// tabs.js 顶层 require('electron')，用 require 钩子换成最小桩。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

function makeWc(log, ipcMainStub, qfState) {
  const wc = {
    _url: 'https://www.notion.so/Page1',
    loadURL(u) { this._url = u; },
    loadFile() {},
    on(ev, fn) { if (ev === 'did-navigate-in-page') this._navInPage = fn; },
    once() {},
    // 状态查询按测试场景应答：open:true 让重试轮次自停止（顺序测试），
    // open:false 让重试每轮都尝试注入（重开回归测试）
    send(channel) {
      if (channel === 'quick-find-state-query') {
        setTimeout(() => {
          const fn = ipcMainStub._listeners['quick-find-state'];
          if (fn) fn({ sender: wc }, qfState);
        }, 0);
      }
    },
    sendInputEvent(ev) { if (ev.type === 'keyDown') log.push(`input:${ev.keyCode}`); },
    insertCSS() { return Promise.resolve('k'); },
    removeInsertedCSS() { return Promise.resolve(); },
    setZoomFactor() {},
    setWindowOpenHandler() {},
    isDestroyed() { return false; },
    getURL() { return this._url; },
    getTitle() { return ''; },
    focus() {},
    reload() {},
    close() {},
  };
  return wc;
}

function loadTabs(log, { qfState = { open: true, anyDialog: true }, retryDelays = null } = {}) {
  const ipcMainStub = {
    _listeners: {},
    on(ch, fn) { this._listeners[ch] = fn; },
    removeListener(ch) { delete this._listeners[ch]; },
  };
  const electronStub = {
    WebContentsView: class {
      constructor() { this.webContents = makeWc(log, ipcMainStub, qfState); }
      setBackgroundColor() {}
      setVisible() {}
      setBounds() {}
    },
    shell: { openExternal() {} },
    ipcMain: ipcMainStub,
  };
  const orig = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === 'electron') return electronStub;
    if (id.endsWith('quick-find') && retryDelays) {
      const real = orig.call(this, id);
      return { ...real, QUICK_FIND_RETRY_DELAYS: retryDelays };
    }
    return orig.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve('../src/main/tabs')];
    return orig.call(module, '../src/main/tabs');
  } finally {
    Module.prototype.require = orig;
  }
}

function setup(log, opts) {
  const { createTabs } = loadTabs(log, opts);
  const { createTabManager } = require('../src/main/tab-manager');
  const win = {
    getContentBounds: () => ({ width: 1200, height: 800 }),
    contentView: {
      addChildView() { log.push('add'); },
      removeChildView() { log.push('remove'); },
    },
  };
  return createTabs({
    win,
    manager: createTabManager(),
    homeUrl: 'https://www.notion.so',
    partition: 'persist:test',
    preloadPath: 'preload.js',
    errorPagePath: 'error.html',
    getTitlebarHeight: () => 36,
    getCss: () => '',
    getZoom: () => 1,
    getTheme: () => 'dark',
    getSlashCommands: () => [],
    onChanged() {},
    onEmpty() {},
    onTopbarState() {},
    onUiFont() {},
    saveFile() {},
  });
}

test('原生接管：picked 不动视图，SPA 导航到达后才把可见视图改归新标签', async () => {
  const log = [];
  const tabs = setup(log);

  const sourceId = tabs.newTab('https://www.notion.so/Page1');
  const sourceView = tabs.activeView();
  const sourceWc = sourceView.webContents;
  log.length = 0;

  tabs.newTabInteractive();
  await tabs.quickFindPicked(sourceWc, '/Page-x');
  assert.deepEqual(log, [], 'picked 时不得 Escape、摘除视图或新建标签');
  assert.equal(tabs.payload().tabs.length, 1);

  sourceWc._navInPage({}, 'https://www.notion.so/Page-x', true);
  const state = tabs.payload().tabs;
  assert.equal(state.length, 2);
  assert.notEqual(state.find((t) => t.active).id, sourceId);
  assert.strictEqual(tabs.activeView(), sourceView, '接管的是同一个已可见视图');
  assert.equal(log.includes('input:Escape'), false);
  assert.equal(log.includes('remove'), false, '接管时原标签没有视图需要摘除/补建');

  log.length = 0;
  tabs.activateTab(sourceId);
  assert.notStrictEqual(tabs.activeView(), sourceView, '原标签实际激活时才懒建自己的视图');
  assert.deepEqual(log, ['remove', 'add'], '先摘除活动视图，再前台挂载原标签的新视图');
});

test('选中后待命解除：重试阶梯不再重开浮层', async () => {
  const log = [];
  // open:false 让每轮重试都尝试注入；缩短阶梯让测试毫秒级跑完
  const tabs = setup(log, { qfState: { open: false, anyDialog: false }, retryDelays: [0, 60, 120, 180] });

  tabs.newTab('https://www.notion.so/Page1');
  const sourceWc = tabs.activeView().webContents;
  log.length = 0;

  tabs.newTabInteractive();
  await new Promise((r) => setTimeout(r, 30)); // 第 0 轮已注入一次 Ctrl+K
  await tabs.quickFindPicked(sourceWc, '/Page-x');
  sourceWc._navInPage({}, 'https://www.notion.so/Page-x', true); // 原生导航到达才解除待命
  await new Promise((r) => setTimeout(r, 400)); // 越过整个缩短的重试阶梯

  const kCount = log.filter((x) => x === 'input:k').length;
  assert.equal(kCount, 1, `待命解除后重试轮次不应再注入 Ctrl+K，实际: ${log.join(',')}`);
});

