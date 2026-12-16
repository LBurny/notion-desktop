// Quick Find 原生导航接管：真实点击先让可见来源页 SPA 跳转，再把该视图改归新标签。
// 原标签不在后台补视图；由 tabs 层在实际激活时懒恢复。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createQuickFindFlow } = require('../src/main/quick-find-flow');

function makeWc({ states = [{ open: true, anyDialog: true }], probeNull = false,
  url = 'https://app.notion.com/p/Source' } = {}) {
  const log = [];
  let i = 0;
  return {
    log,
    navigationHistory: {
      canGoBack: () => true,
      goBack() { log.push('goBack'); },
    },
    _destroyed: false,
    isDestroyed() { return this._destroyed; },
    getURL() { return url; },
    focus() {},
    send(ch, payload) {
      if (ch === 'quick-find-arm') log.push({ arm: !!payload, native: !!(payload && payload.native) });
    },
    sendInputEvent(ev) { if (ev.type === 'keyDown') log.push(`input:${ev.keyCode}`); },
    nextState() {
      if (probeNull) return null;
      const st = states[Math.min(i, states.length - 1)];
      i++;
      return st;
    },
  };
}

const FAST = { pollMs: 5, escapeMaxWaitMs: 120, fallbackWaitMs: 40, armTimeoutMs: 10000 };

function setup(wc = makeWc(), { adoptOk = true, getHomeUrl, ...opts } = {}) {
  const rec = { id: 'source', view: { webContents: wc } };
  const newTabCalls = [];
  const adopted = [];
  const flow = createQuickFindFlow({
    queryWc: async (wcArg) => wcArg.nextState(),
    newTab: (url, o) => { newTabCalls.push({ url, o }); return 'new-id'; },
    adoptView: (recArg, url, wcArg) => {
      adopted.push({ rec: recArg, url, wc: wcArg });
      return adoptOk;
    },
    homeUrl: 'https://app.notion.com/',
    getHomeUrl,
    getActiveRec: () => rec,
    findByWebContents: (w) => w === wc ? rec : null,
    retryDelays: [],
    ...FAST,
    ...opts,
  });
  return { flow, rec, wc, newTabCalls, adopted };
}

test('newTabInteractive：正常页面在原页原生待命，不提前创建标签', () => {
  const { flow, rec, wc, newTabCalls } = setup();
  assert.equal(flow.newTabInteractive(), null);
  assert.equal(flow.isArmedFor(rec), true);
  assert.deepEqual(wc.log, [{ arm: true, native: true }]);
  assert.deepEqual(newTabCalls, []);
});

test('newTabInteractive：错误页回退到可见冷加载搜索标签，不认领 hidden 预热页', () => {
  const wc = makeWc({ url: 'file:///error.html' });
  const { flow, newTabCalls } = setup(wc, { getHomeUrl: () => 'https://app.notion.com/' });
  assert.equal(flow.newTabInteractive(), 'new-id');
  assert.deepEqual(newTabCalls, [{ url: 'https://app.notion.com/', o: { search: true, forceCold: true } }]);
  assert.deepEqual(wc.log, []);
});

test('picked：只记录原生选中并等待导航，不 Escape/goBack/新建标签', async () => {
  const { flow, rec, wc, newTabCalls } = setup();
  flow.newTabInteractive();
  wc.log.length = 0;
  await flow.picked(wc, '/p/Note-abc');
  assert.equal(flow.isArmedFor(rec), true, '必须等 handleNav 接管这次原生导航');
  assert.deepEqual(wc.log, []);
  assert.deepEqual(newTabCalls, []);
});

test('picked：非待命/非法 href 直接忽略', async () => {
  const wc = makeWc();
  const { flow, rec } = setup(wc);
  await flow.picked(wc, '/p/Before-arm');
  flow.newTabInteractive();
  await flow.picked(wc, 'https://evil.com/x');
  assert.equal(flow.isArmedFor(rec), true, '非法 URL 不应触发接管或解除待命');
});

