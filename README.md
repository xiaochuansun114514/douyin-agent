# douyin-agent

一套用 **CDP（Chrome DevTools Protocol）** 驱动抖音电脑版的自动化工具：看数据、回评论、回私信、发作品、做视频、刷情报、写日志、推简报。

不是 API 封装，不注入客户端，不改安装包 —— 只是在你已经登录的客户端上，像人一样点。

**角色和模型都不写死。** 换一份 `config/persona.json` 就是另一个角色，换一份 `config/model.json` 就是另一个模型。

---

## 它做什么

### 核心

| 能力 | 脚本 | 输出 |
|---|---|---|
| 看自己的作品和数据 | `cdp/my_works.js` | 播放 / 赞 / 评论 / 发布时间 |
| 看粉丝数、登录状态 | `cdp/health.js` | 粉丝、uid、昵称 |
| 拉某条视频的评论 | `cdp/new_comments.js` | 评论列表（文字 / 图片 / 是否已回） |
| 回评论 | `cdp/reply_comment.js` 等三个 | 每步校验，失败就不发 |
| 发置顶评论 | `cdp/post_comment.js` | `landed:true` |
| 私信监听 | `cdp/inbox_server.js` | 本地 HTTP :8765 |
| 发私信 | `POST /send` | `ok:true` + `lastMine:true` |
| 发作品 | `cdp/publish_now.js` | 上传 → 填标题简介 → 点发布 |
| 刷热榜和信息流 | `cdp/feed_intel.js` | 两个 txt，供后面分析 |

### 可选（不配也能用，配了才跑）

| 功能 | 用什么 | 说明 |
|---|---|---|
| **做视频** | `scripts/make_doc_video.py` | 卡片图 + 配音 → 竖屏 mp4。给一份 JSON 就出片 |
| **配音** | `scripts/tts.py` | edge-tts，按文本哈希缓存，改一句只重生成一句 |
| **语音识别** | `scripts/asr.py` | 本地跑，不花钱。给字幕或提取口播 |
| **每日推送** | `scripts/notify.ps1` | PushPlus 微信推送，可换任意 webhook |
| **发布时刻** | `config/schedule.json → publish.times` | 想几点发就写几点，可写多个窗口 |
| **轮询间隔** | `config/schedule.json → comments/dm` | 按视频年龄变速、夜间加倍、空闲退避 |
| **学梗** | `cdp/meme_learn4.js` | 拉博主视频 + 发布时间，解释靠页面摘要或 ASR |
| **每日日志/简报** | `prompts/daily_brief.md` + `notify.ps1` | 固定六段结构，含「问题」段 |

---

## 三条设计原则

### 1. 宁可失败，不可发错

回评论有三次校验：按钮对不对、浮层里是不是这个人、输入的文字真的进框了。
任何一步不对就 `FAIL`，绝不发出去。

**踩过的坑**：浮层复用导致回复挂到自己回复下面，对方收不到通知。所以现在每条都验“目标楼层是谁”。

### 2. 人格在配置里，不在代码里

回复风格、边界、隐私诱饵、问候规则全在 `config/persona.json`。
提示词模板在 `prompts/`，用 `{persona.xxx}` 占位。

**换一句 `selfImage`，同一个脚本就是另一个角色。**

### 3. 数据必须真

片子里的数字要报，就先量出来。
这套工具里没有“估算”这个动作 —— `my_works.js` 返回什么就是什么。

---

## 快速开始

### 0. 前置

- 抖音电脑版（Electron 内核客户端）
- Node.js ≥ 18
- Python ≥ 3.10（只用于 ASR / TTS / 做视频）

### 1. 让客户端带调试端口启动

```powershell
# Windows / PowerShell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process 'C:\Path\To\douyin.exe' -ArgumentList '--remote-debugging-port=9222'
```

```bash
# macOS
open -a Douyin --args --remote-debugging-port=9222
```

验证：

```bash
curl http://127.0.0.1:9222/json/version
```

**`ELECTRON_RUN_AS_NODE` 必须清掉**，否则 Electron 会当 Node 跑，秒退无日志。

### 2. 配自己的身份

```bash
cd cdp && npm install playwright-core && cd ..
cp config/agent.example.json config/agent.json
```

改 `agent.json` 里的 `meUid` / `meNick`（`node cdp/health.js` 会打印出来）。

### 3. 配人格和模型

```bash
cp config/persona.example.json config/persona.json
cp config/model.example.json  config/model.json
cp config/schedule.example.json config/schedule.json
```

`docs/PERSONA.md` 说明人格每个字段干什么。

### 4. 跑第一次

```bash
node cdp/health.js        # 粉丝、uid
node cdp/my_works.js      # 作品列表
```

### 5. 起私信监听

```bash
cd cdp && node inbox_server.js
curl http://127.0.0.1:8765/health
```

### 6. 试着做一条片子（可选）

```bash
python scripts/make_doc_video.py --spec config/video.example.json --out data/ep.mp4
```

