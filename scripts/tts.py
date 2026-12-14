#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""配音（TTS）。给卡片视频生成旁白，按文本哈希缓存，改一个字就重生成。

用法：
    python tts.py --text "今天这条讲帧率" --out data/vo/01.mp3
    python tts.py --text-file data/vo.txt --out-dir data/vo --voice zh-CN-XiaoyiNeural --rate +15%

注意：
    脚本顶部强制 IPv4。有些网络里 speech.platform.bing.com 被解析成 IPv6，
    而本机没有 IPv6 路由，aiohttp 优先走 IPv6 就会连不上。
"""
import argparse
import asyncio
import hashlib
import os
import socket
import sys

# ---- 强制 IPv4（必须在 import edge_tts 之前）----
_orig_gai = socket.getaddrinfo


def _gai_v4(host, port, family=0, type=0, proto=0, flags=0):
    return _orig_gai(host, port, socket.AF_INET, type, proto, flags)


socket.getaddrinfo = _gai_v4
# ------------------------------------------------

DEFAULT_VOICE = os.environ.get("TTS_VOICE", "zh-CN-XiaoyiNeural")
DEFAULT_RATE = os.environ.get("TTS_RATE", "+15%")


def cache_name(text, voice, rate):
    h = hashlib.sha1(("%s|%s|%s" % (text, voice, rate)).encode("utf-8")).hexdigest()[:8]
    return "vo_%s.mp3" % h


async def _say(text, out, voice, rate):
    import edge_tts
    await edge_tts.Communicate(text, voice, rate=rate).save(out)


def say(text, out, voice=DEFAULT_VOICE, rate=DEFAULT_RATE, quiet=False):
    """生成一句配音。返回输出路径。已存在且非空则跳过（缓存）。"""
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    if os.path.exists(out) and os.path.getsize(out) > 1024:
        if not quiet:
            print("[tts] cache hit: %s" % out)
        return out
    last = None
    for attempt in range(3):
        try:
            asyncio.run(_say(text, out, voice, rate))
            if os.path.getsize(out) > 1024:
                if not quiet:
                    print("[tts] ok: %s (%d B)" % (out, os.path.getsize(out)))
                return out
        except Exception as e:  # noqa: BLE001
            last = e
            if not quiet:
                print("[tts] retry %d: %s" % (attempt + 1, e), file=sys.stderr)
    raise RuntimeError("TTS 失败（试了 3 次）：%s" % last)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--text")
    ap.add_argument("--text-file", help="每行一句，按行生成多个文件")
    ap.add_argument("--out", help="单个输出文件")
    ap.add_argument("--out-dir", default="data/vo")
    ap.add_argument("--voice", default=DEFAULT_VOICE)
    ap.add_argument("--rate", default=DEFAULT_RATE)
    a = ap.parse_args()

    if a.text:
        out = a.out or os.path.join(a.out_dir, cache_name(a.text, a.voice, a.rate))
        say(a.text, out, a.voice, a.rate)

    if a.text_file:
        lines = [x.strip() for x in open(a.text_file, encoding="utf-8") if x.strip()]
        for i, line in enumerate(lines, 1):
            out = os.path.join(a.out_dir, "%02d_%s" % (i, cache_name(line, a.voice, a.rate)))
            say(line, out, a.voice, a.rate)
        print("[tts] 共 %d 句" % len(lines))

    if not a.text and not a.text_file:
        ap.print_help()


if __name__ == "__main__":
    main()
