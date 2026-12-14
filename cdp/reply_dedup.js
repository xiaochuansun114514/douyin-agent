// 统一查重回复：解决三个问题
//   1) 同文案多父评论时选错（按 cid 精确定位或选"我还没回过"的那条）
//   2) 回复内容与我在本视频别处的回复近似重复
//   3) 同一父评论下重复回
//
// 用法:
//   node reply_dedup.js --aweme <id> --comment "<父评论文本>" --text "<回复>" [--author "<作者昵称>"] [--dry]
//   node reply_dedup.js --aweme <id> --cid <父评论cid> --text "<回复>" [--dry]
const L = require('./cdp_lib');

const DUP_THRESHOLD = 0.62;   // 与已有回复相似度超过此值视为重复
const OPEN_CHARS = 4;         // 开场前 4 个字（归一化后）全视频只能出现一次
const MAX_SIM_SAMPLE = 400;   // 最多比对多少条历史回复

function norm(s) {
  return String(s || '')
    .replace(/\[[^\]]*\]/g, '')          // 去小表情 [呲牙] 等
    .replace(/[（(][^）)]*[）)]/g, '')   // 去颜文字括号
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    .toLowerCase();
}

function sim(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  // 包含关系
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length) + 0.3;
  // 字符集 Dice
  const setA = new Set(x), setB = new Set(y);
  let inter = 0;
  for (const ch of setA) if (setB.has(ch)) inter++;
  return (2 * inter) / (setA.size + setB.size);
}

// 2026-11-11 修：偶尔会卡到 143s 才被外层杀掉（编辑器起不来时死等）。
// 这里加个自毁定时器：超过 REPLY_TIMEOUT 秒（默认 100）就自己退出并报错，别占着 op 锁。
const __HARD_MS = Number(process.env.REPLY_TIMEOUT || 100) * 1000;
const __wd = setTimeout(() => {
  console.log(JSON.stringify({ ok: false, error: 'hard-timeout', afterSec: __HARD_MS / 1000 }));
  process.exit(2);
}, __HARD_MS);
if (__wd.unref) __wd.unref();