test('handleNav：原生 SPA 到达后接管可见视图，不回退、不消费成常规导航', async () => {
  const { flow, rec, wc, adopted } = setup();
  flow.newTabInteractive();
  await flow.picked(wc, '/p/Note-abc');
  const url = 'https://app.notion.com/p/Note-abc?pvs=26&qid=1';
  assert.equal(flow.handleNav(rec, url, wc), true);
  assert.equal(adopted.length, 1);
  assert.strictEqual(adopted[0].rec, rec);
  assert.equal(adopted[0].url, url);
  assert.strictEqual(adopted[0].wc, wc);
  assert.equal(flow.isArmedFor(rec), false);
  assert.equal(wc.log.includes('goBack'), false);
});

test('handleNav：标签已满无法接管时回退来源页，不丢原页面', async () => {
  const { flow, rec, wc, adopted } = setup(makeWc(), { adoptOk: false });
  flow.newTabInteractive();
  await flow.picked(wc, '/p/Note-abc');
  assert.equal(flow.handleNav(rec, 'https://app.notion.com/p/Note-abc', wc), true);
  assert.equal(adopted.length, 1);
  assert.deepEqual(wc.log.filter((x) => x === 'goBack'), ['goBack']);
  assert.equal(flow.isArmedFor(rec), false);
});

test('handleNav：非链接结果的 Enter 导航也接管当前可见视图', async () => {
  const wc = makeWc({ states: [{ open: true, anyDialog: true }] });
  const { flow, rec, adopted } = setup(wc, { retryDelays: [0] });
  flow.newTabInteractive();
  await new Promise((r) => setTimeout(r, 20)); // 探针确认浮层已开
  assert.equal(flow.handleNav(rec, 'https://app.notion.com/p/Note-abc', wc), true);
  assert.equal(adopted.length, 1);
  assert.equal(flow.isArmedFor(rec), false);
});

test('handleNav：Quick Find 从未打开时的加载期重定向不接管', () => {
  const wc = makeWc({ states: [{ open: false, anyDialog: false }] });
  const { flow, rec, adopted } = setup(wc);
  flow.newTabInteractive();
  assert.equal(flow.handleNav(rec, 'https://app.notion.com/p/Recent', wc), false);
  assert.equal(adopted.length, 0);
  assert.equal(flow.isArmedFor(rec), true);
});

test('dismissed/onActiveChanged：取消或切走只解除待命，没有新标签需要关闭', () => {
  const { flow, rec, wc, newTabCalls } = setup();
  flow.newTabInteractive();
  flow.dismissed(wc);
  assert.equal(flow.isArmedFor(rec), false);
  flow.newTabInteractive();
  flow.onActiveChanged({ id: 'other' });
  assert.equal(flow.isArmedFor(rec), false);
  assert.deepEqual(newTabCalls, []);
});

test('trigger：dismissFirst 且有阻挡浮层 → Escape 后等浮层消失再注入 Ctrl+K', async () => {
  const wc = makeWc({ states: [
    { open: false, anyDialog: true },
    { open: false, anyDialog: false },
  ] });
  const { flow, rec } = setup(wc, { retryDelays: [0] });
  flow.trigger(rec.view, { dismissFirst: true });
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(wc.log, ['input:Escape', 'input:k']);
});

test('trigger：无浮层时跳过 Escape 直接注入 Ctrl+K', async () => {
  const wc = makeWc({ states: [{ open: false, anyDialog: false }] });
  const { flow, rec } = setup(wc, { retryDelays: [0] });
  flow.trigger(rec.view, { dismissFirst: true });
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(wc.log, ['input:k']);
});

test('待命闸口：原生导航接管后，等待中的重试轮次不再注入 Ctrl+K', async () => {
  const wc = makeWc({ states: [{ open: false, anyDialog: false }] });
  const { flow, rec } = setup(wc, { retryDelays: [0, 40, 80] });
  flow.newTabInteractive();
  await new Promise((r) => setTimeout(r, 20));
  await flow.picked(wc, '/p/Note-abc');
  flow.handleNav(rec, 'https://app.notion.com/p/Note-abc', wc);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(wc.log.filter((x) => x === 'input:k').length, 1);
});
