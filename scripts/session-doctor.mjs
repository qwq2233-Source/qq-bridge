#!/usr/bin/env node
// session-doctor —— 只读体检 DSH 会话文件（session.v4.jsonl.zstd）
//
// 背景：会话历史里只要混进一个孤立 UTF-16 代理对（例如按码元截断把 emoji 切成两半），
// DSH 发给模型时 JSON.stringify 会写出 \ud83d，服务端 serde 直接 400
// "unexpected end of hex escape"，该会话此后每轮必败。本脚本只读扫描，不做任何修改。
//
// 用法：
//   node scripts/session-doctor.mjs                  # 体检默认目录
//   node scripts/session-doctor.mjs --root <dir>     # 指定 sessions 目录
//   node scripts/session-doctor.mjs --json            # 输出 JSON
//   node scripts/session-doctor.mjs --max-samples 5   # 每个文件最多打印几处样本
// 退出码：0 = 干净；1 = 发现问题（孤立代理 / 坏 JSON / 解压失败）；2 = 用法错误。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const MAGIC = 0xfd2fb528;
const SESSION_FILE = 'session.v4.jsonl.zstd';

function parseArgs(argv) {
  const opts = { root: '', json: false, maxSamples: 3, maxFiles: 2000 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') opts.root = String(argv[++i] ?? '');
    else if (a === '--json') opts.json = true;
    else if (a === '--max-samples') opts.maxSamples = Math.max(1, Number(argv[++i]) || 3);
    else if (a === '--max-files') opts.maxFiles = Math.max(1, Number(argv[++i]) || 2000);
    else if (a === '--help' || a === '-h') opts.help = true;
    else { console.error('未知参数：' + a); opts.help = true; }
  }
  return opts;
}

function defaultRoot() {
  const candidates = [];
  if (process.env.DSH_QQ_HOME) candidates.push(path.join(process.env.DSH_QQ_HOME, 'sessions'));
  candidates.push(path.join(os.homedir(), '.dsh-qq', 'sessions'));
  if (process.env.DSH_HOME) candidates.push(path.join(process.env.DSH_HOME, 'sessions'));
  for (const dir of candidates) {
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* 忽略不存在的候选目录 */ }
  }
  return candidates[0];
}

// 多帧 zstd 拼接：按帧头自算长度，逐帧解压（zstdDecompressSync 只解第一帧）。
function frameLength(buf, offset) {
  if (buf.length - offset < 6) throw new Error('帧头不完整 offset=' + offset);
  if (buf.readUInt32LE(offset) !== MAGIC) throw new Error('magic 不匹配 offset=' + offset);
  let p = offset + 4;
  const fhd = buf[p++];
  const fcsFlag = fhd >> 6;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const didFlag = fhd & 3;
  p += (single ? 0 : 1) + [0, 1, 2, 4][didFlag] + [single ? 1 : 0, 2, 4, 8][fcsFlag];
  for (;;) {
    if (p + 3 > buf.length) throw new Error('块头越界 offset=' + offset);
    const h = buf.readUIntLE(p, 3);
    p += 3;
    const last = h & 1;
    const type = (h >> 1) & 3;
    const size = h >> 3;
    p += type === 1 ? 1 : size;
    if (p > buf.length) throw new Error('块内容越界 offset=' + offset);
    if (last) break;
  }
  return p - offset + (checksum ? 4 : 0);
}

function decodeSessionFile(file) {
  const raw = fs.readFileSync(file);
  const chunks = [];
  let offset = 0;
  let frames = 0;
  while (offset < raw.length) {
    const len = frameLength(raw, offset);
    chunks.push(zlib.zstdDecompressSync(raw.subarray(offset, offset + len)));
    offset += len;
    frames += 1;
  }
  return { frames, bytes: raw.length, text: Buffer.concat(chunks).toString('utf8') };
}

const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;

function findLoneSurrogates(str) {
  const list = [];
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (isHigh(c)) {
      const next = str.charCodeAt(i + 1);
      if (isLow(next)) { i += 1; continue; }
      list.push({ index: i, code: c });
    } else if (isLow(c)) {
      list.push({ index: i, code: c });
    }
  }
  return list;
}

