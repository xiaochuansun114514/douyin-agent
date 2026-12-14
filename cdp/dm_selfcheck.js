'use strict';
/**
 * dm_selfcheck.js —— 私信监听「自检」（不是巡检：不发消息、不点任何按钮、绝不 reload）
 *
 * 目的：每天中午/晚上问一句「监听是不是真的在干活」，
 *       重点抓「有消息但没报给我」这种 bug。
 *
 * 两条独立通道对账：
 *   通道 A（新）：GET http://127.0.0.1:8765/events        —— 监听服务认为待回哪些
 *   通道 B（老）：直连 CDP 读 chat 弹窗的 window.conversationStore —— 不经过监听服务
 *
 * 判定：
 *   B 有、A 没有           → MISSED（监听漏报，最严重）
 *   A 有、B 没有           → STALE （ack/缓存，不严重）
 *   两边都空               → OK
 *   健康检查任一不过        → BROKEN
 *
 * 关于水位（重要，2026-11-25 起）：
 *   已 POST /ack（replied/skip）的会话，监听服务按设计「永远不再报」，
 *   于是它会出现在 B、但按规矩不该出现在 A。这不是漏报。
 *   所以脚本会读 _inbox_state.json 的 lastSeenMsgKey 做精确比对：
 *     - key 完全一致        → 记入 skipped[]，不算 MISSED（默认口径）
 *     - key 不一致/没记录    → 记入 missed[]，算 MISSED
 *   需要严格按字面口径（B有A无即 MISSED，不看水位）时加 --strict。
 *
 * 退出码：OK→0  STALE→1  MISSED→2  BROKEN→3
 *
 * 用法：
 *   node dm_selfcheck.js                 # 一行 JSON
 *   node dm_selfcheck.js --strict        # 水位也算 MISSED（字面口径）
 *   node dm_selfcheck.js --print-detail  # 追加第二行明细到 stdout
 *   node dm_selfcheck.js --no-detail     # 不写明细文件
 *   node dm_selfcheck.js --self-test     # 假数据跑对账分支，验证判定逻辑
 *   node dm_selfcheck.js --sim-a-empty   # 【仅验证用】忽略 /events，拿真实 B 数据证明 MISSED 会触发
 *   node dm_selfcheck.js --ignore-watermark  # 【仅验证用】假装没 ack 过，配合上面复现「真待回但没报」
 *
 * 只读保证：通道 B 只做 Runtime.evaluate 读取，不 click / 不导航 / 不 reload / 不发消息。
 */

const fs = require('fs');
const npath = require('path');
const { execSync } = require('child_process');
const L = require('./cdp_lib');

const API = (process.env.DM_SELFCHECK_API || 'http://127.0.0.1:8765').replace(/\/+$/, '');
const STATE_FILE = process.env.DM_SELFCHECK_STATE || 'data\\_inbox_state.json';
const DETAIL_PATH = process.env.DM_SELFCHECK_DETAIL || npath.join(__dirname, 'dm_selfcheck_last.json');
const HTTP_MS = Number(process.env.DM_SELFCHECK_HTTP_MS || 6000);
const BUDGET_MS = Number(process.env.DM_SELFCHECK_BUDGET_MS || 45000);
const PREVIEW = 20;

const ARGV = process.argv.slice(2);
const hasFlag = (f) => ARGV.includes(f);
const optVal = (f, d) => {
  const i = ARGV.indexOf(f);
  return i >= 0 && ARGV[i + 1] && !ARGV[i + 1].startsWith('--') ? ARGV[i + 1] : d;
};
const OPT = {
  strict: hasFlag('--strict'),
  printDetail: hasFlag('--print-detail'),
  noDetail: hasFlag('--no-detail'),
  selfTest: hasFlag('--self-test'),
  debug: hasFlag('--debug'),
  // 仅用于验证判定链路：忽略 /events 的返回（假装监听漏报），B 通道照常读真实页面。
  // 不写状态、不改消息、不影响监听服务；验完直接不带这个参数跑就是真实结果。
  simAEmpty: hasFlag('--sim-a-empty'),
  // 仅用于验证：忽略 _inbox_state.json 水位（假装这些都没 ack 过）
  ignoreWatermark: hasFlag('--ignore-watermark'),
};

