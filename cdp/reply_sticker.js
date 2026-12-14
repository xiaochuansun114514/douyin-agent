#!/usr/bin/env node
'use strict';

/**
 * reply_sticker.js —— 回「纯表情/贴纸」评论（正文为空，只有表情图/大表情）
 *
 * ── 2026-11-24 重写（本次事故修复）────────
 *  事故：第 5 集 7711137344077729050，观众「追凉」只发了个表情包（正文为空），
 *        跑 `--nick "追凉" --dom-send` 返回了 nick:"追凉" 但 find:{ok:true,i:45,t:"神 ... 叫 哦鲸鲸 多可爱呀"}，
 *        结果两次都把回复挂给了「神」（cid 7711539564918309667 / 7711539543359832872，已删）。
 *  根因：find 里 `--nick` 匹配不到时**静默回退**到「正文最短的一条」（`x.t.length < 40`），
 *        而且昵称里的 emoji 是 <img alt>，innerText 拿不到 → 昵称基本匹配不上 → 必然回退。
 *  修法：
 *   ① --cid 精确目标（最优先）：按 React fiber 的 commentInfo.cid 定位，完全不用昵称。
 *      目标不在 DOM 里时，用页面自己的 fetchComment 取回该条，再经 comment-list 自己的 setState 补进列表
 *      （不 reload、不导航、不注入真实鼠标）。
 *   ② --nick 只做**过滤**：昵称 = 作者节点 innerText + 其内 img alt 拼接；0 个候选 → nick-not-found 报错退出，
 *      **绝不回退到「随便挑一条」**；多个候选先挑纯表情条，再取最新 cid，并在输出里列 candidates / picked / matchMode。
 *      目标还没被渲染出来时，同样会用页面自己的 fetchComment 找回，但**只接受去空白后全等的唯一同名条**；
 *      接口里有多条同名 → nick-ambiguous（列出候选，让你改用 --cid），仍然不猜。
 *   ③ 发送前硬闸四道：可见编辑框必须在目标 item 内 → 输入容器在目标 item 内 → 纸飞机在目标 item 且在该容器内
 *      → 编辑框所属 item 的 cid 必须 === 目标 cid。任一道不过就拒发（editor-not-in-item / box-not-in-item /
 *      btn-not-in-item / btn-not-in-box / editor-cid-mismatch）。
 *   ④ 发送后只认「目标楼涨了」：fetchReply(cid) 的 total / DOM 楼内条数 +1，并核楼尾是不是我。
 *      文案出现在评论列表里**不算**成功（旧版就是这么误判的）。
 *   ⑤ --probe-only（别名 --dry / --dry-run）：只定位 + 打标记 + 查回复按钮，不点、不写、不发。
 *   ⑥ 发送一律走纯 DOM 合成事件（pointerdown→mousedown→pointerup→mouseup→click，步间 30~60ms），
 *      本文件**不再有任何坐标点击 / 滚轮注入**（--dom-send 保留为兼容参数）。
 *
 * 用法：
 *   node reply_sticker.js --cid 7711538639641264955 --text "表情收到了 我猜你在说它可爱 猜错你打我" --dom-send
 *   node reply_sticker.js --nick "追凉" --text "..." --dom-send
 *   node reply_sticker.js --nick "追凉" --probe-only          # 只验证选中的是不是追凉那条
 *   node reply_sticker.js --cid 7711538639641264955 --probe-only
 *
 * 退出码：0 成功；1 失败；2 参数错误。
 * 输出：单行 JSON（ok / find / gate / threadBefore / threadAfter / subCount / threadOk / tailIsMe …）
 */

const L = require('./cdp_lib');

/* ------------------------------------------------------------------ *
 * 参数
 * ------------------------------------------------------------------ */
const argv = process.argv.slice(2);
const hasFlag = (n) => argv.includes('--' + n);
const getArg = (n, def) => {
  const i = argv.indexOf('--' + n);
  if (i < 0) return def;
  const v = argv[i + 1];
  return (v === undefined || v.startsWith('--')) ? def : v;
};

const CID = String(getArg('cid', '') || '').trim();
const NICK = String(getArg('nick', '') || '').trim();
const TEXT = String(getArg('text', '') || '');
const PROBE = hasFlag('probe-only') || hasFlag('dry') || hasFlag('dry-run');
const MAX_SCROLL = Math.max(0, parseInt(getArg('max-scroll', '12'), 10) || 12);

const OUT = {
  ok: false,
  mode: CID ? 'cid' : (NICK ? 'nick' : null),
  cid: CID || null,
  nick: NICK || null,
  text: TEXT || null,
  probeOnly: PROBE,
};

/* ------------------------------------------------------------------ *
 * 页面侧公共库：cid / 昵称（含 img alt）/ 正文 / 目标 item
 * ------------------------------------------------------------------ */
