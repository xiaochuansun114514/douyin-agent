// 健壮发送：找不到行 → 自动点开陌生人框展开 → 重试；发送后按"目标 cid"核对
// 用法: node dm_send_auto.js --nick "昵称" --text "内容" [--text-file path]
const L = require('./cdp_lib');
const { execFileSync } = require('child_process');

const FIRE = `(el) => {
  const r = el.getBoundingClientRect();
  const o = { bubbles: true, cancelable: true, clientX: r.x + r.width/2, clientY: r.y + r.height/2, view: window, button: 0 };
  el.dispatchEvent(new PointerEvent('pointerdown', o));
  el.dispatchEvent(new MouseEvent('mousedown', o));
  el.dispatchEvent(new PointerEvent('pointerup', o));
  el.dispatchEvent(new MouseEvent('mouseup', o));
  el.dispatchEvent(new MouseEvent('click', o));
}`;

(async () => {
  const o = await L.open();
  const cdp = o.cdp;
  const ai = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; };
  const nick = ai('--nick');
  const textFile = ai('--text-file');
  let text = ai('--text') || '';
  if (textFile) { try { text = require('fs').readFileSync(textFile, 'utf8'); } catch (e) {} }
  text = require('./tidy_text').tidy(text);

  const out = { nick, ok: false, steps: [] };
  try {
    const isOpen = () => L.evaluate(cdp, `(() => { const e = document.querySelector('.conversationConversationListwrapper'); return !!(e && e.getBoundingClientRect().width > 0); })()`);
    if (!(await isOpen())) { await L.clickExactText(cdp, '消息'); await L.settle(2000); }

    // 目标 convId
    const want = await L.evaluate(cdp, `(() => {
      const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
      const st = window.conversationStore, uis = window.userInfoStore;
      const scan = (ids, map) => {
        let best = null;
        for (const id of (ids ? Array.from(ids) : [])) {
          const c = map && map.get ? map.get(id) : null; if (!c) continue;
          const u = uis.usersInfoMap.get(String(c.toParticipantUserId || ''));
          const nk = u ? norm(u.nickname) : '';
          if (!nk.includes(${JSON.stringify(nick)})) continue;
          let n = 0;
          try { n = (c.getMessageList() || []).length; } catch (e) {}
          // ★ 2026-11-05：同一个人可能挂着两条会话（一条空的），取消息最多的那条
          if (!best || n > best.n) best = { id: String(id), nick: nk, n };
        }
        return best;
      };
      const sids = st.strangerConversationMap ? Array.from(st.strangerConversationMap.keys()) : [];
      const a = scan(st.sortedConversationIdList, st.conversationMap);
      const b = scan(sids, st.strangerConversationMap);
      if (!a) return b; if (!b) return a;
      return b.n > a.n ? b : a;
    })()`);
    if (!want) throw new Error('conv not found');
    out.target = want;

    const cur = () => L.evaluate(cdp, `String(window.conversationStore.curConversationId || '')`);

    // 切换（找行；找不到就点陌生人框再找）
    if ((await cur()) !== want.id) {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt === 1) {
          // 重新打开面板，让陌生人框渲染
          await L.clickExactText(cdp, '消息'); await L.settle(1500);
          await L.clickExactText(cdp, '消息'); await L.settle(2800);
        }
        if (attempt === 2) {
          // ★ 2026-11-08：列表是虚拟化的，DOM 里只有最近 ~20 行。
          //   必须 set scrollTop **再派发 scroll 事件**，react 才会重渲染（只设 scrollTop 没用）。
          out.scrollStep = await L.evaluate(cdp, `(async () => {
            const sleep = ms => new Promise(r => setTimeout(r, ms));
            const norm = s => String(s || '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();
            const target = ${JSON.stringify(nick)};
            const panel = document.querySelector('.conversationConversationListwrapper');
            if (!panel) return { err: 'no-panel' };
            const has = () => [...document.querySelectorAll('.conversationConversationItemwrapper')].some(x => norm(x.innerText).indexOf(target) >= 0);
            panel.scrollTop = 0; panel.dispatchEvent(new Event('scroll', { bubbles: true })); await sleep(700);
            if (has()) return { hit: 'top' };
            for (let i = 0; i < 14; i++) {
              panel.scrollTop = Math.min(panel.scrollHeight, panel.scrollTop + 700);
              panel.dispatchEvent(new Event('scroll', { bubbles: true }));
              await sleep(700);
              if (has()) return { hit: 'scroll', st: panel.scrollTop };
            }
            return { hit: null, st: panel.scrollTop };
          })()`);
          await L.settle(900);
        }
        if (attempt === 3 || attempt === 4) {
          // ★ 2026-11-08 真修：陌生人盒子不是 .conversationStrangerBoxwrapper（class 根本不存在）。
          //   正确姿势：conversationStore.enterStrangerBox()/enterFoldBox() 展开，
          //   行在 .conversationStrangerConversationListlistWrapper 里，且必须点 rowArea2。
          out.boxStep = await L.evaluate(cdp, `(async () => {
            const st = window.conversationStore;
            const sleep = ms => new Promise(r => setTimeout(r, ms));
            const res = { which: ${attempt === 3 ? "'stranger'" : "'fold'"} };
            if (${attempt === 3}) {
              try { if (st.refreshStrangerConversationList) await st.refreshStrangerConversationList(); } catch (e) {}
              try { if (st.loadMoreStrangerConversation) await st.loadMoreStrangerConversation(); } catch (e) {}
              try { if (st.enterStrangerBox) st.enterStrangerBox(); } catch (e) { res.err = String(e).slice(0, 60); }
            } else {
              try { if (st.enterFoldBox) st.enterFoldBox(); } catch (e) { res.err = String(e).slice(0, 60); }
            }
            await sleep(1500);
            res.cur = String(st.curConversationId || '');
            res.rows = document.querySelectorAll('.conversationConversationItemwrapper').length;
            return res;
          })()`);
          await L.settle(1800);
        }
        const clicked = await L.evaluate(cdp, `(() => {
          const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
          const target = ${JSON.stringify(nick)};
          const boxSel = ${attempt === 4 ? "'.conversationFoldConversationListlistWrapper'" : "'.conversationStrangerConversationListlistWrapper'"};
          const roots = [];
          const box = document.querySelector(boxSel);
          if (box) roots.push(box);
          roots.push(document);
          for (const root of roots) {
            for (const r of root.querySelectorAll('.conversationConversationItemwrapper')) {
              const t = norm((r.querySelector('.conversationConversationItemtitle') || {}).innerText || r.innerText);
              if (!t || !t.includes(target)) continue;
              try { r.scrollIntoView({ block: 'center' }); } catch (e) {}
              const hit = r.querySelector('.conversationConversationItemrowArea2') || r;
              (${FIRE})(hit);
              return t.slice(0, 40);
            }
          }
          return null;
        })()`);
        out.steps.push('try' + attempt + ':' + (clicked || 'notfound'));
        await L.settle(2200);
        if ((await cur()) === want.id) break;
      }
    }
    out.cur = await cur();
    if (out.cur !== want.id) throw new Error('switch failed: ' + out.cur);

    // ★ 2026-11-08：发完必须核对；verify 不过就重发，最多 3 次（21:33 那批就是只看了 steps 才漏的）
    for (let __try = 1; __try <= 3; __try++) {
      out.sendTries = __try;
      // 发送（复用 dm_send6：它发现已在目标会话会跳过切换）
      // ★ 关键修复（2026-10-26）：dm_send6 的 verify 会误判（write:ok 但 verify-failed 且退出码非 0），
      //   以前 execFileSync 会直接抛异常 → 调用方以为没发出去 → 重试 → 私信重复。
      //   现在吞掉子进程异常，一律靠下面的会话核对决定成败。
      try {
        const r = execFileSync('node', ['dm_send6.js', '--nick', nick, '--text', text], { windowsHide: true, encoding: 'utf8', timeout: 240000 });
        const line = String(r).split('\n').filter(l => l.includes('"ok"')).pop() || '';
        out.send = line.slice(0, 160);
      } catch (e) {
        out.sendRaw = String((e && (e.stdout || e.message)) || '').slice(0, 300);
        out.childFailed = true;   // 不等于没发出去，下面核对为准
      }

      // 关键：按目标 cid 核对，而不是读"当前会话"
      await L.settle(1500);
      const verify = await L.evaluate(cdp, `(() => {
        const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
        const st = window.conversationStore;
        const want = ${JSON.stringify(want.id)};
        const c = st.conversationMap.get(want) || (st.strangerConversationMap && st.strangerConversationMap.get(want));
        if (!c) return { ok: false, why: 'conv missing' };
        const list = c.getMessageList() || [];
        const me = String((window.userInfoStore.curLoginUserInfo || {}).uid || '');
        const last = list[list.length - 1] || {};
        let t = '';
        try { const j = JSON.parse(last.content || '{}'); t = j.text || j.display_name || ''; } catch (e) { t = String(last.content || ''); }
        return { ok: true, total: list.length, lastMine: String(last.sender || '') === me, lastText: norm(t).slice(0, 40) };
      })()`);
      out.verify = verify;
      // 用相似度判定（旧版严格末8字在昵称含特殊符号/消息含emoji时会误判，导致重复发送）
      const { similarity } = require('./verify_lib');
      const sim = verify.ok && verify.lastMine ? similarity(verify.lastText, text) : 0;
      out.similarity = Number(sim.toFixed(2));
      out.ok = verify.ok && verify.lastMine && sim >= 0.7;
      // 只要末条是我发的就不再重发（相似度低多半是表情/解析差异，重发会变重复消息）
      if (out.ok || (out.verify && out.verify.lastMine)) break;
      await L.settle(1500);
    }
    console.log(JSON.stringify(out));
  } catch (e) {
    out.error = e.message;
    console.log(JSON.stringify(out));
  } finally { cdp.close(); }
})();