// ───────────────────────── 小工具 ─────────────────────────
function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
function preview(s) { return norm(s).slice(0, PREVIEW); }
function fnv(s) {
  let h = 2166136261 >>> 0;
  const str = String(s);
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return ('00000000' + h.toString(16)).slice(-8);
}
function dbg(...a) { if (OPT.debug) console.error('[dbg]', ...a); }
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(HTTP_MS) });
  const txt = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  try { return JSON.parse(txt); } catch (e) { throw new Error('bad json: ' + txt.slice(0, 80)); }
}

// ───────────────────────── 通道 A：监听服务 ─────────────────────────
async function channelA() {
  const t0 = Date.now();
  try {
    const j = await getJson(API + '/events');
    const items = (j.items || []).map((e) => ({
      cid: String(e.cid || ''),
      nick: norm(e.name),
      text: preview(e.lastText),
      lastTime: e.lastTime || '',
      msgKey: String(e.msgKey || ''),
      isStranger: !!e.isStranger,
      count: Number(e.count || 1),
      from: 'A',
    })).filter((x) => x.cid);
    return { ok: true, items, count: Number(j.count != null ? j.count : items.length), ms: Date.now() - t0, error: '' };
  } catch (e) {
    return { ok: false, items: [], count: 0, ms: Date.now() - t0, error: String(e.message).slice(0, 160) };
  }
}

// ───────────────────────── 通道 B：直读页面 store ─────────────────────────
// 取末条规则、文本兜底、msgKey 算法全部与 inbox_server 的 tick 对齐（否则水位比对会假阳性），
// 但数据来自「此刻页面的 store」，不经过监听服务的任何缓存。
const F_COLLECT_B = `(() => {
  const st = window.conversationStore;
  const uis = window.userInfoStore || {};
  if (!st) return { ok: false, reason: 'no-store' };
  const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const fnv = (s) => { let h = 2166136261 >>> 0; const str = String(s); for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return ('00000000' + h.toString(16)).slice(-8); };
  const timeOf = (d) => { if (d == null) return 0; if (d instanceof Date) return d.getTime(); if (typeof d === 'number') return d; const t = Date.parse(d); return isNaN(t) ? 0 : t; };
  let me = '';
  try { me = String((uis.curLoginUserInfo || {}).uid || ''); } catch (e) {}
  const convMap = st.conversationMap || null;
  const strMap = st.strangerConversationMap || null;
  const seen = new Set();
  const order = [];
  for (const m of [convMap, strMap]) {
    if (!m) continue;
    try { for (const k of m.keys()) { const s = String(k); if (!seen.has(s)) { seen.add(s); order.push(s); } } } catch (e) {}
  }
  const items = [];
  let noMsg = 0;
  for (const cid of order) {
    let c = null;
    try { c = (convMap && convMap.get(cid)) || (strMap && strMap.get(cid)) || null; } catch (e) {}
    if (!c) continue;
    let isStranger = false;
    try { isStranger = !!(strMap && strMap.has && strMap.has(cid)); } catch (e) {}
    // 末条：与 tick 一致的「四个字段取 createdAt 最大」
    let last = null;
    try {
      const ms = [c.myLastMessage, c.myLastVisibleMessage, c.lastMessage, c.lastVisibleMessage].filter(Boolean);
      let best = -1;
      for (const m of ms) { const t = timeOf(m.createdAt); if (t >= best) { best = t; last = m; } }
    } catch (e) {}
    if (!last) { noMsg++; items.push({ cid, isStranger, nick: '', isMine: null, text: '', msgKey: '', noLast: true }); continue; }
    let isMine = null, text = '', type = '', tms = 0, sender = '', msgKey = '', mid = '';
    try {
      sender = String(last.sender || '');
      if (sender) isMine = (sender === me);
      else isMine = (typeof last.isMyMessage === 'boolean') ? last.isMyMessage : null;
    } catch (e) {}
    try { type = String(last.type || ''); } catch (e) {}
    try { const pc = last.parsedContent; if (pc) text = norm(pc.text || pc.description || ''); } catch (e) {}
    if (!text) { try { if (typeof last.content === 'string') { const j = JSON.parse(last.content); text = norm(j.text || j.description || ''); } } catch (e) {} }
    if (!text) text = type === '110' ? '[卡片]' : (type && type !== '7' ? '[' + type + ']' : '');
    tms = timeOf(last.createdAt);
    try { mid = String(last.serverId || last.messageId || last.msgId || last.id || ''); } catch (e) {}
    if (!mid) { try { mid = String((last.ext && (last.ext.server_message_id || last.ext.serverMessageId)) || ''); } catch (e) {} }
    msgKey = mid ? ('sid:' + mid) : ('h:' + fnv(tms + '|' + sender + '|' + String(text).slice(0, 20)));
    // 昵称：从 cid 推对方 uid，再查 usersInfoMap（与 dm_all / tick 同一路了）
    let nick = '';
    try {
      const parts = String(cid).split(':');
      const other = (parts[2] === me) ? parts[3] : parts[2];
      const u = (uis.usersInfoMap && uis.usersInfoMap.get(String(other || ''))) || null;
      nick = norm((u && u.nickname) || c.nickname || '');
    } catch (e) {}
    items.push({ cid, isStranger, nick, isMine, text, type, msgKey, tms, noLast: false });
  }
  return { ok: true, me, cur: String(st.curConversationId || ''), convCount: order.length, convMapSize: convMap ? convMap.size : 0, strMapSize: strMap ? strMap.size : 0, noMsg, items };
})()`;

