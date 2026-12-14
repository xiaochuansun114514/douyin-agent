#!/usr/bin/env node
'use strict';
/**
 * inbox_server.js —— 常驻私信监听服务（抖音 /chat 弹窗）  v3
 *
 * v2（2026-11-23 按老板口径重做）：
 *   「判断是否要回」是调用方的事；本服务只负责「有新消息了，这是谁、说了什么」。
 *   - 持久化水位 _inbox_state.json：每个 cid 记住 lastSeenMsgKey / handled / handledAt / action
 *   - GET /events   只返回「末条消息 key 变了且没 ack 过」的新事件（通常 0~3 条）
 *   - POST /ack     {cid, msgKey, action:"replied"|"skip"} → 这条消息永远不再出现
 *   - 触发方式：页面里装 MutationObserver，DOM 变了才通过 CDP binding 通知主进程算一次；
 *              30s 兜底轮询（客户端重启后 observer 会丢，靠它自愈）
 *   - 同一个人连发多条只报最后一条 + count:N
 *
 * 硬约束：
 *   - 只挂 /chat?isPopup=1；绝不 Page.reload 任何页面
 *   - 不注入真实鼠标/滚轮，一律 JS 合成 PointerEvent / MouseEvent；打字只用 Input.insertText
 *   - CDP 断开每 5s 重连，进程不退出
 *   - 端口 8765，占用则 8766，写 _inbox.port
 *
 * 页面数据来源（实测）：
 *   window.conversationStore.conversationMap / strangerConversationMap
 *   conv.myLastMessage / lastVisibleMessage / lastMessage（取 createdAt 最大的一条）
 *   ★ last.isMyMessage 不可靠（会把对方末条报成 true）→ 以 last.sender === 我的 uid 为准
 *   conv.unreadCount 常年 0 不可靠 → 未读以 DOM 红点 [class*="ConversationItemUnReadCount"] 为准
 *   昵称：window.userInfoStore.getUserBySecUidAsync(secUid).nickname（缓存命中 0ms）
 *   DOM 行顺序 === getFilteredConversationIdList()
 *
 * 用法：
 *   node inbox_server.js            # 常驻
 *   node inbox_server.js --once     # 只跑一次 tick，打印事件后退出（调试）
 *
 * v3（2026-11-23 修 5 个实测 bug + 2 处防护；校验逻辑抽到 inbox_validate.js 以便纯函数回归）：
 *   ① /send 硬上限 300 字：> 300 → 400，不进发送链路（MAX_TEXT_CHARS）
 *   ② /send 缺 cid / body 不是 JSON 对象（含 null/数组）→ 400 并说明字段，不再 500
 *   ③ /ack 不带 msgKey → 默认取该 cid 当前事件（events → items，必要时现 tick 一次）→ 200
 *   ④ /refresh 进陌生人箱读完 → 退箱 → setCurConversation 恢复原会话；leave.ok=true + 恢复后的 cur
 *   ⑤ health.strangersRefreshedAt 在 refreshStrangers 的 finally 里写，/refresh 一返回就能读到
 *   ⑥ /send 支持 "dryRun": true → 定位 + 打字 + 清空草稿，绝不点发送，返 sent:false
 *   ⑦ 每次真发写 _inbox_send_log.jsonl {at,cid,name,text,msgKey}
 *
 * v3.1（2026-11-23 统一清理机制接进来，老板口径「日志记录都要有时间上限」）：
 *   ⑧ 内置滚动：每 6 小时跑一次 inbox_rotate.js，只处理它自己的几个文件 ——
 *        _inbox.jsonl / _inbox_send_log.jsonl 保留最近 2000 行；
 *        _inbox_state.json 只删 handled=true 且 handledAt 超 30 天的 cids 条目；
 *        _inbox_server.log / _inbox_stdout.log 超 7 天清空，_inbox_errors.log 超 30 天清空；
 *        另有体积上限兜底（服务日志 8MB / 错误日志 4MB，超了只留尾部）；
 *        cdp 目录下其它产物一概不碰（那些归 cleanup_old.ps1）。
 *      环境变量：INBOX_ROLL_HOURS（默认 6）/ INBOX_KEEP_LINES / INBOX_ACK_DAYS / INBOX_LOG_DAYS。
 *
 * v3.2（2026-11-23 store-empty 自愈；起因是当天真实事故：/health 报
 *      healthy:false issues:["store-empty"]，但 chatTarget/CDP/watchdog 全正常，
 *      手跑 _reopen_chat.js 才从 conv 0 → 45。服务只会报，不会自己修，这里补上）：
 *   ⑨ store-empty（convCount===0 且 chatTarget 为真）连续 INBOX_HEAL_STREAK（默认 3）次 tick →
 *      自动「重开私信弹窗」：Page.navigate 该 target 到 CHAT_URL（chat 页允许导航）→ 等 8s 重新取 store
 *      → 还空且 url 仍含 /chat 才 Page.reload（视频页一律不 reload）→ 等 10s 复查（再多给 12s 宽限）。
 *   ⑩ 每轮自愈落一行 `HEAL store-empty {"try":n,"before":0,"after":45}` 到 _inbox_errors.log；
 *      /health 增 heal:{attempts,lastHealAt,lastHealResult,...}。
 *   ⑪ healthy 的口径改了：store-empty 不再一发现就置 false —— 自愈失败才 false，自愈成功即恢复 true。
 *   ⑫ 只操作 chat 那个 target：先看它的 url，不是 /chat（被导航到 /video/、/jingxuan）就先导航回来；
 *      reload 前再核一次 url 含 /chat，避免把视频页 reload 掉。
 *
 * v3.3（2026-11-23 /send 打不到「陌生人消息」折叠框里的会话；起因是真实 500：
 *      {"ok":false,"reason":"cid-not-in-list","convCount":69,"cur":"fold_box_id"} ——
 *      什金（isStranger:true）在折叠框里，/events 读得到，/send 只在主列表找行就直接失败）：
 *   ④-b /send 的 open 加兜底：主列表 getFilteredConversationIdList() 找不到 cid →
 *      ① 进陌生人框（refreshStrangerConversationList + enterStrangerBox，同 refreshStrangers）
 *      ② 在 .conversationStrangerConversationListlistWrapper 里按 displayStrangerConversationIdList
 *         的下标点行（纯 JS 合成事件；箱子里 setCurConversation 无效，只能点行）
 *      ③ 点开后确认 curConversationId === cid 且输入框就绪才继续走原发送链路
 *      ④ 无论成败都退箱：exitStrangerBox(beforeCur) → 仍停在 fold_box_id/空 cur 时 F_LAND_MAIN 点回真会话
 *      ⑤ 响应增 via:"stranger-box" | "list" 和 cur（退箱落点），便于排查
 *      顺序对齐保护：displayStrangerConversationIdList 长度 != 渲染行数 一律不点（防点错人）；
 *      发送期间（含启动 25s 那次）暂停陌生人刷新（refresh 会进/退箱，与兜底互踩界面）；
 *      refreshStrangers 的收尾也换成 restoreAfterStranger：取完箱子不再把 cur 停在 fold_box_id。
 *   ⑥ 补 dryRun 的草稿残留：清输入框 ≠ 清草稿仓，draftStore.deleteDraft(cid) 要等防抖保存那拍再删/重删。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  MAX_TEXT_CHARS, SEND_LOG_NAME, textLen,
  validateSend, validateAck,
} = require('./inbox_validate.js');
// ⑧ 每 6 小时滚动自己的日志/流水/水位（只管 _inbox* 这几个文件，绝不碰 cdp 其它产物）
const { startRoller } = require('./inbox_rotate.js');

// ───────────────────────── 配置 ─────────────────────────
const CDP_BASE = (process.env.CDP_ENDPOINT || 'http://127.0.0.1:9222').replace(/\/+$/, '');
const OUT_DIR = process.env.INBOX_OUT_DIR || 'data';
const OUT_JSON = path.join(OUT_DIR, '_inbox.json');
const OUT_JSONL = path.join(OUT_DIR, '_inbox.jsonl');
const STATE_FILE = path.join(OUT_DIR, '_inbox_state.json');
const SEND_LOG = path.join(OUT_DIR, SEND_LOG_NAME);   // ⑦ 真发流水（只记真正发出去的）
const HERE = __dirname;
const PID_FILE = path.join(HERE, '_inbox.pid');
const PORT_FILE = path.join(HERE, '_inbox.port');
const LOG_FILE = path.join(HERE, '_inbox_server.log');
const PORTS = [8765, 8766];

const FALLBACK_MS = Number(process.env.INBOX_FALLBACK_MS || 30000);   // 30s 兜底轮询
const STRANGER_MS = Number(process.env.INBOX_STRANGER_MS || 300000);  // 5min 陌生人刷新
const RECONNECT_MS = 5000;
const ME_UID = 'YOUR_UID';
const ME_NICK = 'YOUR_NICKNAME';
const EVAL_TIMEOUT = 20000;
const MIN_TICK_GAP = 900;      // 通知抖动节流
// ⑥ /dryrun 不带 text 时用来验证输入链路的占位正文（打完会清空，绝不发送）
const DRYRUN_TEXT = '[dryrun] 测试打字，不发送';
const ONCE = process.argv.includes('--once');

// ───────────────────────── 工具 ─────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  if (!ONCE) {
    try { console.log(line); } catch (e) {}
    try {
      if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 4 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
      fs.appendFileSync(LOG_FILE, line + '\r\n', 'utf8');
    } catch (e) {}
  }
}

function ensureDir(dir) { try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {} }

function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8'); fs.renameSync(tmp, file); }
  catch (e) { log('write json failed', String(e.message || e)); }
}

function appendJsonl(file, obj) { try { fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8'); } catch (e) {} }

const md5_12 = (s) => crypto.createHash('md5').update(String(s)).digest('hex').slice(0, 12);

// ───────────────────────── 状态 ─────────────────────────
const state = {
  startedAt: Date.now(),
  connected: false,
  chatTarget: false,
  targetId: '',            // ⑫ 记住 chat target 的 id：自愈时要确认「只动这一个 target」
  targetTitle: '',
  targetUrl: '',
  lastTickAt: 0,
  lastTickOk: false,
  lastTickMs: 0,
  lastError: '',
  convCount: 0,
  unread: 0,
  items: [],
  events: [],
  storeVia: '',
  cur: '',
  inStrangerBox: false,
  domMapped: 0,
  observer: '',            // ok | installed | no-list | none
  strangersRefreshedAt: 0,
  strangersRefreshedIso: '',   // ⑤ 显式存 ISO：health 只读这一个字段，避免「读时还是 0」
  strangersOk: null,           // 最近一次 refres 是否成功
  strangersLastTryAt: 0,
  strangerBusy: false,         // 防两次 refresh 并发互相覆盖
  strangersError: '',
  strangerRows: [],
  sendBusy: false,
  sendLogCount: 0,         // ⑦ 本进程真发条数
  tickBusy: false,
  connectBusy: false,
  tickTimer: null,
  notifyCount: 0,
  healthy: true,
  port: 0,
  pid: process.pid,
};

// 水位：{"version":2,"updatedAt":"...","cids":{cid:{lastSeenMsgKey,handled,handledAt,action}}}
let store = { version: 2, updatedAt: '', cids: {} };

function loadState() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (j && typeof j === 'object' && j.cids && typeof j.cids === 'object') {
      store = { version: 2, updatedAt: j.updatedAt || '', cids: j.cids };
    }
  } catch (e) { /* 首次运行没有文件 */ }
}
function saveState() {
  store.updatedAt = new Date().toISOString();
  writeJsonAtomic(STATE_FILE, store);
}
function ackRecord(cid, msgKey, action, extra = {}) {
  store.cids[cid] = {
    lastSeenMsgKey: String(msgKey),
    handled: true,
    handledAt: new Date().toISOString(),
    action,
    ...extra,
  };
  saveState();
}

// ───────────────────── 异常记录（只写本地日志 + health 标 unhealthy，不推送、不打扰人） ─────────────────────
// 规则：CDP 连续连不上 / 弹窗长时间找不到 / 会话条数掉 0 → 只落 _inbox_errors.log，状态里标 unhealthy。
const ERR_FILE = path.join(OUT_DIR, '_inbox_errors.log');
const issues = new Map(); // kind -> { since, detail }
const alertState = { connectFails: 0, noTargetSince: 0, zeroStreak: 0 };

function writeErr(kind, detail, tag) {
  const line = `[${new Date().toISOString()}] ${tag}\t${kind}\t${JSON.stringify(detail).slice(0, 400)}`;
  try { fs.appendFileSync(ERR_FILE, line + '\r\n', 'utf8'); } catch (e) {}
  log('异常', tag, kind, JSON.stringify(detail).slice(0, 200));
}

function raiseIssue(kind, detail = {}) {
  if (!issues.has(kind)) { issues.set(kind, { since: Date.now(), detail }); writeErr(kind, detail, 'RAISE'); }
  else issues.get(kind).detail = detail;
  state.healthy = false;
}

function clearIssue(kind) {
  if (issues.has(kind)) { issues.delete(kind); writeErr(kind, {}, 'CLEAR'); }
  state.healthy = issues.size === 0;
}

