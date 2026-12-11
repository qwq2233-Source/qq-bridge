// SILK（QQ 语音 ptt）→ WAV：ffmpeg 不支持 SILK，本地转写前先用 silk-wasm 解成 PCM。
// 腾讯 ptt 的文件头是 10 字节 "\x02#!SILK_V3"，silk-wasm 只吃头后面的裸流，必须先剥掉。
import { decode } from 'silk-wasm';

const SILK_MAGIC = 'SILK_V3';
export const SILK_SAMPLE_RATE = 24000;

export function isSilk(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  const at = buf.indexOf(SILK_MAGIC);
  return at >= 0 && at <= 12;
}

export function silkPayload(buf) {
  const at = buf.indexOf(SILK_MAGIC);
  return at >= 0 ? buf.subarray(at + SILK_MAGIC.length) : buf;
}

/** pcm_s16le mono → 44 字节头的 WAV（ffmpeg / faster-whisper 都能直接吃）。 */
export function pcmToWav(pcm, sampleRate = SILK_SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function silkToWav(buf, sampleRate = SILK_SAMPLE_RATE) {
  const payload = silkPayload(buf);
  if (!payload.length) throw new Error('SILK 数据为空');
  const out = await decode(new Uint8Array(payload), sampleRate);
  if (!out?.data?.length) throw new Error('SILK 解码没有产出 PCM');
  return { wav: pcmToWav(Buffer.from(out.data), sampleRate), duration: out.duration, pcmBytes: out.data.length };
}
