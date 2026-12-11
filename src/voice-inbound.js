// 入站语音理解：QQ 语音（record 段）→ 文字，喂给模型的上下文。
//
// 两条路，先便宜后昂贵：
//   A 路：网关 /fetch_ptt_text —— QQ 自己做的转写，零成本、即时；
//         局限：只对「别人发来的」语音有效，自己发出去的语音 QQ 不产出转写。
//   B 路：拿到音频 → ffmpeg 解 16k mono → faster-whisper（scripts/asr.py），
//         和 video-watch skill 共用依赖与模型缓存，离线可用但慢。
//
// 约定：子进程 stdio 一律走 ignore + 日志文件（受限沙箱里 pipe 会 EPERM，
// 与 video-digest.js / voice-core.js 同一条规矩）；任何失败只返回 null，绝不打断消息处理。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveFfmpeg } from './voice-core.js';
import { resolveUv } from './video-digest.js';
import { isSilk, silkToWav } from './silk-audio.js';

export const INBOUND_DEFAULTS = Object.freeze({
  enabled: false,
  // 本地 Whisper 兜底：默认关，打开后每条没有 QQ 转写的语音会花几秒到几十秒。
  localAsr: false,
  // A 路请求超时：网关就在本机，正常几十毫秒，8 秒已经非常宽松。
  timeoutMs: 8000,
  // B 路整条链路（下载 + ffmpeg + Whisper）的超时。
  asrTimeoutMs: 180000,
  // 模型缓存目录里已有 small，base 需要现下，所以默认 small。
  model: 'small',
  language: 'zh',
  maxChars: 400,
  maxBytes: 16 * 1024 * 1024,
  maxSeconds: 180,
  ffmpegPath: '',
  uvPath: '',
  // 首次装 faster-whisper 时 PyPI 在国内基本拉不动，默认走清华镜像（同 video-digest）。
  pypiIndex: 'https://pypi.tuna.tsinghua.edu.cn/simple'
});

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** asr.py 的位置：固定在仓库 scripts/ 下，删掉就只走 A 路。 */
export function resolveAsrScript() {
  const candidate = path.join(HERE, '..', 'scripts', 'asr.py');
  try {
    return fs.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function clampText(text, maxChars) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const limit = Number(maxChars) > 0 ? Number(maxChars) : 400;
  return clean.length > limit ? clean.slice(0, limit) + '…' : clean;
}

export function recordSegmentsOf(segments) {
  return (Array.isArray(segments) ? segments : []).filter((seg) => seg && seg.type === 'record');
}

/** 从 record 段的 data 里挑一个能直接用的音频地址：http(s) URL 或本机已存在的文件。 */
function pickAudioSource(seg) {
  const data = seg?.data ?? {};
  const url = String(data.url ?? '').trim();
  if (/^https?:\/\//i.test(url)) return { kind: 'http', value: url };
  for (const key of ['path', 'file', 'url']) {
    const raw = String(data[key] ?? '').trim();
    if (!raw || /^https?:\/\//i.test(raw)) continue;
    try {
      if (fs.statSync(raw).isFile()) return { kind: 'file', value: raw };
    } catch { /* 继续试下一个字段 */ }
  }
  return null;
}

/** 第一次遇到拿不到音频的语音消息时，把实际字段名打进日志，方便按真实结构补适配。 */
export function describeRecordSegment(seg) {
  const data = seg?.data ?? {};
  return Object.keys(data).join(',') || '(empty)';
}

async function fetchPttText(messageRef, gateway, settings, log) {
  const id = String(messageRef ?? '').trim();
  if (!/^\d+$/.test(id)) return '';
  const base = String(gateway?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const timeoutMs = Math.max(1500, Number(settings.timeoutMs) || 8000);
  try {
    const res = await fetch(base + '/fetch_ptt_text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(gateway?.accessToken ? { authorization: 'Bearer ' + gateway.accessToken } : {})
      },
      body: JSON.stringify({ message_id: Number(id) }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      log('[asr] QQ 转写不可用：' + String(body.message ?? body.wording ?? ('HTTP ' + res.status)));
      return '';
    }
    const text = String(body.data?.text ?? '').trim();
    if (!text) log('[asr] QQ 转写为空（status=' + body.status + ', retcode=' + body.retcode + '）');
    return text;
  } catch (error) {
    log('[asr] QQ 转写请求失败：' + String(error?.message ?? error));
    return '';
  }
}

async function downloadAudio(url, settings, log) {
  const maxBytes = Number(settings.maxBytes) > 0 ? Number(settings.maxBytes) : 16 * 1024 * 1024;
  const timeoutMs = Math.max(5000, Number(settings.timeoutMs) || 8000);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      log('[asr] 音频下载失败：HTTP ' + res.status);
      return null;
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared && declared > maxBytes) {
      log('[asr] 音频过大（' + declared + ' B），跳过本地转写');
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > maxBytes) return null;
    return buf;
  } catch (error) {
    log('[asr] 音频下载异常：' + String(error?.message ?? error));
    return null;
  }
}

/** 网关 /get_record out_format=wav：SnowLuma 自带能解 SILK 的 ffmpeg。 */
async function fetchRecordWav(seg, gateway, settings, log) {
  const data = seg?.data ?? {};
  const file = String(data.file ?? data.file_id ?? '').trim();
  if (!file) return null;
  const base = String(gateway?.httpUrl || '').replace(/\/+$/, '');
  if (!base) return null;
  const timeoutMs = Math.max(10000, Number(settings.asrTimeoutMs) || 30000);
  try {
    const res = await fetch(base + '/get_record', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(gateway?.accessToken ? { authorization: 'Bearer ' + gateway.accessToken } : {})
      },
      body: JSON.stringify({ file, out_format: 'wav' }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      log('[asr] 网关转码不可用：' + String(body.message ?? body.wording ?? ('HTTP ' + res.status)));
      return null;
    }
    const b64 = String(body.data?.base64 ?? '').trim();
    if (!b64) {
      log('[asr] 网关转码没有返回数据');
      return null;
    }
    const buf = Buffer.from(b64, 'base64');
    return buf.length ? buf : null;
  } catch (error) {
    log('[asr] 网关转码请求失败：' + String(error?.message ?? error));
    return null;
  }
}

/** 帧长前缀/采样率各试一遍，把能解的组合写进日志，省得下次再猜。 */
async function decodeSilkVariants(rawBuf, log) {
  const variants = [
    { label: '剥头@24000', buf: silkPayload(rawBuf), rate: 24000 },
    { label: '剥头@16000', buf: silkPayload(rawBuf), rate: 16000 },
    { label: '整包@24000', buf: rawBuf, rate: 24000 }
  ];
  for (const v of variants) {
    try {
      const out = await silkToWav(v.buf, v.rate);
      if (out?.wav?.length) return { ...out, label: v.label };
    } catch (error) {
      log('[asr] SILK 试解失败（' + v.label + '）：' + String(error?.message ?? error));
    }
  }
  return null;
}

/** 跑子进程，stdout/stderr 全部忽略，stderr 重定向到日志文件（受限沙箱里 pipe 会 EPERM）。 */
function runLogged(cmd, args, { cwd, env, timeoutMs, logPath }) {
  return new Promise((resolve) => {
    let fd = null;
    try { fd = fs.openSync(logPath, 'a'); } catch { /* 日志写不了也要能跑 */ }
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'ignore', fd ?? 'ignore'] });
    } catch (error) {
      if (fd != null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      resolve({ code: -1, error: String(error?.message ?? error) });
      return;
    }
    let timer = null;
    const finish = (code) => {
      if (timer) clearTimeout(timer);
      if (fd != null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      resolve({ code });
    };
    if (timeoutMs > 0) timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
    child.on('error', (error) => finish(-1));
    child.on('close', (code) => finish(code ?? -1));
  });
}

