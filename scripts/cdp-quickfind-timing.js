// Quick Find 选中结果的分阶段计时（一次性诊断，不注入按键）。
// 在来源页/预热页/标题栏记录 DOM 状态变化，时间戳均为本机 Date.now()，可直接对齐。
const CDP_PORT = process.argv[2] || '9222';
const WANT = process.argv[3] || 'Note';
const { execSync } = require('child_process');
const { isNotionAppUrl } = require('./notion-target');

function listTargets() {
  return JSON.parse(execSync(`curl -s -m 8 http://127.0.0.1:${CDP_PORT}/json`).toString());
}

async function attach(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method) for (const fn of listeners.get(msg.method) || []) fn(msg.params);
  };
  return {
    send: (method, params = {}) => new Promise((res) => {
      const mid = ++id;
      pending.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params }));
    }),
    on: (method, fn) => {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    close: () => ws.close(),
  };
}

async function evalOn(client, expression) {
  const r = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result && r.result.result ? r.result.result.value : undefined;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function info(client) {
  return evalOn(client, `({
    href: location.href,
    title: document.title,
    vis: document.visibilityState,
    focus: document.hasFocus(),
    w: innerWidth,
    h: innerHeight,
    contentLen: (document.querySelector('.notion-page-content') || { textContent: '' }).textContent.length,
    blocks: document.querySelectorAll('.notion-page-content [data-block-id]').length,
  })`);
}

async function startNotionTrace(client) {
  await evalOn(client, `(() => {
    clearInterval(window.__ndTraceTimer);
    window.__ndTrace = [];
    let last = '';
    const sample = () => {
      const content = document.querySelector('.notion-page-content');
      const s = {
        t: Date.now(), href: location.href, title: document.title,
        vis: document.visibilityState, w: innerWidth, h: innerHeight,
        qf: !!document.querySelector('[role="dialog"] input'),
        contentLen: content ? content.textContent.length : -1,
        blocks: document.querySelectorAll('.notion-page-content [data-block-id]').length,
      };
      const key = JSON.stringify([s.href, s.title, s.vis, s.w, s.h, s.qf, s.contentLen, s.blocks]);
      if (key !== last) { last = key; window.__ndTrace.push(s); }
    };
    window.__ndTraceTimer = setInterval(sample, 5);
    sample();
    return true;
  })()`);
}

async function startTitlebarTrace(client) {
  await evalOn(client, `(() => {
    clearInterval(window.__ndTraceTimer);
    window.__ndTrace = [];
    let last = '';
    const sample = () => {
      const tabs = [...document.querySelectorAll('#tabs .tab')];
      const s = {
        t: Date.now(), count: tabs.length,
        active: (tabs.find((t) => t.classList.contains('active')) || {}).textContent || '',
        titles: tabs.map((t) => t.textContent),
      };
      const key = JSON.stringify([s.count, s.active, s.titles]);
      if (key !== last) { last = key; window.__ndTrace.push(s); }
    };
    window.__ndTraceTimer = setInterval(sample, 5);
    sample();
    return true;
  })()`);
}

function printTrace(name, trace, t0) {
  console.log(`\n${name}:`);
  for (const s of trace || []) {
    const dt = s.t - t0;
    if (dt < -100 || dt > 8000) continue;
    if (s.event) { console.log(`${String(dt).padStart(5)}ms ${s.event}`); continue; }
    if ('count' in s) {
      console.log(`${String(dt).padStart(5)}ms tabs=${s.count} active=${JSON.stringify(s.active)} titles=${JSON.stringify(s.titles)}`);
    } else {
      let path = s.href;
      try { path = new URL(s.href).pathname; } catch {}
      console.log(`${String(dt).padStart(5)}ms vis=${s.vis}/${s.w}x${s.h} qf=${s.qf} title=${JSON.stringify(s.title)} path=${path} content=${s.contentLen} blocks=${s.blocks}`);
    }
  }
}

async function main() {
  const targets = listTargets();
  const titlebarTarget = targets.find((t) => t.url.endsWith('/titlebar/index.html'));
  const notionTargets = targets.filter((t) => t.type === 'page' && isNotionAppUrl(t.url) && !t.url.endsWith('sw.js'));
  if (!titlebarTarget || notionTargets.length < 2) throw new Error('需要活动 Notion 页和已就绪的预热页');
  const titlebar = await attach(titlebarTarget.webSocketDebuggerUrl);
  const clients = new Map();
  let source = null;
  let sourceInfo = null;
  let standby = null;
  let sourceRank = 0;
  for (const t of notionTargets) {
    const c = await attach(t.webSocketDebuggerUrl);
    clients.set(t.id, c);
    const s = await info(c);
    // 已加载的后台标签同样可能 visible + 非零 bounds；真实输入聚焦才是最强信号。
    const rank = s.w <= 0 ? 0 : s.focus ? 3 : s.vis === 'visible' ? 2 : 1;
    if (rank > sourceRank) { source = c; sourceInfo = s; sourceRank = rank; }
    if (s.w === 0) standby = c;
  }
  if (!source || !standby) throw new Error('未找到来源页或预热页');
  let standbyInfo = null;
  for (let i = 0; i < 300; i++) {
    standbyInfo = await info(standby);
    if (standbyInfo.title && standbyInfo.title !== 'Notion') break;
    await sleep(50);
  }
  if (!standbyInfo.title || standbyInfo.title === 'Notion') throw new Error('预热页尚未就绪');
  console.log('source:', sourceInfo.href);
  console.log('standby:', standbyInfo);

  const navEvents = [];
  for (const [name, client] of [['source', source], ['standby', standby]]) {
    await client.send('Page.enable');
    await client.send('Network.enable');
    for (const method of ['Page.frameRequestedNavigation', 'Page.frameStartedNavigating', 'Page.frameNavigated', 'Page.navigatedWithinDocument']) {
      client.on(method, (p) => navEvents.push({ t: Date.now(), name, method, p }));
    }
    client.on('Network.requestWillBeSent', (p) => {
      if (p.type === 'Document') navEvents.push({ t: Date.now(), name, method: 'Network.document', p: { url: p.request.url, redirect: !!p.redirectResponse } });
    });
  }

  await startNotionTrace(source);
  await startNotionTrace(standby);
  await startTitlebarTrace(titlebar);
  await evalOn(titlebar, `document.getElementById('new-tab').click()`);
  let opened = false;
  for (let i = 0; i < 200; i++) {
    opened = await evalOn(source, `!!document.querySelector('[role="dialog"] input')`);
    if (opened) break;
    await sleep(25);
  }
  if (!opened) throw new Error('Quick Find 未打开');

  const results = await evalOn(source, `[...document.querySelectorAll('[role="dialog"] a[href]')].map((a) => ({
    href: a.getAttribute('href'), text: a.innerText.trim(),
  }))`);
  console.log('results:', JSON.stringify(results));
  const picked = results.find((r) => r.text.split('\n')[0].trim() === WANT)
    || results.find((r) => r.text.includes(WANT)) || results[0];
  if (!picked) throw new Error('Quick Find 没有可点击结果');
  let pickedPath = null;
  try { pickedPath = new URL(picked.href, sourceInfo.href).pathname; } catch {}
  console.log('picked:', JSON.stringify(picked));

  await evalOn(source, `window.__ndTrace = []`);
  await evalOn(standby, `window.__ndTrace = []`);
  await evalOn(titlebar, `window.__ndTrace = []`);
  const pickedTarget = await evalOn(source, `(() => {
    const links = [...document.querySelectorAll('[role="dialog"] a[href]')];
    const a = links.find((a) => a.getAttribute('href') === ${JSON.stringify(picked.href)});
    if (!a) return null;
    const r = a.getBoundingClientRect();
    const t = Date.now();
    window.__ndTrace.push({ event: 'picked', t });
    return { t, x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!pickedTarget) throw new Error('选中项已消失');
  const pickedEvent = pickedTarget.t;
  await source.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pickedTarget.x, y: pickedTarget.y, button: 'left', clickCount: 1 });
  await source.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pickedTarget.x, y: pickedTarget.y, button: 'left', clickCount: 1 });

  let landed = false;
  let landedMs = null;
  const nodeTrace = [];
  let lastNodeState = '';
  for (let i = 0; i < 400; i++) {
    const s = await info(source);
    nodeTrace.push({ t: Date.now(), ...s });
    let path = null;
    try { path = new URL(s.href).pathname; } catch {}
    const nodeState = JSON.stringify([s.href, s.title, s.vis, s.w, s.h]);
    if (nodeState !== lastNodeState) {
      lastNodeState = nodeState;
      console.log(`POLL ${String(Date.now() - pickedEvent).padStart(5)}ms vis=${s.vis}/${s.w}x${s.h} title=${JSON.stringify(s.title)} path=${path}`);
    }
    if (s.w > 0 && path === pickedPath && s.title && s.title !== 'Notion' && s.contentLen > 0) {
      landed = true;
      landedMs = Date.now() - pickedEvent;
      break;
    }
    await sleep(20);
  }
  console.log('\n导航事件:');
  for (const e of navEvents) {
    console.log(`${String(e.t - pickedEvent).padStart(5)}ms ${e.name} ${e.method} ${JSON.stringify(e.p).slice(0, 400)}`);
  }
  if (landed) await sleep(500); // 继续采样正文，避免只看到标题就绪就误判页面已完整渲染
  const traces = {
    source: await evalOn(source, `(clearInterval(window.__ndTraceTimer), window.__ndTrace)`),
    standby: await evalOn(standby, `(clearInterval(window.__ndTraceTimer), window.__ndTrace)`),
    titlebar: await evalOn(titlebar, `(clearInterval(window.__ndTraceTimer), window.__ndTrace)`),
  };
  printTrace('目标页（原可见视图，原生 SPA 接管）', traces.source, pickedEvent);
  printTrace('未认领的预热页（应保持不动）', traces.standby, pickedEvent);
  printTrace('标题栏', traces.titlebar, pickedEvent);
  const isPickedPath = (url) => { try { return new URL(url).pathname === pickedPath; } catch { return false; } };
  const nativeSpa = navEvents.some((e) => e.name === 'source' && e.method === 'Page.navigatedWithinDocument'
    && e.p.navigationType === 'historyApi' && isPickedPath(e.p.url));
  const fullDocument = navEvents.some((e) => e.name === 'source' && e.method === 'Network.document' && isPickedPath(e.p.url));
  console.log(`\nlanded=${landed}; landedMs=${landedMs}ms; nativeSpa=${nativeSpa}; fullDocument=${fullDocument}; total=${Date.now() - pickedEvent}ms`);

  await evalOn(titlebar, `(document.querySelector('#tabs .tab.active .tab-close') || { click() {} }).click()`);
  titlebar.close();
  for (const c of clients.values()) c.close();
  process.exit(landed && nativeSpa && !fullDocument ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
