// 群聊历史检索（C1）：把白名单群的最近若干天消息落到本地 SQLite，用 FTS5 检索。
//
// 设计要点：
// - 中文没有空格，FTS5 内置分词器（unicode61）会把整句当一个 token。这里在写入索引时
//   把中文切成「单字 + 相邻二元组」再存（tokens 列），查询同样切分后 AND 匹配：
//   2 字词能命中、多词能同时约束，且不依赖任何外部分词库。
// - 原文另存 messages 表（不对外整段回灌），检索只返回「时间 + 昵称 + 片段」。
// - 数据库放在 state 目录（不随仓库提交），可由 config.historyIndex 控制开关。
//
// 只用 Node 内置 node:sqlite（Node >= 22.5，本机 24），不引入第三方依赖。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const HISTORY_DEFAULTS = {
  enabled: true,
  days: 30,
  dbFile: 'history-index.db',
  refreshHours: 6,
  pageSize: 100,
  maxMessagesPerGroup: 20000,
  maxResults: 10,
  snippetChars: 120
};

const CJK = '\\u3400-\\u9fff\\uf900-\\ufaff';
const RUN_RE = new RegExp(`[${CJK}]+|[A-Za-z0-9_+#.-]+`, 'g');

// OneBot 消息段 → 可检索的纯文本（与桥接断线补收的口径一致）。
export function normalizeHistoryText(message) {
  if (typeof message === 'string') return message.trim();
  if (!Array.isArray(message)) return String(message ?? '').trim();
  const parts = [];
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data ?? {};
    if (seg.type === 'text') parts.push(String(d.text ?? ''));
    else if (seg.type === 'at') parts.push(`@${d.qq ?? ''}`);
    else if (seg.type === 'image') parts.push('[图片]');
    else if (seg.type === 'face' || seg.type === 'mface') parts.push('[表情]');
    else if (seg.type === 'record') parts.push('[语音]');
    else if (seg.type === 'video') parts.push('[视频]');
    else if (seg.type === 'file') parts.push('[文件]');
    else if (seg.type === 'forward') parts.push('[合并转发]');
    else if (seg.type === 'reply') continue;
  }
  return parts.join('').replace(/\\s+/g, ' ').trim();
}

function cjkRuns(text) {
  const runs = [];
  for (const run of String(text).match(RUN_RE) ?? []) runs.push(run);
  return runs;
}

// 写入索引用：中文单字 + 二元组，英文/数字整词小写。
export function tokenizeForIndex(text) {
  const out = [];
  for (const run of cjkRuns(text)) {
    if (/^[A-Za-z0-9]/.test(run)) {
      const word = run.toLowerCase();
      if (word.length >= 2) out.push(word);
      for (const part of word.split(/[^a-z0-9]+/)) {
        if (part.length >= 2 && part !== word) out.push(part);
      }
      continue;
    }
    const chars = [...run];
    for (const ch of chars) out.push(ch);
    for (let i = 0; i + 1 < chars.length; i += 1) out.push(chars[i] + chars[i + 1]);
  }
  return [...new Set(out)];
}

// 查询用：中文按「二元组」切（单字词才用单字），英文整词。
export function tokenizeForQuery(keyword) {
  const out = [];
  for (const run of cjkRuns(keyword)) {
    if (/^[A-Za-z0-9]/.test(run)) {
      const word = run.toLowerCase();
      if (word.length >= 2) out.push(word);
      continue;
    }
    const chars = [...run];
    if (chars.length === 1) out.push(chars[0]);
    for (let i = 0; i + 1 < chars.length; i += 1) out.push(chars[i] + chars[i + 1]);
  }
  return [...new Set(out)];
}

function ftsQuery(keyword) {
  const tokens = tokenizeForQuery(keyword);
  if (!tokens.length) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
}

export function openHistoryDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  // node:sqlite 是内置模块；这里用 require 形态的同步导入，避免在模块顶层拖慢启动。
  const { DatabaseSync } = process.getBuiltinModule
    ? process.getBuiltinModule('node:sqlite')
    : createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      msg_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      sender TEXT,
      sender_id TEXT,
      text TEXT NOT NULL,
      tokens TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
    CREATE INDEX IF NOT EXISTS idx_messages_group_ts ON messages(group_id, ts);
    CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(tokens, content='messages', content_rowid='rowid');
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO msg_fts(rowid, tokens) VALUES (new.rowid, new.tokens);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO msg_fts(msg_fts, rowid, tokens) VALUES ('delete', old.rowid, old.tokens);
      INSERT INTO msg_fts(rowid, tokens) VALUES (new.rowid, new.tokens);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO msg_fts(msg_fts, rowid, tokens) VALUES ('delete', old.rowid, old.tokens);
    END;
  `);
  return db;
}

async function defaultFetchHistory(gateway, groupId, { messageId = 0, count = 100 } = {}) {
  const base = String(gateway?.httpUrl || 'http://127.0.0.1:2000').replace(/\/+$/, '');
  const res = await fetch(`${base}/get_group_msg_history`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(gateway?.accessToken ? { authorization: `Bearer ${gateway.accessToken}` } : {})
    },
    body: JSON.stringify({ group_id: Number(groupId), message_id: Number(messageId) || 0, count, reverse_order: true }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot get_group_msg_history 失败: ${body.wording || body.retcode || res.status}`);
  }
  const messages = body.data?.messages ?? body.messages ?? [];
  return Array.isArray(messages) ? messages : [];
}