// ─────────────── 同生共死：抖音没了，服务自己退（每 30s 探一次，连续 3 次 ≈ 90s） ───────────────
// 「活着」= 抖音进程存在 且 CDP /json/list 可达。任一不成立记一次失败；
// 连续 INBOX_WATCHDOG_MAX_FAILS 次失败 → _inbox_errors.log 写 `EXIT douyin-gone` → process.exit(0)。
// 这样就算有人直接关掉抖音（不走 douyin_close.ps1），也不会留个空转进程。
const WATCHDOG_MS = Number(process.env.INBOX_WATCHDOG_MS || 30000);            // 自检间隔
const WATCHDOG_MAX_FAILS = Number(process.env.INBOX_WATCHDOG_MAX_FAILS || 3);  // 连续失败阈值
const DOUYIN_PROC = process.env.DOUYIN_PROC || 'douyin.exe';
const watchdog = {
  everySec: Math.round(WATCHDOG_MS / 1000),
  maxFails: WATCHDOG_MAX_FAILS,
  checks: 0,
  fails: 0,
  lastAt: 0,
  last: 'idle',                    // idle | alive | gone | exit
  lastDetail: null,                // { procAlive, cdpOk }
  runMode: process.env.INBOX_RUN_MODE || 'unknown',   // vbs | wmi | hidden
  exitAt: 0,
};

// 跑一条外部命令并收 stdout（windowsHide，绝不闪窗口）；任何异常都不抛，只返回 {ok:false}
function runCapture(file, args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    let child = null;
    const done = (r) => {
      if (settled) return;
      settled = true;
      try { if (child && !child.killed) child.kill(); } catch (e) {}
      resolve(r);
    };
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) { return done({ ok: false, error: String((e && e.message) || e) }); }
    const to = setTimeout(() => done({ ok: false, error: 'timeout' }), timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.on('error', (e) => { clearTimeout(to); done({ ok: false, error: String((e && e.message) || e) }); });
    child.on('close', (code) => { clearTimeout(to); done({ ok: true, code, out }); });
  });
}

// 抖音进程在不在：tasklist 比 Get-Process/WMI 轻（约 60ms）。
// 返回 true/false；查询本身失败返回 null —— 环境异常不当作「已退出」，改由 CDP 兜底。
async function douyinProcessState() {
  const r = await runCapture('tasklist.exe', ['/FI', 'IMAGENAME eq ' + DOUYIN_PROC, '/FO', 'CSV', '/NH'], 10000);
  if (!r.ok || typeof r.out !== 'string' || !r.out.trim()) return null;
  const name = DOUYIN_PROC.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^"' + name + '"', 'im').test(r.out);
}

async function cdpReachable() {
  try {
    const res = await fetch(CDP_BASE + '/json/list', { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return false;
    await res.text();
    return true;
  } catch (e) { return false; }
}

async function watchdogProbe() {
  watchdog.checks += 1;
  watchdog.lastAt = Date.now();
  const [procAlive, cdpOk] = await Promise.all([douyinProcessState(), cdpReachable()]);
  const alive = procAlive === null ? cdpOk : (procAlive && cdpOk);
  watchdog.lastDetail = { procAlive, cdpOk };
  if (alive) {
    if (watchdog.fails > 0) log(`自检恢复：抖音在（fails ${watchdog.fails}→0）`);
    watchdog.fails = 0;
    watchdog.last = 'alive';
    return { alive: true, fails: 0 };
  }
  watchdog.fails += 1;
  watchdog.last = 'gone';
  log(`自检 ${watchdog.fails}/${WATCHDOG_MAX_FAILS}：探不到抖音（proc=${procAlive} cdp=${cdpOk}）`);
  if (watchdog.fails >= WATCHDOG_MAX_FAILS) {
    watchdog.last = 'exit';
    watchdog.exitAt = Date.now();
    writeErr('douyin-gone', {
      fails: watchdog.fails, procAlive, cdpOk, proc: DOUYIN_PROC, cdp: CDP_BASE,
      uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
    }, 'EXIT douyin-gone');
    log(`EXIT douyin-gone 连续${watchdog.fails}次探不到抖音/CDP，服务自杀退出 pid=${process.pid}`);
    try { if (cdp) cdp.close(); } catch (e) {}
    try { fs.unlinkSync(PID_FILE); } catch (e) {}
    process.exit(0);
  }
  return { alive: false, fails: watchdog.fails };
}

// ───────────── 自愈：store-empty（会话数掉 0）→ 自己重开私信弹窗，不再等人跑 _reopen_chat.js ─────────────
// 口径（2026-11-23 真实事故）：/health 报 healthy:false issues:["store-empty"]，conv 0，但
// chatTarget:true / CDP 通 / watchdog.last:"alive"；手跑 _reopen_chat.js 后 conv 0 → 45。
// 触发：convCount===0 且 chatTarget 为真，连续 HEAL_STREAK（默认 3）次 tick。
// 动作（只动 /chat 这个 target，视频页绝不 reload）：
//   ① target 的 url 不含 /chat（被导航到 /video/、/jingxuan 等）→ 先 Page.navigate 回 CHAT_URL（导航安全）
//   ② Page.navigate 该 target 到 CHAT_URL → 等 HEAL_WAIT_NAV_MS（默认 8s）内反复取 store
//   ③ 还空 → 只有当前 url 仍含 /chat 才 Page.reload（视频页跳过）→ 等 HEAL_WAIT_RELOAD_MS（默认 10s）
//      之后再纯等待 HEAL_EXTRA_MS（默认 12s）宽限，不做多余动作
//   ④ 每轮写 `HEAL store-empty {"try":n,"before":0,"after":45}` 到 _inbox_errors.log
//   ⑤ 成功 → clearIssue('store-empty')、healthy 回 true、重装 binding/observer 并刷一次 tick；
//      失败 → raiseIssue('store-empty')、healthy:false；间隔 HEAL_MIN_GAP_MS（默认 120s）后自动再试
const CHAT_URL = process.env.INBOX_CHAT_URL || 'https://www.douyin.com/chat?isPopup=1';
const HEAL_STREAK = Math.max(1, Number(process.env.INBOX_HEAL_STREAK || 3));
const HEAL_WAIT_NAV_MS = Number(process.env.INBOX_HEAL_WAIT_NAV_MS || 8000);
const HEAL_WAIT_RELOAD_MS = Number(process.env.INBOX_HEAL_WAIT_RELOAD_MS || 10000);
const HEAL_EXTRA_MS = Number(process.env.INBOX_HEAL_EXTRA_MS || 12000);
const HEAL_MIN_GAP_MS = Number(process.env.INBOX_HEAL_MIN_GAP_MS || 120000);

const heal = {
  attempts: 0,          // 真正执行过的自愈次数（进程内累计）
  lastHealAt: 0,
  lastHealIso: '',
  lastHealResult: null, // { ok, try, before, after, navigated, reload, urlBefore, urlAfter, steps, ms, at }
  running: false,
  lastSkip: '',
};

// ⑫ 首页地址判断：只有 url 里带 /chat 才算「在私信页」
const isChatUrl = (u) => /\/chat(\?|$|\/)/.test(String(u || ''));
const numOr = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

// 轻量 store 探测：不碰 tickBusy，导航/reload 后可以安全地反复调
const F_STORE = String.raw`(() => {
  const names = ["conversationStore","__conversationStore","conversationStoreInstance","imConversationStore","chatConversationStore"];
  let st = null, via = "";
  for (const n of names) { try { const v = window[n]; if (v && typeof v === "object" && v.conversationMap) { st = v; via = "window." + n; break; } } catch (e) {} }
  if (!st) { try { const k = window.__inbox_store_key; const v = k ? window[k] : null; if (v && v.conversationMap) { st = v; via = "cache:" + k; } } catch (e) {} }
  const r = { ok: false, url: "", ready: "", conv: -1, mapSize: -1, rows: 0, via };
  try { r.url = String(location.href); } catch (e) {}
  try { r.ready = String(document.readyState || ""); } catch (e) {}
  try { r.rows = document.querySelectorAll('[class*="conversationConversationItemwrapper"]').length; } catch (e) {}
  if (!st) return r;
  try { r.mapSize = st.conversationMap.size; } catch (e) {}
  try {
    const fl = st.getFilteredConversationIdList();
    r.conv = Array.isArray(fl) ? fl.length : (fl && typeof fl.length === "number" ? fl.length : r.mapSize);
  } catch (e) { r.conv = r.mapSize; }
  if (!(r.conv >= 0)) r.conv = r.mapSize;
  r.ok = true;
  return r;
})()`;

async function probeStore(timeout = 12000) {
  try {
    const r = await evalPage(F_STORE, { awaitPromise: false, timeout });
    return r || { ok: false, conv: -1, url: '' };
  } catch (e) {
    return { ok: false, conv: -1, url: '', error: String((e && e.message) || e).slice(0, 160) };
  }
}

// 在 ms 预算内反复取 store：一有会话就立刻返回，省时间
async function waitStore(ms, stepMs = 1200) {
  const t0 = Date.now();
  let last = null;
  for (;;) {
    last = await probeStore();
    if (numOr(last && last.conv, 0) > 0) return Object.assign({}, last, { waitedMs: Date.now() - t0 });
    const left = ms - (Date.now() - t0);
    if (left <= 0) return Object.assign({}, last || {}, { waitedMs: Date.now() - t0 });
    await sleep(Math.min(stepMs, Math.max(300, left)));
  }
}

async function navigateChat(tag) {
  if (!cdp || !cdp.alive) throw new Error('cdp not alive');
  await cdp.send('Page.navigate', { url: CHAT_URL }, 15000);
  log(`自愈：Page.navigate → ${CHAT_URL}`, tag || '');
  return { ok: true, url: CHAT_URL, tag: tag || '' };
}

// 自愈结束（成功）后把 binding / observer 装回去，并刷一次完整状态
async function resyncAfterHeal() {
  const r = { binding: false, observer: '' };
  try { await cdp.send('Runtime.addBinding', { name: '__inboxNotify' }, 8000); r.binding = true; } catch (e) {}
  try {
    const o = await evalPage(F_OBSERVE, { awaitPromise: false });
    r.observer = o && o.installed ? 'ok' : (o && o.hasNotify ? 'waiting-list' : 'no-binding');
    state.observer = r.observer;
  } catch (e) { r.observer = 'error: ' + String((e && e.message) || e).slice(0, 80); }
  try { await tick('heal'); } catch (e) {}
  return r;
}

async function healStoreEmpty(reason) {
  const t0 = Date.now();
  const n = ++heal.attempts;
  const out = {
    try: n, before: numOr(state.convCount, 0), after: 0, ok: false,
    reason: reason || '', steps: [], navigated: 0, reload: false,
    urlBefore: '', urlAfter: '', ms: 0,
  };
  let p = null;
  try {
    const pre = await probeStore();
    out.urlBefore = String((pre && pre.url) || state.targetUrl || '');
    out.before = Math.max(0, numOr(pre && pre.conv, out.before));

    // ① 不在私信页（/video/、/jingxuan 等）→ 先导航回 /chat?isPopup=1（导航安全，绝不 reload 陌生页面）
    let didNav = false;
    if (!isChatUrl(out.urlBefore)) {
      out.steps.push('pre-nav:not-chat');
      await navigateChat('pre');
      out.navigated++;
      didNav = true;
      await sleep(1200);
    }

    // ② chat 页允许导航：重开私信弹窗（① 已经导航过就不要再叠一次，免得白等两个加载周期）
    if (!didNav) {
      await navigateChat('reopen');
      out.navigated++;
      out.steps.push('navigate');
    } else {
      out.steps.push('navigate(pre)');
    }
    p = await waitStore(HEAL_WAIT_NAV_MS);
    out.steps.push('probe1:' + numOr(p && p.conv, -1));
    out.urlAfter = String((p && p.url) || out.urlAfter || '');

    if (numOr(p && p.conv, 0) <= 0) {
      // ②b 导航后跑歪了（又不在 /chat）→ 再导一次，绝不对非 chat 页 reload
      if (!isChatUrl(out.urlAfter)) {
        out.steps.push('renav:not-chat');
        await navigateChat('pre2');
        out.navigated++;
        p = await waitStore(HEAL_WAIT_NAV_MS);
        out.steps.push('probe1b:' + numOr(p && p.conv, -1));
        out.urlAfter = String((p && p.url) || out.urlAfter || '');
      }
      // ③ 仍空：只有 url 含 /chat 才 reload
      if (numOr(p && p.conv, 0) <= 0) {
        if (isChatUrl(out.urlAfter)) {
          await cdp.send('Page.reload', { ignoreCache: false }, 15000);
          out.reload = true;
          out.steps.push('reload');
          log('自愈：Page.reload /chat（不是视频页）', `try=${n}`);
          p = await waitStore(HEAL_WAIT_RELOAD_MS);
          out.steps.push('probe2:' + numOr(p && p.conv, -1));
          out.urlAfter = String((p && p.url) || out.urlAfter || '');
          if (numOr(p && p.conv, 0) <= 0 && HEAL_EXTRA_MS > 0) {
            p = await waitStore(HEAL_EXTRA_MS);      // 纯等待宽限，不再额外动作
            out.steps.push('probe3:' + numOr(p && p.conv, -1));
            out.urlAfter = String((p && p.url) || out.urlAfter || '');
          }
        } else {
          out.steps.push('reload-skip:not-chat');
        }
      }
    }

    out.after = Math.max(0, numOr(p && p.conv, 0));
    out.ok = out.after > 0;

    if (out.ok) {
      // ⑤ 自愈成功：恢复 healthy + 重装 binding/observer
      state.convCount = out.after;
      state.storeVia = String((p && p.via) || state.storeVia || '');
      state.targetUrl = out.urlAfter || CHAT_URL;
      alertState.zeroStreak = 0;
      clearIssue('store-empty');
      out.resync = await resyncAfterHeal();
      log('自愈成功 store-empty', `try=${n} ${out.before}→${out.after}`);
    } else {
      // 自愈失败才置 unhealthy
      raiseIssue('store-empty', {
        convCount: 0, healTry: n, healSteps: out.steps.slice(-4), url: out.urlAfter,
      });
      log('自愈失败 store-empty', `try=${n} after=${out.after}`, out.steps.join(','));
    }
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 200);
    out.ok = false;
    raiseIssue('store-empty', { convCount: 0, healTry: n, healError: out.error });
    log('自愈异常 store-empty', out.error);
  } finally {
    out.ms = Date.now() - t0;
    heal.lastHealAt = Date.now();
    heal.lastHealIso = new Date(heal.lastHealAt).toISOString();
    heal.lastHealResult = {
      ok: !!out.ok, try: n, before: out.before, after: out.after,
      navigated: out.navigated, reload: out.reload,
      urlBefore: out.urlBefore, urlAfter: out.urlAfter,
      steps: out.steps, ms: out.ms, error: out.error || '',
      at: heal.lastHealIso,
    };
    // ④ 每轮自愈动作都落一行（与 RAISE/CLEAR 同一格式：时间戳 + 标签 + kind + JSON）
    writeErr('store-empty', {
      try: n, before: out.before, after: out.after, ok: !!out.ok,
      reload: out.reload, navigated: out.navigated, steps: out.steps.slice(-4),
    }, 'HEAL');
  }
  return out;
}

function kickHeal(reason) {
  if (heal.running) { heal.lastSkip = 'running'; return false; }
  if (!(state.connected && state.chatTarget && cdp && cdp.alive)) {
    heal.lastSkip = 'no-target';
    return false;
  }
  if (heal.lastHealAt && (Date.now() - heal.lastHealAt) < HEAL_MIN_GAP_MS) {
    heal.lastSkip = 'gap';
    return false;
  }
  heal.lastSkip = '';
  heal.running = true;
  log(`自愈启动 store-empty（${reason || 'tick'}）第 ${heal.attempts + 1} 次`);
  healStoreEmpty(reason)
    .catch((e) => log('自愈未捕获', String((e && e.message) || e)))
    .finally(() => { heal.running = false; });
  return true;
}

// ───────────────────────── 最小 CDP 客户端 ─────────────────────────
class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.alive = true;
    this.onclose = null;
    this.onEvent = null;
    this.ready = new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('ws open timeout')), 6000);
      this.ws.addEventListener('open', () => { clearTimeout(to); resolve(); });
      this.ws.addEventListener('error', (e) => { clearTimeout(to); reject(new Error('ws error: ' + (e.message || e.type))); });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch (e) { return; }
      if (!msg.id) {
        if (this.onEvent && msg.method) { try { this.onEvent(msg.method, msg.params || {}); } catch (e) {} }
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.to);
      if (msg.error) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result);
    });
    this.ws.addEventListener('close', () => {
      this.alive = false;
      for (const p of this.pending.values()) { clearTimeout(p.to); p.reject(new Error('ws closed')); }
      this.pending.clear();
      if (this.onclose) { try { this.onclose(); } catch (e) {} }
    });
  }

  async send(method, params = {}, timeout = EVAL_TIMEOUT) {
    await this.ready;
    if (!this.alive) throw new Error('ws not alive');
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => {
      const to = setTimeout(() => { this.pending.delete(id); reject(new Error('cdp timeout: ' + method)); }, timeout);
      this.pending.set(id, { resolve, reject, to });
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return result;
  }

  close() { this.alive = false; try { this.ws.close(); } catch (e) {} }
}

