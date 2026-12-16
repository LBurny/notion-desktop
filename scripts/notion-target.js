// e2e/取证脚本共用的 Notion 应用页判定。
// 2026 起工作区逐步迁到 app.notion.com，脚本只认 www.notion.so 会在迁移账号上
// 找不到活动页（表现为假红/“找不到目标”）；应用内页面一律用这里判断。
const NOTION_APP_RE = /^https:\/\/((www\.)?notion\.so|app\.notion\.com)\//;

function isNotionAppUrl(url) {
  return typeof url === 'string' && NOTION_APP_RE.test(url);
}

module.exports = { NOTION_APP_RE, isNotionAppUrl };
