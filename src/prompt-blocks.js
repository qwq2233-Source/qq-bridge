// 提示块指纹化：同一会话里「黑话表」「表情包策略」这类几乎不变的大段提示，
// 只在内容变化时全量注入，其余唤醒只给一行「和上次一样」，省掉重复 token。
//
// 为什么不是简单的「每 N 轮注入一次」：
// - 黑话/表情库随时可能被 AI 或管理员改动，按固定周期注入会让新词延迟最多 N 轮；
// - 反过来，内容没变时每轮重发是纯浪费（提示块通常 300~1500 字符）。
// 所以判据是 sha256 指纹 + 会话签名，指纹不变才允许降级成一行；一旦变了立刻全量。
//
// 与 roleForWake 的关系：这里复用同样的「8 秒同一次唤醒去重」思路。
// buildWakePromptV2 在一次唤醒里可能被调用两次（投递 + 复核），
// 若不去重，计数会被消耗成两倍，指纹窗口也会被误判。
import fs from 'node:fs';
import crypto from 'node:crypto';

export const PROMPT_BLOCK_DEFAULTS = {
  enabled: true,
  // 即使内容没变，也至少每 N 次唤醒重新全量注入一次（防止模型在长会话里遗忘）。
  refreshEveryWakes: 30,
  // 或者超过这个时长（默认 12 小时）强制全量一次。
  refreshEveryMs: 12 * 60 * 60 * 1000,
  // 同一次唤醒内的重复调用去重窗口（毫秒）；0 = 关闭。
  dedupeWindowMs: 8000,
  // 状态文件里最多保留多少个会话（LRU 由调用方 key 决定，超出按最旧时间淘汰）。
  maxKeys: 200
};