(async () => {
  const o = await L.open();
  const cdp = o.cdp;
  const ai = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; };
  const AID = ai('--aweme');
  const prefix = ai('--comment') || '';
  const cidArg = ai('--cid') || '';
  const authorWant = ai('--author') || '';
  const text = ai('--text') || '';
  const dry = process.argv.includes('--dry');
  // ★ 2026-10-26 新增：二级追问回复时，父评论下本来就有我的回复，
  //   不能被「同父评论已回」拦住。加这个 flag 只跳过第 1 道闸，
  //   内容相似度与开场白查重照样生效。
  const allowRepeatParent = process.argv.includes('--second-level');
  const out = { aweme: AID, prefix, cid: cidArg || null, author: authorWant || null, dry, secondLevel: false };

  try {
    if (!AID) { out.error = 'need --aweme'; console.log(JSON.stringify(out)); return; }
    if (!text) { out.error = 'need --text'; console.log(JSON.stringify(out)); return; }
    if (!prefix && !cidArg) { out.error = 'need --comment or --cid'; console.log(JSON.stringify(out)); return; }

    const info = await L.evaluate(cdp, `(() => {
      const ME = String((window.userInfoStore.curLoginUserInfo || {}).uid || '');
      const A = ${JSON.stringify(AID)};
      const wantCid = ${JSON.stringify(cidArg)};
      const wantPrefix = ${JSON.stringify(prefix)};
      const wantAuthor = ${JSON.stringify(authorWant)};
      return (async () => {
        const res = await fetch('/aweme/v1/web/comment/list/?aweme_id=' + A + '&cursor=0&count=100&item_type=0', { credentials: 'include' });
        const j = await res.json();
        const tops = (j.comments || []).map(c => ({
          cid: String(c.cid), text: String(c.text || ''),
          nick: String((c.user && c.user.nickname) || ''),
          uid: String((c.user && c.user.uid) || ''),
          isMine: String((c.user && c.user.uid) || '') === ME,
          replies: Number(c.reply_comment_total || 0)
        }));
        if (!tops.length) return { ok: false, why: 'no comments loaded' };

        // 候选父评论
        let cands;
        if (wantCid) cands = tops.filter(t => t.cid === wantCid);
        else {
          cands = tops.filter(t => t.text.includes(wantPrefix));
          if (wantAuthor) cands = cands.filter(t => t.nick.includes(wantAuthor));
        }
        if (!cands.length) return { ok: false, why: 'parent not found', tried: wantCid || wantPrefix, author: wantAuthor };
        if (cands.some(t => t.isMine)) cands = cands.filter(t => !t.isMine);
        if (!cands.length) return { ok: false, why: 'parent is mine' };

        // 逐候选查：该父评论下我的回复 + 全视频我的回复（用于内容查重）
        const myTextsAll = [];
        const detailed = [];
        for (const t of cands) {
          let mine = [];
          try {
            const r2 = await fetch('/aweme/v1/web/comment/list/reply/?item_id=' + A + '&comment_id=' + t.cid + '&cursor=0&count=100', { credentials: 'include' });
            const j2 = await r2.json();
            mine = (j2.comments || []).filter(c => String((c.user && c.user.uid) || '') === ME)
              .map(c => ({ cid: String(c.cid), text: String(c.text || '') }));
          } catch (e) {}
          // ★ 2026-11-05 修：这里原来 slice(0,30)，父评论一长就被砍断，
          //   清洗后只剩「你仨一」这种残句 → reply_comment.js 永远定位不到 → 卡死。
          detailed.push({ cid: t.cid, nick: t.nick, text: String(t.text || ''), alreadyReplied: mine.length, mineTexts: mine.map(m => m.text.slice(0, 30)) });
        }
        // 全视频我的所有回复（含一级）
        for (const t of tops) {
          if (t.isMine) myTextsAll.push(t.text);
          try {
            const r3 = await fetch('/aweme/v1/web/comment/list/reply/?item_id=' + A + '&comment_id=' + t.cid + '&cursor=0&count=100', { credentials: 'include' });
            const j3 = await r3.json();
            for (const c of (j3.comments || [])) {
              if (String((c.user && c.user.uid) || '') === ME) myTextsAll.push(String(c.text || ''));
            }
          } catch (e) {}
        }
        // 选一个"我还没回过"的候选，优先作者匹配
        const pick = detailed.find(d => d.alreadyReplied === 0) || detailed[0];
        return {
          ok: true,
          candidates: detailed,
          pick,
          myHistoryCount: myTextsAll.length,
          myHistory: myTextsAll.map(s => s.slice(0, 40)).slice(0, 60)
        };
      })();
    })()`);

    out.check = { pick: info.pick, candidates: info.candidates, myHistoryCount: info.myHistoryCount };
    if (!info.ok) { out.error = info.why; if (info.tried) out.tried = info.tried; console.log(JSON.stringify(out)); return; }

    // 1) 该父评论下已经回过 → 跳过
    if (info.pick.alreadyReplied > 0 && !allowRepeatParent) {
      out.ok = true; out.skipped = true;
      out.reason = '这条父评论下我已经回过了（' + info.pick.alreadyReplied + ' 条），跳过';
      console.log(JSON.stringify(out)); return;
    }
    // 1b) ★2026-11-08：同一条父评论**二次回复**实测会「窜位」（回复挂到别的评论下，且删不掉）。
    //     父评论太短（<10 字）时最容易中招（沙发/前排/第一/在吗 全翻过）。
    //     这里直接拒绝，让调用方换一条「没被我回过」的评论当锚点，别制造窜位。
    if (info.pick.alreadyReplied > 0 && allowRepeatParent) {
      const parentTxt = String(info.pick.text || '').replace(/\s+/g, '');
      if (parentTxt.length < 10) {
        out.ok = false; out.skipped = true;
        out.reason = '父评论太短（' + parentTxt.length + ' 字），二次回复会窜位，换一条没回过的评论当锚点';
        console.log(JSON.stringify(out)); return;
      }
    }

    // 2) 内容查重：与我在本视频的历史回复比对
    let worst = { score: 0, sample: '' };
    for (const h of (info.myHistory || [])) {
      const s = sim(text, h);
      if (s > worst.score) worst = { score: s, sample: h };
    }
    out.similarity = { score: Number(worst.score.toFixed(2)), closest: worst.sample, threshold: DUP_THRESHOLD };
    if (worst.score >= DUP_THRESHOLD) {
      out.ok = false; out.skipped = true;
      out.reason = '回复内容与已有回复太像（相似度 ' + worst.score.toFixed(2) + '），换一句再说';
      console.log(JSON.stringify(out)); return;
    }

    // 2b) 开场白查重：同一开场（归一化后前 N 字）全视频只用一次
    const myOpen = norm(text).slice(0, OPEN_CHARS);
    if (myOpen.length >= 2) {
      const clash = (info.myHistory || []).find(h => norm(h).slice(0, OPEN_CHARS) === myOpen);
      if (clash) {
        out.ok = false; out.skipped = true;
        out.opening = { mine: myOpen, clash: String(clash).slice(0, 30) };
        out.reason = '开场白「' + myOpen + '」之前用过了（' + String(clash).slice(0, 20) + '…），换个开场';
        console.log(JSON.stringify(out)); return;
      }
    }

    if (dry) { out.ok = true; out.dry = true; console.log(JSON.stringify(out)); return; }

    // 3) 真发：用 cid 精确定位（reply_comment.js 只支持文本，这里传原始父评论文本）
    // 注意：reply_comment.js 的 --comment 带 emoji 会让 node 子进程直接失败，
    // 所以先剥掉 emoji / [小表情] / 标点，只留汉字字母数字
    const { execFileSync } = require('child_process');
    // ★ 2026-10-26 修复：父评论文本在调用处被 slice(0,30) 截断，
    //   会留下未闭合的 '[玫瑰' 这种残片，导致清洗后变成「好可爱玫瑰」匹配不到。
    // ★ 2026-10-26 重修：只剥掉小表情【】和 emoji，
    //   中文标点（，。！？…）必须保留——reply_comment.js 是拿 DOM 原文做 includes 匹配的，
    //   删掉标点就匹配不到了（2026-10-26 「想明白就好，不用理沙子」就是这么失败的）。
    const cleanParent = String(info.pick.text || '')
      // ★ 2026-11-05 修：父评论里的 @某人 会让 includes 匹配彻底失败
      //   （DOM 里 @ 是独立节点，正文节点不含它 → reply_comment.js 找半天最后卡死）
      //   先把 @token 整段剥掉，再剥小表情/emoji。
      .replace(/@[^\s]*/g, ' ')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/\[[^\]]*$/g, '')
      .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')
      .replace(/[\uFE0F\u200D]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    // 纯表情/贴纸评论（剥完什么都不剩）→ reply_comment.js 无法定位，直接跳过，别硬试
    if (cleanParent.length < 2) {
      out.ok = false; out.skipped = true;
      out.reason = '纯表情/贴纸评论（没有可匹配的文字），无法回复，跳过';
      out.parentRaw = String(info.pick.text || '').slice(0, 20);
      console.log(JSON.stringify(out)); return;
    }
    const parentArg = cleanParent;
    out.parentArg = parentArg;
    const r = execFileSync('node', ['reply_comment.js',
      '--on-page',
      '--comment', parentArg,
      '--text', text], { windowsHide: true, encoding: 'utf8', timeout: 240000 });
    const line = String(r).split('\n').filter(l => l.includes('"ok"')).pop() || '';
    out.send = line.slice(0, 200);
    out.ok = /"ok":\s*true/.test(line);

    // 4) 发后校验：回复必须落在目标父评论下；若窜到别处 → 自动删除（防重复）
    //    reply_comment.js 按文本匹配，短文本/同名词会被认错人（2026-10-26 踩过）
    //    ★ 2026-10-26 修复：原来只等 3 秒，接口回写要 6s+，会误判"没查到回执"→ 诱导重试 → 重复。
    //      改成轮询：最多等 24 秒，查到就立刻返回。
    const verifyJs = `(async () => {
      const ME = ${JSON.stringify('YOUR_UID')};
      const A = ${JSON.stringify(AID)};
      const target = ${JSON.stringify(info.pick.cid)};
      const want = ${JSON.stringify(text)};
      const res = await fetch('/aweme/v1/web/comment/list/?aweme_id=' + A + '&cursor=0&count=100&item_type=0', { credentials: 'include' });
      const j = await res.json();
      const norm = s => String(s||'').replace(/\s+/g,'');
      let inTarget = false, stray = null;
      for (const t of (j.comments || [])) {
        let rs = [];
        try {
          const r2 = await fetch('/aweme/v1/web/comment/list/reply/?item_id=' + A + '&comment_id=' + t.cid + '&cursor=0&count=100', { credentials: 'include' });
          const j2 = await r2.json();
          rs = (j2.comments || []).filter(c => String((c.user && c.user.uid) || '') === ME);
        } catch (e) {}
        for (const c of rs) {
          if (norm(c.text) === norm(want)) {
            if (String(t.cid) === String(target)) inTarget = true;
            else stray = { cid: String(c.cid), parentCid: String(t.cid), parent: String(t.text || '').slice(0, 20) };
          }
        }
      }
      return { inTarget, stray };
    })()`;

    // ★ 2026-10-26：API 回写会滞后几十秒，只看 API 会把已经发出去的当成失败 → 重试 → 重复。
    //   所以 API 没查到时，再用 DOM 兜底确认一次。
    const domJs = `(() => {
      const norm = s => (s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
      const want = norm(${JSON.stringify(text)});
      const items = [...document.querySelectorAll('[data-e2e=\"comment-item\"]')];
      let hit = false;
      for (const el of items) { if (norm(el.innerText).includes(want)) { hit = true; break; } }
      return { domHas: hit };
    })()`;

    // 轮询等待回执，最多约 24 秒
    let verify = null;
    for (let i = 0; i < 8; i++) {
      await new Promise(res => setTimeout(res, 3000));
      try {
        verify = await L.evaluate(cdp, verifyJs);
      } catch (e) { verify = null; }
      if (verify && verify.inTarget) break;      // 已确认落在目标下，立刻结束
      if (verify && verify.stray) break;         // 已确认窜位，交给下面处理
      // API 说没有 → 看 DOM
      try {
        const dv = await L.evaluate(cdp, domJs);
        if (dv && dv.domHas) { verify = { inTarget: true, via: 'dom' }; break; }
      } catch (e) {}
    }

    out.verify = verify;
    if (verify && verify.stray && !verify.inTarget) {
      // 窜位了：删掉那条
      try {
        const d = execFileSync('node', ['del_comment.js',
          '--cid', verify.stray.cid,
          '--kind', 'reply',
          '--parent-cid', verify.stray.parentCid,
          '--aweme', AID,
          '--max', '1'], { windowsHide: true, encoding: 'utf8', timeout: 240000 });
        out.rollback = String(d).slice(0, 160);
        out.rolledBack = true;
        out.ok = false;
        out.reason = '回复窜到了「' + verify.stray.parent + '」下面，已自动删除；换个更长的父评论文本重试';
      } catch (e) {
        out.rollbackError = e.message.slice(0, 120);
        out.rolledBack = false;
        out.reason = '回复窜位且删除失败，需人工检查 cid=' + verify.stray.cid;
      }
    } else if (verify && !verify.inTarget && !verify.stray) {
      out.ok = false;
      out.reason = '发完没查到回执，可能被吞了；稍后复查';
    }
    console.log(JSON.stringify(out));
  } catch (e) {
    out.error = e.message;
    console.log(JSON.stringify(out));
  } finally {
    try { cdp.close(); } catch (e) {}
  }
})();
