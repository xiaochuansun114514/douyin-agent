#!/usr/bin/env node
'use strict';
/**
 * dm_open_row.js —— 按昵称片段点开列表里第一条匹配的会话行
 * node op.js dm -- node dm_open_row.js --match "肉" --cid "0:1:..."
 */
const L = require('./cdp_lib');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const MATCH = arg('match', '');
const CID = arg('cid', '');

(async () => {
  const out = { ok: false, match: MATCH };
  const o = await L.open(); const cdp = o.cdp;
  const ev = (e) => L.evaluate(cdp, e);
  try {
    const w = await ev(`(() => { const e = document.querySelector('.conversationConversationListwrapper'); return e ? Math.round(e.getBoundingClientRect().width) : 0; })()`);
    if (!w) { await L.clickExactText(cdp, '消息'); await L.settle(2500); }
    await ev(`(() => { const st = window.conversationStore; try { if (st.leaveStrangerBox) st.leaveStrangerBox(); } catch(e){} return 1; })()`);
    await L.settle(1200);
    const clicked = await ev(`(() => {
      const norm = s => String(s||'').replace(/\\s+/g,' ').trim();
      const lw = document.querySelector('.conversationConversationListwrapper');
      let sc = null;
      for (const el of [lw, ...lw.querySelectorAll('*')]) { if (el && el.scrollHeight > el.clientHeight + 30) { sc = el; break; } }
      if (sc) { sc.scrollTop = 0; sc.dispatchEvent(new Event('scroll', {bubbles:true})); }
      const rows = [...document.querySelectorAll('.conversationConversationItemwrapper')];
      let row = null;
      for (const r of rows) {
        const t = norm((r.querySelector('.conversationConversationItemtitle')||{}).innerText || '');
        if (t && t.includes(${JSON.stringify(MATCH)})) { row = r; break; }
      }
      if (!row) return { ok: false, rows: rows.length };
      const hit = row.querySelector('.conversationConversationItemrowArea2') || row;
      const rc = hit.getBoundingClientRect();
      try { row.scrollIntoView({ block: 'center' }); } catch(e) {}
      const op = { bubbles: true, cancelable: true, view: window, clientX: rc.x + rc.width/2, clientY: rc.y + rc.height/2, button: 0 };
      ['pointerdown','mousedown','pointerup','mouseup','click'].forEach(t => hit.dispatchEvent(new MouseEvent(t, op)));
      return { ok: true, title: norm(row.innerText).slice(0,30), y: Math.round(rc.y) };
    })()`);
    out.click = clicked;
    await L.settle(2200);
    out.cur = await ev(`String(window.conversationStore.curConversationId || '')`);
    out.editor = await ev(`[...document.querySelectorAll('.messageEditorinputArea')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; }).length`);
    out.ok = !!(clicked && clicked.ok && (!CID || out.cur === CID) && out.editor > 0);
  } catch (e) {
    out.error = String(e && e.message || e).slice(0, 160);
  } finally {
    console.log(JSON.stringify(out));
    process.exitCode = out.ok ? 0 : 1;
    cdp.close();
  }
})();