function escapeWithMarker(str, index) {
  const from = Math.max(0, index - 28);
  const to = Math.min(str.length, index + 28);
  let out = '';
  for (let i = from; i < to; i += 1) {
    const c = str.charCodeAt(i);
    if (isHigh(c) || isLow(c)) out += '\\u' + c.toString(16).toUpperCase().padStart(4, '0');
    else if (c === 10 || c === 13) out += ' ';
    else out += str[i];
  }
  return (from > 0 ? '…' : '') + out + (to < str.length ? '…' : '');
}

function walkStrings(value, visit, trail = '') {
  if (typeof value === 'string') { visit(value, trail || 'root'); return; }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walkStrings(item, visit, trail + '[' + i + ']'));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) walkStrings(v, visit, trail ? trail + '.' + k : k);
  }
}

function inspectFile(file, opts) {
  const result = { file, frames: 0, bytes: 0, lines: 0, records: 0, parseErrors: [], loneSurrogates: 0, samples: [] };
  let decoded;
  try {
    decoded = decodeSessionFile(file);
  } catch (error) {
    result.fatal = '解压失败：' + (error?.message ?? error);
    return result;
  }
  result.frames = decoded.frames;
  result.bytes = decoded.bytes;
  const lines = decoded.text.split('\n').filter((l) => l.trim());
  result.lines = lines.length;
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      if (result.parseErrors.length < opts.maxSamples) {
        result.parseErrors.push({ line: result.lines, message: String(error?.message ?? error).slice(0, 160) });
      }
      continue;
    }
    result.records += 1;
    walkStrings(record, (str, trail) => {
      const found = findLoneSurrogates(str);
      if (!found.length) return;
      result.loneSurrogates += found.length;
      if (result.samples.length < opts.maxSamples) {
        const first = found[0];
        result.samples.push({
          trail,
          index: first.index,
          code: 'U+' + first.code.toString(16).toUpperCase().padStart(4, '0'),
          context: escapeWithMarker(str, first.index)
        });
      }
    });
  }
  return result;
}

function collectSessionFiles(root, limit) {
  const files = [];
  const stack = [root];
  while (stack.length && files.length < limit) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name === SESSION_FILE) files.push(full);
    }
  }
  return files;
}

function formatHuman(results, root) {
  const bad = results.filter((r) => r.fatal || r.parseErrors.length || r.loneSurrogates);
  const lines = [];
  lines.push('会话目录：' + root);
  lines.push('文件数：' + results.length + ' · 有问题：' + bad.length);
  for (const r of results) {
    lines.push('');
    lines.push((r.fatal || r.parseErrors.length || r.loneSurrogates ? '[!] ' : '[ok] ') + path.relative(root, r.file));
    if (r.fatal) { lines.push('    ' + r.fatal); continue; }
    lines.push('    ' + r.frames + ' 帧 · ' + r.bytes + ' 字节 · ' + r.lines + ' 行 · ' + r.records + ' 条记录');
    if (r.loneSurrogates) {
      lines.push('    !! 孤立代理 ' + r.loneSurrogates + ' 个');
      for (const s of r.samples) lines.push('       ' + s.trail + ' @' + s.index + '（' + s.code + '）：' + s.context);
    }
    for (const e of r.parseErrors) lines.push('    !! 第 ' + e.line + ' 行 JSON 解析失败：' + e.message);
  }
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/session-doctor.mjs [--root <sessions 目录>] [--json] [--max-samples N] [--max-files N]');
    return 0;
  }
  const root = opts.root ? path.resolve(opts.root) : defaultRoot();
  if (!fs.existsSync(root)) {
    console.error('目录不存在：' + root + '（用 --root 指定 DSH 的 sessions 目录）');
    return 2;
  }
  const files = collectSessionFiles(root, opts.maxFiles);
  const results = files.map((file) => inspectFile(file, opts));
  const problems = results.filter((r) => r.fatal || r.parseErrors.length || r.loneSurrogates).length;
  if (opts.json) console.log(JSON.stringify({ root, files: results.length, problems, results }, null, 2));
  else console.log(formatHuman(results, root));
  return problems ? 1 : 0;
}

process.exitCode = main();
