// Quick Find 选中结果的 URL 归一化：只放行 Notion 应用页 https 地址
// app.notion.com 必收：2026 起工作区逐步迁到新域，Quick Find 结果直接产出
// https://app.notion.com/p/... 绝对地址；只放行 notion.so 时 preload 已
// preventDefault、主进程却按非法 URL 丢弃 → 点击被静默吞掉、浮层残留。
const { isNotionAppHost, notionOriginOf } = require('./notion-hosts');

const BASE = 'https://www.notion.so';

// base 用于解析相对地址：调用方传来源页 URL，避免 app.notion.com 页面上的
// 相对链接被错误解析到 www.notion.so（那边可能落到登录页）
function normalizePickedUrl(href, base = BASE) {
  if (typeof href !== 'string' || href.length === 0) return null;
  const origin = notionOriginOf(base) || BASE;
  let url;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (!isNotionAppHost(url.hostname)) return null;
  return url.toString();
}

// 唤起 Quick Find 的重试阶梯：首轮 0ms——热页（已完成加载）立即响应；
// 后续递远轮次只为冷启动首载兜底（注入早于 Notion JS 就绪会被丢弃）。
// 每轮先查浮层状态，已开则自停止，多余轮次零成本。
const QUICK_FIND_RETRY_DELAYS = [0, 600, 1500, 3000, 5000, 8000];

// 是否需要在注入 Ctrl+K 前先送 Escape 关阻挡浮层（如"在桌面应用打开？"推广条）。
// state = { open, anyDialog }（preload 探测），null = 查询失败（页面加载中）。
// 无浮层时跳过 Escape：省掉 150ms 等待与一次无谓的按键注入
function needsEscape(state, dismissFirst) {
  if (!dismissFirst) return false;
  if (state === null) return true; // 状态未知：保守维持旧行为
  if (state.open) return false;    // Quick Find 已开，本轮不再注入，也无需 Escape
  return state.anyDialog;
}

module.exports = { normalizePickedUrl, QUICK_FIND_RETRY_DELAYS, needsEscape };