async function channelB() {
  const t0 = Date.now();
  let cdp = null;
  try {
    const list = await L.targets();
    // 活 store 在 chat 弹窗；退路才是主窗口
    const target = list.find((t) => t.type === 'page' && /\/chat(\?|$)/.test(t.url || ''))
      || list.find((t) => t.type === 'page' && /douyin\.com/.test(t.url || '') && !/preload-living/.test(t.url || ''));
    if (!target) return { ok: false, items: [], error: 'no-chat-target', ms: Date.now() - t0, meta: {} };
    const o = await L.open(target);
    cdp = o.cdp;
    const raw = await L.evaluate(cdp, F_COLLECT_B);
    if (!raw || !raw.ok) return { ok: false, items: [], error: 'B:' + ((raw && raw.reason) || 'collect-fail'), ms: Date.now() - t0, meta: {} };
    const items = (raw.items || [])
      .filter((x) => x.isMine === false)   // 末条是我 → 无需回
      .map((x) => ({
        cid: String(x.cid || ''),
        nick: norm(x.nick),
        text: preview(x.text),
        msgKey: String(x.msgKey || ''),
        isStranger: !!x.isStranger,
        type: String(x.type || ''),
        lastTime: fmtTime(x.tms),
        from: 'B',
      })).filter((x) => x.cid);
    return {
      ok: true,
      items,
      ms: Date.now() - t0,
      meta: { me: raw.me, cur: raw.cur, convCount: raw.convCount, convMapSize: raw.convMapSize, strMapSize: raw.strMapSize, noMsg: raw.noMsg, url: target.url, targetId: target.id },
      error: '',
    };
  } catch (e) {
    return { ok: false, items: [], error: String(e.message).slice(0, 160), ms: Date.now() - t0, meta: {} };
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
  }
}

// ───────────────────────── 健康检查 ─────────────────────────
function countDouyinProcs() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq douyin.exe" /FO CSV /NH', {
      encoding: 'latin1', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const n = String(out).split(/\r?\n/).filter((l) => /douyin\.exe/i.test(l)).length;
    return { n, source: 'tasklist' };
  } catch (e) {
    return { n: -1, source: 'tasklist-fail:' + String(e.message).slice(0, 60) };
  }
}

