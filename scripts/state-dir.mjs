// 打印桥接状态目录，供 cmd / PowerShell 启动脚本复用。
// 解析规则与 src/bridge.js、scripts/dsh-supervisor.mjs 一致：
//   config.json 的 paths.stateDir（相对路径按仓库根解析），缺省 <仓库>/state。
// 用法：node scripts/state-dir.mjs  → stdout 输出一行绝对路径（无换行）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveStateDir() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    const raw = cfg && cfg.paths && cfg.paths.stateDir;
    if (typeof raw === 'string' && raw.trim()) return path.resolve(ROOT, raw.trim());
  } catch {}
  return path.join(ROOT, 'state');
}

process.stdout.write(resolveStateDir());