let cdp = null;

async function evalPage(expression, { awaitPromise = true, timeout = EVAL_TIMEOUT } = {}) {
  if (!cdp || !cdp.alive) throw new Error('not connected');
  const out = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture: true }, timeout);
  if (out.exceptionDetails) {
    const d = (out.exceptionDetails.exception && out.exceptionDetails.exception.description) || out.exceptionDetails.text;
    throw new Error('page eval: ' + String(d).slice(0, 300));
  }
  return out.result ? out.result.value : undefined;
}

// ───────────────────────── 目标发现 / 连接 ─────────────────────────
async function findChatTarget() {
  const res = await fetch(CDP_BASE + '/json/list', { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error('json/list HTTP ' + res.status);
  const list = await res.json();
  const pages = list.filter((t) => t.type === 'page');
  let t = pages.find((x) => /\/chat\?isPopup=1/.test(x.url || ''));
  if (!t) t = pages.find((x) => /\/chat(\?|$)/.test(x.url || ''));
  if (!t) t = pages.find((x) => /chat/i.test(x.title || ''));
  return t || null;
}

async function connect() {
  if (state.connectBusy) return false;
  state.connectBusy = true;
  try {
    const t = await findChatTarget();
    if (!t || !t.webSocketDebuggerUrl) {
      state.chatTarget = false; state.connected = false;
      state.lastError = 'chat target not found';
      if (!alertState.noTargetSince) alertState.noTargetSince = Date.now();
      if (Date.now() - alertState.noTargetSince > 5 * 60 * 1000) {
        raiseIssue('chat-target-missing', { forMinutes: Math.round((Date.now() - alertState.noTargetSince) / 60000) });
      }
      return false;
    }
    const c = new CDP(t.webSocketDebuggerUrl);
    await c.ready;
    await c.send('Runtime.enable', {}, 8000).catch(() => {});
    c.onEvent = (method, params) => {
      if (method === 'Runtime.bindingCalled' && params && params.name === '__inboxNotify') {
        state.notifyCount++;
        scheduleTick('dom');
      }
    };
    c.onclose = () => {
      state.connected = false;
      state.lastError = 'ws closed (客户端重启?)';
      log('CDP 断开，5s 后重连');
      if (cdp === c) cdp = null;
    };
    cdp = c;
    state.connected = true;
    state.chatTarget = true;
    alertState.connectFails = 0;
    alertState.noTargetSince = 0;
    clearIssue('cdp-unreachable');
    clearIssue('chat-target-missing');
    state.targetTitle = t.title || '';
    state.targetUrl = t.url || '';
    state.targetId = t.id || '';
    state.lastError = '';
    try { await c.send('Runtime.addBinding', { name: '__inboxNotify' }, 8000); } catch (e) {}
    log('已连接 /chat', JSON.stringify(t.title || ''), t.url);
    return true;
  } catch (e) {
    state.connected = false;
    state.lastError = 'connect: ' + String(e.message || e);
    alertState.connectFails++;
    if (alertState.connectFails >= 3) raiseIssue('cdp-unreachable', { fails: alertState.connectFails, error: state.lastError });
    if (cdp) { try { cdp.close(); } catch (err) {} cdp = null; }
    return false;
  } finally {
    state.connectBusy = false;
  }
}

// ───────────────────────── 页面侧脚本 ─────────────────────────
// 1) 装 MutationObserver：只在会话列表 DOM 变化时通过 binding 叫醒主进程
const F_OBSERVE = String.raw`(() => {
  const listSel = '.conversationConversationListwrapper, [class*="conversationConversationListwrapper"]';
  const bind = () => { try { if (typeof window.__inboxNotify === 'function') window.__inboxNotify('tick'); } catch (e) {} };
  const install = () => {
    const target = document.querySelector(listSel);
    if (!target) return false;
    if (window.__inbox_obs && window.__inbox_obsTarget === target && window.__inbox_obsAlive) return true;
    try { if (window.__inbox_obs) window.__inbox_obs.disconnect(); } catch (e) {}
    const obs = new MutationObserver(() => {
      if (window.__inbox_timer) return;
      window.__inbox_timer = setTimeout(() => { window.__inbox_timer = null; bind(); }, 700);
    });
    obs.observe(target, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    window.__inbox_obs = obs;
    window.__inbox_obsTarget = target;
    window.__inbox_obsAlive = true;
    return true;
  };
  const ok = install();
  if (!ok) {
    try { if (window.__inbox_obs) window.__inbox_obs.disconnect(); } catch (e) {}
    window.__inbox_obsAlive = false;
    const boot = new MutationObserver(() => {
      if (install()) { try { boot.disconnect(); } catch (e) {} window.__inbox_booted = true; }
    });
    window.__inbox_obs = boot;
    window.__inbox_obsTarget = null;
    try { boot.observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
  }
  return { installed: ok, hasNotify: typeof window.__inboxNotify === 'function', booted: !!window.__inbox_booted };
})()`;

// 2) 采集：store 优先，DOM 补未读/行名；算 msgKey + 连发条数
const F_COLLECT = String.raw`(async () => {
  const ME_UID = __ME_UID__;
  const T0 = Date.now();
  const out = { ok: false, notes: [] };
  const norm = (s) => String(s == null ? "" : s).replace(/\u200b/g, "").replace(/\s+/g, " ").trim();
  const fnv = (s) => { let h = 2166136261 >>> 0; const str = String(s); for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return ("00000000" + h.toString(16)).slice(-8); };
  const timeOf = (d) => { try { return (d instanceof Date) ? d.getTime() : (Number(d) || Date.parse(String(d)) || 0); } catch (e) { return 0; } };

  // —— 拿 conversationStore：常见全局名 → 上次缓存的名字 → 扫 window 自身属性
  let st = null, via = "";
  const cands = ["conversationStore", "__conversationStore", "conversationStoreInstance", "imConversationStore", "chatConversationStore"];
  for (const n of cands) {
    try { const v = window[n]; if (v && typeof v === "object" && v.conversationMap) { st = v; via = "window." + n; break; } } catch (e) {}
  }
  if (!st) {
    try { const k = window.__inbox_store_key; const v = k ? window[k] : null; if (v && v.conversationMap) { st = v; via = "cache:" + k; } } catch (e) {}
  }
  if (!st) {
    let ks = []; try { ks = Object.keys(window); } catch (e) { out.notes.push("window-keys-fail"); }
    for (const k of ks) {
      let v; try { v = window[k]; } catch (e) { continue; }
      if (!v || typeof v !== "object") continue;
      try {
        if (v.conversationMap && typeof v.refreshStrangerConversationList === "function") {
          st = v; via = "scan:" + k; try { window.__inbox_store_key = k; } catch (e) {} break;
        }
      } catch (e) {}
    }
  }
  out.via = via;
  if (!st) out.reason = "no-store";
  const nickCache = (window.__inbox_nick = window.__inbox_nick || {});
  const uis = window.userInfoStore || {};
  const me = (() => { try { return String((uis.curLoginUserInfo || {}).uid || ""); } catch (e) { return ""; } })();

  const items = [];
  const seen = new Set();
  const order = [];
  let fl = [];
  let strMap = null, convMap = null;
  if (st) {
    convMap = st.conversationMap;
    strMap = st.strangerConversationMap || null;
    try { fl = st.getFilteredConversationIdList().map(String); } catch (e) { out.notes.push("filtered-fail"); }
    for (const cid of fl) { if (!seen.has(cid)) { seen.add(cid); order.push(cid); } }
    for (const m of [convMap, strMap]) {
      if (!m) continue;
      try { for (const cid of m.keys()) { const k = String(cid); if (!seen.has(k)) { seen.add(k); order.push(k); } } } catch (e) {}
    }
  }

  const dbg = { withLast: 0, isMineTrue: 0, isMineFalse: 0, noLast: 0, tailCalls: 0 };
  if (st) {
    for (const cid of order) {
      let c = null;
      try { c = convMap.get(cid) || (strMap && strMap.get(cid)) || null; } catch (e) {}
      if (!c) continue;
      let isStranger = false;
      try { isStranger = !!(strMap && strMap.has && strMap.has(cid)); } catch (e) {}
      let unread = 0;
      try { unread = Math.max(0, Number(c.unreadCount || 0) || 0); } catch (e) {}

      // 末条：myLastMessage / lastVisibleMessage / lastMessage 里取 createdAt 最大的一条
      let last = null;
      try {
        const ms = [c.myLastMessage, c.myLastVisibleMessage, c.lastMessage, c.lastVisibleMessage].filter(Boolean);
        let best = -1;
        for (const m of ms) { const t = timeOf(m.createdAt); if (t >= best) { best = t; last = m; } }
      } catch (e) {}

      let isMine = null, text = "", type = "", tms = 0, sender = "", msgKey = "", mid = "";
      if (last) {
        dbg.withLast++;
        // ★ isMyMessage 不可靠（实测把对方末条报成 true）→ sender 优先
        try {
          const snd = String(last.sender || "");
          sender = snd;
          if (snd) isMine = (snd === me);
          else isMine = (typeof last.isMyMessage === "boolean") ? last.isMyMessage : null;
        } catch (e) {}
        if (isMine === true) dbg.isMineTrue++; else if (isMine === false) dbg.isMineFalse++;
        try { type = String(last.type || ""); } catch (e) {}
        try { const pc = last.parsedContent; if (pc) text = norm(pc.text || pc.description || ""); } catch (e) {}
        if (!text) { try { if (typeof last.content === "string") { const j = JSON.parse(last.content); text = norm(j.text || j.description || ""); } } catch (e) {} }
        if (!text) text = type === "110" ? "[卡片]" : (type && type !== "7" ? "[" + type + "]" : "");
        tms = timeOf(last.createdAt);
        try { mid = String(last.serverId || last.messageId || last.msgId || last.id || ""); } catch (e) {}
        if (!mid) { try { mid = String(last.ext && (last.ext.server_message_id || last.ext.serverMessageId) || ""); } catch (e) {} }
        msgKey = mid ? ("sid:" + mid) : ("h:" + fnv(tms + "|" + sender + "|" + String(text).slice(0, 20)));
      } else dbg.noLast++;

      // 对方连发几条：从尾部往前数（仅对「末条是对方」的会话调用，控制开销）
      let tailCount = 1;
      if (isMine === false) {
        try {
          dbg.tailCalls++;
          const l = c.getMessageList() || [];
          let n = 0;
          for (let i = l.length - 1; i >= 0 && n < 99; i--) {
            const s = String(l[i].sender || "");
            if (s === me) break;
            n++;
          }
          if (n > 0) tailCount = n;
        } catch (e) {}
      }

      let peer = "", sec = "";
      try { peer = String(c.toParticipantUserId || ""); } catch (e) {}
      try { sec = String(c.toParticipantSecUserId || ""); } catch (e) {}

      items.push({ cid, isStranger, unread, isMine, lastText: text.slice(0, 120), lastTime: tms, type, sender, peer, sec, msgKey, tailCount, name: nickCache[cid] || "" });
    }
  }
  out.dbg = dbg;

  // —— DOM：行名 / 红点；只有 store 拿不到时才当主数据
  const rows = [...document.querySelectorAll('[class*="conversationConversationItemwrapper"]')];
  const w = document.querySelector('.conversationConversationListwrapper');
  const scrollTop = w ? Math.round(w.scrollTop) : -1;
  const wrapperW = w ? Math.round(w.getBoundingClientRect().width) : 0;
  const domRows = rows.map((r) => {
    const titleEl = r.querySelector('[class*="conversationConversationItemtitle"]') || r.querySelector('[class*="Itemtitle"]');
    const name = titleEl ? norm(String(titleEl.innerText || "").split("\n")[0]) : "";
    let badge = 0;
    const badgeEl = r.querySelector('[class*="ConversationItemUnReadCount"]') || r.querySelector('[class*="unreadCountBad"]');
    if (badgeEl) { const m = String(badgeEl.innerText || badgeEl.textContent || "").match(/\d+/); if (m) badge = Number(m[0]); }
    const descEl = r.querySelector('[class*="ConversationItemDescleft"]') || r.querySelector('[class*="ConversationItemDesc"]');
    return { name, badge, desc: norm(descEl ? descEl.innerText : "").slice(0, 60) };
  });

  const cur = st ? String(st.curConversationId || "") : "";
  const inStrangerBox = cur === "stranger_box_id" || (st && st.isStrangerFilterActive === true);

  let domMapped = 0;
  if (scrollTop <= 6 && fl.length && domRows.length) {
    let domList = fl;
    if (inStrangerBox) {
      try {
        const sfl = st.getFilteredStrangerConversationList ? st.getFilteredStrangerConversationList() : [];
        const mapped = sfl.map((x) => (typeof x === "string" ? x : String((x && (x.conversationId || x.id)) || "")));
        domList = (mapped.length && mapped.every((x) => /^0:/.test(x))) ? mapped : [];
      } catch (e) { domList = []; }
    }
    if (domList.length) {
      for (let i = 0; i < domRows.length && i < domList.length; i++) {
        const cid = String(domList[i]);
        if (!/^0:/.test(cid)) continue;
        const it = items.find((x) => x.cid === cid);
        if (!it) continue;
        if (domRows[i].name) it.domName = domRows[i].name;
        if (domRows[i].badge > it.unread) it.unread = domRows[i].badge;
        domMapped++;
      }
    }
  }
  if (!st) {
    domRows.forEach((d, i) => {
      items.push({
        cid: "dom:" + i, isStranger: inStrangerBox, unread: d.badge, isMine: d.desc ? true : null,
        lastText: d.desc, lastTime: 0, type: "dom", sender: "", peer: "", sec: "",
        msgKey: "dom:" + i + ":" + fnv(d.name + "|" + d.desc), tailCount: 1, name: d.name, domName: d.name,
      });
    });
    out.notes.push("dom-only");
  }

  // —— 昵称：先补「末条是对方」的，再补前几行；每次上限 14 次
  const resolveNick = async (cid) => {
    if (nickCache[cid]) return nickCache[cid];
    const it = items.find((x) => x.cid === cid);
    const sec = it ? it.sec : "";
    if (!sec || typeof uis.getUserBySecUidAsync !== "function") return "";
    try {
      const p = uis.getUserBySecUidAsync(sec);
      const u = await Promise.race([p, new Promise((res) => setTimeout(() => res(null), 1500))]);
      const n = u && (u.nickname || u.nick_name);
      if (n) { nickCache[cid] = norm(n); return nickCache[cid]; }
    } catch (e) {}
    return "";
  };
  const need = items.filter((x) => !x.name && !x.domName && x.isMine === false).slice(0, 8)
    .concat(items.filter((x) => !x.name && !x.domName).slice(0, 6));
  for (const it of need) { const n = await resolveNick(it.cid); if (n) it.name = n; }

  for (const it of items) {
    if (!it.name) it.name = it.domName || "";
    if (!it.name) it.name = it.peer ? "#" + String(it.peer).slice(-6) : it.cid;
  }

  out.ok = true;
  out.me = me;
  out.cur = cur;
  out.inStrangerBox = inStrangerBox;
  out.convCount = fl.length;
  out.mapSize = (convMap ? convMap.size : 0) + (strMap ? strMap.size : 0);
  out.strangerSize = strMap ? strMap.size : -1;
  try { out.unreadTotal = Number(st.getFilteredUnreadCount()) || 0; } catch (e) { out.unreadTotal = 0; }
  out.wrapperW = wrapperW;
  out.scrollTop = scrollTop;
  out.domRows = domRows.length;
  out.domMapped = domMapped;
  out.items = items;
  out.ms = Date.now() - T0;
  return out;
})()`;

// 3) 陌生人刷新（只调页面方法，不导航）
const F_STRANGER_REFRESH = String.raw`(async () => {
  const st = window.conversationStore || null;
  const r = { ok: false, called: false };
  if (!st || typeof st.refreshStrangerConversationList !== "function") { r.err = "no refreshStrangerConversationList"; return r; }
  try {
    r.called = true;
    const p = st.refreshStrangerConversationList();
    if (p && p.then) { r.awaited = true; await Promise.race([p, new Promise((res) => setTimeout(() => res("timeout"), 5000))]); }
  } catch (e) { r.err = String(e && e.message || e).slice(0, 160); }
  await new Promise((res) => setTimeout(res, 600));
  r.strangerSize = st.strangerConversationMap ? st.strangerConversationMap.size : -1;
  r.ok = !r.err;
  return r;
})()`;

const F_STRANGER_ENTER = String.raw`(async () => {
  const st = window.conversationStore;
  const r = { before: String(st.curConversationId || "") };
  try { const p = st.enterStrangerBox(); if (p && p.then) await Promise.race([p, new Promise((res) => setTimeout(res, 3000))]); } catch (e) { r.enterErr = String(e.message || e).slice(0, 120); }
  await new Promise((res) => setTimeout(res, 900));
  r.cur = String(st.curConversationId || "");
  const rows = [...document.querySelectorAll('[class*="conversationConversationItemwrapper"]')];
  r.rows = rows.map((el) => {
    const t = el.querySelector('[class*="conversationConversationItemtitle"]') || el.querySelector('[class*="Itemtitle"]');
    let badge = 0;
    const b = el.querySelector('[class*="ConversationItemUnReadCount"]');
    if (b) { const m = String(b.innerText || "").match(/\d+/); if (m) badge = Number(m[0]); }
    const title = String(t ? t.innerText : "").replace(/\s+/g, " ").trim();
    return { name: title.split(" ")[0].slice(0, 24), badge };
  });
  return r;
})()`;

// 已在陌生人箱里时直接读行（别人已经进去了，别再 enter 一次，减少界面抖动）
const F_STRANGER_ROWS = String.raw`(async () => {
  const st = window.conversationStore || {};
  const rows = [...document.querySelectorAll('[class*="conversationConversationItemwrapper"]')];
  const out = rows.map((el) => {
    const t = el.querySelector('[class*="conversationConversationItemtitle"]') || el.querySelector('[class*="Itemtitle"]');
    let badge = 0;
    const b = el.querySelector('[class*="ConversationItemUnReadCount"]');
    if (b) { const m = String(b.innerText || "").match(/\d+/); if (m) badge = Number(m[0]); }
    const title = String(t ? t.innerText : "").replace(/\s+/g, " ").trim();
    return { name: title.split(" ")[0].slice(0, 24), badge };
  });
  return { cur: String(st.curConversationId || ""), rows: out };
})()`;

// ④-b 箱内按 cid 定位行并点开（主列表找不到 cid 时的兜底）
// 口径（2026-11-23 实测）：陌生人箱的行顺序 == displayStrangerConversationIdList 顺序，
// 行都渲染在 .conversationStrangerConversationListlistWrapper 里；箱子里 setCurConversation 无效，
// 只能点行 —— 点开成功后 cur 会直接变成该 cid（箱子自己就退了），再由 finally 统一收尾。
const F_STRANGER_OPEN = String.raw`(async () => {
  const st = window.conversationStore || {};
  const CID = __CID__;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  const eds = () => [...document.querySelectorAll('.messageEditorinputArea')].filter(vis).length;
  const cur = () => String(st.curConversationId || '');
  const r = { cid: CID, via: 'stranger-box', before: cur(), steps: [], ok: false };

  const ids = () => {
    try { return (st.displayStrangerConversationIdList || st.sortedStrangerConversationIdList || []).map(String); } catch (e) { return []; }
  };
  const rowsOf = () => {
    const w = document.querySelector('.conversationStrangerConversationListlistWrapper');
    return w ? [...w.querySelectorAll('[class*="conversationConversationItemwrapper"]')].filter(vis) : [];
  };
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  // 1) 箱子列表里没有就刷一次
  let list = ids();
  if (list.indexOf(CID) < 0) {
    try { if (typeof st.refreshStrangerConversationList === 'function') { const p = st.refreshStrangerConversationList(); if (p && p.then) await Promise.race([p, sleep(5000)]); } } catch (e) {}
    await sleep(900);
    list = ids();
  }
  r.idx = list.indexOf(CID);
  r.strangerListLen = list.length;
  if (r.idx < 0) { r.reason = 'cid-not-in-stranger-box'; r.cur = cur(); return r; }

  // 2) 进箱（已在箱里就不重复进，少抖一次）
  if (cur() !== 'stranger_box_id') {
    try { const p = st.enterStrangerBox(); if (p && p.then) await Promise.race([p, sleep(3000)]); } catch (e) { r.enterErr = String((e && e.message) || e).slice(0, 100); }
    await sleep(1300);
    r.afterEnter = cur();
    r.steps.push('enter:' + (r.afterEnter === 'stranger_box_id'));
  } else { r.alreadyInBox = true; r.steps.push('enter:already'); }

  // 3) 顺序对齐才点：列表长度 != 渲染行数 说明箱子没刷全，宁可不点也不点错人
  let rows = rowsOf();
  if (rows.length !== list.length) {
    try { if (typeof st.refreshStrangerConversationList === 'function') { const p = st.refreshStrangerConversationList(); if (p && p.then) await Promise.race([p, sleep(4000)]); } } catch (e) {}
    await sleep(1000);
    list = ids(); r.idx = list.indexOf(CID); r.strangerListLen = list.length;
    rows = rowsOf();
    r.steps.push('resync:' + list.length + '/' + rows.length);
  }
  r.rows = rows.length;
  if (r.idx < 0 || rows.length !== list.length) { r.reason = rows.length !== list.length ? 'stranger-list-desync' : 'cid-not-in-stranger-box'; r.cur = cur(); return r; }

  // 4) 行文本旁证（不是硬闸，真相以 cur===CID 为准）
  try {
    const c = st.strangerConversationMap && st.strangerConversationMap.get(CID);
    const l = c ? (c.getMessageList() || []) : [];
    const last = l[l.length - 1] || {};
    let t = ''; try { t = String(JSON.parse(last.content || '{}').text || ''); } catch (e) {}
    r.expectText = t.slice(0, 12);
    if (t && rows[r.idx]) r.rowTextOk = norm(rows[r.idx].innerText).indexOf(t.slice(0, 8)) >= 0;
  } catch (e) {}

  const fire = (area) => {
    const b = area.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, clientX: Math.round(b.x + b.width / 2), clientY: Math.round(b.y + b.height / 2), view: window, button: 0, pointerType: 'mouse', isPrimary: true };
    area.dispatchEvent(new PointerEvent('pointerdown', o));
    area.dispatchEvent(new MouseEvent('mousedown', o));
    area.dispatchEvent(new PointerEvent('pointerup', o));
    area.dispatchEvent(new MouseEvent('mouseup', o));
    area.dispatchEvent(new MouseEvent('click', o));
    return { w: Math.round(b.width), h: Math.round(b.height) };
  };

  const t0 = Date.now();
  while (Date.now() - t0 < 7000) {
    const rr = rowsOf();
    r.tries = (r.tries || 0) + 1;
    if (r.idx < rr.length) {
      const row = rr[r.idx];
      if (row) { const a = row.querySelector('[class*="ItemrowArea2"]') || row.querySelector('[class*="ItemrowArea1"]') || row; r.hit = fire(a); }
    } else if (rr.length) { rr[rr.length - 1].scrollIntoView({ block: 'center' }); }
    await sleep(1200);
    if (cur() === CID && eds() > 0) { r.ok = true; r.openedBy = 'row-click'; break; }
  }
  r.cur = cur();
  r.editors = eds();
  if (!r.ok) r.reason = r.reason || ('stranger-open-timeout:cur=' + r.cur);
  return r;
})()`;

// ④-b 收尾落点：退箱后如果还停在 fold_box_id / 空 cur，就点回一个真会话（优先 PREF，其次主列表第一条）
const F_LAND_MAIN = String.raw`(async () => {
  const st = window.conversationStore || {};
  const PREF = __PREF__;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  const cur = () => String(st.curConversationId || '');
  const eds = () => [...document.querySelectorAll('.messageEditorinputArea')].filter(vis).length;
  const isCid = (s) => /^0:\d+:\d+:\d+$/.test(String(s || ''));
  const r = { before: cur(), pref: PREF, via: '', steps: [] };
  const call = async (n, args, wait) => {
    try {
      if (typeof st[n] !== 'function') { r.steps.push(n + ':absent'); return false; }
      const p = st[n].apply(st, args || []);
      if (p && p.then) await Promise.race([p, sleep(2500)]);
      r.steps.push(n + ':ok'); await sleep(wait || 800); return true;
    } catch (e) { r.steps.push(n + ':err'); return false; }
  };

  if (cur() === 'stranger_box_id') { await call('leaveStrangerBox', [], 800); r.via = 'leaveStrangerBox'; }
  if (cur() === 'stranger_box_id') { await call('leaveFoldBox', [], 800); r.via += '+leaveFoldBox'; }
  if (cur() === 'fold_box_id') { await call('leaveFoldBox', [], 800); r.via += '+leaveFoldBox2'; }

  let fl = []; try { fl = st.getFilteredConversationIdList().map(String); } catch (e) {}
  const want = (PREF && isCid(PREF) && fl.indexOf(String(PREF)) >= 0) ? String(PREF)
    : (isCid(fl[0]) ? fl[0] : '');
  r.want = want;
  if (want && cur() !== want) {
    await call('setCurConversation', [want], 1400);
    if (cur() !== want) {
      const w = document.querySelector('.conversationConversationListwrapper');
      const rowsNow = () => [...document.querySelectorAll('[class*="conversationConversationItemwrapper"]')].filter(vis);
      let idx = fl.indexOf(want);
      if (idx >= 0 && w) {
        for (let attempt = 0; attempt < 2 && cur() !== want; attempt++) {
          const rows = rowsNow();
          const rh = rows.length ? Math.round(rows[0].getBoundingClientRect().height) || 67 : 67;
          const off = Math.max(0, Math.round(Math.round(w.scrollTop) / rh));
          const local = idx - off;
          if (local < 0 || local >= rows.length) { w.scrollTop = Math.max(0, Math.round((idx - 2) * rh)); await sleep(700); continue; }
          const row = rows[local];
          const a = row.querySelector('[class*="ItemrowArea2"]') || row.querySelector('[class*="ItemrowArea1"]') || row;
          const b = a.getBoundingClientRect();
          const o = { bubbles: true, cancelable: true, clientX: Math.round(b.x + b.width / 2), clientY: Math.round(b.y + b.height / 2), view: window, button: 0, pointerType: 'mouse', isPrimary: true };
          a.dispatchEvent(new PointerEvent('pointerdown', o));
          a.dispatchEvent(new MouseEvent('mousedown', o));
          a.dispatchEvent(new PointerEvent('pointerup', o));
          a.dispatchEvent(new MouseEvent('mouseup', o));
          a.dispatchEvent(new MouseEvent('click', o));
          r.via = (r.via ? r.via + '+' : '') + 'row-click';
          await sleep(1600);
        }
      }
    }
  }
  r.cur = cur();
  r.editors = eds();
  r.inBox = r.cur === 'stranger_box_id' || r.cur === 'fold_box_id';
  r.ok = isCid(r.cur) && !r.inBox;
  return r;
})()`;

const F_CUR = String.raw`(() => String((window.conversationStore || {}).curConversationId || ''))()`;

const F_EDS = String.raw`(() => {
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  return [...document.querySelectorAll('.messageEditorinputArea')].filter(vis).length;
})()`;

// ④ 退箱 + 恢复原会话：leaveStrangerBox → leaveFoldBox → ensureVisible → setCurConversation → 校验 cur/输入框
// 密码不在 DOM 点击上赌：优先 store 通道（本目录 _dm_goto_cid.js / _inbox_probe6.js 已实测可用），
// 失败再由主进程用 F_OPEN（点行 + 滚动纠偏）兜底。
const F_STRANGER_EXIT = String.raw`(async () => {
  const st = window.conversationStore || {};
  const TARGET = __BEFORE__;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cur = () => String(st.curConversationId || '');
  const eds = () => { const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
    return [...document.querySelectorAll('.messageEditorinputArea')].filter(vis).length; };
  const r = { before: cur(), target: TARGET, via: '', steps: [] };
  const call = async (name, args, wait) => {
    try {
      if (typeof st[name] !== 'function') { r.steps.push(name + ':absent'); return false; }
      const p = st[name].apply(st, args || []);
      if (p && p.then) await Promise.race([p, sleep(3000)]);
      r.steps.push(name + ':ok');
      await sleep(wait || 800);
      return true;
    } catch (e) { r.steps.push(name + ':err:' + String((e && e.message) || e).slice(0, 60)); return false; }
  };
  if (cur() === 'stranger_box_id') { await call('leaveStrangerBox', [], 900); r.via = 'leaveStrangerBox'; }
  if (cur() === 'stranger_box_id') { await call('leaveFoldBox', [], 900); r.via = 'leaveFoldBox'; }
  if (TARGET && cur() !== TARGET) {
    await call('ensureConversationVisibleUnderFilter', [TARGET], 700);
    await call('setCurConversation', [TARGET], 1400);
    r.via = (r.via ? r.via + '+' : '') + 'setCurConversation';
    if (cur() !== TARGET) { await call('setCurConversation', [{ conversationId: TARGET }], 1400); r.via += '+obj'; }
  }
  r.cur = cur();
  r.editors = eds();
  return r;
})()`;

const F_RESTORE = String.raw`(async () => {
  const st = window.conversationStore || {};
  const CID = __CID__;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const r = { cid: CID, via: '' };
  try {
    if (typeof st.setCurConversation === 'function') {
      const p = st.setCurConversation(CID);
      if (p && p.then) await Promise.race([p, sleep(3000)]);
      r.via = 'setCurConversation';
      await sleep(1400);
    } else r.via = 'absent';
  } catch (e) { r.err = String((e && e.message) || e).slice(0, 120); }
  r.cur = String(st.curConversationId || '');
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  r.editors = [...document.querySelectorAll('.messageEditorinputArea')].filter(vis).length;
  return r;
})()`;

// 4) 按 cid 打开会话（纯 JS 合成事件）
const F_OPEN = String.raw`(async () => {
  const CID = __CID__;
  const st = window.conversationStore;
  if (!st || !st.conversationMap) return { ok: false, reason: 'no-store' };
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  const eds = () => [...document.querySelectorAll('.messageEditorinputArea')].filter(vis).length;
  const cur = () => String(st.curConversationId || '');
  const w = document.querySelector('.conversationConversationListwrapper');
  const wrapperW = w ? Math.round(w.getBoundingClientRect().width) : 0;
  if (wrapperW < 100) return { ok: false, reason: 'layout-dead', wrapperW, cur: cur() };
  if (cur() === CID && eds() > 0) return { ok: true, via: 'already-open', cur: cur(), editors: eds() };

  let fl = []; try { fl = st.getFilteredConversationIdList().map(String); } catch (e) {}
  let idx = fl.indexOf(CID);
  if (idx < 0 && typeof st.loadMoreConversations === 'function') {
    for (let k = 0; k < 2; k++) {
      try { const p = st.loadMoreConversations(); if (p && p.then) await Promise.race([p, new Promise((r) => setTimeout(r, 5000))]); } catch (e) {}
      await new Promise((r) => setTimeout(r, 700));
      try { idx = st.getFilteredConversationIdList().map(String).indexOf(CID); } catch (e) {}
      if (idx >= 0) break;
    }
  }
  if (idx < 0) return { ok: false, reason: 'cid-not-in-list', convCount: fl.length, cur: cur() };

  const rowsNow = () => [...document.querySelectorAll('[class*="conversationConversationItemwrapper"]')];
  const clickRow = (row) => {
    const area = row.querySelector('[class*="ItemrowArea2"]') || row.querySelector('[class*="ItemrowArea1"]') || row;
    const b = area.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, clientX: Math.round(b.x + b.width / 2), clientY: Math.round(b.y + b.height / 2), view: window, button: 0, pointerType: 'mouse', isPrimary: true };
    area.dispatchEvent(new PointerEvent('pointerdown', o));
    area.dispatchEvent(new MouseEvent('mousedown', o));
    area.dispatchEvent(new PointerEvent('pointerup', o));
    area.dispatchEvent(new MouseEvent('mouseup', o));
    area.dispatchEvent(new MouseEvent('click', o));
    return { w: Math.round(b.width), h: Math.round(b.height) };
  };
  const tries = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const rows = rowsNow();
    const rh = rows.length ? Math.round(rows[0].getBoundingClientRect().height) || 67 : 67;
    const scrollTop = w ? Math.round(w.scrollTop) : 0;
    const offset = Math.max(0, Math.round(scrollTop / rh));
    const local = idx - offset;
    tries.push({ attempt, rows: rows.length, rh, scrollTop, offset, local });
    if (local < 0 || local >= rows.length) {
      if (w) w.scrollTop = Math.max(0, Math.round((idx - 2) * rh));
      await new Promise((r) => setTimeout(r, 800));
      continue;
    }
    const hit = clickRow(rows[local]);
    const t0 = Date.now();
    while (Date.now() - t0 < 7000) {
      if (cur() === CID && eds() > 0) return { ok: true, via: 'row-click', idx, offset, rows: rows.length, editors: eds(), hit };
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  return { ok: false, reason: 'open-timeout', idx, cur: cur(), editors: eds(), tries };
})()`;

const F_EDITOR = String.raw`(() => {
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  const eds = [...document.querySelectorAll('.messageEditorinputArea')].filter(vis);
  if (!eds.length) return { ok: false, editors: 0 };
  const el = eds[eds.length - 1];
  const b = el.getBoundingClientRect();
  return { ok: true, editors: eds.length, rect: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)], text: String(el.textContent || '') };
})()`;

const F_PREP = String.raw`(() => {
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  const eds = [...document.querySelectorAll('.messageEditorinputArea')].filter(vis);
  if (!eds.length) return { ok: false };
  const el = eds[eds.length - 1];
  el.focus(); el.click();
  const rng = document.createRange(); rng.selectNodeContents(el);
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(rng);
  for (let i = 0; i < 6; i++) {
    try { document.execCommand('delete', false, null); } catch (e) {}
    if (!(el.textContent || '').replace(/[\u200b\s]/g, '').length) break;
  }
  el.focus();
  return { ok: true, before: String(el.textContent || '') };
})()`;

const F_TYPED = String.raw`(() => {
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  const eds = [...document.querySelectorAll('.messageEditorinputArea')].filter(vis);
  return { text: String(eds.length ? eds[eds.length - 1].textContent : '') };
})()`;

const F_SENDCLICK = String.raw`(() => {
  const el = document.querySelector('.messageMsgInputpublishBtn');
  if (!el) return { ok: false, reason: 'no-btn' };
  const b = el.getBoundingClientRect();
  const o = { bubbles: true, cancelable: true, clientX: Math.round(b.x + b.width / 2), clientY: Math.round(b.y + b.height / 2), view: window, button: 0, pointerType: 'mouse', isPrimary: true };
  el.dispatchEvent(new PointerEvent('pointerdown', o));
  el.dispatchEvent(new MouseEvent('mousedown', o));
  el.dispatchEvent(new PointerEvent('pointerup', o));
  el.dispatchEvent(new MouseEvent('mouseup', o));
  el.dispatchEvent(new MouseEvent('click', o));
  return { ok: true, cls: String(el.className || '').slice(0, 80), rect: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)] };
})()`;

const F_ENTER = String.raw`(() => {
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  const eds = [...document.querySelectorAll('.messageEditorinputArea')].filter(vis);
  const el = eds[eds.length - 1];
  if (!el) return 'no-editor';
  el.focus();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  return 'keyed';
})()`;

// 会话当前状态（含 msgKey，用于发送后自动写水位）
const F_STATE = String.raw`(() => {
  const CID = __CID__;
  const st = window.conversationStore || {};
  const c = st.conversationMap.get(CID) || (st.strangerConversationMap && st.strangerConversationMap.get(CID)) || null;
  if (!c) return { missing: true };
  const fnv = (s) => { let h = 2166136261 >>> 0; const str = String(s); for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return ("00000000" + h.toString(16)).slice(-8); };
  const m = c.myLastMessage || {};
  let text = '';
  try { text = String((m.parsedContent || {}).text || ''); } catch (e) {}
  if (!text) { try { text = String(JSON.parse(m.content || '{}').text || ''); } catch (e) {} }
  let tms = 0; try { const d = m.createdAt; tms = (d instanceof Date) ? d.getTime() : (Number(d) || 0); } catch (e) {}
  let mid = ''; try { mid = String(m.serverId || m.messageId || m.msgId || m.id || ''); } catch (e) {}
  const msgKey = mid ? ('sid:' + mid) : ('h:' + fnv(tms + '|' + String(m.sender || '') + '|' + text.slice(0, 20)));
  return { lastMine: String(m.sender || '') === String(((window.userInfoStore || {}).curLoginUserInfo || {}).uid || ''), lastText: text.slice(0, 120), total: (c.getMessageList() || []).length, cur: String(st.curConversationId || ''), msgKey };
})()`;

// ───────────────────────── 事件计算 ─────────────────────────
function compactName(n) { return String(n || '').trim().slice(0, 18); }
function compactText(t) { return String(t || '').replace(/\s+/g, ' ').trim().slice(0, 40); }
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function computeEvents(items) {
  const evts = [];
  for (const it of items) {
    if (it.isMine !== false) continue;              // 末条是我 → 无需回
    const key = String(it.msgKey || '');
    if (!key) continue;
    const rec = store.cids[it.cid];
    if (rec && rec.lastSeenMsgKey === key) continue; // 这条已经露过面/处理过
    evts.push({
      name: compactName(it.name),
      cid: it.cid,
      lastText: compactText(it.lastText),
      lastTime: fmtTime(it.lastTime),
      msgKey: key,
      isStranger: !!it.isStranger,
      count: Number(it.tailCount || 1),
    });
  }
  evts.sort((a, b) => (a.lastTime < b.lastTime ? 1 : -1));
  return evts;
}

let lastEventSig = '';

function buildPayload() {
  return {
    ts: Date.now(),
    iso: new Date().toISOString(),
    ok: true,
    source: state.storeVia || 'none',
    me: { uid: ME_UID, nick: ME_NICK },
    chatTarget: true,
    cur: state.cur || '',
    convCount: state.convCount,
    unreadTotal: state.unread,
    eventCount: state.events.length,
    events: state.events,
    dom: { rows: state.domMapped, observer: state.observer },
    items: state.items,
  };
}

async function tick(reason = 'timer') {
  if (state.tickBusy) return null;
  // ⑨ 自愈期间（导航/reload 中）执行上下文会短暂消失，tick 一律让路；只放行自愈自己发起的这次
  if (heal.running && reason !== 'heal') return null;
  state.tickBusy = true;
  const t0 = Date.now();
  try {
    const res = await evalPage(F_COLLECT.replace('__ME_UID__', JSON.stringify(ME_UID)));
    if (!res || !res.ok) throw new Error('collect not ok: ' + JSON.stringify(res && (res.reason || res)));
    state.items = res.items || [];
    state.convCount = res.convCount || state.items.length;
    state.unread = Number(res.unreadTotal || 0);
    state.cur = res.cur || '';
    state.storeVia = res.via || '';
    state.inStrangerBox = !!res.inStrangerBox;
    state.domMapped = res.domMapped || 0;
    state.events = computeEvents(state.items);
    // ⑨ store-empty：连续 HEAL_STREAK 次 tick 空且 chatTarget 为真 → 自愈（重开私信弹窗）
    //    healthy 口径：先不判死，自愈失败才置 false（healStoreEmpty 里 raiseIssue）
    if (state.convCount === 0) {
      if (state.chatTarget) {
        alertState.zeroStreak++;
        if (alertState.zeroStreak >= HEAL_STREAK && !heal.running) {
          const started = kickHeal(reason);
          if (!started && heal.lastSkip === 'no-target') {
            raiseIssue('store-empty', { convCount: 0, healSkipped: 'no-target', storeVia: state.storeVia });
          }
        }
      } else {
        alertState.zeroStreak = 0;   // chatTarget 不真：走 chat-target-missing，不算 store-empty
      }
    } else { alertState.zeroStreak = 0; clearIssue('store-empty'); }
    state.lastTickAt = Date.now();
    state.lastTickOk = true;
    state.lastTickMs = Date.now() - t0;
    state.lastError = '';

    const payload = buildPayload();
    payload.reason = reason;
    writeJsonAtomic(OUT_JSON, payload);

    const sig = JSON.stringify(state.events.map((e) => [e.cid, e.msgKey, e.count]));
    if (sig !== lastEventSig) {
      appendJsonl(OUT_JSONL, { ts: payload.ts, iso: payload.iso, reason, count: state.events.length, events: state.events });
      lastEventSig = sig;
      log(`事件 ${state.events.length} 条 (${reason})`, state.events.map((e) => `${e.name}×${e.count}`).join(' | ').slice(0, 200));
    }
    return payload;
  } catch (e) {
    state.lastTickOk = false;
    state.lastError = 'tick: ' + String(e.message || e).slice(0, 200);
    if (/ws |not connected|closed/i.test(state.lastError)) state.connected = false;
    log('tick 失败', state.lastError);
    return null;
  } finally {
    state.tickBusy = false;
  }
}

// 通知节流：DOM 抖动合并成一次
function scheduleTick(reason = 'dom') {
  if (state.tickTimer) return;
  const wait = Math.max(0, MIN_TICK_GAP - (Date.now() - state.lastTickAt));
  state.tickTimer = setTimeout(() => {
    state.tickTimer = null;
    tick(reason).catch(() => {});
  }, wait);
}

// 30s 兜底：确保 binding + observer 还在，并主动算一次（客户端重启后自愈）
async function fallbackPass() {
  if (!state.connected) return;
  try {
    try { await cdp.send('Runtime.addBinding', { name: '__inboxNotify' }, 8000); } catch (e) {}
    const o = await evalPage(F_OBSERVE, { awaitPromise: false });
    state.observer = o && o.installed ? 'ok' : (o && o.hasNotify ? 'waiting-list' : 'no-binding');
  } catch (e) {
    state.observer = 'error: ' + String(e.message || e).slice(0, 80);
  }
  await tick('fallback');
}

// ───────────────────────── 陌生人刷新 ─────────────────────────
// ④ 退箱并恢复原会话：一条路走不通就退到下一条，最后用点行兜底。
async function exitStrangerBox(beforeCur) {
  const target = beforeCur && beforeCur !== 'stranger_box_id' ? String(beforeCur) : '';
  const out = { ok: false, before: beforeCur || '', target, steps: [], cur: '' };
  try {
    const ex = await evalPage(F_STRANGER_EXIT.replace('__BEFORE__', JSON.stringify(target)));
    out.exit = ex;
    out.steps.push('exit:' + ((ex && ex.via) || 'none'));
    out.cur = String((ex && ex.cur) || '');
    out.editors = (ex && ex.editors) || 0;

    if (target && out.cur !== target) {
      const re = await evalPage(F_RESTORE.replace('__CID__', JSON.stringify(target)));
      out.restore = re;
      out.steps.push('setcur:' + ((re && re.via) || 'none'));
      if (re && re.cur) out.cur = String(re.cur);
      if (re && typeof re.editors === 'number') out.editors = re.editors;
    }
    if (target && out.cur !== target) {
      // 还有救：走本服务已经在用的点行通道（含滚动纠偏）
      const op = await evalPage(F_OPEN.replace('__CID__', JSON.stringify(target)));
      out.open = op;
      out.steps.push('rowclick:' + ((op && (op.via || op.reason)) || 'none'));
      out.cur = String((await evalPage(F_CUR)) || out.cur || '');
      out.editors = Number(await evalPage(F_EDS)) || out.editors || 0;
    }
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 200);
  }
  out.restored = !!target && out.cur === target;
  // ok 的定义：人不在陌生人箱里；有原会话时还必须真的回到它
  out.ok = out.cur !== 'stranger_box_id' && (!target || out.cur === target);
  return out;
}

// ───────────────────────── ④-b /send 的陌生人箱兜底 ─────────────────────────
const isRealCid = (s) => /^0:\d+:\d+:\d+$/.test(String(s || ''));

// 主列表找不到 cid 时：进「陌生人消息」框 → 按 cid 点开行。beforeCur 是进箱前的会话，退箱要用。
async function openViaStrangerBox(cid) {
  const out = { ok: false, via: 'stranger-box', beforeCur: '', steps: [] };
  try {
    out.beforeCur = String((await evalPage(F_CUR)) || '');
    const r = await evalPage(F_STRANGER_OPEN.split('__CID__').join(JSON.stringify(cid)), { timeout: 32000 });
    out.open = r;
    out.ok = !!(r && r.ok);
    out.idx = r && typeof r.idx === 'number' ? r.idx : -1;
    out.reason = (r && r.reason) || '';
    out.steps.push('stranger-open:' + (out.ok ? 'ok' : (out.reason || 'fail')));
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 200);
    out.steps.push('stranger-open:err');
  }
  return out;
}

