#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""做卡片视频：每张卡一张静态图 + 一句配音，按时间轴拼起来。

用法：
    python make_doc_video.py --spec data/ep01.json --out data/ep01.mp4

spec 格式（最简）：
{
  "fps": 30,
  "size": [1080, 1920],
  "voice": "zh-CN-XiaoyiNeural",
  "rate": "+15%",
  "cards": [
    {"text": "第一张大字", "vo": "第一张的配音"},
    {"text": "第二张", "sub": "小一号的灰字", "vo": "第二张的配音"},
    {"text": "结论不合格", "color": "red", "vo": "结论不合格"}
  ]
}

需要 ffmpeg / ffprobe：
    设 FFMPEG / FFPROBE 环境变量，或把二进制放进 PATH。
    没设时会尝试常见的默认位置。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tts import say  # noqa: E402

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:
    print("需要 Pillow：pip install pillow", file=sys.stderr)
    raise

BG = (8, 8, 10)
WHITE = (255, 255, 255)
GRAY = (138, 138, 138)
RED = (217, 58, 43)
COLORS = {"white": WHITE, "gray": GRAY, "red": RED}

FONT_CANDIDATES = [
    os.environ.get("FONT_PATH", ""),
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\msyh.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
]


def find_font():
    for p in FONT_CANDIDATES:
        if p and os.path.exists(p):
            return p
    raise RuntimeError("找不到中文字体，请用 FONT_PATH 指定一个 .ttc/.ttf")


def find_bin(name, env):
    p = os.environ.get(env) or shutil.which(name)
    if p and os.path.exists(p):
        return p
    raise RuntimeError("找不到 %s，请设 %s 环境变量" % (name, env))


FFMPEG = find_bin("ffmpeg", "FFMPEG")
FFPROBE = find_bin("ffprobe", "FFPROBE")


def dur(path):
    r = subprocess.run([FFPROBE, "-v", "error", "-show_entries", "format=duration",
                        "-of", "default=nw=1:nk=1", path], capture_output=True, text=True, check=True)
    return float(r.stdout.strip())


def render_card(idx, card, size, font_path, workdir):
    W, H = size
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    f_big = ImageFont.truetype(font_path, int(W * 0.071))
    f_sub = ImageFont.truetype(font_path, int(W * 0.046))

    text = card.get("text", "")
    if text:
        w = d.textlength(text, font=f_big)
        d.text(((W - w) / 2, H / 2 - int(W * 0.06)), text, font=f_big,
               fill=COLORS.get(card.get("color", "white"), WHITE))

    sub = card.get("sub", "")
    if sub:
        w = d.textlength(sub, font=f_sub)
        d.text(((W - w) / 2, H / 2 + int(W * 0.05)), sub, font=f_sub,
               fill=COLORS.get(card.get("color_sub", "gray"), GRAY))

    p = os.path.join(workdir, "c%02d.png" % idx)
    img.save(p)
    return p


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--spec", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--workdir", default=None)
    ap.add_argument("--min-seconds", type=float, default=2.4, help="每张卡最短停留秒数")
    ap.add_argument("--pad", type=float, default=0.8, help="配音后留的呼吸时间")
    a = ap.parse_args()

    spec = json.load(open(a.spec, encoding="utf-8"))
    cards = spec["cards"]
    fps = int(spec.get("fps", 30))
    size = spec.get("size", [1080, 1920])
    voice = spec.get("voice", "zh-CN-XiaoyiNeural")
    rate = spec.get("rate", "+15%")

    workdir = a.workdir or os.path.join(os.path.dirname(os.path.abspath(a.out)), "_build")
    os.makedirs(workdir, exist_ok=True)
    font_path = find_font()

    # 1) 配音 + 时长
    segs, voices = [], []
    for i, c in enumerate(cards):
        wav = os.path.join(workdir, "v%02d.wav" % i)
        mp3 = os.path.join(workdir, "v%02d.mp3" % i)
        say(c.get("vo", ""), mp3, voice, rate)
        subprocess.run([FFMPEG, "-y", "-v", "error", "-i", mp3, "-ar", "48000", "-ac", "1", wav], check=True)
        voices.append(wav)
        segs.append(max(a.min_seconds, dur(wav) + a.pad))

    # 2) 每张卡单独编码
    parts = []
    for i, c in enumerate(cards):
        png = render_card(i, c, size, font_path, workdir)
        p = os.path.join(workdir, "seg%02d.mp4" % i)
        subprocess.run([FFMPEG, "-y", "-v", "error", "-loop", "1", "-i", png,
                        "-t", "%.3f" % segs[i], "-vf", "fps=%d,format=yuv420p" % fps,
                        "-c:v", "libx264", "-preset", "medium", "-crf", "20", p], check=True)
        parts.append(p)

    # 3) 拼接
    lst = os.path.join(workdir, "list.txt")
    with open(lst, "w", encoding="utf-8") as f:
        for p in parts:
            f.write("file '%s'\n" % p.replace("\\", "/"))
    silent = os.path.join(workdir, "silent.mp4")
    subprocess.run([FFMPEG, "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst,
                    "-c", "copy", silent], check=True)

    # 4) 混音
    starts, t = [], 0.0
    for s in segs:
        starts.append(t)
        t += s
    filt, ins = [], []
    for i, wav in enumerate(voices):
        ins += ["-i", wav]
        filt.append("[%d:a]adelay=%d|%d[a%d]" % (i + 1, int(starts[i] * 1000), int(starts[i] * 1000), i))
    amix = "".join("[a%d]" % i for i in range(len(voices)))
    filt.append("%samix=inputs=%d:duration=longest[pre]" % (amix, len(voices)))
    filt.append("[pre]volume=+1.6dB,alimiter=limit=0.72,aresample=48000[out]")

    mixed = os.path.join(workdir, "mixed.mkv")
    subprocess.run([FFMPEG, "-y", "-v", "error", "-i", silent] + ins +
                   ["-filter_complex", ";".join(filt), "-map", "0:v", "-map", "[out]",
                    "-t", "%.3f" % t, "-c:v", "copy", "-c:a", "pcm_s16le", mixed], check=True)

    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    subprocess.run([FFMPEG, "-y", "-v", "error", "-i", mixed, "-c:v", "copy",
                    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", a.out], check=True)

    probe = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v", "-count_frames",
                            "-show_entries", "stream=nb_read_frames,r_frame_rate",
                            "-of", "csv=p=0", a.out], capture_output=True, text=True).stdout.strip()
    print(json.dumps({"out": a.out, "duration": round(t, 3), "size": os.path.getsize(a.out),
                      "fps": fps, "probe": probe}, ensure_ascii=False))


if __name__ == "__main__":
    main()
