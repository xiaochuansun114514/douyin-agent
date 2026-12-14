# -*- coding: utf-8 -*-
"""每日全自动：挑剧本 → 渲染 → 上传 → 到点发布 → 回主页

用法:
  python run_daily.py                    # 完整跑（20:00 发布）
  python run_daily.py --dry              # 只渲染，不发布
  python run_daily.py --script dy009.json  # 指定剧本
  python run_daily.py --at 20:00         # 指定发布时刻

状态文件: queue/_state.json  (记录已用剧本、发布结果)
"""
import os, sys, json, subprocess, argparse, shutil

# 2026-10-27 修：stdout 是 GBK 控制台时，日志里出现 utf-8 字符（如 \ufffd）
# 会抛 UnicodeEncodeError 把整个发布流程打死 —— 19:55 定时发布和 20:15 看门狗
# 两次都是这么失败的，视频当天没发出去。这里强制把标准输出改 utf-8 且永不因编码报错。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
os.environ.setdefault("PYTHONIOENCODING", "utf-8")
os.environ.setdefault("PYTHONUTF8", "1")

HERE = r"E:\claude\dy-agent"
CDP = os.path.join(HERE, "cdp")
QUEUE = os.path.join(HERE, "queue")
AGENT = r"E:\douyin\_agent"
STATE = os.path.join(QUEUE, "_state.json")
LOG = r"E:\douyin\每日运营日志.md"

PY = sys.executable
NODE = "node"


def log(msg):
    print(msg, flush=True)
    try:
        with open(os.path.join(AGENT, "auto_run.log"), "a", encoding="utf-8") as f:
            f.write("[%s] %s\n" % (__import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg))
    except Exception:
        pass


def load_state():
    if os.path.exists(STATE):
        try:
            return json.load(open(STATE, encoding="utf-8-sig"))
        except Exception:
            pass
    return {"used": [], "last": None}


