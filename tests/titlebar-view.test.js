// 标题栏视图必须禁用后台节流（v0.2.21 实测「标题栏变白条」根因）。
// 标题栏 WebContentsView 永远拿不到焦点：窗口失焦或启动时窗口还没可见，
// Chromium 会把它的页面判为 hidden 并不再合成——屏幕上是视图背景色（深色主题下白条），
// 标签栏/Share/窗口按钮全部消失，但用 CDP 截该页面却完全正常（渲染器没坏，只是不上屏）。
// 标签视图早已设 backgroundThrottling:false，标题栏同理。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.js'), 'utf8');

function titlebarOptions() {
  const m = src.match(/titlebarView = new WebContentsView\(\{([\s\S]*?)\n {2}\}\);/);
  assert.ok(m, '找不到标题栏 WebContentsView 的创建处');
  return m[1];
}

test('标题栏 WebContentsView 关闭后台节流（否则失焦/启动时只画白条）', () => {
  assert.match(titlebarOptions(), /backgroundThrottling:\s*false/,
    'backgroundThrottling 缺失会让标题栏页被判 hidden，标题栏区域只剩背景色');
});

test('标题栏视图先定尺寸再挂载（不以 0×0 加入窗口）', () => {
  const createAt = src.indexOf('titlebarView = new WebContentsView(');
  const addAt = src.indexOf('win.contentView.addChildView(titlebarView)');
  const setBoundsAt = src.indexOf('titlebarView.setBounds(', createAt);
  assert.ok(createAt > -1 && addAt > createAt && setBoundsAt > -1, '标题栏创建/设尺寸/挂载顺序异常');
  assert.ok(setBoundsAt < addAt, 'setBounds 必须在 addChildView 之前');
});