async function channelHealth() {
  const t0 = Date.now();
  try {
    const h = await getJson(API + '/health');
    return { ok: true, h, ms: Date.now() - t0, error: '' };
  } catch (e) {
    return { ok: false, h: null, ms: Date.now() - t0, error: String(e.message).slice(0, 160) };
  }
}

function assessHealth(hRes, b, procs) {
  const issues = [];
  const h = hRes.h || {};
  if (!hRes.ok) issues.push('health-unreachable: ' + hRes.error);
  else {
    if (h.healthy !== true) issues.push('healthy!=true' + (Array.isArray(h.issues) && h.issues.length ? ' (' + h.issues.join(',') + ')' : ''));
    if (h.chatTarget !== true) issues.push('chatTarget!=true');
    if (!(Number(h.convCount) > 0)) issues.push('convCount=' + h.convCount + ' (★私信页丢了，监听等于瞎了)');
  }
  if (!b.ok) issues.push('channelB-fail: ' + b.error);
  // 进程数取不到时退到监听服务自己的 watchdog.procAlive（它每 30s 探一次 douyin.exe）
  let n = procs.n, src = procs.source;
  if (n < 0) {
    const alive = h && h.watchdog && h.watchdog.detail ? h.watchdog.detail.procAlive : null;
    if (typeof alive === 'boolean') { n = alive ? 1 : 0; src = 'watchdog-fallback'; }
  }
  if (n === 0) issues.push('douyin.exe=0');
  if (n < 0) issues.push('proc-check-uncertain: ' + procs.source);
  return { issues, procs: n, procSource: src };
}

// ───────────────────────── 对账（纯函数，自检要单测它） ─────────────────────────
function buildWatermarkIndex(wm) {
  const idx = new Map();
  if (!wm || !wm.ok || !wm.cids) return idx;
  for (const cid of Object.keys(wm.cids)) {
    const r = wm.cids[cid] || {};
    idx.set(String(cid), { lastSeenMsgKey: String(r.lastSeenMsgKey || ''), action: String(r.action || ''), lastText: norm(r.lastText) });
  }
  return idx;
}

function watermarkedFor(bItem, wmIdx) {
  const rec = wmIdx.get(bItem.cid);
  if (!rec || !rec.lastSeenMsgKey) return null;
  if (rec.lastSeenMsgKey === bItem.msgKey) return { action: rec.action, exact: true };
  // 无 sid 时的 h: key 依赖文本切片；文本一致也算同一条（只在缺 sid 时放宽）
  if (!/^sid:/.test(bItem.msgKey) && rec.lastText && norm(rec.lastText) === norm(bItem.text) && bItem.text) {
    return { action: rec.action, exact: false };
  }
  return null;
}

/** 对账：返回 {missed, stale, skipped}；missed 里只放「该报没报」的 */
function reconcile(aItems, bItems, wmIdx, { strict = false } = {}) {
  const aMap = new Map(aItems.map((x) => [String(x.cid), x]));
  const bMap = new Map(bItems.map((x) => [String(x.cid), x]));
  const missed = [];
  const skipped = [];
  for (const b of bItems) {
    const cid = String(b.cid);
    if (aMap.has(cid)) continue;
    const wm = watermarkedFor(b, wmIdx);
    const row = {
      cid,
      nick: b.nick,
      text: b.text,
      lastTime: b.lastTime || '',
      msgKey: b.msgKey,
      watermarked: !!wm,
      ackAction: wm ? wm.action : '',
    };
    if (wm) skipped.push(row);
    else missed.push(row);
  }
  const stale = [];
  for (const a of aItems) {
    const cid = String(a.cid);
    if (bMap.has(cid)) continue;
    stale.push({ cid, nick: a.nick, text: a.text, lastTime: a.lastTime || '', msgKey: a.msgKey });
  }
  // --strict：字面口径，水位也算 MISSED
  const missedOut = strict ? missed.concat(skipped) : missed;
  return { missed: missedOut, stale, skipped: strict ? [] : skipped };
}