def save_state(st):
    json.dump(st, open(STATE, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


def next_script():
    """按 priority 升序 + 文件名排序，找第一个没跑过的
    priority 越小越优先（情绪最强的先发）
    """
    st = load_state()
    used = set(st.get("used", []))
    files = [f for f in os.listdir(QUEUE) if f.endswith(".json") and not f.startswith("_")]
    items = []
    for f in files:
        pri = 99
        try:
            d = json.load(open(os.path.join(QUEUE, f), encoding="utf-8-sig"))
            pri = int(d.get("priority", 99))
        except Exception:
            pass
        items.append((pri, f))
    items.sort(key=lambda x: (x[0], x[1]))
    for pri, f in items:
        if f not in used:
            return f
    return None


def run(cmd, timeout=1800, cwd=None):
    log("RUN(cwd=%s) %s" % (cwd or HERE, " ".join(cmd)[:200]))
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                       timeout=timeout, cwd=cwd or HERE)
    out = (p.stdout or "") + (("\nSTDERR: " + p.stderr[-500:]) if p.stderr else "")
    return p.returncode, out.strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--script", default=None)
    ap.add_argument("--at", default="20:00")
    ap.add_argument("--dry", action="store_true")
    a = ap.parse_args()

    script = a.script or next_script()
    if not script:
        log("没有待用剧本，停止")
        print(json.dumps({"ok": False, "error": "no script in queue"}, ensure_ascii=False))
        return 1

    sp = os.path.join(QUEUE, script)
    sid = json.load(open(sp, encoding="utf-8-sig")).get("id", script[:-5])
    log("=== 开始 %s (%s) ===" % (sid, script))

    # 1) 渲染
    rc, out = run([PY, "daily_auto.py", "--script", sp])
    log("render rc=%d %s" % (rc, out[-300:]))
    render_fallback = False
    if rc != 0:
        # 2026-10-29 加：渲染失败不再直接放弃。
        # 常见原因是 edge-tts 连不上 bing（手机热点代理没开）。
        # 只要磁盘上已有这一条的成品（mp4 + 封面 + 标题 + 正文），就先发出去，别断更。
        _mp4 = os.path.join(AGENT, sid + ".mp4")
        _cov = os.path.join(AGENT, sid + "_cover.png")
        _ttl = os.path.join(AGENT, sid + "_title.txt")
        _bdy = os.path.join(AGENT, sid + "_body.txt")
        # 阈值要分开：mp4 是几 MB，标题/正文只有几十上百字节，
        # 之前统一用 1000 字节判断，把正常的 title/body 全当成缺失（2026-10-29 实测踩到）。
        _min_size = {_mp4: 300_000, _cov: 10_000, _ttl: 4, _bdy: 4}
        _need = [_mp4, _ttl, _bdy]
        _missing = [p for p in _need
                    if not os.path.exists(p) or os.path.getsize(p) < _min_size.get(p, 1000)]
        if _missing:
            log("渲染失败且素材不全，无法兜底：" + ", ".join(os.path.basename(m) for m in _missing))
            print(json.dumps({"ok": False, "stage": "render", "out": out[-500:],
                              "missing": [os.path.basename(m) for m in _missing]}, ensure_ascii=False))
            return 1
        log("渲染失败 → 用现成素材兜底发布（edge-tts 可能连不上 bing，检查手机热点代理）")
        render_fallback = True
        info = {}
    else:
        try:
            info = json.loads(out.splitlines()[-1])
        except Exception:
            info = {}

    mp4 = info.get("mp4") or os.path.join(AGENT, sid + ".mp4")
    cover = info.get("cover") or os.path.join(AGENT, sid + "_cover.png")
    title_txt = info.get("titleTxt") or os.path.join(AGENT, sid + "_title.txt")
    body_txt = info.get("bodyTxt") or os.path.join(AGENT, sid + "_body.txt")

    # 2026-10-29：兜底路径下 info 是空的，duration 会变成 None，
    # 导致「>39 秒不发」这条红线检查被静默跳过。这里直接从 mp4 量一次。
    if info.get("duration") is None and os.path.exists(mp4):
        try:
            _fp = os.path.join(HERE, "node_modules", "@ffprobe-installer", "win32-x64", "ffprobe.exe")
            _r = subprocess.run([_fp, "-v", "error", "-show_entries", "format=duration",
                                 "-of", "csv=p=0", mp4],
                                capture_output=True, text=True, errors="replace")
            if _r.stdout.strip():
                info["duration"] = round(float(_r.stdout.strip()), 2)
                log("兜底素材实测时长 %.2fs" % info["duration"])
        except Exception as _e:
            log("量 mp4 时长失败: %r" % (_e,))
    for p in (mp4, title_txt, body_txt):
        if not os.path.exists(p):
            print(json.dumps({"ok": False, "stage": "missing", "path": p}, ensure_ascii=False))
            return 1

    result = {"ok": True, "id": sid, "script": script, "mp4": mp4,
              "duration": info.get("duration"), "dry": a.dry}

    if a.dry:
        log("dry：不发布")
        print(json.dumps(result, ensure_ascii=False))
        return 0

    # 2) 发布（注意：op.js / publish_now.js 都在 cdp 子目录，cwd 必须是 cdp）
    # 2026-11-08 修：一次「上传超时」就把当天发布判死 —— dy013 20:05 挂在 file-set 之后，
    # 20:27 原样重试一次就秒级成功，说明是弱网抖动而不是逻辑错。
    # 上传是整条链最容易抖的一步，改成最多 3 次重试，失败先回主页复位再重来。
    import time as _time

    # 2026-11-11 修：超时重试会把同一条视频传两遍（dy016 就重复过）。
    # 重试前先问抖音：这个标题的作品是不是已经在了？在 → 判成功，不重传。
    def _uploaded_titles():
        try:
            rc, out = run([NODE, "my_works.js"], timeout=180, cwd=CDP)
            import json as _json
            i = out.find("{")
            d = _json.loads(out[i:]) if i >= 0 else {}
            return [ (w.get("desc") or "").strip() for w in (d.get("works") or []) ]
        except Exception:
            return []

    try:
        _want = io.open(title_txt, encoding="utf-8").read().strip()
    except Exception:
        _want = ""

    def _already_up():
        if not _want:
            return False
        key = _want[:12]
        return any(key and key in t for t in _uploaded_titles())

    pub_ok = False
    outs = []
    attempt = 0
    for attempt in range(1, 4):
        args = [NODE, "op.js", "dm", "--", NODE, "publish_now.js",
                "--file", mp4, "--title-file", title_txt, "--body-file", body_txt]
        if a.at:
            args += ["--at", a.at]
        rc, out = run(args, timeout=3600, cwd=CDP)
        log("publish try%d rc=%d %s" % (attempt, rc, out[-400:]))
        outs.append(out[-400:])
        pub_ok = '"ok":true' in out.replace(" ", "")
        if pub_ok:
            break
        if attempt < 3:
            # 先确认是不是其实已经传上去了（超时不代表失败）
            if _already_up():
                pub_ok = True
                result["publishDedup"] = "already-uploaded"
                log("publish: 超时但作品已在抖音上，判成功，不重传")
                break
            run([NODE, "op.js", "dm", "--", NODE, "back_home.js"], timeout=120, cwd=CDP)
            _time.sleep(20)
    out = "\n".join(outs)
    result["publish"] = pub_ok
    result["publishTries"] = attempt
    result["publishRaw"] = out[-400:]

    # 3) 回主页（恢复巡检）
    rc2, out2 = run([NODE, "op.js", "dm", "--", NODE, "back_home.js"], timeout=120, cwd=CDP)
    log("back rc=%d %s" % (rc2, out2[-150:]))
    result["backHome"] = "douyin.com" in out2

    # 4) 记状态
    # 2026-10-28 修：publish_now.js 发布成功后自己已经写过一次 _state.json，
    # 这里再 append 会重复（dy018 就进了两次 used）。改为：已在 used 里就不加。
    st = load_state()
    if pub_ok:
        used = st.setdefault("used", [])
        if script not in used:
            used.append(script)
        else:
            log("state: %s 已在 used 里（publish_now.js 已写过），跳过重复追加" % script)
        # 2026-10-28 修：以前只写 id/at/mp4，没有 date，
        # 导致 20:15 的发布看门狗没法判断「今天发过没有」，误判成没发。
        # 现在：如果 publish_now.js 已经为本剧本写了今天带 date 的记录，就保留它，
        # 只补缺失的 date/title；否则自己写一条完整的。
        import datetime as _dt
        _now = _dt.datetime.now()
        _today = _now.strftime("%Y-%m-%d")
        _prev = st.get("last") or {}
        _same_run = (_prev.get("date") == _today and str(_prev.get("id")) == str(sid))
        if _same_run:
            log("state: 今天的记录 publish_now.js 已写过，保留原记录（只补 date）")
            _prev.setdefault("date", _today)
            _prev.setdefault("title", "")
            st["last"] = _prev
        else:
            st["last"] = {
                "id": sid,
                "at": _now.strftime("%H:%M"),
                "mp4": mp4,
                "date": _today,
                "title": _prev.get("title") or "",
            }
        save_state(st)
        result["stateUpdated"] = True
    else:
        result["stateUpdated"] = False
    result["renderFallback"] = render_fallback
    if render_fallback:
        result["renderFallbackNote"] = "渲染失败，用现成素材发布的。检查手机热点代理是否开着。"
        result["ok"] = False

    print(json.dumps(result, ensure_ascii=False))
    return 0 if pub_ok else 1


if __name__ == "__main__":
    sys.exit(main())