function headHex(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(32);
    const n = fs.readSync(fd, buf, 0, 32, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('hex');
  } catch {
    return '(unreadable)';
  }
}


function readTail(file, maxChars) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.slice(-maxChars).replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

/**
 * 主入口：给一条消息的 segments，返回 { text, via, ms } 或 null。
 * 只有 settings.enabled === true 才做事；其它情况一律返回 null（调用方保持 [语音] 占位符）。
 */
export async function transcribeInboundRecord({ segments, messageRef, gateway, settings, log = () => {}, tmpRoot = os.tmpdir() }) {
  const opts = { ...INBOUND_DEFAULTS, ...(settings ?? {}) };
  if (opts.enabled !== true) return null;
  const records = recordSegmentsOf(segments);
  if (records.length === 0) return null;
  const started = Date.now();

  const qqText = await fetchPttText(messageRef, gateway, opts, log);
  const quick = clampText(qqText, opts.maxChars);
  if (quick) {
    log('[asr] 入站语音：QQ 转写命中（' + (Date.now() - started) + 'ms）');
    return { text: quick, via: 'qq', ms: Date.now() - started };
  }

  if (opts.localAsr !== true) {
    log('[asr] 入站语音：QQ 没有转写，且本地 Whisper 未开启（socialV2.voice.inbound.localAsr=false）');
    return null;
  }

  const duration = Number(records[0]?.data?.duration ?? 0);
  if (duration > 0 && duration > Number(opts.maxSeconds)) {
    log('[asr] 本地转写跳过：语音时长 ' + duration + 's 超过上限 ' + opts.maxSeconds + 's');
    return null;
  }

  const source = records.map(pickAudioSource).find(Boolean);
  if (source) log('[asr] 本地转写源：' + source.kind + ' ' + String(source.value).slice(0, 160));
  if (!source) {
    log('[asr] 本地转写跳过：record 段没有可用的音频地址（字段：' + describeRecordSegment(records[0]) + '）');
    return null;
  }

  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath || null });
  const uv = resolveUv(opts.uvPath || '');
  const script = resolveAsrScript();
  if (!ffmpeg || !uv || !script) {
    log('[asr] 本地转写跳过：' + (!ffmpeg ? '找不到 ffmpeg' : (!uv ? '找不到 uv' : '找不到 scripts/asr.py')));
    return null;
  }

  const workDir = await fsp.mkdtemp(path.join(tmpRoot, 'qq-voice-'));
  try {
    let input = source.value;
    let bytes = 0;
    let rawBuf = null;
    if (source.kind === 'http') {
      rawBuf = await downloadAudio(source.value, opts, log);
      if (!rawBuf) {
        // 直连腾讯 CDN 失败时还有一个可靠来源：本机网关能自己下并发过来（get_record out_format=wav）。
        const viaGateway = await fetchRecordWav(records[0], gateway, opts, log);
        if (!viaGateway) {
          log('[asr] 音频拿不到（直连与网关都失败），跳过本地转写');
          return null;
        }
        rawBuf = viaGateway;
        bytes = rawBuf.length;
        input = path.join(workDir, 'input.wav');
        await fsp.writeFile(input, rawBuf);
        log('[asr] 音频改由网关转码提供：' + bytes + ' B');
      } else {
        bytes = rawBuf.length;
        input = path.join(workDir, 'input.audio');
        await fsp.writeFile(input, rawBuf);
      }
    } else {
      try { bytes = fs.statSync(input).size; } catch { bytes = 0; }
      rawBuf = await fsp.readFile(input).catch(() => null);
    }
    log('[asr] 本地转写输入：' + bytes + ' B，头 ' + headHex(input));
    if (rawBuf && isSilk(rawBuf) && !input.endsWith('.wav')) {
      let wavBuf = await fetchRecordWav(records[0], gateway, opts, log);
      if (wavBuf) {
        log('[asr] SILK 已由网关转码：' + rawBuf.length + ' B → ' + wavBuf.length + ' B WAV');
      } else {
        const local = await decodeSilkVariants(rawBuf, log);
        if (local) {
          wavBuf = local.wav;
          log('[asr] SILK 已本地解码（' + local.label + '）：' + rawBuf.length + ' B → ' + wavBuf.length + ' B WAV（' + Math.round(local.duration) + 'ms）');
        }
      }
      if (!wavBuf) {
        log('[asr] SILK 无法解码，跳过本地转写');
        return null;
      }
      const wavPath = path.join(workDir, 'input.wav');
      await fsp.writeFile(wavPath, wavBuf);
      input = wavPath;
    }
    const outDir = path.join(workDir, 'out');
    await fsp.mkdir(outDir, { recursive: true });
    const asrLog = path.join(workDir, 'asr.log');
    const env = { ...process.env, UV_LINK_MODE: 'copy' };
    if (opts.pypiIndex) env.UV_DEFAULT_INDEX = String(opts.pypiIndex);
    const args = ['run', '--script', script, input, '--out', outDir,
      '--model', String(opts.model || 'small'), '--ffmpeg', String(ffmpeg),
      '--max-seconds', String(opts.maxSeconds || 180)];
    if (opts.language) args.push('--language', String(opts.language));
    if (opts.vad === false) args.push('--no-vad');
    const run = await runLogged(uv, args, {
      cwd: workDir, env, timeoutMs: Number(opts.asrTimeoutMs) || 180000, logPath: asrLog
    });
    if (run.code !== 0) {
      log('[asr] 本地转写失败（exit ' + run.code + '）：' + readTail(asrLog, 300));
      return null;
    }
    const raw = await fsp.readFile(path.join(outDir, 'transcript.txt'), 'utf8').catch(() => '');
    const text = clampText(raw, opts.maxChars);
    if (!text) {
      log('[asr] 本地转写完成，但没有识别出文字（可能是空语音/杂音）');
      return null;
    }
    log('[asr] 入站语音：本地 Whisper 命中（' + (Date.now() - started) + 'ms，' + text.length + ' 字）');
    return { text, via: 'local', ms: Date.now() - started };
  } catch (error) {
    log('[asr] 本地转写异常：' + String(error?.message ?? error));
    return null;
  } finally {
    fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