// 无论成败都退箱：先复用 exitStrangerBox（含 leaveStrangerBox/leaveFoldBox/setCurConversation/点行兜底），
// 还停在 fold_box_id 或空 cur 时，再落回一个真会话（优先进箱前那个，其次主列表第一条）。
async function restoreAfterStranger(beforeCur) {
  const target = isRealCid(beforeCur) ? String(beforeCur) : '';
  const out = { beforeCur: beforeCur || '', target, steps: [] };
  try {
    const ex = await exitStrangerBox(target);
    out.exit = ex;
    out.cur = String((ex && ex.cur) || '');
    out.steps.push('exit:' + (ex && ex.ok ? 'ok' : 'not-ok'));

    if (!isRealCid(out.cur) || (target && out.cur !== target)) {
      const land = await evalPage(F_LAND_MAIN.split('__PREF__').join(JSON.stringify(target)));
      out.land = land;
      if (land && land.cur) out.cur = String(land.cur);
      out.steps.push('land:' + ((land && land.via) || 'none') + ':' + out.cur);
    }
    out.editors = Number(await evalPage(F_EDS)) || 0;
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 200);
  }
  out.inStrangerBox = out.cur === 'stranger_box_id' || out.cur === 'fold_box_id';
  // 退箱成功 = 不在任何箱子里；真会话回到没回到另记 restored
  out.restored = !!target && out.cur === target;
  out.ok = isRealCid(out.cur) && !out.inStrangerBox;
  return out;
}