const PAGE_LIB = `
  const norm = (s) => String(s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
  const tight = (s) => String(s || '').replace(/\\u200b/g, '').replace(/\\s+/g, '');
  const __fkey = (el) => (el ? Object.keys(el).find(k => k.startsWith('__reactFiber$')) : null);
  const __rect = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
  const __cidOf = (el) => {
    if (!el) return null;
    const attr = el.getAttribute && el.getAttribute('data-comment-id');
    if (attr) return String(attr);
    const fk = __fkey(el); if (!fk) return null;
    let f = el[fk];
    for (let i = 0; i < 22 && f; i++) {
      const p = f.memoizedProps;
      if (p && typeof p === 'object' && p.commentInfo && (p.commentInfo.cid || p.commentInfo.comment_id))
        return String(p.commentInfo.cid || p.commentInfo.comment_id);
      f = f.return;
    }
    return null;
  };
  const __authorEl = (el) => el.querySelector('.vlTNLkdG') || el.querySelector('a[href*="/user/"]');
  // ★ 昵称里的 emoji 是 <img alt="🍐">，innerText 拿不到 → 必须把 img alt 拼回来
  const __nickOf = (el) => {
    const a = __authorEl(el);
    if (!a) return '';
    return norm(norm(a.innerText) + ' ' + [...a.querySelectorAll('img')].map(x => x.alt || '').join(''));
  };
  const __contentNode = (el) => {
    const a = __authorEl(el);
    let c = el.querySelector('.FduGc_lz');
    if (!c) {
      let best = null, len = 0;
      for (const n of el.querySelectorAll('span,div,p')) {
        if (a && (n === a || a.contains(n))) continue;
        if (n.closest && n.closest('.comment-input-inner-container')) continue;
        if (n.querySelector && n.querySelector('[data-e2e="comment-item"]')) continue;
        const t = norm(n.innerText);
        if (!t || t.length > 500) continue;
        if (t.length > len) { best = n; len = t.length; }
      }
      c = best;
    }
    return c;
  };
  const __contentOf = (el) => { const c = __contentNode(el); return norm(c ? c.innerText : ''); };
  const __topItems = () => [...document.querySelectorAll('[data-e2e="comment-item"]')]
    .filter(el => !(el.parentElement && el.parentElement.closest('[data-e2e="comment-item"]')));
  // ★ 只看作者节点里的「作者」徽标：整条 innerText 里出现「作者」不能作为我的判据
  //   （目标楼里挂了我自己的回复时，那条的 innerText 前 40 字就带「YOUR_NICKNAME 作者」→ 会被误判成我的评论而被过滤掉）
  const __isMine = (el) => {
    const a = __authorEl(el);
    return /作者/.test(norm(a ? a.innerText : ''));
  };
`;

// 带目标 cid 的版本：__target() 优先按 cid 找，标记类只作兜底
const LIB = (cid) => PAGE_LIB + `
  const __WANT = ${JSON.stringify(cid || '')};
  const __mark = (el) => { if (!el) return null; el.classList.add('cdp-reply-target'); return el; };
  const __target = () => {
    const marked = document.querySelector('[data-e2e="comment-item"].cdp-reply-target');
    if (marked && (!__WANT || __cidOf(marked) === __WANT)) return marked;
    if (__WANT) {
      const hit = __topItems().find(el => __cidOf(el) === __WANT);
      if (hit) return __mark(hit);
    }
    return null;
  };
`;

/* ------------------------------------------------------------------ *
 * 1) 定位目标 item（cid 优先；nick 只做过滤，不做回退）
 * ------------------------------------------------------------------ */
const LOCATE_JS = `(() => { ${PAGE_LIB}
  const wantCid = ${JSON.stringify(CID)};
  const wantNick = ${JSON.stringify(NICK)};
  const items = __topItems();
  const rows = items.map((el, i) => ({
    i, el, cid: __cidOf(el), nick: __nickOf(el), mine: __isMine(el),
    content: __contentOf(el),
  }));
  const brief = (r) => r ? ({
    i: r.i, cid: r.cid, nick: r.nick, mine: r.mine,
    content: String(r.content || '').slice(0, 60), imageOnly: !r.content,
  }) : null;

  let picked = null, candidates = [], matchMode = null, why = null, pickedReason = null;
  if (wantCid) {
    const r = rows.find(x => String(x.cid) === String(wantCid)) || null;
    if (r) { picked = r; matchMode = 'cid'; pickedReason = 'exact-cid'; }
    else why = 'cid-not-in-dom';
  } else if (wantNick) {
    const others = rows.filter(r => !r.mine);
    const exact = others.filter(r => tight(r.nick) === tight(wantNick));
    const loose = others.filter(r => r.nick.includes(wantNick) || tight(r.nick).includes(tight(wantNick)));
    const pool = exact.length ? exact : loose;
    matchMode = exact.length ? 'nick-exact' : (loose.length ? 'nick-includes' : null);
    candidates = pool.map(brief);
    if (!pool.length) {
      why = 'nick-not-found';
    } else if (pool.length === 1) {
      picked = pool[0]; pickedReason = 'single-candidate';
    } else {
      // 多个同名：先挑纯表情/贴纸条（本脚本服务对象），再按 cid 最新
      const stickers = pool.filter(r => !r.content);
      const bag = (stickers.length ? stickers : pool).slice();
      bag.sort((a, b) => {
        try { return Number(BigInt(b.cid) - BigInt(a.cid)); } catch (_) { return 0; }
      });
      picked = bag[0];
      pickedReason = stickers.length ? 'many:stickers-newest' : 'many:newest-cid';
    }
  } else {
    why = 'no-selector';
  }

  if (!picked || !picked.el || !picked.el.isConnected) {
    return {
      ok: false, why: why || 'target-not-rendered', tops: items.length, matchMode, candidates,
      nicks: rows.filter(r => !r.mine).map(r => r.nick).slice(0, 30),
    };
  }

  document.querySelectorAll('[data-e2e="comment-item"].cdp-reply-target')
    .forEach(e => e.classList.remove('cdp-reply-target'));
  picked.el.classList.add('cdp-reply-target');
  picked.el.scrollIntoView({ block: 'center' });
  const rr = picked.el.getBoundingClientRect();
  return {
    ok: true, tops: items.length, matchMode, pickedReason,
    picked: brief(picked), candidates,
    rect: __rect(rr),
  };
})()`;

