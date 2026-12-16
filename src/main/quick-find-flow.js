// “新建标签”原生接管：点 +/Ctrl+T 先在当前可见页唤起 Quick Find。
// 真实结果点击/Enter 由 Notion 原生 SPA 路由；导航到达后把该可见视图改归新标签。
// 原标签只保留 URL/标题，不在后台补视图，等实际激活时由 tabs 层前台懒恢复。
const { normalizePickedUrl, QUICK_FIND_RETRY_DELAYS, needsEscape } = require('./quick-find');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createQuickFindFlow({
  queryWc, newTab, adoptView, homeUrl, getHomeUrl, getActiveRec, findByWebContents,
  retryDelays = QUICK_FIND_RETRY_DELAYS,
  pollMs = 30, escapeMaxWaitMs = 400, fallbackWaitMs = 150,
  armTimeoutMs = 30000,
}) {
  let pendingSearch = null; // { rec, armedAt, timer }

  function sendEscape(wc) {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  }

  function sendCtrlK(wc) {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'k', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'k', modifiers: ['control'] });
  }

  // 轮询等浮层满足 pred；探针不通/超时退回固定节奏兜底。
  // 不变量：谓词未命中时返回前至少经过 fallbackWaitMs（Escape 被页面处理的
  // 最小时间），之后才允许摘除视图，否则按键被丢弃
  async function waitOverlay(wc, pred) {
    const t0 = Date.now();
    while (!wc.isDestroyed() && Date.now() - t0 < escapeMaxWaitMs) {
      const st = await queryWc(wc, 'quick-find-state-query', null, 'quick-find-state', 100);
      if (st && pred(st)) return;
      if (st === null) break; // 页面未就绪：退回旧固定等待
      await sleep(pollMs);
    }
    const elapsed = Date.now() - t0;
    if (elapsed < fallbackWaitMs) await sleep(fallbackWaitMs - elapsed);
  }

  function disarm() {
    if (!pendingSearch) return;
    clearTimeout(pendingSearch.timer);
    const view = pendingSearch.rec.view;
    if (view && !view.webContents.isDestroyed()) {
      view.webContents.send('quick-find-arm', false);
    }
    pendingSearch = null;
  }

  const stillArmed = (armedRec) => !!pendingSearch && pendingSearch.rec === armedRec;

  // 每轮先经 preload 查浮层状态（往返约 1ms），已开则自停止；无阻挡浮层时跳过
  // Escape 直接注入 Ctrl+K。Ctrl+K 是开关式的，必须先查再注入；合成 KeyboardEvent
  // 不可信（Notion 不响应），sendInputEvent 走真实输入管线（本路径验证无卡死）。
  // armedRec（待命流程）下，待命解除后必须停止后续轮次，否则把刚关掉的浮层重新打开
  function trigger(view, { dismissFirst = false, armedRec = null } = {}) {
    for (const d of retryDelays) {
      setTimeout(async () => {
        if (armedRec && !stillArmed(armedRec)) return;
        const wc = view.webContents;
        if (wc.isDestroyed()) return;
        wc.focus();
        const st = await queryWc(wc, 'quick-find-state-query', null, 'quick-find-state');
        if (armedRec && !stillArmed(armedRec)) return;
        if (st && st.open) {
          if (armedRec && pendingSearch) pendingSearch.overlaySeen = true; // 浮层确实开过，导航才算选中
          return;
        }
        if (needsEscape(st, dismissFirst)) {
          sendEscape(wc);
          await waitOverlay(wc, (s) => !s.anyDialog);
          if (wc.isDestroyed()) return;
          if (armedRec && !stillArmed(armedRec)) return; // 等待期间待命解除也要停轮
        }
        sendCtrlK(wc);
      }, d);
    }
  }

  function armSearch(rec) {
    disarm();
    // overlaySeen：浮层真的打开过才把后续导航当作用户选中。加载期重定向只记账，不接管。
    const timer = setTimeout(disarm, armTimeoutMs);
    // 纯守卫定时器不应阻止 Node 测试进程退出；Electron 主进程照常运行。
    if (timer && typeof timer.unref === 'function') timer.unref();
    pendingSearch = { rec, armedAt: Date.now(), overlaySeen: false, timer };
    rec.view.webContents.send('quick-find-arm', { native: true });
  }

  function newTabInteractive() {
    const rec = getActiveRec();
    const wc = rec && rec.view && rec.view.webContents;
    // 错误页没有 Notion 路由可接管：退回冷加载搜索标签，且不得认领已知会
    // 直接挂载空白的 hidden 预热视图。结果在该新标签内原生导航即可。
    if (!wc || wc.isDestroyed() || wc.getURL().startsWith('file://')) {
      const target = typeof getHomeUrl === 'function' ? getHomeUrl() : homeUrl;
      return newTab(target || homeUrl, { search: true, forceCold: true });
    }
    armSearch(rec);
    trigger(rec.view, { dismissFirst: true, armedRec: rec });
    return null;
  }

  async function picked(senderWc, href) {
    const rec = findByWebContents(senderWc);
    if (!pendingSearch || !rec || rec !== pendingSearch.rec) return;
    // 相对地址按来源页域名解析；非法 URL 仍由白名单丢弃，不解除待命。
    const url = normalizePickedUrl(href, senderWc.isDestroyed() ? undefined : senderWc.getURL());
    if (!url) return;
    pendingSearch.overlaySeen = true;
    // preload 已放行真实结果点击；保持待命到 did-navigate-in-page，再由 handleNav
    // 接管当前可见视图。提前 disarm 会把这次导航误记回来源标签。
  }

  function dismissed(senderWc) {
    if (!pendingSearch || findByWebContents(senderWc) !== pendingSearch.rec) return;
    disarm(); // 尚未创建新标签，取消只需解除待命
  }

  // 待命页完成原生 SPA 导航：把这个仍在可见状态、已有完整路由状态的视图
  // 直接改归新标签。接管失败（如达到标签上限）则回退到原页面。
  function handleNav(rec, url, wc) {
    if (!pendingSearch || pendingSearch.rec !== rec) return false;
    if (!pendingSearch.overlaySeen) return false;
    disarm();
    if (!adoptView(rec, url, wc) && wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    }
    return true;
  }

  return {
    trigger, newTabInteractive, picked, dismissed, handleNav,
    onActiveChanged: (activeRec) => {
      // 待命标签被切走/关掉时解除待命
      if (pendingSearch && (!activeRec || pendingSearch.rec !== activeRec)) disarm();
    },
    disarmIf: (rec) => { if (pendingSearch && pendingSearch.rec === rec) disarm(); },
    isArmedFor: (rec) => !!pendingSearch && pendingSearch.rec === rec,
  };
}

module.exports = { createQuickFindFlow };
