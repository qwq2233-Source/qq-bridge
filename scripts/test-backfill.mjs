#!/usr/bin/env node
// 断线补收状态落盘（src/backfill.js）单元测试。
// 重点钉住：写盘失败后 dirty 必须保持（否则重启后从旧水位补收，重复补收/水位倒退）、
// 失败后有限频率重试、临时文件不污染、损坏 JSON 容错、maxKeys 裁剪、markBackfilled 水位落盘。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBackfill, BACKFILL_DEFAULTS } from '../src/backfill.js';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`✅ ${name}`); } else { fail += 1; console.log(`❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 5000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(stepMs);
  }
  return fn();
}
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-test-'));
const defaultsCheck = { ...BACKFILL_DEFAULTS };
check('默认配置存在且 enabled', defaultsCheck.enabled === true && defaultsCheck.maxKeys === 100);

// ── 1. 成功落盘 + flush 清 dirty ──
{
  const dir = path.join(tmpRoot, 'ok', 'nested');
  const file = path.join(dir, 'upstream-seen.json');
  const logs = [];
  const b = createBackfill({ file, cfg: { flushEveryMs: 60000 }, log: (m) => logs.push(m) });
  check('初始 dirty=false', b.snapshot().dirty === false);
  check('无脏状态 flush 返回 true', b.flush() === true);
  b.markSeen('group:123', { seq: '42', messageId: 'm42' });
  const ok = b.flush();
  check('flush 成功返回 true', ok === true);
  check('flush 成功后 dirty=false', b.snapshot().dirty === false);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('落盘 version=1', saved.version === 1);
  check('落盘 lastSeq/lastMessageId 正确', saved.keys['group:123']?.lastSeq === '42' && saved.keys['group:123']?.lastMessageId === 'm42');
  check('flush 后无残留 tmp', fs.readdirSync(dir).filter((n) => n.includes('.tmp')).length === 0);
  check('成功路径无错误日志', logs.length === 0);
  // 节流窗口内的第二次 markSeen：应保持 dirty，直到 flush 才落盘
  b.markSeen('group:123', { seq: '43', messageId: 'm43' });
  check('节流窗口内 markSeen 后 dirty=true', b.snapshot().dirty === true);
  check('第二次 flush 成功', b.flush() === true);
  check('第二次落盘更新 lastSeq', JSON.parse(fs.readFileSync(file, 'utf8')).keys['group:123']?.lastSeq === '43');
}

// ── 2. 目标不可写：flush 返回 false、dirty 保持、不留 tmp、恢复后自动重试成功 ──
{
  const dir = path.join(tmpRoot, 'unwritable');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'seen.json');
  // 用同名目录占位，让 rename/直接覆盖都失败（跨平台稳定）。
  fs.mkdirSync(file, { recursive: true });
  const logs = [];
  const b = createBackfill({ file, cfg: { flushEveryMs: 1000 }, log: (m) => logs.push(m) });
  b.markSeen('group:7', { seq: '7' });
  check('不可写时 dirty 保持 true', b.snapshot().dirty === true);
  check('不可写时产生错误日志', logs.length >= 1);
  check('不可写时 flush 返回 false', b.flush() === false);
  check('不可写时 dirty 仍为 true', b.snapshot().dirty === true);
  check('不可写时无残留 tmp', fs.existsSync(file) && fs.readdirSync(dir).every((n) => !n.includes('.tmp')));
  // 恢复：移除占位目录，等自动重试把水位写下去（重试间隔下限 1s）。
  fs.rmdirSync(file);
  const recovered = await waitFor(() => fs.existsSync(file) && fs.statSync(file).isFile() && b.snapshot().dirty === false, 5000);
  check('恢复可写后自动重试成功', recovered === true, `dirty=${b.snapshot().dirty}`);
  if (recovered) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    check('重试落盘内容正确', saved.keys['group:7']?.lastSeq === '7');
  }
  // 失败过的实例还能继续工作
  b.markSeen('group:8', { seq: '8' });
  check('失败后实例仍可 flush 成功', b.flush() === true);
  const saved2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('后续写入包含两条', Object.keys(saved2.keys).length === 2);
}

// ── 3. 损坏 JSON 容错 + 残留他进程 tmp 不影响读写 ──
{
  const dir = path.join(tmpRoot, 'stale-tmp');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'seen.json');
  const foreignTmp = `${file}.99999.tmp`;
  fs.writeFileSync(foreignTmp, '{"version":1,"keys":{"group:9":{"lastPacketAt":1}}}');
  fs.writeFileSync(file, '{not json');
  const logs = [];
  const b = createBackfill({ file, cfg: { flushEveryMs: 60000 }, log: (m) => logs.push(m) });
  check('损坏 JSON 按空状态继续', b.snapshot().keys === 0);
  check('损坏 JSON 记日志', logs.length >= 1);
  b.markSeen('group:9', { seq: '9' });
  check('损坏后写入成功', b.flush() === true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('写入不读取 stale tmp 内容', saved.keys['group:9']?.lastSeq === '9' && saved.keys['group:9']?.lastPacketAt !== 1);
  check('本进程 flush 不误删他人 tmp', fs.existsSync(foreignTmp));
}

// ── 4. maxKeys 裁剪 ──
{
  const dir = path.join(tmpRoot, 'maxkeys');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'seen.json');
  const b = createBackfill({ file, cfg: { maxKeys: 2, flushEveryMs: 60000 } });
  b.markSeen('group:1', { seq: '1' }); await sleep(15);
  b.markSeen('group:2', { seq: '2' }); await sleep(15);
  b.markSeen('group:3', { seq: '3' });
  check('maxKeys flush 成功', b.flush() === true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const keys = Object.keys(saved.keys);
  check('maxKeys 裁剪到 2', keys.length === 2, keys.join(','));
  check('淘汰最旧保留最新', keys.includes('group:2') && keys.includes('group:3') && !keys.includes('group:1'));
}

// ── 5. markBackfilled 水位前进并落盘 ──
{
  const dir = path.join(tmpRoot, 'markbackfilled');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'seen.json');
  const b = createBackfill({ file, cfg: { flushEveryMs: 60000 } });
  b.markSeen('group:5', { seq: '5' });
  const until = Date.now() + 1000;
  b.markBackfilled('group:5', { untilMs: until, seq: '6' });
  check('markBackfilled 后 dirty=true', b.snapshot().dirty === true);
  check('markBackfilled flush 成功', b.flush() === true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('markBackfilled 落盘 lastSeq/lastBackfillUntil', saved.keys['group:5']?.lastSeq === '6' && saved.keys['group:5']?.lastBackfillUntil === until);
  check('markBackfilled 推进 lastPacketAt', saved.keys['group:5']?.lastPacketAt === until);
}

// ── 6. pendingGaps 空隙判定 ──
{
  const file = path.join(tmpRoot, 'gaps.json');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    keys: {
      'group:1': { lastPacketAt: now - 5 * 60 * 1000 },   // 5 分钟：需补
      'group:2': { lastPacketAt: now - 30 * 1000 },        // 30 秒：抖动，不补
      'group:3': { lastPacketAt: now - 10 * 60 * 60 * 1000 } // 10 小时：太旧，不补
    }
  }));
  const b = createBackfill({ file });
  const gaps = b.pendingGaps(now);
  check('pendingGaps 只返回 5 分钟前那条', gaps.length === 1 && gaps[0].key === 'group:1', JSON.stringify(gaps.map((g) => g.key)));
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n${fail === 0 ? '🎉' : '❌'} 断线补收测试：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