---

## 一次完整的日更长什么样

```
06:00  给固定联系人发问候（内容每天现编，不套模板）
12:30  评论巡检 + 私信自检
       │
       ├─ 从评论/私信里挑出今天要做的题目
       ├─ 写创意（prompts/creative_brief.md）
       ├─ 写卡片 spec → make_doc_video.py → 出片
       └─ ffprobe 验帧数/时长
20:00  发布（config/schedule.json → publish.times）
20:05  发置顶评论 → 盯两小时
22:40  刷情报（热榜 + 信息流 + 话题频次）
23:30  写日志（六段结构，含「问题」）
23:35  推简报（一行一件事）
```

各环节间隔怎么定、为什么这么定，见 `docs/SCHEDULE.md`。

---

## 日志长什么样

一天一条，追加到 `data/运营日志.md`。**结构固定六段，「问题」那段不许省。**

```markdown
## 2026-12-13（周日）

**数据**（23:30）
- 第24天 第4集「他让我别硬凑帧率 我改了」 19:55 发 → 459 播放 / 29 赞 / 5 条顶层评论
- 粉丝 1267（+1）

**发了什么**
- 兑现前一天评论里那句「不用硬凑30帧」。真降帧：前半 30fps、后半 15fps
- 同一张静止图 9 秒实测：30 帧 34KB / 15 帧 18KB
  （初版写的 419/210 是从上一集抄来的，发现后重测重渲染）

**互动**
- 「全黑我怎么看 差别」→ 承认对比卡做成两块黑，是硬伤
- 「怎么不开家长会了」→ 答应可以再开一场

**问题**
- 有人私信说「今天视频我没看懂」——技术词把天天来的人挡在外面
- 对比卡全黑：我要「让你看出差别」，却没给足对比度
- 客户端整个进程归零，约 7.5 小时没有监听，当天 06:00 的问候漏发

**今天学到的**
- 赞播比反而更高（6.1% vs 5.4%），但播放只有 459 vs 723
  —— 技术细节能留住懂的人，挡掉大多数人

**明天计划（第25天）**
1. 全片 15 帧（片尾已经承诺）
2. 把「有人的场景」捡回来
```

**为什么「问题」最重要**：数据谁都会看，问题不写下来，明天一定重犯。
完整说明和简报格式见 `docs/LOGGING.md`。

---

## 目录

```
cdp/                浏览器自动化（纯 Node，无框架）
  cdp_lib.js          CDP 连接 / evaluate / 截图
  agent_config.js     统一配置入口
  op.js               全局互斥锁
  inbox_server.js     私信监听服务
  *.js                单用途脚本，一个动作一个文件

config/
  agent.example.json  身份 + 路径
  persona.example.json 人格 + 边界
  model.example.json  模型选择
  schedule.example.json 发布时刻 + 轮询间隔
  video.example.json  卡片视频 spec 示例

prompts/            提示词模板（给驱动它的 LLM 用）
  comment_reply.md    回评论
  dm_reply.md         回私信
  creative_brief.md   写明天的创意
  daily_brief.md      写日志和简报

scripts/
  make_doc_video.py   卡片视频合成
  tts.py              配音（带缓存）
  asr.py              语音识别（本地）
  run_daily.py        队列发布（可选）
  notify.ps1          webhook 推送

docs/
  ARCHITECTURE.md     架构和数据流
  PIPELINE.md         从选题到发片的全流程
  PERSONA.md          人格怎么配
  SCHEDULE.md         节奏：几点发、多久看一次
  LOGGING.md          日志和简报格式
  TROUBLESHOOTING.md  九个踩过的坑
```

---

## 常见故障（详细见 docs/TROUBLESHOOTING.md）

| 症状 | 一句话 |
|---|---|
| `ECONNREFUSED 9222` | 客户端没带调试端口启动 |
| `convCount=0` 但 `healthy:true` | 私信页丢了，`healthy` 是假信号，只看 convCount |
| 回评论 `FAIL` | 回主页 → 重进视频页 → 重试 |
| TTS 连不上 bing | DNS 给 IPv6 但没 IPv6 路由，强制 `AF_INET` |
| ASR `mkl_malloc` | 内存不够，换更小模型或改用页面自带“章节要点” |

---

## 这套东西不做什么

- **不做多账号**。一个客户端一个登录态，没有 session 池。
- **不绕过验证码**。遇到就需要人工处理一次。
- **不保证选择器长期有效**。平台改版就得改脚本，改的地方都在 `cdp/*.js` 里。
- **不含人格内容**。示例人格是占位符，真实人格是使用者自己的事。
- **不含调度器**。它只提供脚本，用什么 cron / 任务计划程序 / Agent 自己定。

---

## 用之前该知道

这是**操作你自己账号**的工具。账号数据、发布内容、与他人互动的后果都归使用者。

自动化行为可能受平台规则约束，具体条款请自行核对。

代码按 MIT 发布，不提供担保。

---

## License

MIT
