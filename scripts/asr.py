# /// script
# dependencies = ["faster-whisper", "numpy"]
# ///
"""QQ 语音转写（入站语音 B 路）：只做 ASR，不抽帧、不碰视频。

和 video-watch skill 的 watch.py 共用依赖与模型缓存（~/.cache/faster-whisper），
但入口只服务一件事：把一段音频变成纯文本喂给模型。

    uv run --script asr.py <audio> --out DIR [--model small] [--language zh] [--ffmpeg PATH]

产物：DIR/transcript.txt（纯文本，无时间戳）与 DIR/meta.json（语种/时长/有效段数）。
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path


# 国内直连 huggingface.co 基本不通；先把下载端点指到镜像，万一本机没有权重，
# 也不会卡在网络超时上（2026-12-12 实测：small 缺 model.bin 时整条链路挂满 180s）。
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")


def _local_model_dir(name):
    """找已落盘的权重：先看 faster-whisper 缓存，再看 HF hub 快照。"""
    local = Path.home() / ".cache" / "faster-whisper" / name
    if (local / "model.bin").is_file():
        return str(local)
    hub = (Path.home() / ".cache" / "huggingface" / "hub"
           / ("models--Systran--faster-whisper-" + name) / "snapshots")
    if hub.is_dir():
        for snap in sorted(hub.iterdir(), key=lambda p: p.name):
            if (snap / "model.bin").is_file():
                return str(snap)
    return None


def resolve_model(name):
    """优先用已缓存的模型目录；缺失时退到 tiny，绝不让整条链路卡在下载上。"""
    if os.path.isdir(name):
        return name
    found = _local_model_dir(name)
    if found:
        return found
    alt = _local_model_dir("tiny") if name != "tiny" else None
    if alt:
        print("model '" + name + "' not cached; falling back to tiny (" + alt + ")", file=sys.stderr)
        return alt
    return name


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio")
    ap.add_argument("--out", required=True)
    ap.add_argument("--model", default="small")
    ap.add_argument("--language", default=None)
    ap.add_argument("--ffmpeg", default=None)
    ap.add_argument("--no-vad", dest="no_vad", action="store_true")
    ap.add_argument("--max-seconds", type=float, default=180.0)
    # 中文默认提示语：不写这句 Whisper 经常吐繁体/夹杂英文，写了自己会压成简体。
    ap.add_argument("--initial-prompt", default="\u4ee5\u4e0b\u662f\u666e\u901a\u8bdd\u7684\u53e5\u5b50\u3002")
    a = ap.parse_args()

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    ff = a.ffmpeg or "ffmpeg"
    # 统一先解成 16k mono float32：不让 faster-whisper 自己走 PyAV 解容器，
    # 不同版本组合在 SILK/AMR/opus 上经常炸（watch.py 用同一理由）。
    try:
        proc = subprocess.run(
            [ff, "-hide_banner", "-loglevel", "error", "-i", a.audio,
             "-vn", "-ac", "1", "-ar", "16000", "-t", str(a.max_seconds), "-f", "f32le", "-"],
            capture_output=True, timeout=a.max_seconds + 60)
    except FileNotFoundError:
        print("ffmpeg not found: " + str(ff), file=sys.stderr)
        return 3
    if proc.returncode != 0 or not proc.stdout:
        detail = (proc.stderr or b"").decode("utf-8", "replace")[:500]
        print(detail or "decode failed", file=sys.stderr)
        return 4

    import numpy as np
    audio = np.frombuffer(proc.stdout, dtype=np.float32)
    seconds = round(audio.size / 16000, 2)
    if audio.size < 16000 * 0.3:
        (out / "transcript.txt").write_text("", encoding="utf-8")
        (out / "meta.json").write_text(json.dumps(
            {"language": None, "seconds": seconds, "segments": 0, "reason": "too-short"},
            ensure_ascii=False), encoding="utf-8")
        return 0

    from faster_whisper import WhisperModel
    resolved = resolve_model(a.model)
    model = WhisperModel(resolved, device="cpu", compute_type="int8")
    language = a.language or None
    segments, info = model.transcribe(audio, vad_filter=not a.no_vad, language=language,
                                    initial_prompt=(a.initial_prompt or None))
    lines = []
    for seg in segments:
        text = (seg.text or "").strip()
        if not text:
            continue
        # Whisper 对音乐/静音会凭空编词（"You"、"Thank you"），靠它自己的置信度丢掉。
        if seg.no_speech_prob >= 0.6 or seg.avg_logprob <= -1.0:
            continue
        lines.append(text)
    text = " ".join(lines).strip()
    text = " ".join(text.split())
    (out / "transcript.txt").write_text(text, encoding="utf-8")
    (out / "meta.json").write_text(json.dumps(
        {"language": getattr(info, "language", None), "seconds": seconds,
         "segments": len(lines), "model": a.model,
         "modelResolved": Path(resolved).name if os.path.isdir(resolved) else resolved}, ensure_ascii=False), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