function decide(issues, missed, stale) {
  if (issues.length) return 'BROKEN';
  if (missed.length) return 'MISSED';
  if (stale.length) return 'STALE';
  return 'OK';
}
const EXIT = { OK: 0, STALE: 1, MISSED: 2, BROKEN: 3 };

function readWatermark() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const j = JSON.parse(raw);
    return { ok: true, cids: j.cids || {}, updatedAt: j.updatedAt || '', file: STATE_FILE, error: '' };
  } catch (e) {
    return { ok: false, cids: {}, updatedAt: '', file: STATE_FILE, error: String(e.message).slice(0, 160) };
  }
}

// ───────────────────────── 自检（--self-test） ─────────────────────────
function selfTest() {
  const wm = { ok: true, cids: { '0:1:9:9': { lastSeenMsgKey: 'sid:900', action: 'skip', lastText: '行' } } };
  const wmIdx = buildWatermarkIndex(wm);
  const A = (cid, text) => ({ cid, nick: 'n' + cid.slice(-1), text: text || '', msgKey: 'sid:1', lastTime: '11-25 10:00' });
  const B = (cid, text, msgKey) => ({ cid, nick: 'n' + cid.slice(-1), text: text || '', msgKey: msgKey || 'sid:1', lastTime: '11-25 10:00' });
  const cases = [
    { name: '01 两边都空 → OK', a: [], b: [], issues: [], want: 'OK' },
    { name: '02 两边一致 → OK', a: [A('0:1:1:1')], b: [B('0:1:1:1', '你好')], issues: [], want: 'OK' },
    { name: '03 B有A无（未ack）→ MISSED', a: [], b: [B('0:1:2:2', '在吗')], issues: [], want: 'MISSED' },
    { name: '04 A有B无 → STALE', a: [A('0:1:3:3')], b: [], issues: [], want: 'STALE' },
    { name: '05 同时漏报+陈旧 → MISSED 优先', a: [A('0:1:3:3')], b: [B('0:1:2:2')], issues: [], want: 'MISSED' },
    { name: '06 convCount=0 → BROKEN', a: [], b: [], issues: ['convCount=0'], want: 'BROKEN' },
    { name: '07 健康正常但B通道失败 → BROKEN', a: [], b: [], issues: ['channelB-fail: no-store'], want: 'BROKEN' },
    { name: '08 B有A无但已 skip 水位 → OK（计入 skipped）', a: [], b: [B('0:1:9:9', '行', 'sid:900')], issues: [], want: 'OK' },
    { name: '09 同上但 --strict → MISSED', a: [], b: [B('0:1:9:9', '行', 'sid:900')], issues: [], want: 'MISSED', strict: true },
    { name: '10 水位是旧消息 key（新消息来了）→ MISSED', a: [], b: [B('0:1:9:9', '新话', 'sid:901')], issues: [], want: 'MISSED' },
  ];
  const results = cases.map((c) => {
    const r = reconcile(c.a, c.b, wmIdx, { strict: !!c.strict });
    const v = decide(c.issues, r.missed, r.stale);
    return {
      name: c.name,
      pass: v === c.want && EXIT[v] === EXIT[c.want],
      want: c.want, got: v, exit: EXIT[v],
      missed: r.missed.map((x) => x.cid), stale: r.stale.map((x) => x.cid), skipped: r.skipped.map((x) => x.cid),
    };
  });
  const pass = results.every((r) => r.pass);
  const out = { selfTest: true, pass, total: results.length, failed: results.filter((r) => !r.pass).map((r) => r.name), cases: results };
  console.log(JSON.stringify(out));
  if (OPT.printDetail) console.log(JSON.stringify(out, null, 2));
  process.exit(pass ? 0 : 1);
}