const SCROLL_DOWN_JS = `(() => {
  const panel = document.querySelector('[data-scroll="comment"]');
  let sc = null;
  if (panel) {
    let n = panel;
    while (n && n !== document.documentElement) {
      if (n.scrollHeight > n.clientHeight + 20) { sc = n; break; }
      n = n.parentElement;
    }
  }
  if (!sc) {
    const rc = document.querySelector('.parent-route-container');
    if (rc && rc.scrollHeight > rc.clientHeight + 20) sc = rc;
  }
  if (!sc) return { moved: false, why: 'no-scroll-container' };
  const before = sc.scrollTop;
  sc.scrollTop = Math.min(sc.scrollHeight, sc.scrollTop + Math.max(260, Math.round(sc.clientHeight * 0.8)));
  return {
    moved: sc.scrollTop !== before,
    atEnd: sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 5,
    st: Math.round(sc.scrollTop), sh: sc.scrollHeight, ch: sc.clientHeight,
    cls: String(sc.className || '').slice(0, 40),
  };
})()`;

/* ------------------------------------------------------------------ *
 * 2) 目标不在 DOM 时：用页面自己的 fetchComment 取回，再经它自己的 setState 补进列表
 *    （不 reload；只在 --cid 模式下做，昵称模式绝不猜）
 * ------------------------------------------------------------------ */
const ENSURE_IN_DOM_JS = (want) => `(async () => { ${PAGE_LIB}
  const WANT_CID = ${JSON.stringify(String((want && want.cid) || ''))};
  const WANT_NICK = ${JSON.stringify(String((want && want.nick) || ''))};
  const listEl = document.querySelector('[data-e2e="comment-list"]');
  if (!listEl) return { ok: false, why: 'no-comment-list' };
  const fk = __fkey(listEl);
  let f = fk ? listEl[fk] : null, owner = null;
  for (let i = 0; f && i < 18; i++, f = f.return) {
    const p = f.memoizedProps;
    if (p && typeof p.fetchComment === 'function') { owner = p; break; }
  }
  if (!owner) return { ok: false, why: 'no-fetchComment' };
  const me = String(((window.userInfoStore || {}).curLoginUserInfo || {}).uid || '');

  let cursor = 0, pages = 0, total = null, comment = null;
  const nickHits = new Map();
  while (pages < 12) {
    const r = await owner.fetchComment(cursor, 20);
    if (!r || !Array.isArray(r.comments)) { pages++; break; }
    if (total === null) total = r.total;
    pages++;
    for (const c of r.comments) {
      if (!c || !c.cid) continue;
      const cid = String(c.cid);
      if (WANT_CID) {
        if (cid === WANT_CID) { comment = c; break; }
      } else if (WANT_NICK) {
        // 昵称严格比对（去空白后全等），并排除我自己的评论
        const nk = tight(norm((c.user || {}).nickname || ''));
        const mine = String((c.user || {}).uid || '') === me;
        if (!mine && nk === tight(WANT_NICK) && !nickHits.has(cid)) nickHits.set(cid, c);
      }
    }
    const hasMore = (r.hasMore !== undefined) ? !!r.hasMore : !!r.has_more;
    if (comment || !r.comments.length) break;
    if (!hasMore && WANT_CID) break;
    if (!hasMore && !WANT_CID && nickHits.size) break;
    if (!hasMore && !WANT_CID && !nickHits.size) break;
    const nx = (r.cursor === undefined || r.cursor === null) ? cursor + 20 : r.cursor;
    cursor = (nx <= cursor) ? cursor + 20 : nx;
    await new Promise(res => setTimeout(res, 520));
  }

  if (!WANT_CID && WANT_NICK) {
    const hitList = [...nickHits.values()];
    if (hitList.length > 1) {
      return {
        ok: false, why: 'nick-ambiguous', total, pages,
        candidates: hitList.slice(0, 8).map(c => ({
          cid: String(c.cid), nick: norm((c.user || {}).nickname || ''),
          text: norm(c.text || '').slice(0, 40), ct: c.createTime,
        })),
        note: '接口里有多条同名评论，nick 模式不替你选；请改用 --cid',
      };
    }
    if (hitList.length === 0) return { ok: false, why: 'nick-not-found-api', total, pages };
    comment = hitList[0];
  }
  if (!comment) return { ok: false, why: 'comment-not-in-api', pages, total };

  // 找到持有评论数组的 hook（comment-list 自己的 useState），用它的 dispatch 追加
  let hooked = null;
  for (let d = 0, g = listEl[fk]; g && d < 12; d++, g = g.return) {
    let h = g.memoizedState;
    for (let i = 0; h && i < 40; i++, h = h.next) {
      const v = h.memoizedState;
      if (Array.isArray(v) && v.length > 3 && v[0] && typeof v[0] === 'object'
          && (v[0].cid || v[0].comment_id) && h.queue && typeof h.queue.dispatch === 'function') {
        hooked = { hook: h, idx: i, len: v.length, depth: d };
        break;
      }
    }
    if (hooked) break;
  }
  if (!hooked) return { ok: false, why: 'no-list-hook', apiCid: String(comment.cid) };

  const wantCid = String(comment.cid);
  const already = hooked.hook.memoizedState.some(x => String(x.cid) === wantCid);
  if (!already) {
    hooked.hook.queue.dispatch(prev => prev.some(x => String(x.cid) === wantCid) ? prev : [...prev, comment]);
  }
  await new Promise(res => setTimeout(res, 900));
  const now = __topItems();
  const hit = now.find(el => __cidOf(el) === wantCid) || null;
  return {
    ok: !!hit, how: already ? 'already-in-state' : 'state-inject',
    hookIdx: hooked.idx, prevLen: hooked.len, tops: now.length,
    cid: wantCid, nick: norm((comment.user || {}).nickname || ''),
    text: norm(comment.text || ''), rendered: !!hit, matchedBy: WANT_CID ? 'cid' : 'nick',
  };
})()`;

