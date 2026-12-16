// Quick Find 选中结果必须由 preload 统一取消默认导航：主进程会先关浮层再开新标签，
// 若放行默认行为，页面自己也会跳转一次（等于一次点击开两个标签/把来源页带走）。
// 站外 URL 同理需要拦截，交主进程白名单判定，不能让页面直接跳出去。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup(href = '/p/Note-abc', native = false) {
  const listeners = {};
  const sent = [];
  const ipcRenderer = {
    on(channel, fn) { listeners[channel] = fn; },
    send(...args) { sent.push(args); },
    sendSync() { return 'dark'; },
  };
  const input = { focus() {} };
  const anchor = { getAttribute: () => href };
  const dialog = {
    querySelector(sel) {
      if (sel === 'input') return input;
      if (sel.includes('a[href]')) return anchor;
      return null;
    },
  };
  const document = {
    documentElement: { classList: { contains: () => true } },
    body: { classList: { contains: () => true } },
    head: { appendChild() {} },
    getElementById() { return null; },
    createElement() { return { style: {}, remove() {} }; },
    querySelector(sel) {
      if (sel === '[role="dialog"]') return dialog;
      if (sel === '[role="dialog"] input') return input;
      return null;
    },
  };
  const window = {
    addEventListener(type, fn) { listeners[type] = fn; },
    getComputedStyle() { return { fontFamily: '' }; },
  };
  const context = {
    require(id) {
      if (id === 'electron') return { ipcRenderer, contextBridge: { exposeInMainWorld() {} } };
      throw new Error(`unexpected require: ${id}`);
    },
    window, document, location: { href: 'https://app.notion.com/p/Home' },
    URL, MutationObserver: class { observe() {} disconnect() {} },
    setInterval, clearInterval, setTimeout, clearTimeout,
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload', 'content.js'), 'utf8');
  vm.runInNewContext(source, context);
  listeners['quick-find-arm']({}, native ? { native: true } : true);
  return { listeners, sent, dialog, anchor };
}

function fire(overrides = {}, href = '/p/Note-abc', native = false) {
  const { listeners, sent, dialog, anchor } = setup(href, native);
  const state = { prevented: false, stopped: false };
  const event = {
    button: 0,
    preventDefault() { state.prevented = true; },
    stopPropagation() { state.stopped = true; },
    ...overrides,
    target: { closest: (sel) => (sel === '[role="dialog"]' ? dialog : sel === 'a[href]' ? anchor : null) },
  };
  listeners.click(event);
  return { state, sent };
}

test('普通左键：取消默认导航并上报结果 URL（由主进程统一开标签）', () => {
  const { state, sent } = fire();
  assert.equal(state.prevented, true);
  assert.equal(state.stopped, true);
  const picked = sent.filter((m) => m[0] === 'quick-find-picked');
  assert.equal(picked.length, 1);
  assert.equal(picked[0][1], '/p/Note-abc');
});

test('Ctrl+点击：同样取消默认导航，避免 window.open 再开一个标签', () => {
  const { state, sent } = fire({ ctrlKey: true });
  assert.equal(state.prevented, true);
  assert.equal(state.stopped, true);
  assert.equal(sent.filter((m) => m[0] === 'quick-find-picked').length, 1);
});

test('站外结果：同样拦截，交主进程白名单判定', () => {
  const { state, sent } = fire({}, 'https://evil.com/x');
  assert.equal(state.prevented, true);
  assert.equal(state.stopped, false || true); // stopPropagation 也执行
  const picked = sent.filter((m) => m[0] === 'quick-find-picked');
  assert.equal(picked[0][1], 'https://evil.com/x');
});

test('原生接管模式：站内结果放行 Notion 原生 SPA，仅上报选中', () => {
  const { state, sent } = fire({}, '/p/Note-abc', true);
  assert.equal(state.prevented, false);
  assert.equal(state.stopped, false);
  const picked = sent.filter((m) => m[0] === 'quick-find-picked');
  assert.equal(picked.length, 1);
  assert.equal(picked[0][1], '/p/Note-abc');
});

test('原生接管模式：Enter 同样放行，让当前新标签原生导航', () => {
  const { listeners, sent } = setup('/p/Note-abc', true);
  const state = { prevented: false, stopped: false };
  listeners.keydown({
    key: 'Enter', keyCode: 13, isComposing: false,
    preventDefault() { state.prevented = true; },
    stopPropagation() { state.stopped = true; },
  });
  assert.equal(state.prevented, false);
  assert.equal(state.stopped, false);
  assert.equal(sent.filter((m) => m[0] === 'quick-find-picked').length, 1);
});

test('原生接管模式：站外 URL 仍拦截，不交页面直接跳出', () => {
  const { state, sent } = fire({}, 'https://evil.com/x', true);
  assert.equal(state.prevented, true);
  assert.equal(state.stopped, true);
  assert.equal(sent.filter((m) => m[0] === 'quick-find-picked')[0][1], 'https://evil.com/x');
});

test('回车选中：旧模式取消默认；输入法组合中的 Enter 不处理', () => {
  for (const [overrides, expected] of [
    [{ key: 'Enter', keyCode: 13, isComposing: false }, true],
    [{ key: 'Enter', keyCode: 229, isComposing: true }, false],
  ]) {
    const { listeners, sent } = setup();
    const state = { prevented: false, stopped: false };
    listeners.keydown({
      ...overrides,
      preventDefault() { state.prevented = true; },
      stopPropagation() { state.stopped = true; },
    });
    assert.equal(state.prevented, expected);
    assert.equal(sent.filter((m) => m[0] === 'quick-find-picked').length, expected ? 1 : 0);
  }
});
