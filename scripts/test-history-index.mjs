import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openHistoryDb, indexHistory, searchHistory, tokenizeForIndex, tokenizeForQuery, normalizeHistoryText, historyStats } from '../src/history-index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'history-index-test-'));
const db = openHistoryDb(path.join(tmp, 'h.db'));

function raw(id, time, userId, nickname, text) {
  return { message_id: id, time, sender: { user_id: userId, nickname }, message: [{ type: 'text', data: { text } }] };
}

test('中文切分为单字 + 二元组，英文整词小写', () => {
  const tokens = tokenizeForIndex('原神好玩 Node.js');
  for (const t of ['原', '神', '原神', '神好', '好玩', 'node.js', 'node', 'js']) assert.ok(tokens.includes(t), t);
  assert.deepEqual(tokenizeForQuery('原神'), ['原神']);
  assert.deepEqual(tokenizeForQuery('神'), ['神']);
});

test('消息段归一化与桥接口径一致', () => {
  assert.equal(normalizeHistoryText([{ type: 'text', data: { text: '看图' } }, { type: 'image', data: {} }, { type: 'record', data: {} }]), '看图[图片][语音]');
  assert.equal(normalizeHistoryText('纯字符串'), '纯字符串');
});

test('索引去重、窗口过滤、检索与片段', async () => {
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const pages = {
    '0': [
      raw(1, nowSec - 60, 1001, '阿岚', '原神今天更新了，谁一起抽卡'),
      raw(2, nowSec - 120, 1002, '小北', '原神好玩吗？我觉得还行'),
      raw(3, nowSec - 86400 * 3, 1003, '老陈', '上周的 node.js 教程链接发一下')
    ]
  };
  let fetchedOld = false;
  const fetchHistory = async (_gw, _gid, { messageId }) => {
    if (Number(messageId) === 0) return pages['0'];
    if (fetchedOld) return [];
    fetchedOld = true;
    return [raw(4, nowSec - 86400 * 2, 1001, '阿岚', '旧消息：node 版本升级了')];
  };
  const summary = await indexHistory({ db, gateway: {}, groups: ['773545312'], days: 30, now, fetchHistory, pageSize: 10 });
  assert.equal(summary[0].inserted, 4);
  const again = await indexHistory({ db, gateway: {}, groups: ['773545312'], days: 30, now, fetchHistory, pageSize: 10 });
  assert.equal(again[0].inserted, 0, '重复拉取应被 msg_id 去重');
  assert.equal(historyStats(db).total, 4);

  const a = searchHistory({ db, keyword: '原神', days: 30, now });
  assert.equal(a.count, 2);
  assert.ok(a.results.every((r) => r.snippet.includes('原神')));
  assert.ok(a.results[0].snippet.length <= 130);

  const b = searchHistory({ db, keyword: '原神 好玩', days: 30, now });
  assert.equal(b.count, 1, '多词应按 AND 约束');
  assert.equal(b.results[0].sender, '小北');

  const c = searchHistory({ db, keyword: 'node', days: 30, now });
  assert.equal(c.count, 2, 'node 应同时命中 node.js 与 node');
  assert.deepEqual(new Set(c.results.map((r) => r.sender)), new Set(['老陈', '阿岚']));

  const d = searchHistory({ db, keyword: '原神', group: '999', days: 30, now });
  assert.equal(d.count, 0, 'group 过滤应生效');

  const e = searchHistory({ db, keyword: '不存在的词', days: 30, now });
  assert.equal(e.count, 0);
});

test('超过窗口的旧消息不进索引', async () => {
  const db2 = openHistoryDb(path.join(tmp, 'h2.db'));
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const fetchHistory = async () => [raw(10, nowSec - 86400 * 40, 1, 'a', '太老了')];
  const s = await indexHistory({ db: db2, gateway: {}, groups: ['1'], days: 30, now, fetchHistory });
  assert.equal(s[0].inserted, 0);
});
