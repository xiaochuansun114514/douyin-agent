#!/usr/bin/env node
'use strict';

/**
 * reply_comment.js —— 在我的作品视频下，找到指定评论并回复
 *
 * 用法：
 *   # 常规：我的主页 -> 作品 -> 标题含关键词的视频 -> 评论区 -> 前缀匹配评论 -> 回复
 *   node reply_comment.js --aweme "限流" --comment "第一，大肥鱼回我" --text "回你喵"
 *
 *   # 只定位不发送（仍会点一次「回复」，但不写文字、不点发送）
 *   node reply_comment.js --comment "第一，大肥鱼回我" --text "x" --dry
 *
 *   # 风控敏感期 / 已经停在目标视频页：完全不导航
 *   node reply_comment.js --comment "第一，大肥鱼回我" --text "回你喵" --on-page
 *
 *   # 直接给视频 URL（省掉作品列表那一步导航）
 *   node reply_comment.js --video-url "https://www.douyin.com/video/7700054260976848166" --comment "..." --text "..."
 *
 *   # 2026-11-23：发送那一下改为**纯 DOM 合成事件**，且严格限定在目标评论条内的纸飞机
 *   node reply_comment.js --on-page --comment "还是叫哦鲸鲸吧" --author "yyx2778" --text "测试线程 请忽略" --dom-send
 *
 * ── 2026-11-23 修复（回复发成顶级评论）──
 *  事故：第 5 集回 yyx2778「还是叫哦鲸鲸吧」时 verified:true / editorTarget 正确，
 *        结果却变成顶级评论（cid 7711292841990341411，replyToReplyId:"0"），目标楼 replies 仍是 0。
 *  根因：发送走的是**坐标点击**（sendState x≈1056 y≈467）。这个落点并不在内联框的纸飞机上
 *        （实测落点命中的是 div.detailPage 之类别的节点），真正的内联纸飞机是
 *        span.wchsYBpK.jfGCpJo0（36×36），在目标 comment-item 的
 *        .comment-input-inner-container > .commentInput-right-ct > div > span 里。
 *  修法：--dom-send
 *        ① 只认**落在目标 comment-item 内**的可见编辑框 → 它所在的 .comment-input-inner-container；
 *        ② 纸飞机只在该容器里找（.wchsYBpK → [class*="wchs"]），**绝不取文档里第一个/全局坐标**；
 *        ③ 发送前硬闸：btn.closest('[data-e2e="comment-item"]') 必须 === 目标 item，
 *           否则抛 btn-not-in-item 拒发（还有 box-not-in-item / btn-not-in-box）；
 *        ④ 先 scrollIntoView，再依次派发 pointerdown/mousedown/pointerup/mouseup/click（步间 30~60ms）；
 *        ⑤ 发送后校验改看**目标楼自己涨没涨**：页面自己的 fetchReply total（replies）+ DOM 楼内条数，
 *           文案出现不算成功；回报 threadBefore/threadAfter/threadOk。
 *
 * 输出 JSON：{"ok":true,"sent":true,"verified":true,...}
 * 失败：ok=false + step + error + detail
 *
 * ── 2026-10-24 修复（针对“找不到目标评论”）──
 *  1. 内容匹配从 startsWith 改为 **includes**（评论正文里常有前导字符/表情）。
 *  2. 内容匹配只在正文节点 `.FduGc_lz` 上做，**不再用整个 item 的 innerText**；
 *     取不到正文时回退到 item 文本，但会排除作者名/时间/按钮这些噪声。
 *  3. **纯图片/表情评论**（`.FduGc_lz` 为空或不存在）安全跳过，不再抛错。
 *  4. **滚动容器修正**：`[data-scroll="comment"]` 实测 `scrollHeight == clientHeight`，
 *     根本不可滚；真正滚动的是 `.parent-route-container`（或它的可滚祖先）。
 *     原来的滚动循环是空转，导致更深处的评论永远找不到。
 *  5. 编辑框取值改为「**可见**的那个 `.public-DraftEditor-content`」。原因：页面上
 *     一直存在一个 0×0 的隐藏编辑器（预渲染的“回复@xxx”容器），取 last 可能取错。
 *  6. 新增 `--on-page` / `--video-url`：允许完全不 `Page.navigate`（避免触发风控验证码）。
 */

const L = require('./cdp_lib');

function parseArgs(argv) {
  const out = { dry: false, onPage: false, maxScroll: 30 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry' || a === '--dry-run') { out.dry = true; continue; }
    if (a === '--on-page') { out.onPage = true; continue; }
    if (a === '--dom-send') { out.domSend = true; continue; }   // ★ 2026-11-23: 纯 DOM 合成事件发送（不点坐标）
    if (a === '--dom-gate-probe') { out['dom-gate-probe'] = true; continue; }  // 只跑到发送前硬闸，不派发事件
    if (a === '--force') { out.force = true; continue; }   // ★ 2026-11-20: 之前只在后面判断 includes('--force')，parse 阶段会当缺值抛错
    if (a === '--resend') { out.resend = true; continue; } // ★ 2026-11-22: 明知同文案已在这条评论树下，仍要重发（跳过 itemText 幂等判定）
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`missing value for --${key}`);
    out[key] = val;
    i++;
  }
  return out;
}

