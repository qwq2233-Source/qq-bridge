// meow-memory 记忆库的 WAL 维护（2026-12-12）。
//
// 为什么需要：DSH 的 meow-memory 插件把记忆存成 SQLite（<agent 工作目录>/.dsh-meow/memory.db），
// 默认 journal_mode=WAL。WAL 只在「最后一个连接关闭」时才自动 checkpoint，而桥接进程常驻、
// 插件连接长期开着，于是 memory.db-wal 会一路涨（曾经涨到几十 MB），既拖慢备份、也让
// 备份里的 .db 与 -wal 不是同一时刻的一致快照。这里定时做一次 TRUNCATE checkpoint：
// 把 WAL 内容并回主库并把 -wal 截断到 0 字节。
//
// 安全性：只读 journal_mode、只跑 wal_checkpoint；不 VACUUM、不改表结构。用
// busy_timeout=2000 避免和正在写入的记忆插件硬碰；TRUNCATE 拿不到锁时退回 PASSIVE
// （只把已提交页并回主库，不截断文件），下次再试。
import fs from 'node:fs';
import path from 'node:path';

const MEMORY_DIR_NAME = '.dsh-meow';
const MEMORY_DB_NAME = 'memory.db';
// 这些目录下不会有 agent 工作区（或体积大、进去纯属浪费），遍历时直接跳过。
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'media-cache', 'files', 'tmp-video', 'self-test',
  'verify-style', 'tts-cache', 'audio', 'backups', 'logs'
]);

let sqliteModule;
// node:sqlite 是 Node 22.13+ 的内置模块（本机 v24 可用）。取不到时不要让桥接启动失败，
// 只是这一项维护静默跳过。
async function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    sqliteModule = await import('node:sqlite');
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}

function walkForMemoryDbs(dir, depth, maxDepth, out, seen) {
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return;
  }
  // state\\agents 是指向另一处目录的 junction，realpath 去重可防止 junction 成环时无限递归。
  if (seen.has(real)) return;
  seen.add(real);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.name === MEMORY_DIR_NAME) {
      const db = path.join(abs, MEMORY_DB_NAME);
      try {
        if (fs.statSync(db).isFile()) out.add(db);
      } catch {}
      continue;
    }
    if (entry.isDirectory()) {
      if (depth >= maxDepth) continue;
      if (!SKIP_DIRS.has(entry.name)) walkForMemoryDbs(abs, depth + 1, maxDepth, out, seen);
      continue;
    }
    // Windows 的 junction 在 readdir 里是 symlink；指向目录时跟随（agents 就是这么挂的）。
    if (entry.isSymbolicLink()) {
      if (depth >= maxDepth) continue;
      try {
        if (fs.statSync(abs).isDirectory() && !SKIP_DIRS.has(entry.name)) {
          walkForMemoryDbs(abs, depth + 1, maxDepth, out, seen);
        }
      } catch {}
    }
  }
}

/** 列出 root 下所有 meow-memory 记忆库（<dir>/.dsh-meow/memory.db）。 */
export function listMemoryDbs(root, { maxDepth = 5 } = {}) {
  const out = new Set();
  if (!root) return [];
  walkForMemoryDbs(path.resolve(root), 0, maxDepth, out, new Set());
  return [...out];
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * 对若干根目录下的所有记忆库做一次 WAL checkpoint。
 * @returns {{roots:string[],dbs:string[],checked:number,skipped:number,failed:Array<{db:string,error:string}>,bytesBefore:number,bytesAfter:number,available:boolean}}
 */
export async function checkpointMemoryDbs({ roots = [], log = () => {}, mode = 'TRUNCATE' } = {}) {
  const sqlite = await loadSqlite();
  const summary = {
    roots: roots.map((root) => path.resolve(root)),
    dbs: [],
    checked: 0,
    skipped: 0,
    failed: [],
    bytesBefore: 0,
    bytesAfter: 0,
    available: Boolean(sqlite)
  };
  if (!sqlite) {
    log('记忆库 WAL 维护跳过：当前 Node 没有 node:sqlite（需要 22.13+）');
    return summary;
  }
  const dbs = new Set();
  for (const root of roots) {
    for (const db of listMemoryDbs(root)) dbs.add(db);
  }
  // junction 会让同一个库以两条路径出现（state\\agents 与真实目录），按 realpath 去重。
  const canonical = new Map();
  for (const db of dbs) {
    let key = db;
    try { key = fs.realpathSync(db); } catch {}
    if (!canonical.has(key)) canonical.set(key, db);
  }
  summary.dbs = [...canonical.values()];
  for (const db of summary.dbs) {
    const wal = `${db}-wal`;
    const before = sizeOf(wal);
    summary.bytesBefore += before;
    let handle;
    try {
      handle = new sqlite.DatabaseSync(db);
      handle.exec('PRAGMA busy_timeout = 2000');
      const journal = handle.prepare('PRAGMA journal_mode').get();
      const journalMode = String(Object.values(journal || {})[0] || '').toLowerCase();
      if (journalMode !== 'wal') {
        summary.skipped += 1;
        summary.bytesAfter += sizeOf(wal);
        continue;
      }
      let row;
      try {
        row = handle.prepare(`PRAGMA wal_checkpoint(${mode})`).get();
      } catch (error) {
        // TRUNCATE/RESTART 需要独占，拿不到锁会抛 SQLITE_BUSY；退一步做 PASSIVE。
        row = handle.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      }
      const busy = Number(row?.busy ?? 0);
      if (busy) {
        summary.skipped += 1;
        log(`记忆库 WAL 正忙，本次跳过：${path.basename(path.dirname(path.dirname(db)))}`);
      } else {
        summary.checked += 1;
      }
    } catch (error) {
      summary.failed.push({ db, error: String(error?.message ?? error).slice(0, 200) });
      log(`记忆库 WAL 维护失败：${path.basename(path.dirname(path.dirname(db)))}：${error?.message ?? error}`);
    } finally {
      try {
        handle?.close();
      } catch {}
      summary.bytesAfter += sizeOf(wal);
    }
  }
  return summary;
}

/** 把字节数写成人话（日志用）。 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