async function refreshStrangers() {
  const attemptAt = Date.now();
  if (state.strangerBusy) return { ok: false, busy: true, error: 'refresh already running', at: attemptAt };
  state.strangerBusy = true;
  state.strangersLastTryAt = attemptAt;
  const out = { ok: false, at: attemptAt };
  let notConnected = false;
  try {
    if (!state.connected) { notConnected = true; out.error = 'not connected'; return out; }

    const r = await evalPage(F_STRANGER_REFRESH);
    out.refresh = r;
    if (r && r.err) state.strangersError = String(r.err);

    // ★ 先记住「进箱前人在哪个会话」，退箱要靠它
    const beforeCur = String((await evalPage(F_CUR)) || '');
    out.beforeCur = beforeCur;

    let enter = null;
    let leave = null;
    if (process.env.INBOX_STRANGER_EXPAND !== '0') {
      if (beforeCur !== 'stranger_box_id') {
        enter = await evalPage(F_STRANGER_ENTER);
      } else {
        enter = await evalPage(F_STRANGER_ROWS);
        if (enter) enter.alreadyInBox = true;
      }
      out.enter = enter;
      state.strangerRows = (enter && enter.rows) || [];
      out.strangerRows = state.strangerRows.length;

      // ★ 读完一定退箱，并恢复到进箱前的会话（④）；退不干净就用 F_LAND_MAIN 落回真会话
      leave = await restoreAfterStranger(beforeCur);
    } else {
      leave = { ok: beforeCur !== 'stranger_box_id', cur: beforeCur, skipped: 'INBOX_STRANGER_EXPAND=0', steps: [] };
    }
    out.leave = leave;
    if (leave && leave.cur) state.cur = String(leave.cur);
    state.inStrangerBox = String((leave && leave.cur) || '') === 'stranger_box_id';
    if (leave && !leave.ok) out.warning = 'leave not ok: ' + JSON.stringify(leave.steps || []);
    state.strangersError = '';
    out.ok = true;
  } catch (e) {
    state.strangersError = String(e.message || e).slice(0, 200);
    out.error = state.strangersError;
    log('陌生人刷新失败', state.strangersError);
  } finally {
    // ⑤ 关键：写状态放在 finally，且在任何 return 之前落盘 →
    //    只要 refresh 这一轮跑完（成功或失败），/health 立刻能读到，不会停在 null。
    if (!notConnected) {
      state.strangersRefreshedAt = Date.now();
      state.strangersRefreshedIso = new Date(state.strangersRefreshedAt).toISOString();
      state.strangersOk = !!out.ok;
    }
    state.strangerBusy = false;
    out.at = state.strangersRefreshedAt || attemptAt;
    out.strangersRefreshedAt = state.strangersRefreshedIso || null;
  }
  return out;
}