const norm = (s) => String(s || '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();

// 回复框占位符的完整文本：innerText 里 emoji 昵称会变空（只剩「回复@」），
// 必须把 phAlts（img alt）拼回来才能核对「回复@谁」。
const phText = (info) => norm(String((info && info.placeholder) || '') + ' ' + (((info && info.phAlts) || []).join('')));
const phTarget = (info) => {
  const m = /回复\s*@?\s*([^\n：:]{1,40})/.exec(phText(info));
  return m ? m[1].replace(/^[@\s]+/, '').trim() : null;
};

async function navigate(cdp, url, waitMs = 3500) {
  await cdp.send('Page.navigate', { url });
  await L.sleep(waitMs);
}

/* ------------------------------------------------------------------ *
 * 1. 作品列表（只有不带 --on-page / --video-url 时才用）
 * ------------------------------------------------------------------ */
async function listVideos(cdp, aweme) {
  await navigate(cdp, 'https://www.douyin.com/user/self?from_nav=1&showTab=post', 5000);
  await L.waitFor(cdp, `(() => location.href.includes('/user/self') && document.querySelectorAll('a[href*="/video/"]').length >= 1)()`, 15000);
  await L.sleep(800);

  return L.evaluate(cdp, `(() => {
    const kw = ${JSON.stringify(aweme)};
    const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
    const links = [...document.querySelectorAll('a[href*="/video/"]')];
    const out = [];
    const seen = new Set();
    for (const a of links) {
      const text = norm(a.innerText || a.textContent || '');
      const href = new URL(a.getAttribute('href'), location.href).href;
      if (!text.includes(kw) || seen.has(href)) continue;
      seen.add(href);
      out.push({ href, text: text.slice(0, 160) });
      if (out.length >= 8) break;
    }
    return out;
  })()`);
}

/* ------------------------------------------------------------------ *
 * 2. 找评论：**公共匹配逻辑**，点击和查找共用一份
 * ------------------------------------------------------------------ */

// 在页面里跑：返回命中项（含 rect / 文本）或诊断
const MATCH_JS = (prefix, author) => `(() => {
  const norm = (s) => (s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
  const needPrefix = ${JSON.stringify(norm(prefix))};
  const needAuthor = ${JSON.stringify(norm(author || ''))};
  const items = [...document.querySelectorAll('[data-e2e="comment-item"]')];

  const debug = [];
  let hit = null, hitIdx = -1;
  for (let i = 0; i < items.length; i++) {
    const el = items[i];
    // ★ 2026-10-26 修复：抖音的 CSS 类名是构建哈希（形如 .vlTNLkdG / .FduGc_lz），
    //   页面重载/版本更新后会变，导致 cEl 为 null → 每条都被判成"纯图片" → 一条都找不到。
    //   改为：类名只作首选，失效时用结构兜底。
    const aEl = el.querySelector('.vlTNLkdG') || el.querySelector('a[href*="/user/"]');
    let cEl = el.querySelector('.FduGc_lz');
    if (!cEl) {
      // 兜底：item 内文字最长的节点（排除作者节点与回复输入框）
      let best = null, bestLen = 0;
      for (const n of el.querySelectorAll('span,div,p')) {
        if (aEl && (n === aEl || aEl.contains(n))) continue;
        if (n.closest && n.closest('.comment-input-inner-container')) continue;
        if (n.querySelector && n.querySelector('[data-e2e="comment-item"]')) continue;
        const t = norm(n.innerText);
        if (!t || t.length > 500) continue;
        if (t.length > bestLen) { best = n; bestLen = t.length; }
      }
      cEl = best;
    }
    // ★ 2026-11-23：昵称里的 emoji 是 <img alt="🍐">，innerText 拿到的是空串，
    //   --author "🍐" 永远匹配不上 → 拼上 img alt 兜底（🍐🍐🍐 → "🍐🍐🍐"）。
    const authorText = aEl
      ? norm(norm(aEl.innerText) + ' ' + [...aEl.querySelectorAll('img')].map(x => x.alt || '').join(''))
      : '';
    const contentText = norm(cEl ? cEl.innerText : '');
    const isImageOnly = !cEl || contentText.length === 0;   // 纯图片/表情评论
    debug.push({ i, author: authorText.slice(0, 16), content: contentText.slice(0, 30), imageOnly: isImageOnly });

    if (isImageOnly) continue;                               // ← 安全跳过，不抛错
    // ★ 2026-11-08：只认**顶层**评论。二级回复里常带「回复 @我: 原文」，
    //   文本 includes 会命中它 → 点开的是"回复我"的框 → 消息窜位。
    if (el.parentElement && el.parentElement.closest('[data-e2e="comment-item"]')) { debug[debug.length - 1].skipNested = true; continue; }
    // ★ 2026-11-08 关键修复：**不能匹配到我自己发的评论**。
    //   之前「前排」会撞上我自己的回复「…把沙发前排第一全占了」→ 点它的「回复」→
    //   消息挂到那条所属的父评论下 = 「窜位」（今晚 沙发 那条就是这么来的）。
    const mineMark = /作者/.test(norm(el.innerText).slice(0, 40)) || /^YOUR_NICKNAME/.test(authorText);
    if (mineMark) { debug[debug.length - 1].skipMine = true; continue; }
    if (needAuthor && !authorText.includes(needAuthor)) continue;
    // 主匹配：正文节点上 includes
    if (!contentText.includes(needPrefix)) continue;

    hit = el; hitIdx = i;
    break;
  }

  if (!hit) {
    return {
      found: false,
      count: items.length,
      items: debug.slice(0, 12),
      sample: items.slice(0, 6).map(el => norm(el.innerText).slice(0, 90)),
    };
  }
  hit.scrollIntoView({ block: 'center' });
  const r = hit.getBoundingClientRect();
  const aEl = hit.querySelector('.vlTNLkdG');
  const cEl = hit.querySelector('.FduGc_lz');
  return {
    found: true,
    index: hitIdx,
    count: items.length,
    author: norm(aEl ? (norm(aEl.innerText) + ' ' + [...aEl.querySelectorAll('img')].map(x => x.alt || '').join('')) : ''),
    content: norm(cEl ? cEl.innerText : ''),
    itemText: norm(hit.innerText).slice(0, 400),
    x: r.x, y: r.y, w: r.width, h: r.height,
  };
})()`;

/* ------------------------------------------------------------------ *
 * 3. 滚动加载更多（修正滚动容器）
 * ------------------------------------------------------------------ */
const SCROLL_JS = `(() => {
  // 候选滚动容器，按优先级：评论面板(如果它真能滚) -> 可滚祖先 -> .parent-route-container -> window
  const panel = document.querySelector('[data-scroll="comment"]');
  const scrollable = (el) => !!el && el.scrollHeight > el.clientHeight + 20;

  let target = null;
  if (scrollable(panel)) target = panel;
  if (!target && panel) {
    let n = panel.parentElement;
    while (n && n !== document.documentElement) {
      if (scrollable(n)) { target = n; break; }
      n = n.parentElement;
    }
  }
  if (!target) {
    const rc = document.querySelector('.parent-route-container');
    if (scrollable(rc)) target = rc;
  }

  const before = { st: target ? target.scrollTop : window.scrollY, sh: target ? target.scrollHeight : document.documentElement.scrollHeight };

  if (target) {
    const step = Math.max(300, Math.round(target.clientHeight * 0.8));
    target.scrollTop = Math.min(target.scrollHeight, target.scrollTop + step);
  } else {
    window.scrollBy(0, Math.round(innerHeight * 0.8));
  }

  const after = { st: target ? target.scrollTop : window.scrollY, sh: target ? target.scrollHeight : document.documentElement.scrollHeight };
  return {
    container: target ? (String(target.className || '').slice(0, 60) || target.tagName.toLowerCase()) : 'window',
    usedPanel: target === panel,
    before, after,
    moved: after.st !== before.st || after.sh !== before.sh,
    atEnd: after.st + (target ? target.clientHeight : innerHeight) >= after.sh - 5,
  };
})()`;

async function loadComments(cdp, prefix, author, maxScroll) {
  // 先把评论区滚进视口，触发首屏懒加载
  await L.evaluate(cdp, `(() => {
    const p = document.querySelector('[data-scroll="comment"]');
    if (p) p.scrollIntoView({ block: 'center' });
    return true;
  })()`);
  await L.sleep(600);

  const trail = [];
  let info = await L.evaluate(cdp, MATCH_JS(prefix, author));
  if (info.found) return { info, trail };

  for (let i = 0; i < maxScroll; i++) {
    const s = await L.evaluate(cdp, SCROLL_JS);
    trail.push(s);
    await L.sleep(950);                       // 懒加载要等
    info = await L.evaluate(cdp, MATCH_JS(prefix, author));
    if (info.found) return { info, trail };
    if (!s.moved || s.atEnd) break;           // 滚不动了就别再空转
  }
  return { info, trail };
}

/* ------------------------------------------------------------------ *
 * 4. 点「回复」
 * ------------------------------------------------------------------ */
async function clickReply(cdp, expectedAuthor) {
  // ★ 2026-11-20：如果上一轮已经把内联回复框留在页面上，直接复用，别再点一次（再点会收起）
  // ★ 2026-11-22：复用前必须核对占位符指名的是目标作者（"回复 hung："）。
  //   昨晚事故就是复用/点错了一个指向「YOUR_NICKNAME」（我自己）的框 → 挂到自己回复下面。
  const pre = await L.evaluate(cdp, EDITOR_INFO_JS);
  // ★ 2026-11-23：只有「**在 comment-item 内**」的可见编辑框才算已开的内联回复框。
  //   评论区顶部那个全局框（placeholder「留下你的精彩评论吧」）也是 .public-DraftEditor-content，
  //   而且宽高 > 10（离屏也算「可见」）。旧写法 pre.editorVisible 为真 → phTarget 拿不到「回复@谁」
  //   → `!pointsAt` 直接 reuse → 文字写进全局框 → 发出去就是顶级评论（回复发成顶级评论的元凶之一）。
  if (pre.editorVisible && pre.inCommentItem) {
    const pointsAt = phTarget(pre);
    if (pointsAt && norm(expectedAuthor) && pointsAt.includes(norm(expectedAuthor))) {
      return { reusedOpenEditor: true, x: pre.x, y: pre.y, w: pre.w, h: pre.h, placeholder: pre.placeholder, pointsAt };
    }
    // 残留的框指向别人：先取消它，再按目标重新点
    await L.evaluate(cdp, `(() => {
      const eds = [...document.querySelectorAll('.public-DraftEditor-content')]
        .filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; });
      const ed = eds[eds.length - 1];
      const box = ed && ed.closest('.comment-input-inner-container');
      if (!box) return false;
      const cancel = [...box.parentElement.querySelectorAll('*')]
        .find(e => (e.innerText || '').replace(/\\s+/g, '') === '取消');
      if (cancel) cancel.click();
      return !!cancel;
    })()`).catch(() => {});
    await L.sleep(500);
  }

  // 点「被 markTarget 标记的那条评论」里的回复按钮，避免「找到 A 却点了 B 的回复」
  // ★ 2026-11-08：评论条的「回复」只在**鼠标移上去**时才渲染。不先 hover 就查不到按钮，
  //   报「没找到回复按钮」→ 上层重试 → 最后全失败（今晚 前排/在吗 都是这个）。
  await L.evaluate(cdp, `(() => {
    const el = document.querySelector('[data-e2e="comment-item"].cdp-reply-target');
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, view: window };
    el.dispatchEvent(new PointerEvent('pointerover', o));
    el.dispatchEvent(new PointerEvent('pointerenter', o));
    el.dispatchEvent(new MouseEvent('mouseover', o));
    el.dispatchEvent(new MouseEvent('mousemove', o));
    return 1;
  })()`);
  await L.sleep(500);
  const btn = await L.evaluate(cdp, `(() => {
    const norm = (s) => (s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
    const active = document.querySelector('[data-e2e="comment-item"].cdp-reply-target');
    const items = active ? [active] : [];
    for (const el of items) {
      // ★ 2026-11-22 修复（挂错位置事故）：只认**属于本条**的「回复」按钮。
      //   原来取 reps[reps.length-1]，会把嵌套的二级回复（我自己的回复）的「回复」按钮当成目标 →
      //   点出来的是「回复 YOUR_NICKNAME：」，新回复挂到我自己的回复下面，hung 收不到通知。
      const all = [...el.querySelectorAll('*')].filter(e => norm(e.innerText || e.textContent) === '回复');
      const own = all.filter(e => e.closest('[data-e2e="comment-item"]') === el);
      // 兜底：万一操作条渲染在 item 之外，取文档序第一个（父级操作条在回复列表之前），绝不取 last
      const rp = own.length ? own[own.length - 1] : all[0];
      if (!rp) continue;
      rp.scrollIntoView({ block: 'center' });
      const r = rp.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, tag: rp.tagName, cls: String(rp.className).slice(0, 60),
        ownReps: own.length, allReps: all.length, fallbackFirst: !own.length && !!all.length };
    }
    return null;
  })()`);
  if (!btn) throw Object.assign(new Error('没找到「回复」按钮'), { step: 'click-reply' });
  await L.sleep(250);
  await L.clickRect(cdp, btn);
  await L.sleep(600);
  // ★ 2026-11-20：物理点击在这版评论条上会落空（hover 后按钮重排），拿不到编辑框；
  //   兜底走 DOM click()，实测能开出「回复@某人」内联编辑框。
  const opened = await L.evaluate(cdp, `(() => [...document.querySelectorAll('.public-DraftEditor-content')]
    .some(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; }))()`);
  if (!opened) {
    const jsClicked = await L.evaluate(cdp, `(() => {
      const norm = (s) => (s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
      const el = document.querySelector('[data-e2e="comment-item"].cdp-reply-target');
      if (!el) return false;
      // ★ 2026-11-22：同上，只认本条的「回复」，排除嵌套回复节点里的按钮
      const all = [...el.querySelectorAll('*')].filter(e => norm(e.innerText || e.textContent) === '回复');
      const own = all.filter(e => e.closest('[data-e2e="comment-item"]') === el);
      const rp = own.length ? own[own.length - 1] : all[0];
      if (!rp) return false;
      rp.click();
      return true;
    })()`);
    await L.sleep(800);
    btn.jsFallback = !!jsClicked;
  }
  return btn;
}

// 给命中的评论打标记，供后续按钮定位复用（避免「找到 A 却点了 B 的回复」）
async function markTargetByIndex(cdp, idx) {
  return L.evaluate(cdp, `(() => {
    const norm = (s) => (s || '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();
    document.querySelectorAll('[data-e2e="comment-item"].cdp-reply-target').forEach(e => e.classList.remove('cdp-reply-target'));
    const items = [...document.querySelectorAll('[data-e2e="comment-item"]')]
      .filter(el => !(el.parentElement && el.parentElement.closest('[data-e2e="comment-item"]')));
    const pick = items[Number(${JSON.stringify(String(idx))})];
    if (!pick) return { ok: false, total: items.length };
    pick.classList.add('cdp-reply-target');
    pick.scrollIntoView({ block: 'center' });
    return { ok: true, total: items.length, text: norm(pick.innerText).slice(0, 40) };
  })()`);
}

async function markTarget(cdp, prefix, author) {
  return L.evaluate(cdp, `(() => {
    const norm = (s) => (s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
    const needPrefix = ${JSON.stringify(norm(prefix))};
    const needAuthor = ${JSON.stringify(norm(author || ''))};
    document.querySelectorAll('[data-e2e="comment-item"].cdp-reply-target')
      .forEach(e => e.classList.remove('cdp-reply-target'));
    // ★ 2026-11-08：原来只认 .vlTNLkdG/.FduGc_lz 两个构建哈希类，
    //   类名一变 markTarget 就静默失败 → 后面报「没找到回复按钮」。
    //   这里补结构兜底 + 排除我自己/二级回复（否则窜位）。
    for (const el of document.querySelectorAll('[data-e2e="comment-item"]')) {
      if (el.parentElement && el.parentElement.closest('[data-e2e="comment-item"]')) continue;
      const aEl = el.querySelector('.vlTNLkdG') || el.querySelector('a[href*="/user/"]');
      let cEl = el.querySelector('.FduGc_lz');
      if (!cEl) {
        let best = null, bestLen = 0;
        for (const n of el.querySelectorAll('span,div,p')) {
          if (aEl && (n === aEl || aEl.contains(n))) continue;
          if (n.closest && n.closest('.comment-input-inner-container')) continue;
          if (n.querySelector && n.querySelector('[data-e2e="comment-item"]')) continue;
          const t = norm(n.innerText);
          if (!t || t.length > 500) continue;
          if (t.length > bestLen) { best = n; bestLen = t.length; }
        }
        cEl = best;
      }
      const contentText = norm(cEl ? cEl.innerText : '');
      if (!cEl || !contentText) continue;
      if (/作者/.test(norm(el.innerText).slice(0, 40))) continue;      // 我的评论
      // ★ 2026-11-23：同上，昵称 emoji 走 img alt 兜底
      const authorText = aEl
        ? norm(norm(aEl.innerText) + ' ' + [...aEl.querySelectorAll('img')].map(x => x.alt || '').join(''))
        : '';
      if (needAuthor && !authorText.includes(needAuthor)) continue;
      if (!contentText.includes(needPrefix)) continue;
      el.classList.add('cdp-reply-target');
      el.scrollIntoView({ block: 'center' });
      return true;
    }
    return false;
  })()`);
}

/* ------------------------------------------------------------------ *
 * 5. 编辑框：取**可见**的那个
 * ------------------------------------------------------------------ */
const EDITOR_INFO_JS = `(() => {
  const eds = [...document.querySelectorAll('.public-DraftEditor-content')];
  const vis = eds.filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; });
  const ed = vis[vis.length - 1] || null;
  const anyEd = eds[eds.length - 1] || null;
  const box = (ed || anyEd) ? (ed || anyEd).closest('.comment-input-inner-container') : null;
  const send = box ? box.querySelector('.wchsYBpK') : null;
  const r = (ed || anyEd) ? (ed || anyEd).getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
  const sr = send ? send.getBoundingClientRect() : null;
  return {
    total: eds.length,
    visible: vis.length,
    editorVisible: !!ed,
    x: r.x, y: r.y, w: r.width, h: r.height,
    text: (ed || anyEd) ? ((ed || anyEd).innerText || '').replace(/\\u200b/g, '').trim() : '',
    inCommentItem: !!(ed && ed.closest('[data-e2e="comment-item"]')),
    placeholder: box ? String(box.innerText || '').slice(0, 40) : null,
    // ★ 2026-11-23：占位符里的昵称若全是 emoji，innerText 只剩「回复@」，硬闸会误判挂错位置。
    //   把占位符区域的 img alt 一并带出来，node 侧拼回 "回复@🍐🍐🍐"。
    phAlts: box ? [...box.querySelectorAll('img')].map(x => x.alt || '').filter(Boolean).slice(0, 8) : [],
    send: sr ? { x: sr.x, y: sr.y, w: sr.width, h: sr.height, cls: String(send.className), visible: sr.width > 0 && sr.height > 0 } : null
  };
})()`;

async function writeTextCDP(cdp, text, { requireTargetItem = false } = {}) {
  // ★ 2026-11-23：--dom-send 时**只准写进目标 comment-item 内的编辑框**。
  //   原来取「文档里最后一个可见编辑器」，而全局框的编辑器也满足 宽高>10（离屏也算），
  //   一旦内联框没开，文字就写进全局框 → 发出去是顶级评论。
  const pick = requireTargetItem
    ? `const item = document.querySelector('[data-e2e="comment-item"].cdp-reply-target');
       const eds = [...document.querySelectorAll('.public-DraftEditor-content')]
         .filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; })
         .filter(e => !!item && e.closest('[data-e2e="comment-item"]') === item);
       if (!eds.length) return { ok: false, why: item ? 'editor-not-in-item' : 'no-target-item' };`
    : `const eds = [...document.querySelectorAll('.public-DraftEditor-content')]
         .filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; });
       if (!eds.length) return { ok: false, why: 'no-visible-editor' };`;
  const focus = await L.evaluate(cdp, `(() => {
    ${pick}
    const ed = eds[eds.length - 1];
    ed.focus();
    const range = document.createRange();
    range.selectNodeContents(ed);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return { ok: true, inItem: !!ed.closest('[data-e2e="comment-item"]') };
  })()`);
  if (!focus.ok) throw Object.assign(new Error(focus.why), { step: 'write-text' });

  await L.insertText(cdp, text);
  await L.sleep(700);

  const info = await L.evaluate(cdp, EDITOR_INFO_JS);
  if (!info.editorVisible) throw Object.assign(new Error('写入时编辑框不可见'), { step: 'write-text', detail: info });
  if (requireTargetItem && !info.inCommentItem) {
    throw Object.assign(new Error('文字没写进 comment-item 内的回复框（落到全局框了）'), { step: 'write-text', detail: info });
  }
  if (norm(info.text) !== norm(text)) {
    throw Object.assign(new Error(`Input.insertText 写入后文本不一致: "${info.text}"`), { step: 'write-text', detail: info });
  }
  return { ok: true, method: 'cdp-Input.insertText', text: info.text, inItem: focus.inItem && info.inCommentItem };
}

async function waitSendButton(cdp) {
  let info = null;
  for (let i = 0; i < 20; i++) {
    info = await L.evaluate(cdp, EDITOR_INFO_JS);
    if (info.send && info.send.visible) return info;
    await L.sleep(300);
  }
  return info;
}

/* ------------------------------------------------------------------ *
 * 5c. --dom-send：纯 DOM 合成事件发送，纸飞机**只准来自目标 comment-item**
 *     事故：坐标点击落点不是内联纸飞机 → 文字进了别处 → 回复变成顶级评论。
 *     这里把「编辑框 / 输入容器 / 纸飞机」三者的归属逐层用 closest() 卡死。
 * ------------------------------------------------------------------ */
const PAGE_HELPERS = `
  const norm_ = (s) => String(s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
  const __fkey = (el) => Object.keys(el).find(k => k.startsWith('__reactFiber$'));
  const __cidOf = (el) => {
    if (!el) return null;
    const fk = __fkey(el); if (!fk) return null;
    let f = el[fk];
    for (let i = 0; i < 20 && f; i++) {
      const p = f.memoizedProps;
      if (p && typeof p === 'object' && p.commentInfo && (p.commentInfo.cid || p.commentInfo.comment_id))
        return String(p.commentInfo.cid || p.commentInfo.comment_id);
      f = f.return;
    }
    return null;
  };
  const __rect = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
  const __targetItem = () => document.querySelector('[data-e2e="comment-item"].cdp-reply-target');
`;

const TARGET_CID_JS = `(() => { ${PAGE_HELPERS}
  const item = __targetItem();
  return item ? { ok: true, cid: __cidOf(item) } : { ok: false, why: 'no-target-item' };
})()`;

// ① 定位：可见编辑框必须在目标 item 内 → 它的输入容器也在目标 item 内 → 纸飞机只在容器里找
const SEND_BTN_LOCATE_JS = `(() => { ${PAGE_HELPERS}
  const item = __targetItem();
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
  // ★ 硬闸 2：纸飞机必须在刚才那个输入容器里（不能是别处的提交按钮）
  if (b.closest('.comment-input-inner-container') !== box)
    return { ok: false, why: 'btn-not-in-box', itemCid, how };

  b.scrollIntoView({ block: 'center' });
  window.__dyDomSendBtn = b;
  return { ok: true, how, itemCid, boxRect: __rect(box.getBoundingClientRect()),
    itemRect: __rect(item.getBoundingClientRect()), rect: __rect(b.getBoundingClientRect()),
    candidates: cands.length };
})()`;

// ② 探针：滚完再量一次（滚动会改变坐标），顺带做命中测试
const SEND_BTN_PROBE_JS = `(() => { ${PAGE_HELPERS}
  const item = __targetItem();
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
    inViewport: r.y >= 0 && r.y + r.height <= innerHeight,
    usable: cs.display !== 'none' && cs.visibility !== 'hidden' && cs.pointerEvents !== 'none'
      && r.width > 0 && r.height > 0 && Number(cs.opacity) > 0.05 && !disabled,
  };
})()`;

// ③ 逐事件派发（每步独立 evaluate，天然带 30~60ms 间隔；绝不产生 Input.dispatchMouseEvent）
const SEND_STEP_JS = (type) => `(() => { ${PAGE_HELPERS}
  const b = window.__dyDomSendBtn;
  const item = __targetItem();
  if (!b || !b.isConnected) return { ok: false, why: 'btn-detached' };
  if (!item || b.closest('[data-e2e="comment-item"]') !== item) return { ok: false, why: 'btn-not-in-item' };
  const r = b.getBoundingClientRect();
  const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
  const base = { bubbles: true, cancelable: true, composed: true, view: window,
    clientX: x, clientY: y, screenX: x, screenY: y, button: 0, buttons: ${type === 'click' ? 0 : 1}, detail: 1 };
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
  await L.sleep(260);                                    // 等 scrollIntoView 落定再量
  const probe = await L.evaluate(cdp, SEND_BTN_PROBE_JS);
  if (!probe || !probe.ok) return { ok: false, method: 'dom', why: (probe && probe.why) || 'probe-failed', locate, probe };
  if (!probe.usable) return { ok: false, method: 'dom', why: 'btn-unusable', locate, probe };
  const fired = [];
  for (let i = 0; i < steps.length; i++) {
    const r = await L.evaluate(cdp, SEND_STEP_JS(steps[i]));
    fired.push((r && r.type) || steps[i]);
    if (!r || !r.ok) return { ok: false, method: 'dom', why: (r && r.why) || 'dispatch-failed', locate, probe, fired };
    if (i < steps.length - 1) await L.sleep(30 + Math.floor(Math.random() * 31));   // 30~60ms
  }
  return { ok: true, method: 'dom', locate, probe, fired };
}

/* 目标楼真实状态：楼内 DOM 条数 + 页面自己的 fetchReply（total = replies） */
const THREAD_STATE_JS = (cid) => `(async () => { ${PAGE_HELPERS}
  const want = ${JSON.stringify(String(cid || ''))};
  let item = __targetItem(), how = 'class';
  if (!item && want) {
    how = 'cid';
    const tops = [...document.querySelectorAll('[data-e2e="comment-item"]')]
      .filter(el => !(el.parentElement && el.parentElement.closest('[data-e2e="comment-item"]')));
    item = tops.find(el => __cidOf(el) === want) || null;
  }
  if (!item) return { ok: false, why: 'item-not-found', cid: want || null };
  const itemCid = __cidOf(item);
  const nested = [...item.querySelectorAll('[data-e2e="comment-item"]')];
  const marks = (norm_(item.innerText).match(/(展开|共)?\\s*\\d+\\s*条回复/g) || []);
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
      api = {
        total: (r && typeof r.total === 'number') ? r.total : arr.length,
        n: arr.length,
        cids: arr.map(x => String(x.cid)).slice(0, 5),
        authors: arr.map(x => (x.user || {}).nickname || '').slice(0, 5),
        texts: arr.map(x => norm_(x.text)).slice(0, 5),
      };
    } else api = { err: 'no-fetchReply' };
  } catch (e) { api = { err: String((e && e.message) || e).slice(0, 140) }; }
  return {
    ok: true, how, cid: itemCid, subCount: nested.length, marks,
    apiTotal: (api && typeof api.total === 'number') ? api.total : null, api,
    own: norm_(item.innerText).slice(0, 160),
  };
})()`;

async function threadState(cdp, cid) {
  try { return await L.evaluate(cdp, THREAD_STATE_JS(cid)); }
  catch (e) { return { ok: false, why: 'eval-failed', error: String(e.message).slice(0, 160) }; }
}

// 「目标楼涨了」才算发出去：fetchReply total 优先，拿不到再退回 DOM 楼内条数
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

// 统计某段文案在「已发出的评论」里出现几次。
// ⚠️ 不能直接拿 [data-scroll="comment"].innerText 计数：回复编辑框就在这个容器里，
//    草稿文本会被算进去，导致 before 已经含 1、发送后仍是 1 → 误判“未发出”。
//    所以只统计 comment-item 的文本，并且剔除 .comment-input-inner-container（编辑框）。
const COUNT_JS = (text) => `(() => {
  const norm = (s) => (s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
  const needle = ${JSON.stringify(norm(text))};
  if (!needle) return 0;
  const root = document.querySelector('[data-scroll="comment"]') || document.body;
  const items = [...root.querySelectorAll('[data-e2e="comment-item"]')]
    .filter(el => el.closest('[data-e2e="comment-item"]') === el);   // 只取顶层，避免父子重复计数
  if (!items.length) return norm(root.innerText).split(needle).length - 1;
  let n = 0;
  for (const it of items) {
    const c = it.cloneNode(true);
    c.querySelectorAll('.comment-input-inner-container, .public-DraftEditor-content').forEach(e => e.remove());
    n += norm(c.innerText).split(needle).length - 1;
  }
  return n;
})()`;

/* ------------------------------------------------------------------ *
 * 6. 校验
 * ------------------------------------------------------------------ */
async function verify(cdp, text) {
  await L.sleep(2400);
  // [表情] token 会渲染成图片，计数时先剥掉 token，只比对纯文字部分（21:35 修复）
  const textForCount = String(text).replace(/\[[^\]]{1,6}\]/g, '').replace(/\s+/g, ' ').trim();
  const count = await L.evaluate(cdp, COUNT_JS(textForCount || text));
  const misc = await L.evaluate(cdp, `(() => {
    const norm = (s) => (s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
    const panel = document.querySelector('[data-scroll="comment"]');
    const panelText = panel ? panel.innerText : document.body.innerText;
    const eds = [...document.querySelectorAll('.public-DraftEditor-content')]
      .filter(e => { const r = e.getBoundingClientRect(); return r.width > 10 && r.height > 10; });
    const editorText = eds.length ? norm(eds[eds.length - 1].innerText) : '';
    return {
      editorText,
      editorCleared: editorText === '',
      tail: norm(panelText).slice(-240),
      title: document.title.slice(0, 40),
    };
  })()`);
  return { count, ...misc };
}

/* ------------------------------------------------------------------ */
(async () => {
  const args = parseArgs(process.argv.slice(2));
  // 2026-11-04：评论出口也过 tidy —— [呲牙] 之类换成真表情，抖音不转代码
  if (args.text) args.text = require('./tidy_text').tidy(args.text);
  const byIndex = args.index !== undefined && args.index !== null && String(args.index) !== '';
  if ((!args.comment && !byIndex) || (!args.dry && !args.text)) {
    console.log(JSON.stringify({ ok: false, step: 'args', error: 'usage: --comment <前缀> --text <回复内容> [--author <名>] [--aweme <kw>] [--dry] [--on-page] [--video-url <url>] [--resend] [--force]' }));
    process.exit(2);
  }

  const result = { ok: false, dry: !!args.dry, aweme: args.aweme || null, comment: args.comment, text: args.text || null, author: args.author || null, mode: args.onPage ? 'on-page' : (args.videoUrl ? 'video-url' : 'works-list') };
  let cdp;
  try {
    const opened = await L.open();
    cdp = opened.cdp;

    // ---- 定位视频 ----
    if (args.onPage) {
      const cur = await L.evaluate(cdp, `(() => ({ url: location.href, title: document.title, isVideo: /\\/video\\/\\d+/.test(location.pathname) }))()`);
      result.video = { url: cur.url, title: cur.title };
      if (/验证码|安全验证|中间页/.test(cur.title)) throw Object.assign(new Error('当前在验证码页，拒绝操作'), { step: 'captcha' });
      if (!cur.isVideo) throw Object.assign(new Error('--on-page 需要当前已在 /video/<id> 页面，现在是: ' + cur.url), { step: 'on-page' });
    } else if (args.videoUrl) {
      await navigate(cdp, args.videoUrl, 4000);
      result.video = { url: args.videoUrl, title: await L.evaluate(cdp, 'document.title') };
    } else {
      if (!args.aweme) throw Object.assign(new Error('需要 --aweme 关键词（或用 --on-page / --video-url）'), { step: 'args' });
      const candidates = await listVideos(cdp, args.aweme);
      result.candidates = candidates.map(v => v.text);
      if (!candidates.length) throw Object.assign(new Error(`作品列表里没找到标题含「${args.aweme}」的视频`), { step: 'find-aweme' });

      let target = null;
      const searched = [];
      for (const cand of candidates) {
        await navigate(cdp, cand.href, 4000);
        result.video = { url: cand.href, title: await L.evaluate(cdp, 'document.title') };
        const found = await loadComments(cdp, args.comment, args.author || '', parseInt(args.maxScroll, 10));
        searched.push({ href: cand.href, commentFound: found.info.found, commentCount: found.info.count });
        if (found.info.found) { target = found.info; result.videoText = cand.text; break; }
      }
      result.searched = searched;
      if (!target) throw Object.assign(new Error('找不到目标评论'), { step: 'find-comment', detail: searched });
    }

    // ---- 找评论 ----
    const found = await loadComments(cdp, args.comment, args.author || '', parseInt(args.maxScroll, 10));
    result.match = { found: found.info.found, index: found.info.index, count: found.info.count, author: found.info.author, content: found.info.content };
    result.scrollTrail = found.trail.slice(-3);
    if (!found.info.found) {
      throw Object.assign(new Error('找不到目标评论'), { step: 'find-comment', detail: found.info });
    }
    result.commentText = found.info.content || found.info.itemText;

    // ---- 幂等：这条评论下已经有同样的回复就不再发 ----
    // ★ 2026-11-22：itemText 含整棵子树，挂在我自己回复下的同文案也会命中；
    //   真要重发（挂错位置已删掉、或换层级）加 --resend。
    if (!args.dry && !args.resend && args.text && norm(found.info.itemText).includes(norm(args.text))) {
      result.ok = true;
      result.sent = false;
      result.alreadyReplied = true;
      result.verified = true;
      result.note = '该评论下已存在相同回复，未重复发送';
      console.log(JSON.stringify(result));
      return;
    }

    // ---- 2026-11-03 加固：同评论只回一次 + 同人 10 分钟冷却 ----
    if (!args.dry && !process.argv.includes('--force')) {
      try {
        const fsx = require('fs');
        const pathx = require('path');
        const ledPath = 'data\\_reply_ledger.json';
        let led = [];
        try { led = JSON.parse(fsx.readFileSync(ledPath, 'utf8')); } catch (e) { led = []; }
        const now = Date.now();
        led = led.filter(x => x && typeof x.t === 'number' && now - x.t < 7 * 24 * 3600 * 1000);
        const author = norm(result.match && result.match.author ? result.match.author : '');
        const key = norm(args.comment) + '|' + author;
        const sameComment = led.find(x => x.k === key);
        if (sameComment) {
          result.ok = true;
          result.sent = false;
          result.alreadyReplied = true;
          result.verified = true;
          result.note = '这条评论已经回过（账本），不重复发送；真要再回加 --force';
          console.log(JSON.stringify(result));
          return;
        }
        if (author) {
          const hot = led.find(x => x.author === author && now - x.t < 10 * 60 * 1000);
          if (hot) {
            result.ok = false;
            result.sent = false;
            result.blocked = 'author-rate-limit';
            result.error = '10 分钟内已经回过「' + author + '」一次，先别连发；确定要回加 --force';
            console.log(JSON.stringify(result));
            return;
          }
        }
        led.push({ k: key, author: author, t: now, text: String(args.text || '').slice(0, 60) });
        try { fsx.mkdirSync(pathx.dirname(ledPath), { recursive: true }); } catch (e) {}
        fsx.writeFileSync(ledPath, JSON.stringify(led, null, 1), 'utf8');
      } catch (e) {
        // 账本坏了也不能阻断正常回复，但要留痕
        console.error('[ledger] ' + e.message);
      }
    }

    // ---- 点回复 ----
    const marked = byIndex
      ? await markTargetByIndex(cdp, args.index)
      : await markTarget(cdp, args.comment, args.author || '');
    if (!marked) throw Object.assign(new Error('标记目标评论失败'), { step: 'mark-target' });
    // ★ 2026-11-23：记下目标评论条 cid —— 发送后用 fetchReply(cid) 读「目标楼 replies」做校验，
    //   万一 React 重渲染把 .cdp-reply-target 抹掉，还能按 cid 找回同一条。
    try {
      const tc = await L.evaluate(cdp, TARGET_CID_JS);
      result.targetCid = tc && tc.ok ? tc.cid : null;
    } catch (e) { result.targetCid = null; }
    await L.sleep(300);
    const replyBtn = await clickReply(cdp, args.author || '');
    result.replyButton = replyBtn;

    // 等**可见**编辑框（注意：隐藏的 0×0 编辑器一直存在，不能只判断“存在”）
    let editorInfo = null;
    for (let i = 0; i < 20; i++) {
      editorInfo = await L.evaluate(cdp, EDITOR_INFO_JS);
      if (editorInfo.editorVisible) break;
      await L.sleep(250);
    }
    result.editor = editorInfo;

    if (args.dry) {
      result.ok = !!editorInfo.editorVisible;
      result.sent = false;
      result.sendState = editorInfo.send || null;
      console.log(JSON.stringify(result));
      return;
    }

    if (!editorInfo.editorVisible) throw Object.assign(new Error('点回复后没有出现可见编辑框'), { step: 'editor-not-found', detail: editorInfo });

    // ★ 2026-11-22 硬闸（挂错位置事故后加）：回复框占位符必须指名 --author 那位；
    //   指向别人（例如我自己「YOUR_NICKNAME」）就当场失败，绝不发送。
    const phHit = phTarget(editorInfo);
    result.editorTarget = phHit;
    if (phHit && norm(args.author) && !phHit.includes(norm(args.author))) {
      throw Object.assign(new Error(`回复框指向「${phHit[1].trim()}」而不是「${args.author}」→ 位置错了，未发送`),
        { step: 'reply-wrong-target', detail: editorInfo });
    }

    // before 必须在**写文字之前**算，否则草稿会被算进去
    const before = await L.evaluate(cdp, COUNT_JS(args.text));

    // ---- 写文字（必须走 CDP Input.insertText，execCommand 不改 Draft state）----
    result.write = await writeTextCDP(cdp, args.text, { requireTargetItem: !!args.domSend });

    if (args.domSend) {
      /* ★ 2026-11-23：--dom-send —— 目标 item 内联框的纸飞机 + 纯 DOM 合成事件；失败绝不退回坐标点击 */
      let threadBefore = await threadState(cdp, result.targetCid);
      result.threadBefore = threadBefore;
      // --dom-gate-probe：只跑到「发送前硬闸」，定位 + 探针都跑，**一个事件都不派发**（调试用）
      if (args['dom-gate-probe']) {
        const locate = await L.evaluate(cdp, SEND_BTN_LOCATE_JS);
        if (locate && locate.ok) await L.sleep(260);
        const probe = (locate && locate.ok) ? await L.evaluate(cdp, SEND_BTN_PROBE_JS) : null;
        result.gateProbe = { locate, probe };
        result.sent = false;
        result.note = '只跑到发送前硬闸，未派发任何事件';
        result.ok = !!(locate && locate.ok && probe && probe.ok && probe.usable && probe.hitSelf);
        console.log(JSON.stringify(result));
        return;
      }
      const attempt = await domSendSequence(cdp);
      result.sendAttempts = [attempt];
      result.sendState = (attempt.probe && attempt.probe.rect) || null;
      if (!attempt.ok) {
        const why = attempt.why || 'dom-failed';
        throw Object.assign(new Error(why + '：DOM 发送被硬闸拒绝，未发出'), { step: 'dom-send', why, detail: attempt.locate || attempt.probe || attempt });
      }
      result.sendMethod = 'dom-paper-plane';
      await L.sleep(2300);
      let tv = await verify(cdp, args.text);
      let threadAfter = await threadState(cdp, result.targetCid);
      let td = threadDelta(threadBefore, threadAfter);
      if (!td.ok) {
        // 只重派同一套 DOM 事件，绝不改成坐标点击
        const retry = await domSendSequence(cdp);
        result.sendAttempts.push(Object.assign({ retry: true }, retry));
        if (retry.ok) {
          await L.sleep(2500);
          tv = await verify(cdp, args.text);
          threadAfter = await threadState(cdp, result.targetCid);
          td = threadDelta(threadBefore, threadAfter);
          if (td.ok) result.sendMethod += '+dom-retry';
        }
      }
      result.threadAfter = threadAfter;
      result.threadOk = td.ok;
      result.replies = td.replies;
      result.subCount = td.sub;
      result.verify = { before, ...tv };
      result.textSeen = tv.count > before;
      result.verified = td.ok;                       // ★ 只认「目标楼 +1」，文案出现不算数
      result.ok = result.verified;
      if (!result.ok) {
        throw Object.assign(new Error('发送后目标楼没涨（不是回复，或没发出去）'),
          { step: 'verify-thread', detail: { before, ...tv, threadBefore, threadAfter, delta: td } });
      }
    } else {
    const ready = await waitSendButton(cdp);
    result.sendState = ready.send || null;
    if (!ready.send || !ready.send.visible) {
      // 2026-11-10: 新片评论区发送按钮隐藏，改用可信回车（实测能发出去）
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await L.sleep(1800);
      result.sendMethod = 'enter-key-fallback';
    } else {
      await L.clickRect(cdp, ready.send);
      result.sendMethod = 'click-paper-plane';
    }

    let v = await verify(cdp, args.text);
    // ★ 2026-11-10：点发送按钮经常「查不到回执」，改用可信回车再试一次
    if (!(v.count > before && v.editorCleared)) {
      try {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await L.sleep(2200);
        const v2 = await verify(cdp, args.text);
        if (v2.count > before && v2.editorCleared) {
          result.sendMethod = (result.sendMethod || '') + '+enter-retry';
          v = v2;
        }
      } catch (e) {}
    }
    result.verify = { before, ...v };
    // 关键修复（21:35）：[表情] token 会被渲染成图片，文本比对必然失败
  // 改为：回复条数增加 且 编辑器已清空，就认定发送成功
  result.verified = v.count > before && v.editorCleared;
    result.ok = result.verified;
    if (!result.ok) throw Object.assign(new Error('发送后未校验到新回复'), { step: 'verify', detail: { before, ...v } });
    }

    console.log(JSON.stringify(result));
  } catch (err) {
    result.error = err.message;
    result.step = err.step || 'unknown';
    if (err.detail) result.detail = err.detail;
    result.ok = false;
    if (cdp) {
      try {
        result.screenshot = 'reply-error.png';
        await L.screenshot(cdp, result.screenshot);
      } catch {}
    }
    console.log(JSON.stringify(result));
    process.exitCode = 1;
  } finally {
    // 清掉临时标记，别给页面留垃圾
    if (cdp) {
      try { await L.evaluate(cdp, `(() => { document.querySelectorAll('.cdp-reply-target').forEach(e => e.classList.remove('cdp-reply-target')); return true; })()`); } catch {}
      cdp.close();
    }
  }
})();