/** 稳定指纹：取 sha256 前 16 位十六进制。空文本返回空串。 */
export function blockFingerprint(text) {
  const s = String(text ?? '');
  if (!s) return '';
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

/**
 * 创建提示块管理器。
 * @param {{ file?: string, log?: Function, cfg?: object }} options
 */
export function createPromptBlocks({ file, log = () => {}, cfg = {} } = {}) {
  const opts = { ...PROMPT_BLOCK_DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) };
  const enabled = opts.enabled !== false && !!file;
  let store = loadStore();
  let saveTimer = null;
  let closed = false;

  function loadStore() {
    if (!file) return { version: 1, blocks: {} };
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
      if (parsed && typeof parsed === 'object' && parsed.blocks && typeof parsed.blocks === 'object') {
        return { version: 1, blocks: parsed.blocks };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`提示块指纹：读取 ${file} 失败，按空状态继续：${error?.message ?? error}`);
    }
    return { version: 1, blocks: {} };
  }

  /** 原子写：先写同目录 tmp 再 rename；OneDrive 偶发 EPERM 时退回复制。 */
  function saveNow() {
    if (!enabled || closed) return;
    const keys = Object.keys(store.blocks);
    if (keys.length > opts.maxKeys) {
      keys
        .map((k) => [k, Number(store.blocks[k]?._at) || 0])
        .sort((a, b) => a[1] - b[1])
        .slice(0, keys.length - opts.maxKeys)
        .forEach(([k]) => delete store.blocks[k]);
    }
    const text = JSON.stringify({ version: 1, blocks: store.blocks });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(maybeDir(file), { recursive: true });
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
    } catch (error) {
      try {
        fs.writeFileSync(file, text);
        try { fs.unlinkSync(tmp); } catch {}
      } catch (inner) {
        log(`提示块指纹：保存失败 ${error?.message ?? error} / ${inner?.message ?? inner}`);
      }
    }
  }

  function maybeDir(p) {
    const sep = p.lastIndexOf('/') >= 0 ? '/' : '\\';
    const i = p.lastIndexOf(sep);
    return i > 0 ? p.slice(0, i) : '.';
  }

  function scheduleSave() {
    if (!enabled || closed) return;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveNow();
    }, 1000);
    if (typeof saveTimer.unref === 'function') saveTimer.unref();
  }

  function recOf(key, name) {
    const bucket = store.blocks[key];
    if (!bucket || typeof bucket !== 'object') return null;
    const rec = bucket[name];
    return rec && typeof rec === 'object' ? rec : null;
  }

  function putRec(key, name, rec) {
    const bucket = store.blocks[key] && typeof store.blocks[key] === 'object' ? store.blocks[key] : {};
    bucket[name] = rec;
    bucket._at = Date.now();
    store.blocks[key] = bucket;
    scheduleSave();
  }

  /**
   * 决定这次注入全量文本还是一行占位。
   *
   * @param {string} key 会话 key（group:123 / private:456）
   * @param {string} name 块名（slang / sticker / ...）
   * @param {string} text 全量文本
   * @param {{ sessionTag?: string, force?: boolean, stub?: string }} opts
   *   sessionTag：DSH 会话 id。换会话（/reset、换 preset）后上下文是空的，必须全量。
   *   force：压缩/复位后强制全量。
   *   stub：降级成一行时使用的文案；为空则不做降级（返回全量）。
   * @returns {{ full: boolean, text: string, reason: string }}
   */
  function plan(key, name, text, { sessionTag = '', force = false, stub = '' } = {}) {
    const fullText = String(text ?? '');
    if (!enabled || !key || !name || !fullText) {
      return { full: true, text: fullText, reason: 'disabled' };
    }
    if (!stub) return { full: true, text: fullText, reason: 'no-stub' };
    const fp = blockFingerprint(fullText);
    const sig = `${sessionTag || ''}|${fp}`;
    const now = Date.now();
    const rec = recOf(key, name);

    if (rec && rec.sig === sig) {
      const dedupeMs = Math.max(0, Number(opts.dedupeWindowMs) || 0);
      if (dedupeMs > 0 && rec.at && now - Number(rec.at) < dedupeMs) {
        // 同一次唤醒里的重复构建：沿用上次结论，不消耗计数。
        return { full: rec.lastFull !== false, text: rec.lastFull !== false ? fullText : stub, reason: 'dedupe' };
      }
      const every = Math.max(1, Number(opts.refreshEveryWakes) || 1);
      const refreshMs = Math.max(0, Number(opts.refreshEveryMs) || 0);
      const n = Math.max(0, Number(rec.n) || 0);
      const lastFullAt = Number(rec.lastFullAt) || 0;
      const expire = (every > 1 && n + 1 >= every) || (refreshMs > 0 && lastFullAt > 0 && now - lastFullAt > refreshMs);
      if (!force && !expire) {
        putRec(key, name, { ...rec, n: n + 1, lastFull: false, at: now });
        return { full: false, text: stub, reason: `unchanged(n=${n + 1})` };
      }
    }

    putRec(key, name, { sig, n: 1, lastFull: true, lastFullAt: now, at: now });
    return { full: true, text: fullText, reason: force ? 'force' : (rec && rec.sig === sig ? 'refresh' : 'changed') };
  }

  /** 压缩会话后调用：下一次唤醒重新全量（上下文里已经没有旧表了）。 */
  function forget(key = null, name = null) {
    if (!enabled) return;
    const keys = key ? [key] : Object.keys(store.blocks);
    let changed = false;
    for (const k of keys) {
      const bucket = store.blocks[k];
      if (!bucket) continue;
      if (!name) {
        delete store.blocks[k];
        changed = true;
      } else if (bucket[name]) {
        delete bucket[name];
        changed = true;
      }
    }
    if (changed) scheduleSave();
  }

  function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveNow();
  }

  function snapshot() {
    return { enabled, blocks: Object.keys(store.blocks).length, keys: Object.keys(store.blocks) };
  }

  return { plan, forget, flush, snapshot };
}
