// 断线补收：SnowLuma 的 WS 掉线期间，QQ 侧消息照样在产生，但桥接完全看不见。
// 重连后如果只等新消息，群里那段时间的对话就永久缺失 —— AI 会接错话、答非所问。
//
// 做法（与 dsh-qq 的思路一致，但只保留最小必要部分）：
// 1. 每条进来的消息都记一份「最后看到的时间/序号」到 state/upstream-seen.json；
// 2. WS 重新连接时算空隙：太短（< gapMs）没必要补；太久（> maxAgeMs）不补
//    （补了也接不上，反而把模型淹没在过时上下文里）；
// 3. 由调用方用 OneBot 历史接口拉回这段时间的消息，**只当聊天内容**喂给摘要，
//    绝不执行命令、审批、确认码，也不触发唤醒。
//
// 这个模块只负责状态与空隙判定，网络与注入留在 bridge.js。
import fs from 'node:fs';
import path from 'node:path';

export const BACKFILL_DEFAULTS = {
  enabled: true,
  // 空隙小于这个值视为正常抖动，不补。
  gapMs: 120_000,
  // 空隙超过这个值直接放弃（默认 6 小时）。
  maxAgeMs: 6 * 60 * 60 * 1000,
  // 每个会话最多拉回多少条。
  count: 50,
  // 状态落盘节流（毫秒）。
  flushEveryMs: 60_000,
  // 最多记录多少个会话。
  maxKeys: 100
};

/**
 * @param {{ file?: string, log?: Function, cfg?: object }} options
 */
export function createBackfill({ file, log = () => {}, cfg = {} } = {}) {
  const opts = { ...BACKFILL_DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) };
  const enabled = opts.enabled !== false && !!file;
  let store = loadStore();
  let dirty = false;
  let lastFlushAt = 0;
  let timer = null;

  function loadStore() {
    if (!file) return { version: 1, keys: {} };
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
      if (parsed && typeof parsed === 'object' && parsed.keys && typeof parsed.keys === 'object') {
        return { version: 1, keys: parsed.keys };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`断线补收：读取 ${file} 失败，按空状态继续：${error?.message ?? error}`);
    }
    return { version: 1, keys: {} };
  }

  /** 失败后的有限频率重试；unref 掉定时器，不阻止进程退出。 */
  function retryDelayMs() {
    return Math.max(1000, Math.min(Number(opts.flushEveryMs) || 60_000, 60_000));
  }

  function scheduleRetry() {
    if (!enabled || dirty === false || timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (!dirty) return;
      if (!saveNow()) scheduleRetry();
    }, retryDelayMs());
    if (typeof timer.unref === 'function') timer.unref();
  }

  /** @returns {boolean} 是否已成功落盘（关闭/无脏状态视为成功）。 */
  function saveNow() {
    if (!enabled) return true;
    const keys = Object.keys(store.keys);
    if (keys.length > opts.maxKeys) {
      keys
        .map((k) => [k, Number(store.keys[k]?.lastPacketAt) || 0])
        .sort((a, b) => a[1] - b[1])
        .slice(0, keys.length - opts.maxKeys)
        .forEach(([k]) => delete store.keys[k]);
    }
    const text = JSON.stringify({ version: 1, keys: store.keys });
    const tmp = `${file}.${process.pid}.tmp`;
    let saved = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
      saved = true;
    } catch (error) {
      try {
        fs.writeFileSync(file, text);
        saved = true;
      } catch (inner) {
        log(`断线补收：保存失败 ${error?.message ?? error} / ${inner?.message ?? inner}`);
      }
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
    // 只有成功才清 dirty：失败后水位必须保持脏，等重试把新水位写下去，
    // 否则重启会从旧水位补收（重复补收/水位倒退）。
    if (saved) dirty = false;
    // 失败也推进 lastFlushAt，避免每条新消息进来都立刻重试刷日志；重试节奏交给 scheduleRetry。
    lastFlushAt = Date.now();
    return saved;
  }

  function scheduleFlush() {
    if (!enabled || dirty === false) return;
    if (Date.now() - lastFlushAt >= opts.flushEveryMs) {
      if (!saveNow()) scheduleRetry();
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (!dirty) return;
      if (!saveNow()) scheduleRetry();
    }, Math.max(1000, opts.flushEveryMs));
    if (typeof timer.unref === 'function') timer.unref();
  }

  /** 收到任意一条上游消息时调用。timeMs 用「收到时间」而不是消息自身时间，
   *  因为补收要回答的是「桥接什么时候还活着」，不是「消息什么时候发出」。 */
  function markSeen(key, { seq, messageId } = {}) {
    if (!enabled || !key) return;
    const now = Date.now();
    const prev = store.keys[key] && typeof store.keys[key] === 'object' ? store.keys[key] : {};
    store.keys[key] = {
      ...prev,
      lastPacketAt: now,
      lastSeq: seq != null && seq !== '' ? String(seq) : (prev.lastSeq ?? ''),
      lastMessageId: messageId ? String(messageId) : (prev.lastMessageId ?? '')
    };
    dirty = true;
    scheduleFlush();
  }

  /**
   * 重连后调用：返回需要补收的会话。
   * @param {number} now
   * @returns {{ key: string, sinceMs: number, gapMs: number }[]}
   */
  function pendingGaps(now = Date.now()) {
    if (!enabled) return [];
    const gaps = [];
    for (const [key, rec] of Object.entries(store.keys)) {
      const lastPacketAt = Number(rec?.lastPacketAt) || 0;
      if (!lastPacketAt) continue;
      const gap = now - lastPacketAt;
      if (gap < opts.gapMs || gap > opts.maxAgeMs) continue;
      gaps.push({ key, sinceMs: lastPacketAt, gapMs: gap });
    }
    return gaps;
  }

  /** 补收完成后更新水位，避免同一条消息被补两次。 */
  function markBackfilled(key, { untilMs, seq } = {}) {
    if (!enabled || !key) return;
    const prev = store.keys[key] && typeof store.keys[key] === 'object' ? store.keys[key] : {};
    const until = Number(untilMs) || Date.now();
    // 水位一起往前推：否则没有任何新消息时，每次重连都会把同一段空隙再补一遍
    //（虽然 messageId 去重能挡住重复入库，但白拉一次历史接口）。
    const nextLastPacketAt = Math.max(Number(prev.lastPacketAt) || 0, until);
    store.keys[key] = {
      ...prev,
      lastPacketAt: nextLastPacketAt,
      lastBackfillAt: Date.now(),
      lastBackfillUntil: until,
      lastSeq: seq != null && seq !== '' ? String(seq) : (prev.lastSeq ?? '')
    };
    dirty = true;
    scheduleFlush();
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return true;
    const ok = saveNow();
    if (!ok) scheduleRetry();
    return ok;
  }

  function snapshot() {
    return { enabled, keys: Object.keys(store.keys).length, dirty };
  }

  return { markSeen, pendingGaps, markBackfilled, flush, snapshot, options: { ...opts } };
}