// ───────────────────────── 主流程 ─────────────────────────
async function main() {
  if (OPT.selfTest) return selfTest();
  const t0 = Date.now();
  let budgetTimer = setTimeout(() => {
    const out = {
      ok: false, verdict: 'BROKEN', aCount: 0, bCount: 0, missed: [], stale: [], skipped: [],
      health: { healthy: null, chatTarget: null, convCount: null, douyinProcs: null, aOk: false, bOk: false, issues: ['timeout>' + BUDGET_MS + 'ms'] },
      ms: Date.now() - t0,
    };
    console.log(JSON.stringify(out));
    process.exit(EXIT.BROKEN);
  }, BUDGET_MS);

  const [healthRes, procs] = [await channelHealth(), countDouyinProcs()];
  const a1 = await channelA();
  const b = await channelB();
  // 二次抓 A：B 读完后再看一眼，避免「新消息刚好在 A 上一 tick 之后到」造成瞬时假 MISSED。
  // 取两次 A 的并集（真漏报会在两次里都缺）。
  const a2 = await channelA();
  const aItems = (() => {
    const m = new Map();
    for (const x of a1.items) m.set(x.cid, x);
    for (const x of a2.items) if (!m.has(x.cid)) m.set(x.cid, x);
    return [...m.values()];
  })();
  const aOk = a1.ok || a2.ok;
  const aError = a1.ok ? (a2.ok ? '' : a2.error) : a1.error;
  if (OPT.simAEmpty) { aItems.length = 0; dbg('sim-a-empty: 已忽略 /events 返回，仅用于验证 MISSED 判定'); }

  const wm = readWatermark();
  const wmIdx = OPT.ignoreWatermark ? new Map() : buildWatermarkIndex(wm);
  const { missed, stale, skipped } = reconcile(aItems, b.items, wmIdx, { strict: OPT.strict });
  const hp = assessHealth(healthRes, b, procs);
  const issues = hp.issues;
  if (wm.ok === false) dbg('watermark unreadable:', wm.error); // 读不到水位时不判 BROKEN，但会把水印全部当未处理 → 走 MISSED，宁可吵
  const verdict = decide(issues, missed, stale);

  const h = healthRes.h || {};
  const out = {
    ok: verdict === 'OK',
    verdict,
    aCount: aItems.length,
    bCount: b.items.length,
    missed,
    stale,
    skipped,
    health: {
      healthy: h.healthy != null ? h.healthy : null,
      chatTarget: h.chatTarget != null ? h.chatTarget : null,
      convCount: h.convCount != null ? h.convCount : null,
      douyinProcs: hp.procs,
      procSource: hp.procSource,
      aOk,
      bOk: b.ok,
      bConvCount: b.meta && b.meta.convCount != null ? b.meta.convCount : null,
      issues,
    },
    ms: Date.now() - t0,
  };

  const detail = {
    at: new Date().toISOString(),
    opts: OPT,
    verdict,
    aItems, bItems: b.items,
    watermark: { file: STATE_FILE, ok: wm.ok, updatedAt: wm.updatedAt, error: wm.error, count: wmIdx.size },
    channelMs: { health: healthRes.ms, a1: a1.ms, a2: a2.ms, b: b.ms },
    aError, bMeta: b.meta, bError: b.error,
    rawHealth: h,
    out,
  };
  if (!OPT.noDetail) {
    try { fs.writeFileSync(DETAIL_PATH, JSON.stringify(detail, null, 2)); } catch (e) { dbg('detail write fail:', e.message); }
  }

  // 一行 JSON 是契约；明细另存文件
  const line = { ...out, detail: OPT.noDetail ? '' : DETAIL_PATH };
  console.log(JSON.stringify(line));
  if (OPT.printDetail) console.log(JSON.stringify(detail, null, 2));
  clearTimeout(budgetTimer);
  process.exit(EXIT[verdict]);
}

main().catch((e) => {
  const out = {
    ok: false, verdict: 'BROKEN', aCount: 0, bCount: 0, missed: [], stale: [], skipped: [],
    health: { healthy: null, chatTarget: null, convCount: null, douyinProcs: null, aOk: false, bOk: false, issues: ['crash: ' + String(e && e.message).slice(0, 200)] },
    ms: -1,
  };
  console.log(JSON.stringify(out));
  process.exit(EXIT.BROKEN);
});
