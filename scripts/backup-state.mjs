#!/usr/bin/env node
// 备份 QQ 桥接的「可恢复」部分：config.json + roles/ + state/ 里的小文件。
// 不含会话历史（~/.dsh-qq）、媒体缓存（state/media-cache）、日志与 .lock —— 那些要么大、
// 要么可以再生，放进来只会让备份变慢、变大。
//
// 用法：node scripts/backup-state.mjs [--keep 7] [--out <目录>] [--quiet]
// 产物：<out>/qq-bridge-YYYYMMDD-HHmm.tar.gz 与同名 .manifest.json（记录打包了哪些文件）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const keep = Math.max(1, Number(argOf('--keep', '7')) || 7);
const outDir = path.resolve(argOf('--out', path.join(ROOT, '..', 'backups')));
const quiet = argv.includes('--quiet');
const say = (...a) => { if (!quiet) console.log(...a); };

const EXCLUDE_DIRS = new Set(['media-cache', 'node_modules', '.git', 'audio', 'tts-cache']);
const EXCLUDE_EXT = new Set(['.log', '.zstd', '.lock', '.gz', '.zip']);
const EXCLUDE_FILES = new Set(['console-token', 'manual-stop.json', 'supervisor.lock', 'bridge.lock']);

function walk(dirRel) {
  const out = [];
  const stack = [dirRel];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(ROOT, rel);
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const childRel = path.join(rel, e.name);
      if (e.isDirectory()) {
        if (EXCLUDE_DIRS.has(e.name)) continue;
        stack.push(childRel);
      } else if (e.isFile()) {
        if (EXCLUDE_FILES.has(e.name)) continue;
        if (EXCLUDE_EXT.has(path.extname(e.name).toLowerCase())) continue;
        out.push(childRel);
      }
    }
  }
  return out.sort();
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

const files = [];
for (const rel of ['config.json', 'roles', 'state']) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) continue;
  if (fs.statSync(abs).isDirectory()) files.push(...walk(rel));
  else files.push(rel);
}
if (files.length === 0) {
  console.error('没有可备份的文件（config.json / roles / state 都不存在？）');
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });
const name = `qq-bridge-${stamp()}.tar.gz`;
const archive = path.join(outDir, name);
execFileSync('tar', ['-czf', archive, '-C', ROOT, ...files], { stdio: 'pipe' });
const bytes = fs.statSync(archive).size;
const manifest = { at: new Date().toISOString(), root: ROOT, archive, fileCount: files.length, bytes, files };
fs.writeFileSync(`${archive}.manifest.json`, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
say(`备份完成：${archive}（${files.length} 个文件，${(bytes / 1024).toFixed(1)} KB）`);

// 保留最近 keep 份；同步删掉它们的 manifest。
const all = fs.readdirSync(outDir).filter((n) => /^qq-bridge-\d{8}-\d{4}\.tar\.gz$/.test(n)).sort().reverse();
for (const old of all.slice(keep)) {
  for (const f of [old, `${old}.manifest.json`]) {
    try { fs.unlinkSync(path.join(outDir, f)); } catch {}
  }
  say(`清理旧备份：${old}`);
}
say(`当前保留 ${Math.min(all.length, keep)} 份备份于 ${outDir}`);
