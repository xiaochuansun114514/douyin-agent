'use strict';

const fs = require('fs');

const ENDPOINT = (process.env.CDP_ENDPOINT || 'http://127.0.0.1:9222').replace(/\/+$/, '');

async function getJson(path) {
  const res = await fetch(ENDPOINT + path, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error('WebSocket error: ' + (e.message || e.type))));
    });
    this.ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (!msg.id) { this.events.push(msg); return; }
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else pending.resolve(msg.result);
    });
    this.ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('WebSocket closed'));
      this.pending.clear();
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return result;
  }

  close() { try { this.ws.close(); } catch {} }
}

function isMainPage(t) {
  return t.type === 'page' && /douyin\.com/.test(t.url || '') && !/preload-living/.test(t.url || '');
}

async function version() {
  return getJson('/json/version');
}

async function targets() {
  return getJson('/json/list');
}

async function mainTarget() {
  const list = await targets();
  // ★ 2026-11-19：主窗口停在视频页时，主窗口的 IM store 只有会话壳、没有消息体
  //   （dm_all.js 报 store-not-loaded，发消息也没法 verify）。真正的活 store 在 IM 独立弹窗
  //   https://www.douyin.com/chat?isPopup=1 里。私信巡检时用 DM_BIND_CHAT=1 强制绑它。
  if (process.env.DM_BIND_CHAT === '1') {
    const chatWin = list.find((t) => t.type === 'page' && /\/chat(\?|$)/.test(t.url || ''));
    if (chatWin) return chatWin;
  }
  // /chat is a separate IM popup window. Main-page scripts must not bind to it.
  const pages = list.filter((t) => t.type === 'page' && t.url && t.url !== 'about:blank' && !/\/chat(\?|$)/.test(t.url));
  return (
    pages.find((t) => /\/video\//.test(t.url)) ||
    pages.find((t) => /douyin\.com\/jingxuan/.test(t.url)) ||
    pages.find((t) => /douyin\.com\/user\//.test(t.url)) ||
    pages.find((t) => /douyin\.com/.test(t.url) && !/preload-living/.test(t.url)) ||
    pages[0]
  );
}

async function open(target) {
  if (!target) target = await mainTarget();
  if (!target || !target.webSocketDebuggerUrl) throw new Error('no debuggable page target');
  const cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send('Runtime.enable').catch(() => {});
  await cdp.send('Page.enable').catch(() => {});
  await cdp.send('Page.bringToFront').catch(() => {});
  return { cdp, target };
}

async function evaluate(cdp, expression, { awaitPromise = true, userGesture = true } = {}) {
  const out = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
    userGesture,
  });
  if (out.exceptionDetails) {
    const desc = out.exceptionDetails.exception?.description || out.exceptionDetails.text;
    throw new Error('page eval failed: ' + desc);
  }
  return out.result.value;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(cdp, expression, timeout = 10000, interval = 250) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await evaluate(cdp, expression);
      if (last) return last;
    } catch (e) { last = e.message; }
    await sleep(interval);
  }
  throw new Error('waitFor timeout: ' + expression.slice(0, 120) + ' last=' + JSON.stringify(last));
}

async function mouseClick(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(50);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

async function clickRect(cdp, rect) {
  const x = Math.round(rect.x + rect.w / 2);
  const y = Math.round(rect.y + rect.h / 2);
  await mouseClick(cdp, x, y);
  return { x, y };
}

async function clickExactText(cdp, text, { tag = '*', nth = 0, requireVisible = true } = {}) {
  const data = await evaluate(cdp, `(() => {
    const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
    const els = Array.from(document.querySelectorAll(${JSON.stringify(tag)}));
    const hits = [];
    for (const el of els) {
      const t = norm(el.innerText || el.textContent || '');
      if (t !== ${JSON.stringify(text)}) continue;
      const r = el.getBoundingClientRect();
      if (${requireVisible ? '!(r.width > 0 && r.height > 0)' : 'false'}) continue;
      hits.push({ x: r.x, y: r.y, w: r.width, h: r.height, tag: el.tagName, cls: String(el.className).slice(0,120) });
    }
    return hits;
  })()`);
  if (!data.length) throw new Error(`no element with exact text ${JSON.stringify(text)}`);
  const hit = data[Math.min(nth, data.length - 1)];
  const pt = await clickRect(cdp, hit);
  return { ...hit, ...pt, count: data.length };
}

async function insertText(cdp, text) {
  await cdp.send('Input.insertText', { text });
}

async function key(cdp, type, keyName, code, windowsVirtualKeyCode, text) {
  const params = {
    type,
    key: keyName,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode,
    modifiers: 0,
  };
  if (text) params.text = text;
  await cdp.send('Input.dispatchKeyEvent', params);
}

async function pressEnter(cdp) {
  await key(cdp, 'keyDown', 'Enter', 'Enter', 13, '\r');
  await key(cdp, 'keyUp', 'Enter', 'Enter', 13);
}

async function screenshot(cdp, filePath) {
  const out = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(filePath, Buffer.from(out.data, 'base64'));
  return filePath;
}

async function listAll() {
  const list = await targets();
  for (const t of list) {
    console.log(`- [${t.type}] ${JSON.stringify(t.title)} ${t.url || ''} id=${t.id}`);
  }
  return list;
}

function printJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}


// settle(ms) —— 点击/导航后等页面稳定（含两帧渲染）
// 建议值：tab/面板 1200、视频详情 2500、creator 后台 3500
async function settle(ms = 1200) { await sleep(ms); }
module.exports = {
  ENDPOINT, CDP, getJson, version, targets, mainTarget, open, evaluate,
  sleep, waitFor, mouseClick, clickRect, clickExactText, insertText, key, pressEnter,
  screenshot, listAll, printJson, settle,
};
