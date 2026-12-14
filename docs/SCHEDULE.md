# 节奏：什么时候发、什么时候看、什么时候推

全部在 `config/schedule.json` 里改，不用动代码。

---

## 1. 发布时刻（可选）

```json
"publish": {
  "times": ["12:30", "20:00"],
  "timezone": "Asia/Shanghai",
  "minGapMinutes": 60,
  "skipIfStateIsToday": true
}
```

- `times` 可以写一个，也可以写多个窗口
- 到点先检查三件事，任一不过就跳过：
  1. `data/hold_publish.txt` 里有没有今天日期（停发日）
  2. `state.json` 的 `last.date` 是不是今天（防重复）
  3. `my_works.js` 最新一条标题是不是今天要发的（可能已经在传）
- `minGapMinutes` 防止“补发”和“到点发”撞在一起发两条

**为什么留两个窗口**：一条在中午发、一条在晚上发，数据能互相参照；只发一条时中午的窗口自动跳过。

---

## 2. 评论轮询间隔（按视频年龄变速）

```json
"intervalByAge": [
  {"maxHours": 2,   "seconds": 300},
  {"maxHours": 6,   "seconds": 600},
  {"maxHours": 24,  "seconds": 1200},
  {"maxHours": 9999,"seconds": 2400}
]
```

**逻辑**：刚发的两小时内每 5 分钟看一次（这时候评论最密），过了一天降到 40 分钟。

**夜间加倍**：`nightMultiplier: 2` —— 半夜没人评论，没必要按白天频率跑。

**空闲退避**（专门对付深夜）：
```json
"idleBackoff": {"zeroStreakSteps": [1800, 3600], "resetOnNewComment": 1200}
```
夜间连续 N 次都没新评论 → 间隔拉到 30 分钟、再拉到 60 分钟；
**一旦来了新评论，立刻回到 20 分钟**，别把夜里那套带进白天。

---

## 3. 私信轮询间隔

跟评论同一套表，**但更急**：私信是有人在等，评论可以晚点回。

```json
"dm": {
  "intervalByAge": [...],
  "selfCheckTimes": ["12:30", "20:30"],
  "healthCheck": {"everyMinutes": 20}
}
```

**`selfCheckTimes` 是单独的两轮**：不是巡检，是专门查“有消息但监听没报给我”。
两次足够：中午一次、晚上一次，漏报当天就能发现。

**`healthCheck` 每次顺手看 `convCount`**：
`convCount=0` 说明私信页丢了，这时 `/health` 还会假报 `healthy:true` —— 只信 convCount。

---

## 4. 每天固定动作

```json
"daily": {
  "greeting": {"times": ["06:00"], "varyDaily": true},
  "intel":    {"time": "22:40"},
  "log":      {"time": "23:30"},
  "brief":    {"time": "23:35", "channel": "wechat"}
}
```

顺序有讲究：
- **22:40 刷情报** → 睡前知道外面在流行什么
- **23:30 写日志** → 当天数字还热着，写下来不用回忆
- **23:35 推送** → 日志写完立刻发出去，人不用等

---

## 5. 怎么真的跑起来

这套仓库**不含调度器**，它只提供脚本。调度用系统自带的即可：

**Windows（任务计划程序）**
```powershell
schtasks /create /tn "dy-publish-2000" /tr "powershell -File C:\repo\scripts\run_daily.py --at 20:00" /sc daily /st 20:00
```

**Linux / macOS（cron）**
```cron
0 20 * * * cd /repo && node cdp/publish_now.js --file data/ep.mp4 --title "..."
*/20 * * * * cd /repo && node cdp/my_works.js > /dev/null
```

**或者交给驱动它的 Agent**（推荐）：把 `schedule.json` 读进去，由 Agent 自己决定下一步做什么。这样间隔是“可解释的”，不是死板的 cron。