// ───────────────────────── 发送 ─────────────────────────
// 清空输入框里的草稿（dryRun 用：打完字必须擦掉，避免残留半条消息被人手滑回车发出去）
const F_CLEAR = String.raw`(() => {
  const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 10 && b.height > 10; };
  const eds = [...document.querySelectorAll('.messageEditorinputArea')].filter(vis);
  if (!eds.length) return { ok: false, why: 'no-editor' };
  const el = eds[eds.length - 1];
  el.focus();
  const rng = document.createRange(); rng.selectNodeContents(el);
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(rng);
  for (let i = 0; i < 6; i++) {
    try { document.execCommand('delete', false, null); } catch (e) {}
    if (!String(el.textContent || '').replace(/[\u200b\s]/g, '').length) break;
  }
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
  return { ok: true, left: String(el.textContent || '') };
})()`;

async function resetEditor() {
  try {
    const c = await evalPage(F_CLEAR);
    await sleep(250);
    const left = await evalPage(F_TYPED);
    return { ok: !!(c && c.ok), left: String((left && left.text) || '') };
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 120) }; }
}

// ⑥ 补：清输入框 ≠ 清草稿。实测 dryRun 打完字清空后，draftStore 里还留着这条草稿，
//    下次点开该会话输入框会自己冒出半句没发的话 —— dryRun 之后必须把草稿仓也删掉。
const F_DROP_DRAFT = String.raw`(async () => {
  const st = window.conversationStore || {};
  const ds = st.draftStore || {};
  const CID = __CID__;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const map = () => (ds.conversationIdToDraftMessageMap && typeof ds.conversationIdToDraftMessageMap.get === 'function') ? ds.conversationIdToDraftMessageMap : null;
  const left = () => { const m = map(); try { return !!(m && m.get(CID)); } catch (e) { return false; } };
  const r = { ok: false, has: typeof ds.deleteDraft === 'function', tries: 0 };
  if (!r.has) return r;
  // 草稿是防抖保存的：清空输入框后 async 还会再存一次，所以删完要等一拍再看，必要时重删
  for (let i = 0; i < 4; i++) {
    await sleep(i ? 700 : 400);
    try { const p = ds.deleteDraft(CID); if (p && p.then) await Promise.race([p, sleep(1500)]); } catch (e) { r.err = String((e && e.message) || e).slice(0, 100); }
    r.tries = i + 1;
    await sleep(300);
    if (!left()) { r.ok = true; break; }
  }
  r.left = left();
  const m = map();
  r.size = m && m.size !== undefined ? m.size : -1;
  return r;
})()`;