/* ------------------------------------------------------------------ *
 * 3) 悬停 + 找本条自己的「回复」按钮（只认本 item 内的）
 * ------------------------------------------------------------------ */
const HOVER_JS = `(() => { ${LIB(CID)}
  const item = __target();
  if (!item) return { ok: false, why: 'no-target' };
  item.scrollIntoView({ block: 'center' });
  const r = item.getBoundingClientRect();
  const o = {
    bubbles: true, cancelable: true, composed: true, view: window,
    clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2),
  };
  item.dispatchEvent(new PointerEvent('pointerover', Object.assign({}, o, { pointerId: 1, pointerType: 'mouse', isPrimary: true })));
  item.dispatchEvent(new PointerEvent('pointerenter', Object.assign({}, o, { pointerId: 1, pointerType: 'mouse', isPrimary: true })));
  item.dispatchEvent(new MouseEvent('mouseover', o));
  item.dispatchEvent(new MouseEvent('mousemove', o));
  return { ok: true, itemCid: __cidOf(item), rect: __rect(r) };
})()`;

const REPLY_BTN_JS = `(() => { ${LIB(CID)}
  const item = __target();
  if (!item) return { ok: false, why: 'no-target' };
  const all = [...item.querySelectorAll('*')].filter(e => norm(e.innerText || e.textContent) === '回复');
  const own = all.filter(e => e.closest('[data-e2e="comment-item"]') === item);
  const rp = own.length ? own[own.length - 1] : all[0];
  if (!rp) return { ok: false, why: 'no-reply-btn', itemCid: __cidOf(item) };
  rp.scrollIntoView({ block: 'center' });
  window.__dyReplyBtn = rp;
  const r = rp.getBoundingClientRect();
  return {
    ok: true, itemCid: __cidOf(item), tag: rp.tagName, cls: String(rp.className || '').slice(0, 60),
    rect: __rect(r), ownReps: own.length, allReps: all.length, fallbackFirst: !own.length && !!all.length,
  };
})()`;

const CLICK_REPLY_JS = `(() => { ${LIB(CID)}
  const item = __target();
  if (!item) return { ok: false, why: 'no-target' };
  const el = window.__dyReplyBtn;
  if (!el || !el.isConnected) return { ok: false, why: 'btn-detached' };
  if (el.closest('[data-e2e="comment-item"]') !== item) return { ok: false, why: 'btn-not-in-item', itemCid: __cidOf(item) };
  el.click();
  return { ok: true, itemCid: __cidOf(item) };
})()`;

/* ------------------------------------------------------------------ *
 * 4) 编辑框信息 + 硬闸
 * ------------------------------------------------------------------ */
const EDITOR_INFO_JS = `(() => { ${LIB(CID)}
  const item = __target();
  const vis = [...document.querySelectorAll('.public-DraftEditor-content')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; });
  const inItem = item ? vis.filter(e => e.closest('[data-e2e="comment-item"]') === item) : [];
  const ed = inItem[inItem.length - 1] || null;
  const box = ed ? ed.closest('.comment-input-inner-container') : null;
  const r = ed ? ed.getBoundingClientRect() : null;
  return {
    ok: !!ed,
    targetCid: item ? __cidOf(item) : null,
    visibleEditors: vis.length,
    inItemEditors: inItem.length,
    inItem: !!ed,
    editorItemCid: ed ? __cidOf(ed.closest('[data-e2e="comment-item"]')) : null,
    boxInItem: !!(box && item && box.closest('[data-e2e="comment-item"]') === item),
    rect: r ? __rect(r) : null,
    text: ed ? norm(ed.innerText) : '',
    placeholder: box ? String(box.innerText || '').slice(0, 40) : null,
    // 占位符里的昵称若全是 emoji，innerText 只剩「回复@」→ 把 img alt 也带出来
    phAlts: box ? [...box.querySelectorAll('img')].map(x => x.alt || '').filter(Boolean).slice(0, 8) : [],
  };
})()`;

