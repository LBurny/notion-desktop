// Quick Find 选中后浮层残留的端到端验证（只读断言 + DOM 点击，不注入按键）
// 流程：标题栏点 + → 当前页弹出 Quick Find → 点击第一个结果链接
// 断言：标题栏新增标签且落在选中页面（按可见视图的 location.pathname 校验，
//       不用「出现新 CDP 目标」——预热视图认领/重建也会产生新目标，会假绿）；
//       来源页的 [role="dialog"] 被关闭（修复前会一直残留）
const CDP_PORT = process.argv[2] || '9222';
const { execSync } = require('child_process');
const { isNotionAppUrl } = require('./notion-target');

function listTargets() {
  const out = execSync(`curl -s -m 8 http://127.0.0.1:${CDP_PORT}/json`).toString();
  return JSON.parse(out);
}

async function attach(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  return {
    send: (method, params = {}) => new Promise((res) => {
      const mid = ++id;
      pending.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params }));
    }),
    close: () => ws.close(),
  };
}

async function evalOn(client, expr) {
  const r = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result && r.result.result ? r.result.result.value : undefined;
}

// 读页面可见性：活动标签 innerWidth>0 + visible；预热视图是 0x0 + hidden
async function pageInfo(target) {
  try {
    const c = await attach(target.webSocketDebuggerUrl);
    try {
      return await evalOn(c, `({ w: innerWidth, vis: document.visibilityState, focus: document.hasFocus(), href: location.href, contentLen: (document.querySelector('.notion-page-content') || { textContent: '' }).textContent.length, blocks: document.querySelectorAll('.notion-page-content [data-block-id]').length })`);
    } finally { c.close(); }
  } catch {
    return null; // 目标已销毁/连接失败
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

async function main() {
  const before = listTargets();
  const titlebar = before.find((t) => t.url.endsWith('/titlebar/index.html'));
  const contents = before.filter((t) => t.type === 'page' && isNotionAppUrl(t.url)
    && !t.url.endsWith('sw.js'));
  if (!titlebar || !contents.length) { console.log('FAIL 找不到标题栏或内容目标'); process.exit(1); }

  // 活动标签按可见性选：/json 顺序可能先给出预热视图（0x0 + hidden）
  let active = null;
  let activeInfo = null;
  let activeRank = 0;
  for (const t of contents) {
    const info = await pageInfo(t);
    if (!info || info.w <= 0) continue;
    // 多个已加载标签都可能 visible；真实输入聚焦 > visible > 仅有尺寸。
    const rank = info.focus ? 3 : info.vis === 'visible' ? 2 : 1;
    if (rank > activeRank) { active = t; activeInfo = info; activeRank = rank; }
  }
  if (!active) { console.log('FAIL 找不到活动内容页'); process.exit(1); }

  const tb = await attach(titlebar.webSocketDebuggerUrl);
  const page1 = await attach(active.webSocketDebuggerUrl);
  const tabsBefore = await evalOn(tb, `document.querySelectorAll('#tabs .tab').length`);

  // 1. 点标题栏 + → 唤起当前页 Quick Find
  await evalOn(tb, `document.getElementById('new-tab').click()`);
  let qfOpen = false;
  for (let i = 0; i < 30; i++) {
    qfOpen = await evalOn(page1, `!!document.querySelector('[role="dialog"] input')`);
    if (qfOpen) break;
    await sleep(500);
  }
  check('页面1 弹出 Quick Find 搜索浮层', qfOpen === true);
  if (!qfOpen) { process.exit(1); }

  // 2. 用 CDP 真实鼠标输入点击第一个结果链接（preload 捕获监听会上报 picked）。
  // 不能用 JS a.click()：Notion 会取消合成点击的默认行为且不执行原生路由。
  const pickedTarget = await evalOn(page1, `(() => {
    const a = document.querySelector('[role="dialog"] a[href]');
    if (!a) return null;
    const r = a.getBoundingClientRect();
    return { href: a.getAttribute('href'), x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  const picked = pickedTarget && pickedTarget.href;
  const pickedAt = Date.now();
  if (pickedTarget) {
    await page1.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pickedTarget.x, y: pickedTarget.y, button: 'left', clickCount: 1 });
    await page1.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pickedTarget.x, y: pickedTarget.y, button: 'left', clickCount: 1 });
  }
  check('点击搜索结果', typeof picked === 'string', String(picked).slice(0, 60));
  if (typeof picked !== 'string') { process.exit(1); }
  let pickedPath = null;
  try { pickedPath = new URL(picked, activeInfo.href).pathname; } catch { /* 非法 href 走失败分支 */ }

  // 3. 标题栏必须新增一个标签
  let tabCount = tabsBefore;
  for (let i = 0; i < 40; i++) {
    tabCount = await evalOn(tb, `document.querySelectorAll('#tabs .tab').length`);
    if (tabCount >= tabsBefore + 1) break;
    await sleep(250);
  }
  check('标题栏新增一个标签', tabCount === tabsBefore + 1, `${tabsBefore} -> ${tabCount}`);

  // 4. 原生接管会复用当前可见视图，因此目标 id 可以不变；原标签保持 view:null，
  // 以后真实激活时才前台冷建。落地必须同时看到目标 path 和真实正文，不能只查 URL。
  let landed = null;
  let landedMs = null;
  for (let i = 0; i < 30 && pickedPath; i++) {
    const pages = listTargets().filter((t) => t.type === 'page' && isNotionAppUrl(t.url)
      && !t.url.endsWith('sw.js'));
    for (const t of pages) {
      const info = await pageInfo(t);
      if (!info || info.w <= 0 || info.vis !== 'visible') continue;
      let path = null;
      try { path = new URL(info.href).pathname; } catch { /* ignore */ }
      if (path === pickedPath && info.contentLen > 0) { landed = info; landedMs = Date.now() - pickedAt; break; }
    }
    if (landed) break;
    await sleep(100);
  }
  check('新标签落在选中页面且正文已渲染', !!landed,
    landed ? `${landed.href.slice(0, 70)} (${landedMs}ms, ${landed.blocks} blocks)` : `picked path ${pickedPath}`);
  check('原生 SPA 新标签内容在 800ms 内显示', !!landed && landedMs <= 800, `${landedMs}ms`);

  // 5. 关键断言：来源页的搜索浮层已关闭（修复前会残留/被重试阶梯重开）。
  // 必须查带 input 的浮层——裸 [role="dialog"] 会误中推广条等其它浮层
  await sleep(1500); // 留够 Escape 处理时间
  const stillOpen = await evalOn(page1, `!!document.querySelector('[role="dialog"] input')`);
  check('页面1 的搜索浮层已关闭', stillOpen === false);

  // 6. 关闭本次测试新建的标签：原标签应通过 forceCold 前台懒恢复。
  // 关闭后不仅 URL 要回来，还必须有正文；真实上屏仍由人工/CUA 截图复核。
  const originalPath = new URL(activeInfo.href).pathname;
  const closeAt = Date.now();
  await evalOn(tb, `(document.querySelector('#tabs .tab.active .tab-close') || { click() {} }).click()`);
  let restored = null;
  for (let i = 0; i < 80; i++) { // 原标签是前台整页加载，给足网络与渲染时间
    const pages = listTargets().filter((t) => t.type === 'page' && isNotionAppUrl(t.url) && !t.url.endsWith('sw.js'));
    for (const t of pages) {
      const state = await pageInfo(t);
      if (!state || state.w <= 0) continue; // 0x0 是后台预热视图
      try {
        if (new URL(state.href).pathname === originalPath && state.contentLen > 0) { restored = state; break; }
      } catch { /* ignore */ }
    }
    if (restored) break;
    await sleep(300);
  }
  const restoreMs = restored ? Date.now() - closeAt : null;
  check('关闭测试标签后原标签恢复原页面', !!restored,
    restored ? `${restored.href.slice(0, 70)} (${restoreMs}ms, ${restored.blocks} blocks)` : `original path ${originalPath}`);

  tb.close(); page1.close();
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