async function dropDraft(cid) {
  try { return await evalPage(F_DROP_DRAFT.split('__CID__').join(JSON.stringify(cid))); }
  catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 120) }; }
}

// 清输入框 + 清草稿仓，各来两遍：草稿回填会把文字又塞回输入框，所以删完草稿必须再清一次表面
async function cleanEditorAndDraft(cid) {
  const r1 = await resetEditor();
  const d1 = await dropDraft(cid);
  const r2 = await resetEditor();
  const d2 = await dropDraft(cid);
  return { cleared: !!r2.ok, leftEditor: r2.left || '', draft: d2, first: { cleared: !!r1.ok, draft: d1 } };
}

// dryRun 收尾：换会话时编辑器卸载会把草稿再落一次（比上面的删除还晚），所以退箱之后要再删一遍。
// switched=true 表示已经切走了（输入框不再显示这个会话），只删草稿；
// switched=false 表示还停在这个会话上，那就再清一次输入框再删一次草稿，直到两边都空。
async function finalizeDryRun(cid, switched) {
  const out = {};
  try {
    await sleep(700);
    out.late = await dropDraft(cid);
    if (!switched) {
      out.editor = await resetEditor();
      out.late2 = await dropDraft(cid);
    }
  } catch (e) { out.error = String((e && e.message) || e).slice(0, 140); }
  out.ok = !!(out.late && out.late.ok) || !!(out.late2 && out.late2.ok);
  return out;
}

async function sendMessage(cid, text, { dryRun = false, name = '' } = {}) {
  const body = String(text == null ? '' : text);
  const len = textLen(body);
  const out = { ok: false, cid, dryRun: !!dryRun, sent: false, len, text: body.slice(0, 200), steps: [] };
  const t0 = Date.now();
  let strangerCtx = null;   // ④-b 只有走了陌生人箱兜底才有值；有值就一定要退箱（finally）

  // ① 硬上限的第二道闸：不经 HTTP 也能拦住（>300 字 / 空正文一律不进 CDP）
  if (!len) { out.error = 'text 为空，拒绝发送'; out.rejected = 'empty-text'; out.ms = 0; return out; }
  if (len > MAX_TEXT_CHARS) {
    out.error = 'text 过长：' + len + ' 字，上限 ' + MAX_TEXT_CHARS + ' 字，拒绝发送';
    out.rejected = 'too-long';
    out.ms = 0;
    return out;
  }

  try {
    let open = await evalPage(F_OPEN.replace('__CID__', JSON.stringify(cid)));
    out.via = 'list';
    if (!open || !open.ok) {
      // ④-b 兜底：主列表找不到 cid（会话在「陌生人消息」折叠框里）→ 进箱按 cid 点开
      out.listOpen = open;
      strangerCtx = await openViaStrangerBox(cid);
      out.strangerBox = strangerCtx;
      if (strangerCtx && strangerCtx.ok) { open = strangerCtx.open; out.via = 'stranger-box'; }
      else out.via = 'failed:' + ((open && open.reason) || 'open');
      log('兜底陌生人箱', String(cid), out.via, JSON.stringify((strangerCtx && strangerCtx.steps) || []).slice(0, 200));
    }
    out.open = open;
    if (!open || !open.ok) { out.error = 'open failed: ' + JSON.stringify(open && (open.reason || open)); return out; }
    out.steps.push('open:' + (open.via || ''));

    const ed = await evalPage(F_EDITOR);
    out.editor = ed;
    if (!ed || !ed.ok) { out.error = 'editor not found'; return out; }
    out.steps.push('editor:' + ed.rect.join(','));

    // ⑥ dryRun 也真打字（验证输入链路），但绝不点发送，打完把草稿清掉
    await evalPage(F_PREP);
    await sleep(250);
    await cdp.send('Input.insertText', { text: body });
    await sleep(700);
    const typed = await evalPage(F_TYPED);
    out.typed = typed && typed.text;
    out.typedOk = !!(out.typed && String(out.typed).includes(body.slice(0, 12)));
    if (!out.typedOk) out.typedMismatch = true;

    if (dryRun) {
      // ⑥ 补：清输入框 ≠ 清草稿仓。草稿会回填到输入框，所以「清框 + 删草稿」各来两遍
      const cleaned = await cleanEditorAndDraft(cid);
      const cleared = { ok: !!cleaned.cleared, left: cleaned.leftEditor };
      out.draftDrop = cleaned.draft;
      out.draftDropFirst = cleaned.first;
      out.editor = out.editor || ed;
      out.sent = false;
      out.ok = true;
      out.dryRunResult = {
        locatedRow: open.via,
        editorFound: true,
        editorRect: ed.rect,
        typedText: String(out.typed || '').slice(0, 120),
        typedOk: !!out.typedOk,
        clickedSend: false,
        sent: false,
        cleared: !!cleared.ok,
        leftInEditor: cleared.left || '',
        draftLeft: cleaned.draft && cleaned.draft.left,
      };
      out.steps.push('dryrun-typed', 'dryrun-cleared:' + !!cleared.ok, 'dryrun-draft:' + !!(cleaned.draft && cleaned.draft.ok));
      out.ms = Date.now() - t0;
      return out;
    }

    const beforeState = await evalPage(F_STATE.replace('__CID__', JSON.stringify(cid)));
    out.before = beforeState;
    out.btn = await evalPage(F_SENDCLICK);
    await sleep(2600);
    let after = await evalPage(F_STATE.replace('__CID__', JSON.stringify(cid)));
    out.after = after;
    let sent = !!(after && !after.missing && beforeState && !beforeState.missing && after.total > beforeState.total && after.lastMine);
    if (sent) out.steps.push('btn-js-sent');

    if (!sent) {
      out.enter = await evalPage(F_ENTER);
      await sleep(2600);
      after = await evalPage(F_STATE.replace('__CID__', JSON.stringify(cid)));
      out.afterEnter = after;
      sent = !!(after && !after.missing && beforeState && !beforeState.missing && after.total > beforeState.total && after.lastMine);
      if (sent) out.steps.push('enter-js-sent');
    }

    out.ok = sent;
    out.sent = sent;
    out.lastMine = !!(after && after.lastMine);
    out.lastText = (after && after.lastText) || '';
    out.msgKey = (after && after.msgKey) || '';
    if (!sent) out.error = 'no-verify (lastMine=' + out.lastMine + ')';

    // ⑦ 真发流水：一条一行，事后能查「到底发了什么」
    if (sent) {
      appendJsonl(SEND_LOG, {
        at: new Date().toISOString(),
        cid,
        name: String(name || ''),
        text: body,
        msgKey: out.msgKey || '',
      });
      state.sendLogCount = (state.sendLogCount || 0) + 1;
      out.logged = SEND_LOG;
    }

    // 发送成功 → 自动写水位，这条永远不会再作为事件冒出来
    if (sent && out.msgKey) {
      ackRecord(cid, out.msgKey, 'replied', { lastText: out.lastText.slice(0, 80), auto: true });
      out.acked = out.msgKey;
      setTimeout(() => tick('after-send').catch(() => {}), 300);
    }
    out.ms = Date.now() - t0;
    return out;
  } catch (e) {
    out.error = String(e.message || e).slice(0, 240);
    out.ms = Date.now() - t0;
    return out;
  } finally {
    // ④-b 走了陌生人箱就无论成败都退箱：exitStrangerBox → 不行再落回真会话
    if (strangerCtx) {
      try {
        const ex = await restoreAfterStranger(strangerCtx.beforeCur);
        out.exitStranger = ex;
        out.curAfter = ex.cur;
        out.restored = !!ex.ok;
        if (ex.cur) {
          state.cur = String(ex.cur);
          state.inStrangerBox = ex.cur === 'stranger_box_id' || ex.cur === 'fold_box_id';
        }
        out.steps.push('exit-stranger:' + (ex.ok ? 'ok' : 'no') + ':' + (ex.cur || ''));
        if (!ex.ok) log('退箱未干净', String(cid), JSON.stringify(ex.steps || []).slice(0, 240));
      } catch (e) {
        out.exitError = String((e && e.message) || e).slice(0, 160);
      }
      out.ms = Date.now() - t0;
    }
    // ⑥ 补 dryRun 收尾：退箱（换会话）会让编辑器卸载时再落一次草稿，所以这里再删一遍
    if (dryRun) {
      try {
        out.draftFinal = await finalizeDryRun(cid, !!strangerCtx && !!out.curAfter && out.curAfter !== cid);
        out.steps.push('dryrun-final:' + !!out.draftFinal.ok);
      } catch (e) { out.draftFinal = { ok: false, error: String((e && e.message) || e).slice(0, 140) }; }
      out.ms = Date.now() - t0;
    }
  }
}

// ───────────────────────── HTTP ─────────────────────────
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 65536) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size <= limit) chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      // ② 只接受 JSON 对象：null / 数组 / 裸标量一律当「坏 body」交给校验层报 400，
      //    否则后面 body.xxx 直接 TypeError → 外层 catch → ERR(500)。
      try {
        const j = JSON.parse(raw);
        if (j && typeof j === 'object' && !Array.isArray(j)) return resolve(j);
        return resolve({ __parseError: 'body is not a JSON object (' + (j === null ? 'null' : Array.isArray(j) ? 'array' : typeof j) + ')' });
      } catch (e) { resolve({ __parseError: String(e.message) }); }
    });
    req.on('error', () => resolve({}));
  });
}

