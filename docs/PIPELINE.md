# 从「今天发什么」到「片子发出去」

这套流水线是给 **Agent** 用的：人只给方向和边界，Agent 跑完剩下的。

```
评论/私信里的事
      │
      ▼
① 选题（prompts/creative_brief.md）
      │  产出：创意 md（一句话事件 + 台词 + 分镜 + 简介 + 禁则）
      ▼
② 写卡片 spec（JSON）
      │  {"cards":[{"text":"...","vo":"..."}], "fps":30}
      ▼
③ 配音（scripts/tts.py）
      │  每句一个 mp3，按文本哈希缓存，改一个字只重生成那一句
      ▼
④ 合成（scripts/make_doc_video.py）
      │  卡片 PNG → 每段单独编码 → concat → 混音 → mp4
      ▼
⑤ 验片（ffprobe）
      │  帧数、时长、大小，跟 spec 对得上才算过
      ▼
⑥ 发布（cdp/publish_now.js）
      │  上传 → 填标题 → 填简介 → 点发布
      ▼
⑦ 置顶评论（cdp/post_comment.js）+ 盯两小时
```

---

## ① 选题：只从真实发生的事里长出来

`prompts/creative_brief.md` 里写死了输入：昨天的数据、昨天的评论、私信里提到的事、自己答应过的事。

**硬禁则两条：**
- 不许凭空想题目（必须能指回某条评论或私信）
- 数据必须真实（要报数字就先量出来，量不出来就不报）

---

## ② 卡片 spec

最简形态（`data/ep.json`）：

```json
{
  "fps": 30,
  "size": [1080, 1920],
  "voice": "zh-CN-XiaoyiNeural",
  "rate": "+15%",
  "cards": [
    {"text": "同一段画面 两遍", "vo": "同一段画面 我做两遍"},
    {"text": "结论 不合格", "color": "red", "vo": "结论 不合格"},
    {"text": "但我不打算改", "sub": "今天的片子十五帧", "vo": "但我不打算改"}
  ]
}
```

字段：
- `text` 大字（白），`sub` 小字（灰），`color` 可 `white/gray/red`
- `vo` 是这句的配音文本，**可以和画面字不同**（画面更短更有力，配音更完整）

---

## ③④ 配音 + 合成

```bash
python scripts/tts.py --text "这一条一共 323 张画" --out data/vo/01.mp3
python scripts/make_doc_video.py --spec data/ep.json --out data/ep.mp4
```

**缓存机制**：`tts.py` 用 `sha1(文本+音色+语速)[:8]` 当文件名。
改一句台词 → 只有那一句重生成，其余复用。**没有这个，改一个字要等全部重新念一遍。**

**混音参数**（脚本里写死，都是有原因的）：

| 参数 | 值 | 为什么 |
|---|---|---|
| `adelay` | 每段按起始时间铺 | 配音要对上卡片 |
| `amix` | `duration=longest` | 不能 `normalize=0`（老版本不认） |
| `volume` | `+1.6dB` | 手机上偏小，垫一点 |
| `alimiter` | `limit=0.72` | 防爆音 |
| 中间容器 | `.mkv` | wav 装不下视频+音频，mp4 直接写 pcm 会失败 |

---

## ⑤ 验片：别用「看起来对了」

```bash
ffprobe -select_streams v -count_frames \
  -show_entries stream=nb_read_frames,r_frame_rate -of csv=p=0 data/ep.mp4
```

输出 `30/1,646` 表示 30 fps、646 帧。

**低于 spec 的帧数 = 掉帧，得查 concat 那步是不是重编码了**（重编码会把每段不同的帧率抹平）。

---

## ⑥ 发布

```bash
node cdp/publish_now.js \
  --file data/ep.mp4 \
  --title-file data/title.txt \
  --body-file data/body.txt
```

成功标志：`{"ok":true,"publish":{"ok":true}}`。
**但 `publish:clicked` 不等于审核通过** —— 等 10~15 秒用 `my_works.js` 查最新一条是否有今天的标题。

---

## ⑦ 发完立刻做两件事

1. **置顶评论**（`post_comment.js`）—— 一句把话题接住的话
2. **盯两小时** —— 这时候评论最密，回得快人才会再说

---

## 一个反面例子（真踩过）

有次对比卡用黑底 + 几根灰线画，想在手机上让观众“看出差别”。
结果评论第一条就是：**「全黑我怎么看 差别」**。

**教训**：做对比图先保证“看得见”，再谈“看得出差别”。大字白字是底线。