// 群名片里偶尔带控制字符（emoji 变体/工位字符），入库前压成一行纯文本。
function cleanSenderName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function senderOf(raw) {
  const s = raw?.sender ?? {};
  const name = cleanSenderName(s.card || s.nickname || s.user_id || '') || '未知';
  return { name, id: String(s.user_id ?? '') };
}

/**
 * 拉取一个群的最近 days 天消息写入索引。
 * @returns {{group: string, fetched: number, inserted: number, skipped: number, oldest: number|null}}
 */
export async function indexHistory({
  db,
  gateway,
  groups,
  days = HISTORY_DEFAULTS.days,
  log = () => {},
  pageSize = HISTORY_DEFAULTS.pageSize,
  maxMessagesPerGroup = HISTORY_DEFAULTS.maxMessagesPerGroup,
  now = Date.now(),
  fetchHistory = defaultFetchHistory
}) {
  const out = [];
  const cutoffSec = Math.floor(now / 1000) - Math.max(1, days) * 86400;
  const insert = db.prepare(
    'INSERT OR IGNORE INTO messages (msg_id, group_id, ts, sender, sender_id, text, tokens) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  for (const group of groups) {
    const gid = String(group);
    let anchor = 0;
    let fetched = 0;
    let inserted = 0;
    let skipped = 0;
    let oldest = null;
    let stop = false;
    try {
      for (let page = 0; page < 500 && !stop; page += 1) {
        const messages = await fetchHistory(gateway, gid, { messageId: anchor, count: pageSize });
        if (!Array.isArray(messages) || !messages.length) break;
        fetched += messages.length;
        let pageOldest = null;
        for (const raw of messages) {
          const mid = String(raw?.message_id ?? raw?.msg_id ?? raw?.message_seq ?? '');
          const ts = Number(raw?.time) || 0;
          if (!mid || !ts) { skipped += 1; continue; }
          if (ts < cutoffSec) { stop = true; skipped += 1; continue; }
          if (pageOldest === null || ts < pageOldest.time) pageOldest = { id: mid, time: ts };
          const text = normalizeHistoryText(raw?.message);
          if (!text) { skipped += 1; continue; }
          const sender = senderOf(raw);
          const tokens = tokenizeForIndex(text).join(' ');
          const res = insert.run(mid, gid, ts, sender.name, sender.id, text, tokens);
          if (res.changes > 0) inserted += 1;
          else skipped += 1;
          if (oldest === null || ts < oldest) oldest = ts;
        }
        if (fetched >= maxMessagesPerGroup) { stop = true; break; }
        // 没有更老的消息、或最老一条已经越过窗口，就结束这个群。
        if (!pageOldest || stop) break;
        if (anchor && String(pageOldest.id) === String(anchor)) break;
        anchor = pageOldest.id;
      }
    } catch (error) {
      log(`[history] 群 ${gid} 索引失败：${error?.message ?? error}`);
    }
    out.push({ group: gid, fetched, inserted, skipped, oldest });
  }
  return out;
}

function makeSnippet(text, tokens, maxChars) {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of tokens) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const width = Math.max(20, maxChars);
  if (at < 0) return text.length > width ? `${text.slice(0, width)}…` : text;
  const start = Math.max(0, at - Math.floor(width / 3));
  const end = Math.min(text.length, start + width);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/**
 * 检索索引：返回「时间 + 昵称 + 片段」，不返回整段原文。
 */
export function searchHistory({ db, keyword, group = null, days = HISTORY_DEFAULTS.days, limit = HISTORY_DEFAULTS.maxResults, now = Date.now() }) {
  const match = ftsQuery(keyword);
  if (!match) return { count: 0, results: [] };
  const cutoffSec = Math.floor(now / 1000) - Math.max(1, days) * 86400;
  const max = Math.min(20, Math.max(1, Number(limit) || HISTORY_DEFAULTS.maxResults));
  const params = [match, cutoffSec];
  let where = 'm.ts >= ?';
  if (group) { where += ' AND m.group_id = ?'; params.push(String(group)); }
  const rows = db.prepare(
    `SELECT m.msg_id, m.group_id, m.ts, m.sender, m.text FROM msg_fts CROSS JOIN messages m ON m.rowid = msg_fts.rowid
     WHERE msg_fts MATCH ? AND ${where} ORDER BY bm25(msg_fts) LIMIT ?`
  ).all(match, ...params.slice(1), max);
  const countRow = db.prepare(
    `SELECT COUNT(*) AS n FROM msg_fts CROSS JOIN messages m ON m.rowid = msg_fts.rowid WHERE msg_fts MATCH ? AND ${where}`
  ).get(match, ...params.slice(1));
  const tokens = tokenizeForQuery(keyword);
  return {
    count: Number(countRow?.n ?? 0),
    results: rows.map((row) => ({
      time: new Date(Number(row.ts) * 1000).toISOString(),
      group: String(row.group_id),
      sender: cleanSenderName(row.sender) || '未知',
      snippet: makeSnippet(String(row.text), tokens, HISTORY_DEFAULTS.snippetChars),
      messageId: String(row.msg_id)
    }))
  };
}

export function historyStats(db) {
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM messages').get()?.n ?? 0);
  const perGroup = db.prepare('SELECT group_id, COUNT(*) AS n FROM messages GROUP BY group_id ORDER BY n DESC').all();
  const oldest = db.prepare('SELECT MIN(ts) AS t, MAX(ts) AS m FROM messages').get();
  return {
    total,
    groups: perGroup.map((r) => ({ group: String(r.group_id), count: Number(r.n) })),
    oldest: oldest?.t ? new Date(Number(oldest.t) * 1000).toISOString() : null,
    newest: oldest?.m ? new Date(Number(oldest.m) * 1000).toISOString() : null
  };
}
