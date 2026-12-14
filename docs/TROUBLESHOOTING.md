# 故障排查

> 这些坑都踩过，按顺序试。

## 1. `ECONNREFUSED 127.0.0.1:9222`

抖音客户端没开或没带调试端口。

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process 'C:\Path\To\douyin.exe' -ArgumentList '--remote-debugging-port=9222'
# 等 4~45 秒
Invoke-RestMethod http://127.0.0.1:9222/json/version
```

**`ELECTRON_RUN_AS_NODE` 必须清掉**，否则 Electron 会当 Node 跑，秒退且无日志。

## 2. `convCount=0` 但 `/health` 说 healthy

私信页丢了。`/health` 的 `healthy` 是假信号，**只看 `convCount`**。

```bash
node _chat_reload.js        # 不行再往下
node _open_chat_nav.js      # 若返回 BLANK（about:blank）先等 10~15 秒
```

**这一条很关键：`_open_chat_nav` 返回 BLANK 不代表失败**，页面在加载，等 10 秒 `convCount` 会自己从 0 → 45 → 82。

等还不行，重启监听：

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*inbox_server*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Process node -ArgumentList "inbox_server.js" -WorkingDirectory "<repo>\cdp" -WindowStyle Hidden
```

## 3. 客户端整个消失（进程数 0）

最常见原因：系统更新、手动关闭、崩溃。

**影响**：监听跟着死，早安/巡检全停。

**恢复顺序**（照抄）：
```
启动 douyin.exe（带 9222）→ 等 CDP 就绪
重启 inbox_server → conv 45 → 等 15 秒 → 82
```
**恢复后第一件事：补发当天漏掉的问候**，并说明原因。

## 4. 回评论返回 `FAIL` 或 `threadOk:false`

九成是页面坐久了。

```
back_home.js → 等 5 秒 → goto_video.js --aweme <id> → 等 8~10 秒 → 重试
```

**不要在原页面硬重试三次以上。**

## 5. `landed:true` 不等于发成功

发评论/私信只认：
- 评论：`threadOk:true`，再用评论接口查 `reply_comment_total` 是否 +1
- 私信：`ok:true` + `lastMine:true`

## 6. TTS 报 `Cannot connect to host speech.platform.bing.com`

DNS 把域名解析成 IPv6，而本机没 IPv6 路由，aiohttp 优先走 IPv6 就失败。

在任何用到 edge-tts 的脚本顶部加：

```python
import socket
_orig = socket.getaddrinfo
def _gai_v4(host, port, family=0, type=0, proto=0, flags=0):
    return _orig(host, port, socket.AF_INET, type, proto, flags)
socket.getaddrinfo = _gai_v4
```

## 7. ASR 报 `mkl_malloc: failed to allocate memory`

内存不够（哪怕还有 4GB）。**重试没用，换做法：**

- 优先找视频页的「章节要点」（抖音部分视频自带内容摘要，能直接读）
- 或换成更小的模型 / 加 `OMP_NUM_THREADS=1`

## 8. 发布后 `my_works` 里没有新作品

`publish_now.js` 报 `publish:clicked` 不等于审核通过。等 10~15 秒后查：

```bash
node my_works.js   # 最新一条 desc 是否含今天的标题
```

## 9. 评论数对不上

`my_works` 的 `comment` 字段是**评论总数（含作者回复和二级评论）**；
评论接口返回的是**顶层评论**。两个数字差一倍是正常的，不是漏回。
