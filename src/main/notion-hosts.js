// Notion 应用页主机白名单（单一事实源）。
// www.notion.so / notion.so 是旧域；app.notion.com 是工作区迁移后的新域。
// 任何「是不是 Notion 页面」的判断都走这里，避免各模块各写一份白名单后漏域
// （Quick Find 点击被吞、window.open 被甩给系统浏览器、预热视图落到登录页）。
const NOTION_APP_HOSTS = ['www.notion.so', 'notion.so', 'app.notion.com'];

function isNotionAppHost(hostname) {
  return typeof hostname === 'string' && NOTION_APP_HOSTS.includes(hostname.toLowerCase());
}

// 返回 https 应用页的 origin（如 https://app.notion.com），非应用页/null 返回 null
function notionOriginOf(url) {
  if (typeof url !== 'string') return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  return isNotionAppHost(u.hostname) ? u.origin : null;
}

module.exports = { NOTION_APP_HOSTS, isNotionAppHost, notionOriginOf };
