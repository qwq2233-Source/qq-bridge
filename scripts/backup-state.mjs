#!/usr/bin/env node
// 备份 QQ 桥接的「可恢复」部分：config.json + roles/ + state/ 里的小文件。
// 不含会话历史（~/.dsh-qq）、媒体缓存（state/media-cache）、日志与 .lock —— 那些要么大、
// 要么可以再生，放进来只会让备份变慢、变大。
//
// 用法：node scripts/backup-state.mjs [--keep 7] [--out <目录>] [--quiet]
// 产物：<out>/qq-bridge-YYYYMMDD-HHmm.tar.gz 与同名 .manifest.json（记录打包了哪些文件）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { checkpointMemoryDbs } from '../src/wal-checkpoint.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// 与桥接一致：state 可能已被 paths.stateDir 搬到 OneDrive 之外（A2）。
const CONFIG_FILE = path.join(ROOT, 'config.json');
function resolveStateDir() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))?.paths?.stateDir;
    if (typeof raw === 'string' && raw.trim()) return path.resolve(ROOT, raw.trim());
  } catch {}
  return path.join(ROOT, 'state');
}
const stateDir = resolveStateDir();
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const keep = Math.max(1, Number(argOf('--keep', '7')) || 7);
const outDir = path.resolve(argOf('--out', process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'dsh-qq-backups')
  : path.join(ROOT, '..', 'backups')));
const quiet = argv.includes('--quiet');
const say = (...a) => { if (!quiet) console.log(...a); };

const EXCLUDE_DIRS = new Set(['media-cache', 'node_modules', '.git', 'audio', 'tts-cache']);
const EXCLUDE_EXT = new Set(['.log', '.zstd', '.lock', '.gz', '.zip']);
const EXCLUDE_FILES = new Set(['console-token', 'manual-stop.json', 'supervisor.lock', 'bridge.lock']);

// 收集要备份的绝对路径；state 可能不在仓库内（paths.stateDir 指向 OneDrive 之外），
// 所以不能再用相对 ROOT 的 walk。
const entries = [];
function addPath(abs, name) {
  let st;
  try { st = fs.statSync(abs); } catch { return; }
  if (st.isDirectory()) {
    if (EXCLUDE_DIRS.has(path.basename(abs))) return;
    for (const e of fs.readdirSync(abs)) addPath(path.join(abs, e), `${name}/${e}`);
  } else if (st.isFile()) {
    if (EXCLUDE_FILES.has(path.basename(abs))) return;
    if (EXCLUDE_EXT.has(path.extname(abs).toLowerCase())) return;
    entries.push({ abs, name });
  }
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// 打包前先 checkpoint 记忆库的 WAL：既让备份体积小，也避免 .db 与 -wal 落在
// 不同时刻（备份要的是「同一时刻的一致快照」）。失败不阻塞备份。
try {
  const wal = await checkpointMemoryDbs({ roots: [stateDir], log: (...a) => say(...a) });
  if (wal.bytesBefore > 0) say(`记忆库 WAL：${(wal.bytesBefore / 1024).toFixed(1)} KB → ${(wal.bytesAfter / 1024).toFixed(1)} KB`);
} catch (error) {
  say(`记忆库 WAL checkpoint 跳过：${error?.message ?? error}`);
}
addPath(path.join(ROOT, 'config.json'), 'config.json');
addPath(path.join(ROOT, 'roles'), 'roles');
addPath(stateDir, 'state');
if (entries.length === 0) {
  console.error('没有可备份的文件（config.json / roles / state 都不存在？）');
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });
const name = `qq-bridge-${stamp()}.tar.gz`;
const archive = path.join(outDir, name);
// state 可能在仓库外，tar 不能同时用两个 -C；先按目标结构复制进临时目录再打包。
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-backup-'));
try {
  for (const e of entries) {
    const dest = path.join(stage, e.name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(e.abs, dest);
  }
  execFileSync('tar', ['-czf', archive, '-C', stage, ...entries.map((e) => e.name)], { stdio: 'pipe' });
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
const bytes = fs.statSync(archive).size;
const manifest = { at: new Date().toISOString(), root: ROOT, stateDir, archive, fileCount: entries.length, bytes, files: entries.map((e) => e.name) };
fs.writeFileSync(`${archive}.manifest.json`, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
say(`备份完成：${archive}（${entries.length} 个文件，${(bytes / 1024).toFixed(1)} KB）`);

// 保留最近 keep 份；同步删掉它们的 manifest。
const all = fs.readdirSync(outDir).filter((n) => /^qq-bridge-\d{8}-\d{4}\.tar\.gz$/.test(n)).sort().reverse();
for (const old of all.slice(keep)) {
  for (const f of [old, `${old}.manifest.json`]) {
    try { fs.unlinkSync(path.join(outDir, f)); } catch {}
  }
  say(`清理旧备份：${old}`);
}
say(`当前保留 ${Math.min(all.length, keep)} 份备份于 ${outDir}`);