const FOCUS_EDITOR_JS = `(() => { ${LIB(CID)}
  const item = __target();
  if (!item) return { ok: false, why: 'no-target' };
  const eds = [...document.querySelectorAll('.public-DraftEditor-content')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; })
    .filter(e => e.closest('[data-e2e="comment-item"]') === item);
  if (!eds.length) return { ok: false, why: 'editor-not-in-item', targetCid: __cidOf(item) };
  const ed = eds[eds.length - 1];
  ed.focus();
  const range = document.createRange();
  range.selectNodeContents(ed);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  return { ok: true, itemCid: __cidOf(item), editorItemCid: __cidOf(ed.closest('[data-e2e="comment-item"]')) };
})()`;

/* ------------------------------------------------------------------ *
 * 5) 纯 DOM 发送：纸飞机**只准来自目标 item 的输入容器**
 * ------------------------------------------------------------------ */
const SEND_BTN_LOCATE_JS = `(() => { ${LIB(CID)}
  const item = __target();
  if (!item) return { ok: false, why: 'no-target-item' };
  const itemCid = __cidOf(item);
  const visEd = [...document.querySelectorAll('.public-DraftEditor-content')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; });
  const ed = visEd.filter(e => e.closest('[data-e2e="comment-item"]') === item).pop() || null;
  if (!ed) return { ok: false, why: 'editor-not-in-item', itemCid, visibleEditors: visEd.length };
  const box = ed.closest('.comment-input-inner-container');
  if (!box) return { ok: false, why: 'no-input-box', itemCid };
  if (box.closest('[data-e2e="comment-item"]') !== item)
    return { ok: false, why: 'box-not-in-item', itemCid, boxItemCid: __cidOf(box.closest('[data-e2e="comment-item"]')) };

  const boxVis = (x) => { const r = x.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const cands = [...box.querySelectorAll('.wchsYBpK')];
  let b = cands.find(boxVis) || null, how = 'wchsYBpK';
  if (!b) { b = [...box.querySelectorAll('[class*="wchs"]')].find(boxVis) || null; how = 'wchs*'; }
  if (!b) return { ok: false, why: 'no-send-button', itemCid, inBox: cands.length };

  // ★ 硬闸 1：纸飞机必须归属目标 item
  const owner = b.closest('[data-e2e="comment-item"]');
  if (owner !== item) return { ok: false, why: 'btn-not-in-item', itemCid, btnItemCid: __cidOf(owner), how };
  // ★ 硬闸 2：纸飞机必须在刚才那个输入容器里
  if (b.closest('.comment-input-inner-container') !== box) return { ok: false, why: 'btn-not-in-box', itemCid, how };

  b.scrollIntoView({ block: 'center' });
  window.__dyDomSendBtn = b;
  return {
    ok: true, how, itemCid,
    boxRect: __rect(box.getBoundingClientRect()), itemRect: __rect(item.getBoundingClientRect()),
    rect: __rect(b.getBoundingClientRect()), candidates: cands.length,
  };
})()`;

const SEND_BTN_PROBE_JS = `(() => { ${LIB(CID)}
  const item = __target();
  const b = window.__dyDomSendBtn;
  if (!item) return { ok: false, why: 'no-target-item' };
  if (!b || !b.isConnected) return { ok: false, why: 'btn-detached' };
  const owner = b.closest('[data-e2e="comment-item"]');
  if (owner !== item) return { ok: false, why: 'btn-not-in-item', btnItemCid: __cidOf(owner), itemCid: __cidOf(item) };
  const r = b.getBoundingClientRect();
  const cs = getComputedStyle(b);
  const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
  const hit = (r.width > 0 && r.height > 0) ? document.elementFromPoint(cx, cy) : null;
  const cls = String(b.className || '');
  const disabled = !!(b.disabled || b.getAttribute('aria-disabled') === 'true' || /disabled/i.test(cls));
  return {
    ok: true, tag: b.tagName, cls: cls.slice(0, 80), itemCid: __cidOf(item),
    rect: __rect(r), center: { x: cx, y: cy },
    style: { display: cs.display, visibility: cs.visibility, pointerEvents: cs.pointerEvents, opacity: cs.opacity, cursor: cs.cursor },
    disabled,
    hitSelf: !!hit && (hit === b || b.contains(hit)),
    hitTag: hit ? (hit.tagName + '.' + String(hit.className || '').slice(0, 40)) : null,
    usable: cs.display !== 'none' && cs.visibility !== 'hidden' && cs.pointerEvents !== 'none'
      && r.width > 0 && r.height > 0 && Number(cs.opacity) > 0.05 && !disabled,
  };
})()`;

