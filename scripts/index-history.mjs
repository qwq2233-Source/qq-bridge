#!/usr/bin/env node
// C1 群聊检索：手动把白名单群最近 N 天消息索引到本地 SQLite（自动索引由桥接每 6 小时跑一次）。
// 用法：node scripts/index-history.mjs [--days 30] [--group 123,456] [--db history-index.db] [--search 关键词] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openHistoryDb, indexHistory, searchHistory, historyStats, HISTORY_DEFAULTS } from '../src/history-index.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(name);
function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
const cfg = readConfig();
const stateDir = (() => {
  const raw = cfg?.paths?.stateDir;
  if (typeof raw === 'string' && raw.trim()) return path.resolve(ROOT, raw.trim());
  return path.join(ROOT, 'state');
})();
const hc = { ...HISTORY_DEFAULTS, ...(cfg.historyIndex ?? {}) };
const dbPath = path.resolve(argOf('--db', path.join(stateDir, hc.dbFile)));
const days = Math.max(1, Number(argOf('--days', hc.days)) || hc.days);
const groups = String(argOf('--group', (cfg.allow?.groups ?? []).join(',')))
  .split(',').map((s) => s.trim()).filter(Boolean);
const gateway = { httpUrl: cfg?.snowluma?.httpUrl, accessToken: cfg?.snowluma?.accessToken };
if (!groups.length) { console.error('没有可索引的群：config.json 的 allow.groups 为空，或用 --group 指定。'); process.exit(1); }
if (!gateway.httpUrl || !gateway.accessToken) { console.error('config.json 缺少 snowluma.httpUrl / accessToken。'); process.exit(1); }
const log = (msg) => console.error(String(msg));
const quiet = flag('--quiet');
if (!quiet) {
  console.log('索引库：' + dbPath);
  console.log('群：' + groups.join(', ') + ' · 回溯 ' + days + ' 天');
}
const db = openHistoryDb(dbPath);
const rows = await indexHistory({ db, gateway, groups, days, pageSize: hc.pageSize, maxMessagesPerGroup: hc.maxMessagesPerGroup, log });
const total = rows.reduce((n, r) => n + (r.fetched ?? 0), 0);
const inserted = rows.reduce((n, r) => n + (r.inserted ?? 0), 0);
const stats = historyStats(db);
if (flag('--json')) {
  console.log(JSON.stringify({ dbPath, days, rows, total, inserted, stats }, null, 2));
} else {
  if (!quiet) for (const r of rows) console.log('  群 ' + r.group + '：拉取 ' + r.fetched + ' 条，新增 ' + r.inserted + ' 条，跳过 ' + r.skipped + ' 条');
  console.log('合计：拉取 ' + total + ' 条，新增 ' + inserted + ' 条；库里共 ' + stats.total + ' 条（最早 ' + (stats.oldest ?? '-') + '）');
}
const keyword = argOf('--search', '');
if (keyword) {
  const t0 = Date.now();
  const found = searchHistory({ db, keyword, days, limit: 10 });
  const ms = Date.now() - t0;
  console.log('');
  console.log('搜索「' + keyword + '」：命中 ' + found.count + ' 条，' + ms + ' ms');
  for (const hit of found.results.slice(0, 5)) console.log('  ' + hit.time + ' ' + hit.sender + '：' + hit.snippet);
}