function healthObj() {
  const now = Date.now();
  return {
    ok: state.connected && state.chatTarget && state.lastTickOk,
    chatTarget: !!state.chatTarget,
    convCount: state.convCount,
    unread: state.unread,
    lastTickAgoSec: state.lastTickAt ? Math.round((now - state.lastTickAt) / 1000) : -1,
    // ⑤ 只读显式 ISO（refreshStrangers 在 finally 里落），refresh 一返回就能读到，不会再停在 null
    strangersRefreshedAt: state.strangersRefreshedIso || (state.strangersRefreshedAt ? new Date(state.strangersRefreshedAt).toISOString() : null),
    strangersRefreshedAgoSec: state.strangersRefreshedAt ? Math.round((now - state.strangersRefreshedAt) / 1000) : -1,
    strangersOk: state.strangersOk,
    strangersBusy: state.strangerBusy,
    strangersRows: state.strangerRows.length,
    // ── 诊断附加 ──
    healthy: state.healthy,
    status: state.healthy ? 'ok' : 'unhealthy',
    issues: [...issues.keys()],
    errorsFile: ERR_FILE,
    pid: state.pid,
    port: state.port,
    mode: 'events+watermark',
    events: state.events.length,
    observer: state.observer,
    notifyCount: state.notifyCount,
    connected: state.connected,
    storeVia: state.storeVia,
    sendBusy: state.sendBusy,
    maxTextChars: MAX_TEXT_CHARS,          // ① /send 的硬上限
    sendLog: SEND_LOG,                     // ⑦ 真发流水路径
    sendLogCount: state.sendLogCount || 0,
    lastTickMs: state.lastTickMs,
    lastError: state.lastError,
    strangersError: state.strangersError,
    stateFile: STATE_FILE,
    ackedCids: Object.keys(store.cids).length,
    targetTitle: state.targetTitle,
    targetUrl: state.targetUrl,
    uptimeSec: Math.round((now - state.startedAt) / 1000),
    // ── 同生共死自检（抖音没了会自己退） ──
    watchdog: {
      everySec: watchdog.everySec,
      maxFails: watchdog.maxFails,
      checks: watchdog.checks,
      fails: watchdog.fails,
      last: watchdog.last,
      lastAgoSec: watchdog.lastAt ? Math.round((now - watchdog.lastAt) / 1000) : -1,
      detail: watchdog.lastDetail,
      proc: DOUYIN_PROC,
      cdp: CDP_BASE,
      runMode: watchdog.runMode,
      exitAt: watchdog.exitAt || null,
    },
    // ── ⑩ store-empty 自愈（自愈失败才 healthy:false） ──
    heal: {
      attempts: heal.attempts,
      lastHealAt: heal.lastHealIso || null,
      lastHealResult: heal.lastHealResult,
      running: !!heal.running,
      lastAgoSec: heal.lastHealAt ? Math.round((now - heal.lastHealAt) / 1000) : -1,
      streak: alertState.zeroStreak,
      streakThreshold: HEAL_STREAK,
      minGapSec: Math.round(HEAL_MIN_GAP_MS / 1000),
      lastSkip: heal.lastSkip || '',
      chatUrl: CHAT_URL,
      waits: { navMs: HEAL_WAIT_NAV_MS, reloadMs: HEAL_WAIT_RELOAD_MS, extraMs: HEAL_EXTRA_MS },
      targetId: state.targetId || '',
    },
  };
}

function eventsObj() {
  return { ok: state.connected, count: state.events.length, items: state.events };
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && p === '/') {
    return sendJson(res, 200, {
      ok: true, service: 'inbox_server', mode: 'events+watermark', version: 'v3',
      endpoints: ['GET /health', 'GET /events', 'POST /ack', 'POST /send', 'POST /refresh', 'POST /dryrun'],
      sendRules: {
        maxTextChars: MAX_TEXT_CHARS,
        dryRun: 'POST /send {"cid":"0:...","text":"...","dryRun":true} → 只定位+打字，不点发送，sent:false',
        sendLog: SEND_LOG,
      },
    });
  }

  if (req.method === 'GET' && p === '/health') return sendJson(res, 200, healthObj());
  if (req.method === 'GET' && p === '/events') return sendJson(res, 200, eventsObj());
  // 兼容旧名：/pending 现在等于 /events（增量口径）
  if (req.method === 'GET' && p === '/pending') return sendJson(res, 200, { ...eventsObj(), aliasOf: '/events' });

  // ③ /ack：不带 msgKey 时默认取「该 cid 当前事件」，返 200（不再 404）
  if (req.method === 'POST' && (p === '/ack' || p === '/handled')) {
    const raw = await readBody(req);
    const v = validateAck(raw);
    if (!v.ok) return sendJson(res, v.code, { ok: false, error: v.error, field: v.field });
    const { cid, action } = v;
    const knownText = () => {
      const e = state.events.find((x) => x.cid === cid);
      if (e) return e.lastText || '';
      const it = state.items.find((x) => x.cid === cid);
      return it ? it.lastText || '' : '';
    };

    let msgKey = v.msgKey;
    let resolvedBy = msgKey ? 'body' : '';
    if (!msgKey) {
      const pick = () => {
        const e = state.events.find((x) => x.cid === cid);
        if (e && e.msgKey) return { key: String(e.msgKey), by: 'events' };
        const it = state.items.find((x) => x.cid === cid);
        if (it && it.msgKey) return { key: String(it.msgKey), by: 'items' };
        return null;
      };
      let hit = pick();
      if (!hit) { await tick('ack'); hit = pick(); }   // 事件表还没算过就先现算一次
      if (!hit) {
        // 这个 cid 连一条消息都没有：200 + noEvent，且不写水位（免得把将来的真事件抹掉）
        return sendJson(res, 200, {
          ok: true, cid, msgKey: '', action, noEvent: true, resolvedBy: 'none',
          note: '该 cid 当前没有事件/消息，未写入水位', remaining: state.events.length,
        });
      }
      msgKey = hit.key;
      resolvedBy = hit.by;
    }
    ackRecord(cid, msgKey, action, { lastText: compactText(v.lastText || knownText() || '') });
    state.events = state.events.filter((e) => !(e.cid === cid && e.msgKey === msgKey));
    log(`ack ${cid} ${action} key=${msgKey.slice(0, 24)} by=${resolvedBy}`);
    return sendJson(res, 200, { ok: true, cid, msgKey, action, resolvedBy, remaining: state.events.length });
  }

  if (req.method === 'POST' && p === '/refresh') {
    const r = await refreshStrangers();
    const t = await tick('refresh');
    const h = healthObj();
    return sendJson(res, 200, {
      ok: !!(r && r.ok), events: state.events.length,
      tick: t ? { convCount: t.convCount, unreadTotal: t.unreadTotal, eventCount: t.eventCount } : null,
      strangers: r,
      // ④ 顶层再给一份，调用方不用翻 strangers.leave
      leave: (r && r.leave) || null,
      cur: state.cur || (r && r.leave && r.leave.cur) || '',
      // ⑤ refresh 一返回就能读到（同时 /health 立刻一致）
      strangersRefreshedAt: h.strangersRefreshedAt,
      strangersOk: h.strangersOk,
    });
  }

  // ① ② ⑥ /send：长度硬上限 + 缺字段 400 + 可选 dryRun
  if (req.method === 'POST' && p === '/send') {
    const raw = await readBody(req);
    const v = validateSend(raw);
    if (!v.ok) {
      log('发送被拒(400)', JSON.stringify({ field: v.field, len: v.len, why: v.error }).slice(0, 240));
      return sendJson(res, v.code, { ok: false, error: v.error, field: v.field, len: v.len, max: v.max || MAX_TEXT_CHARS });
    }
    if (state.sendBusy) return sendJson(res, 409, { ok: false, error: 'busy: another send in progress' });
    const known = state.items.find((x) => x.cid === v.cid) || state.events.find((x) => x.cid === v.cid) || {};
    state.sendBusy = true;
    try {
      const r = await sendMessage(v.cid, v.text, { dryRun: v.dryRun, name: known.name || '' });
      if (r.rejected) {
        return sendJson(res, 400, { ok: false, error: r.error, rejected: r.rejected, len: r.len, max: MAX_TEXT_CHARS });
      }
      log('发送', v.cid, v.dryRun ? 'dryrun(未发送)' : (r.ok ? 'ok' : 'fail'), r.error || '', 'len=' + r.len, 'via=' + (r.via || ''));
      return sendJson(res, r.ok ? 200 : 500, {
        ok: !!r.ok,
        dryRun: !!v.dryRun,
        sent: v.dryRun ? false : !!r.ok,
        len: r.len,
        via: r.via || '',                     // ④-b 'list' | 'stranger-box'
        cur: r.curAfter || '',                // ④-b 退箱后的落点会话
        restored: r.restored,
        lastMine: !!r.lastMine,
        lastText: r.lastText || '',
        msgKey: r.msgKey || '',
        acked: r.acked || '',
        logged: r.logged || '',
        detail: r,
      });
    } finally { state.sendBusy = false; }
  }

  // 兼容旧入口：/dryrun 现在等价于 /send + dryRun:true（也会真打字，但不点发送）
  if (req.method === 'POST' && p === '/dryrun') {
    const raw = await readBody(req);
    let b = raw;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && !raw.__parseError) {
      b = Object.assign({}, raw, { dryRun: true });
      if (!b.text) b.text = DRYRUN_TEXT;
    }
    const v = validateSend(b);
    if (!v.ok) return sendJson(res, v.code, { ok: false, error: v.error, field: v.field, len: v.len, max: v.max || MAX_TEXT_CHARS });
    if (state.sendBusy) return sendJson(res, 409, { ok: false, error: 'busy' });
    const known = state.items.find((x) => x.cid === v.cid) || {};
    state.sendBusy = true;
    try {
      const r = await sendMessage(v.cid, v.text, { dryRun: true, name: known.name || '' });
      return sendJson(res, r.ok ? 200 : 500, {
        ok: !!r.ok, cid: v.cid, dryRun: true, sent: false, len: v.len,
        open: r.open, editor: r.editor, dryRunResult: r.dryRunResult || null, error: r.error, detail: r,
      });
    } finally { state.sendBusy = false; }
  }

  return sendJson(res, 404, { ok: false, error: 'not found', path: p, method: req.method });
}

function startHttp() {
  return new Promise((resolve, reject) => {
    const tryPort = (i) => {
      if (i >= PORTS.length) return reject(new Error('all ports busy'));
      const port = PORTS[i];
      const srv = http.createServer((req, res) => {
        handle(req, res).catch((e) => { try { sendJson(res, 500, { ok: false, error: String(e.message || e) }); } catch (err) {} });
      });
      srv.on('error', (e) => {
        if (e.code === 'EADDRINUSE') { log(`端口 ${port} 被占用，换下一个`); srv.close(() => {}); return tryPort(i + 1); }
        reject(e);
      });
      srv.listen(port, '127.0.0.1', () => {
        state.port = port;
        try { fs.writeFileSync(PORT_FILE, String(port), 'utf8'); } catch (e) {}
        log(`HTTP 监听 127.0.0.1:${port}`);
        resolve({ srv, port });
      });
    };
    tryPort(0);
  });
}

// ───────────────────────── 主流程 ─────────────────────────
let roller = null;   // ⑧ inbox_rotate.startRoller() 的句柄（退出时可停）
(async () => {
  ensureDir(OUT_DIR);
  loadState();
  try { fs.writeFileSync(PID_FILE, String(process.pid), 'utf8'); } catch (e) {}
  try { if (!fs.existsSync(ERR_FILE)) fs.writeFileSync(ERR_FILE, '', 'utf8'); } catch (e) {}

  if (ONCE) {
    await connect();
    const t = await tick('once');
    console.log(JSON.stringify({ ok: !!(t && t.ok), health: healthObj(), events: state.events, convCount: state.convCount, lastError: state.lastError }, null, 1));
    try { if (cdp) cdp.close(); } catch (e) {}
    process.exit(t && t.ok ? 0 : 1);
  }

  log('inbox_server v3 启动 pid=' + process.pid + ' mode=events+watermark maxText=' + MAX_TEXT_CHARS + ' sendLog=' + SEND_LOG);
  await startHttp().catch((e) => { log('HTTP 启动失败', String(e.message || e)); process.exit(1); });

  const connectLoop = async () => {
    if (state.connected && cdp && cdp.alive) return;
    if (state.connectBusy) return;
    const ok = await connect();
    if (ok) { await fallbackPass(); }
  };
  await connectLoop();
  setInterval(() => { connectLoop().catch(() => {}); }, RECONNECT_MS);
  setInterval(() => { fallbackPass().catch(() => {}); }, FALLBACK_MS);

  setTimeout(() => { if (!state.sendBusy) refreshStrangers().catch(() => {}); }, 25000);
  // ④-b 发送期间不跑陌生人刷新：refresh 会进箱/退箱，和 /send 的兜底会互相踩界面
  setInterval(() => { if (!state.sendBusy) refreshStrangers().catch(() => {}); }, STRANGER_MS);

  // 同生共死：抖音进程/ CDP 都没了 → 连续 3 次（≈90s）→ 写 EXIT douyin-gone 后退出
  setTimeout(() => { watchdogProbe().catch(() => {}); }, 1500);
  setInterval(() => { watchdogProbe().catch(() => {}); }, WATCHDOG_MS);
  log(`自检已启用：每 ${watchdog.everySec}s 一次，连续 ${WATCHDOG_MAX_FAILS} 次探不到 ${DOUYIN_PROC}/${CDP_BASE} 即退出`);
  // ⑨ store-empty 自愈已启用：连续 3 次 tick 空 → navigate/reload 回 /chat?isPopup=1
  log(`store-empty 自愈已启用：连续 ${HEAL_STREAK} 次 tick conv=0 → Page.navigate ${CHAT_URL} → 等 ${HEAL_WAIT_NAV_MS}ms → 仍空且 URL 含 /chat 才 Page.reload → 等 ${HEAL_WAIT_RELOAD_MS}ms（+${HEAL_EXTRA_MS}ms 宽限），失败间隔 ${Math.round(HEAL_MIN_GAP_MS / 1000)}s 再试`);

  // ⑧ 统一清理：启动 5s 后先补跑一次（把上次退出后堆的欠账滚掉），之后每 6h 一次
  try { roller = startRoller(log); } catch (e) { log('滚动清理挂载失败', String((e && e.message) || e)); }

  process.on('uncaughtException', (e) => { log('uncaught', String(e && e.message || e)); });
  process.on('unhandledRejection', (e) => { log('unhandled', String(e && e.message || e)); });
  process.on('SIGINT', () => { log('SIGINT 退出'); try { if (roller) roller.stop(); } catch (e) {} try { if (cdp) cdp.close(); } catch (e) {} process.exit(0); });
  process.on('SIGTERM', () => { try { if (roller) roller.stop(); } catch (e) {} try { if (cdp) cdp.close(); } catch (e) {} process.exit(0); });
})();