const SEND_STEP_JS = (type) => `(() => { ${LIB(CID)}
  const b = window.__dyDomSendBtn;
  const item = __target();
  if (!b || !b.isConnected) return { ok: false, why: 'btn-detached' };
  if (!item || b.closest('[data-e2e="comment-item"]') !== item) return { ok: false, why: 'btn-not-in-item' };
  const r = b.getBoundingClientRect();
  const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
  const base = {
    bubbles: true, cancelable: true, composed: true, view: window,
    clientX: x, clientY: y, screenX: x, screenY: y, button: 0, buttons: ${type === 'click' ? 0 : 1}, detail: 1,
  };
  let e = null;
  try {
    e = ${type.indexOf('pointer') === 0
      ? `new PointerEvent(${JSON.stringify(type)}, Object.assign({}, base, { pointerId: 1, pointerType: 'mouse', isPrimary: true }))`
      : `new MouseEvent(${JSON.stringify(type)}, base)`};
  } catch (_) { e = new MouseEvent(${JSON.stringify(type)}, base); }
  b.dispatchEvent(e);
  return { ok: true, type: ${JSON.stringify(type)}, x, y };
})()`;

async function domSendSequence(cdp) {
  const steps = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
  const locate = await L.evaluate(cdp, SEND_BTN_LOCATE_JS);
  if (!locate || !locate.ok) return { ok: false, method: 'dom', why: (locate && locate.why) || 'locate-failed', locate };
  await L.sleep(260);
  const probe = await L.evaluate(cdp, SEND_BTN_PROBE_JS);
  if (!probe || !probe.ok) return { ok: false, method: 'dom', why: (probe && probe.why) || 'probe-failed', locate, probe };
  if (!probe.usable) return { ok: false, method: 'dom', why: 'btn-unusable', locate, probe };
  const fired = [];
  for (let i = 0; i < steps.length; i++) {
    const r = await L.evaluate(cdp, SEND_STEP_JS(steps[i]));
    fired.push((r && r.type) || steps[i]);
    if (!r || !r.ok) return { ok: false, method: 'dom', why: (r && r.why) || 'dispatch-failed', locate, probe, fired };
    if (i < steps.length - 1) await L.sleep(30 + Math.floor(Math.random() * 31));
  }
  return { ok: true, method: 'dom', locate, probe, fired };
}

/* ------------------------------------------------------------------ *
 * 6) 目标楼真实状态（楼内 DOM 条数 + 页面自己的 fetchReply）
 * ------------------------------------------------------------------ */
const THREAD_STATE_JS = (cid) => `(async () => { ${PAGE_LIB}
  const want = ${JSON.stringify(String(cid || ''))};
  const me = String(((window.userInfoStore || {}).curLoginUserInfo || {}).uid || '');
  let item = null, how = 'cid';
  if (want) item = __topItems().find(el => __cidOf(el) === want) || null;
  if (!item) { item = document.querySelector('[data-e2e="comment-item"].cdp-reply-target'); how = 'mark'; }
  if (!item) return { ok: false, why: 'item-not-found', cid: want || null, me };
  const itemCid = __cidOf(item);
  const nested = [...item.querySelectorAll('[data-e2e="comment-item"]')];
  const marks = (norm(item.innerText).match(/(展开|共)?\\s*\\d+\\s*条回复/g) || []);
  let api = null;
  try {
    const fk = __fkey(item);
    let f = fk ? item[fk] : null, fn = null;
    for (let i = 0; f && i < 24; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && typeof p.fetchReply === 'function') { fn = p.fetchReply; break; }
    }
    if (fn) {
      const r = await fn(itemCid || want, 0, 20);
      const arr = (r && (r.comments || r.replies || r.data)) || [];
      const last = arr.length ? arr[arr.length - 1] : null;
      api = {
        total: (r && typeof r.total === 'number') ? r.total : arr.length,
        n: arr.length,
        authors: arr.map(x => (x.user || {}).nickname || '').slice(0, 5),
        texts: arr.map(x => norm(x.text)).slice(0, 5),
        lastAuthor: last ? ((last.user || {}).nickname || '') : null,
        lastUid: last ? String((last.user || {}).uid || '') : null,
        lastIsMe: last ? String((last.user || {}).uid || '') === me : null,
        lastText: last ? norm(last.text).slice(0, 40) : null,
      };
    } else api = { err: 'no-fetchReply' };
  } catch (e) { api = { err: String((e && e.message) || e).slice(0, 140) }; }
  return {
    ok: true, how, cid: itemCid, me, subCount: nested.length, marks,
    apiTotal: (api && typeof api.total === 'number') ? api.total : null, api,
    own: norm(item.innerText).slice(0, 160),
  };
})()`;

async function threadState(cdp, cid) {
  try { return await L.evaluate(cdp, THREAD_STATE_JS(cid)); }
  catch (e) { return { ok: false, why: 'eval-failed', error: String(e.message).slice(0, 160) }; }
}

function threadDelta(before, after) {
  const num = (v) => (typeof v === 'number' ? v : null);
  const apiB = num(before && before.apiTotal), apiA = num(after && after.apiTotal);
  const subB = num(before && before.subCount), subA = num(after && after.subCount);
  const apiDelta = (apiB !== null && apiA !== null) ? apiA - apiB : null;
  const subDelta = (subB !== null && subA !== null) ? subA - subB : null;
  return {
    replies: { before: apiB, after: apiA, delta: apiDelta },
    sub: { before: subB, after: subA, delta: subDelta },
    ok: (apiDelta !== null) ? apiDelta >= 1 : (subDelta !== null && subDelta >= 1),
  };
}

