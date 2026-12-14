#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
asr.py —— 视频口播转文字（绕开 PyAV 版本坑）

背景（2026-11-09）：faster-whisper 1.2.1 内部调 av.open(..., metadata_errors=...)， 
但本机 Python 3.14 只能装 av 19，那参数已被删 → transcribe(路径) 直接崩。
解法：自己用 av 19 的接口把音轨解成 numpy（16k 单声道），再喂给模型，完全不走它的解码。

用法：
  python asr.py "E:\douyin\_agent\dy014.mp4" [--model small]
输出：JSON（text + 分段）
"""
import sys
import json
import argparse
import numpy as np

def decode_16k(path):
    import av
    from av.audio.resampler import AudioResampler
    with av.open(path) as c:
        if not c.streams.audio:
            raise RuntimeError('no audio stream')
        st = c.streams.audio[0]
        rs = AudioResampler(format='s16', layout='mono', rate=16000)
        chunks = []
        for frame in c.decode(st):
            for rf in rs.resample(frame):
                chunks.append(rf.to_ndarray().reshape(-1))
        for rf in rs.resample(None):
            chunks.append(rf.to_ndarray().reshape(-1))
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    a = np.concatenate(chunks).astype(np.float32) / 32768.0
    return a

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('path')
    ap.add_argument('--model', default='small')
    ap.add_argument('--lang', default='zh')
    ap.add_argument('--out', default='')   # 写 UTF-8 文件，避免管道编码把中文变问号
    ap.add_argument('--rm-src', action='store_true')  # 转写完删掉音频（老大要求：音频当临时文件）
    a = ap.parse_args()

    from faster_whisper import WhisperModel
    audio = decode_16k(a.path)
    model = WhisperModel(a.model, device='cpu', compute_type='int8')
    segs, info = model.transcribe(audio, language=a.lang, vad_filter=True, beam_size=5)
    rows = [{'t': round(s.start, 1), 'text': s.text.strip()} for s in segs]
    payload = json.dumps({
        'ok': True,
        'dur': round(info.duration, 1),
        'secs': round(len(audio) / 16000.0, 1),
        'text': ''.join(r['text'] for r in rows),
        'segs': rows,
    }, ensure_ascii=False)
    if a.rm_src:
        try:
            import os as _os
            _os.remove(a.path)
        except Exception:
            pass
    if a.out:
        with open(a.out, 'w', encoding='utf-8') as f:
            f.write(payload)
        print(json.dumps({'ok': True, 'out': a.out}))
    else:
        print(payload)

if __name__ == '__main__':
    main()