const normText = (s) => String(s || '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();
const normDraft = (s) => String(s || '').replace(/\s+/g, '').trim();

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */
(async () => {
  if (!CID && !NICK) {
    console.log(JSON.stringify({ ok: false, step: 'args', error: '需要 --cid <cid> 或 --nick <昵称>（--cid 优先且最稳）' }));
    process.exitCode = 2;
    return;
  }
  if (!PROBE && !TEXT) {
    console.log(JSON.stringify({ ok: false, step: 'args', error: '需要 --text <回复内容>（只想定位请加 --probe-only）' }));
    process.exitCode = 2;
    return;
  }

  let cdp;
  try {
    const opened = await L.open();
    cdp = opened.cdp;
    OUT.page = { url: await L.evaluate(cdp, 'location.href'), title: (await L.evaluate(cdp, 'document.title')).slice(0, 60) };

    /* ---- 1. 定位目标 item ---- */
    let loc = await L.evaluate(cdp, LOCATE_JS);
    const scrollTrail = [];
    if (!loc || !loc.ok) {
      for (let k = 0; k < MAX_SCROLL; k++) {
        const s = await L.evaluate(cdp, SCROLL_DOWN_JS);
        scrollTrail.push(s);
        await L.sleep(900);
        loc = await L.evaluate(cdp, LOCATE_JS);
        if (loc && loc.ok) break;
        if (!s.moved || s.atEnd) break;
      }
    }

    // 目标还没渲染（常见：页面评论列表比新评论早加载）→ 用页面自己的 fetchComment 取回，
    // 再经 comment-list 自己的 setState 补进列表；nick 模式仍然只按昵称严格过滤，重名就报错不猜
    if ((!loc || !loc.ok) && (CID || NICK)) {
      try {
        OUT.ensure = await L.evaluate(cdp, ENSURE_IN_DOM_JS({ cid: CID, nick: NICK }));
      } catch (e) { OUT.ensure = { ok: false, why: 'eval-failed', error: String(e.message).slice(0, 160) }; }
      if (OUT.ensure && OUT.ensure.ok) {
        await L.sleep(400);
        loc = await L.evaluate(cdp, LOCATE_JS);
      }
    }

    OUT.find = loc && loc.ok ? {
      ok: true, mode: OUT.mode, matchMode: loc.matchMode, pickedReason: loc.pickedReason,
      picked: loc.picked, candidates: (loc.candidates || []).slice(0, 8),
      tops: loc.tops, scrollSteps: scrollTrail.length,
    } : {
      ok: false, why: (loc && loc.why) || 'locate-failed', mode: OUT.mode,
      candidates: (loc && loc.candidates) || [], nicks: (loc && loc.nicks) || [],
      tops: loc && loc.tops, scrollSteps: scrollTrail.length,
    };
    // 接口里重名 → 直接把「为什么不选」摊开，绝不替用户挑一条
    if (OUT.find && !OUT.find.ok && OUT.ensure && !OUT.ensure.ok && OUT.ensure.why === 'nick-ambiguous') {
      OUT.find.why = 'nick-ambiguous';
      OUT.find.apiCandidates = OUT.ensure.candidates || [];
    }
    if (!loc || !loc.ok) throw Object.assign(new Error('定位目标评论失败：' + ((loc && loc.why) || 'unknown')), { step: 'find-target' });

    const targetCid = loc.picked.cid;
    OUT.cid = targetCid;
    OUT.nick = NICK || loc.picked.nick;
    OUT.target = { cid: targetCid, nick: loc.picked.nick, content: loc.picked.content, imageOnly: loc.picked.imageOnly };

    /* ---- 2. 悬停 + 找本条自己的「回复」按钮 ---- */
    await L.evaluate(cdp, HOVER_JS);
    await L.sleep(500);
    const rbtn = await L.evaluate(cdp, REPLY_BTN_JS);
    OUT.replyButton = rbtn;
    if (!rbtn || !rbtn.ok) throw Object.assign(new Error('没找到本条自己的「回复」按钮：' + ((rbtn && rbtn.why) || 'unknown')), { step: 'reply-button' });

    if (PROBE) {
      OUT.probe = { pickedCid: targetCid, pickedNick: loc.picked.nick, replyBtn: rbtn };
      OUT.ok = true;
      OUT.note = '--probe-only：只定位并校验回复按钮，未点击、未写文字、未发送';
      console.log(JSON.stringify(OUT));
      return;
    }

    /* ---- 3. 点「回复」→ 等内联编辑框（必须在目标 item 内）---- */
    const clicked = await L.evaluate(cdp, CLICK_REPLY_JS);
    if (!clicked || !clicked.ok) throw Object.assign(new Error('点「回复」失败：' + ((clicked && clicked.why) || 'unknown')), { step: 'click-reply' });

    let ed = null;
    for (let k = 0; k < 20; k++) {
      ed = await L.evaluate(cdp, EDITOR_INFO_JS);
      if (ed && ed.ok) break;
      await L.sleep(250);
    }
    OUT.editor = ed;

    /* ---- 4. 硬闸：编辑框 / 输入容器 / cid 三重归属 ---- */
    const gate = {
      editorInItem: !!(ed && ed.inItem),
      boxInItem: !!(ed && ed.boxInItem),
      editorCidMatch: !!(ed && String(ed.editorItemCid) === String(targetCid)),
      visibleEditors: ed ? ed.visibleEditors : null,
      inItemEditors: ed ? ed.inItemEditors : null,
    };
    OUT.gate = gate;
    if (!gate.editorInItem) throw Object.assign(new Error('编辑框不在目标 comment-item 内（editor-not-in-item）'), { step: 'gate-editor', detail: ed });
    if (!gate.boxInItem) throw Object.assign(new Error('输入容器不在目标 comment-item 内（box-not-in-item）'), { step: 'gate-box', detail: ed });
    if (!gate.editorCidMatch) throw Object.assign(new Error(`编辑框所属 item cid=${ed.editorItemCid} ≠ 目标 ${targetCid}（editor-cid-mismatch）`), { step: 'gate-cid', detail: ed });

    // 占位符若指名了别人，再拦一道（昵称含 emoji 时靠 img alt 拼回）
    const phRaw = normText(String((ed && ed.placeholder) || '') + ' ' + (((ed && ed.phAlts) || []).join('')));
    const phm = /回复\s*@?\s*([^\n：:]{1,40})/.exec(phRaw);
    const phTarget = phm ? phm[1].replace(/^[@\s]+/, '').trim() : null;
    OUT.editorTarget = phTarget;
    if (phTarget && loc.picked.nick) {
      const a = String(phTarget).replace(/\s+/g, '');
      const b = String(loc.picked.nick).replace(/\s+/g, '');
      if (!b.includes(a) && !a.includes(b)) {
        throw Object.assign(new Error(`回复框指向「${phTarget}」而不是「${loc.picked.nick}」→ 位置错了，未发送`), { step: 'reply-wrong-target', detail: ed });
      }
    }

    /* ---- 5. 写文字（CDP Input.insertText；必须写进目标 item 内的框）---- */
    const threadBefore = await threadState(cdp, targetCid);
    OUT.threadBefore = threadBefore;

    const focus = await L.evaluate(cdp, FOCUS_EDITOR_JS);
    if (!focus || !focus.ok) throw Object.assign(new Error('聚焦目标编辑框失败：' + ((focus && focus.why) || 'unknown')), { step: 'focus-editor' });
    await cdp.send('Input.insertText', { text: TEXT });
    await L.sleep(700);

    const ed2 = await L.evaluate(cdp, EDITOR_INFO_JS);
    OUT.draft = ed2 ? ed2.text : null;
    if (!ed2 || !ed2.ok) throw Object.assign(new Error('写入后编辑框不在目标 item 内'), { step: 'write-text', detail: ed2 });
    if (normDraft(ed2.text) !== normDraft(TEXT)) throw Object.assign(new Error('写入文本不一致：' + JSON.stringify(ed2.text)), { step: 'write-text', detail: ed2 });

    /* ---- 6. 纯 DOM 发送 + 目标楼 +1 校验 ---- */
    let attempt = await domSendSequence(cdp);
    OUT.send = { method: 'dom', attempt };
    if (!attempt.ok) throw Object.assign(new Error((attempt.why || 'dom-failed') + '：DOM 发送被硬闸拒绝，未发出'), { step: 'dom-send', detail: attempt.locate || attempt.probe || attempt });
    await L.sleep(2300);

    let threadAfter = await threadState(cdp, targetCid);
    let td = threadDelta(threadBefore, threadAfter);
    if (!td.ok) {
      const retry = await domSendSequence(cdp);
      OUT.send.retry = retry;
      if (retry.ok) {
        await L.sleep(2500);
        threadAfter = await threadState(cdp, targetCid);
        td = threadDelta(threadBefore, threadAfter);
        if (td.ok) OUT.send.method = 'dom+dom-retry';
      }
    }

    OUT.threadAfter = threadAfter;
    OUT.threadOk = td.ok;
    OUT.replies = td.replies;
    OUT.subCount = td.sub;
    OUT.tailIsMe = threadAfter && threadAfter.api ? threadAfter.api.lastIsMe : null;
    OUT.tailAuthor = threadAfter && threadAfter.api ? threadAfter.api.lastAuthor : null;
    OUT.tailText = threadAfter && threadAfter.api ? threadAfter.api.lastText : null;

    OUT.ok = !!td.ok && OUT.tailIsMe !== false;
    if (!OUT.ok) {
      throw Object.assign(new Error('发送后目标楼没涨（不是回复，或没发出去）'), {
        step: 'verify-thread',
        detail: { threadBefore, threadAfter, delta: td },
      });
    }
    console.log(JSON.stringify(OUT));
  } catch (e) {
    OUT.error = String(e.message).slice(0, 300);
    OUT.step = e.step || 'unknown';
    if (e.detail !== undefined) OUT.detail = e.detail;
    OUT.ok = false;
    if (cdp) {
      try {
        OUT.screenshot = 'reply_sticker-error.png';
        await L.screenshot(cdp, OUT.screenshot);
      } catch (_) {}
    }
    console.log(JSON.stringify(OUT));
    process.exitCode = 1;
  } finally {
    if (cdp) {
      try {
        await L.evaluate(cdp, `(() => { document.querySelectorAll('.cdp-reply-target').forEach(e => e.classList.remove('cdp-reply-target')); delete window.__dyReplyBtn; delete window.__dyDomSendBtn; return true; })()`);
      } catch (_) {}
      cdp.close();
    }
  }
})();
