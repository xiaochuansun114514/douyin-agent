/**
 * 刷视频 + 收情报（2026-11-08 老大要求：不能只刷，要总结、要看热点）
 *
 * 1) 打开抖音热榜 www.douyin.com/hot，抓标题 + 热度
 * 2) 回到精选/推荐流，滚动 N 屏，抓卡片文本（作者·时间 / 文案#话题 / 时长 / 点赞）
 * 3) 落盘：E:\douyin\_agent\intel\hot-<date>.txt  / feed-<date>.txt
 *
 * 只读页面、只滚动，不点赞不评论不关注；遇滑块/验证码立刻退出（exit 3）。
 *
 * ★ 2026-11-22 修静默失败（今晚拿「被风控弹回视频页」当成功：ok:true 但 feedCount:0）：
 *   a) 导航后断言 href 含 jingxuan；被弹回 /video/、/hot 或首页 → ok:false reason=bounced-to-<实际url>
 *   b) 验证码三路检测（正文关键字 / rmc.bytedance iframe / 验证码中间页 URL）→ ok:false reason=captcha
 *   c) cards=0 → ok:false reason=no-cards（不允许静默成功）
 *   失败一律不写 intel 文件，避免把空结果盖到当天的 feed-<date>.txt 上。
 *   退出码：0 成功 / 1 超时·异常 / 2 被弹回 / 3 验证码 / 4 无卡片
 *
 * 用法：node op.js read -- node feed_intel.js [--scroll 8]
 */
const L = require('./cdp_lib');
const fs = require('fs');
const path = require('path');

const AGENT = 'data';
const OUT = path.join(AGENT, 'intel');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d; }
const SCROLLS = parseInt(arg('scroll', '8'), 10);

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const o = await L.open();
  const cdp = o.cdp;
  const ev = async (e) => {
    const r = await cdp.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result && r.result.value;
  };
  const goto = async (url) => {
    await ev('(() => { window.onbeforeunload = null; location.href = ' + JSON.stringify(url) + '; return 1; })()');
    for (let i = 0; i < 12; i++) {
      await sleep(1800);
      try {
        const st = await ev('(() => ({ u: location.href, ok: !!document.body, n: document.body ? document.body.innerText.length : 0 }))()');
        if (st && st.ok && st.n > 300) return st;
      } catch (e) {}
    }
    return null;
  };
  const bodyText = () => ev('(() => document.body ? document.body.innerText : "")()');
  // ★ 2026-11-22 硬检测 b：验证码三路判定（正文关键字 / rmc.bytedance 的 iframe / URL）
  //   返回 null = 没命中；返回字符串 = 命中证据（写进 JSON 方便定位是哪一路触发的）
  const captcha = async (t) => {
    const txt = String(t || '');
    const m = txt.match(/请完成下列验证|验证码中间页|滑块|验证码|安全验证|拖动.*拼图/);
    if (m) return 'text:' + m[0];
    // ★ 2026-11-24 修假阳性：rc-verifycenter/rmc-nocaptcha 是每个抖音页面常驻的「预加载壳」
    //   （display:none、0×0，永远不会弹），旧判据 u.indexOf('captcha') 会命中 "no-captcha"，
    //   22:40 那轮就是这样在热榜阶段被误判成 captcha 退出（exit 3），页面其实是正常热榜。
    //   现在只认「可见的」验证 iframe + URL 上真的验证码中间页，壳一律跳过。
    const env = await ev(`(() => {
      const hit = [];
      const here = String(location.href || '');
      if (/验证码中间页|verifycenter/.test(here) && !/nocaptcha/i.test(here)) hit.push(here);
      for (const f of document.querySelectorAll('iframe')) {
        const s = f.src || f.getAttribute('src') || '';
        if (!s || /nocaptcha/i.test(s)) continue;      // 预加载壳，不是验证
        const cs = getComputedStyle(f);
        const shown = f.offsetWidth > 1 && f.offsetHeight > 1 && cs.display !== 'none' && cs.visibility !== 'hidden';
        if (!shown) continue;                          // 不可见的不算
        if (/rmc\\.bytedance|verifycenter|captcha/i.test(s)) hit.push(s);
      }
      return { hit: hit.slice(0, 3) };
    })()`).catch(() => null);
    if (env && env.hit && env.hit.length) return 'url:' + String(env.hit[0]).slice(0, 160);
    return null;
  };

  const stamp = new Date();
  const dateStr = stamp.getFullYear() + '-' + String(stamp.getMonth() + 1).padStart(2, '0') + '-' + String(stamp.getDate()).padStart(2, '0');
  const out = { at: stamp.toISOString(), hot: '', feed: '', hotCount: 0, feedCount: 0 };

  // ---------- 1) 热榜 ----------
  let st = await goto('https://www.douyin.com/hot');
  if (!st) { console.log(JSON.stringify({ ok: false, reason: 'hot-timeout', why: 'hot-timeout' })); process.exit(1); }
  let hotTxt = await bodyText();
  const hotCap = await captcha(hotTxt);
  if (hotCap) { console.log(JSON.stringify({ ok: false, reason: 'captcha', why: 'captcha', stage: 'hot', detail: hotCap })); process.exit(3); }
  // 热榜文本形如 "1 标题 1234.5万热度"；截掉导航区
  // 2026-11-22 修：阈值 >6 → >3（今晚 4 条 4~6 字的标题被这条吞了）；
  //   空行不再被 filter(Boolean) 静默删掉 —— 保留一条占位（连续空行压成一条），名次与标题不会错位
  const hotKeep = [];
  for (const raw of hotTxt.split('\n')) {
    const l = raw.trim();
    if (!l) {
      if (hotKeep.length && hotKeep[hotKeep.length - 1] !== '') hotKeep.push('');
      continue;
    }
    if (/热度|热榜|上升|新|爆/.test(l) || /^\d{1,2}$/.test(l) || l.length > 3) hotKeep.push(l);
  }
  out.hot = hotKeep.slice(0, 400).join('\n');
  out.hotCount = hotKeep.filter(Boolean).length;
  out.hotBlank = hotKeep.length - out.hotCount;

  // ---------- 2) 信息流 ----------
  st = await goto('https://www.douyin.com/jingxuan');
  if (!st) { console.log(JSON.stringify({ ok: false, reason: 'feed-nav-timeout', why: 'feed-nav-timeout', stage: 'feed' })); process.exit(1); }
  await sleep(4000);
  // ★ 2026-11-22 硬检测 a：导航后断言 href 含 jingxuan。
  //   今晚就是这里失守：风控把页面弹回 /video/（或 /hot、首页），后面照常滚、照常写文件、照常 ok:true。
  let navUrl = '';
  try { navUrl = String((await ev('location.href')) || ''); } catch (e) {}
  if (navUrl.indexOf('jingxuan') < 0) {
    console.log(JSON.stringify({ ok: false, reason: 'bounced-to-' + navUrl, why: 'bounced-to-' + navUrl, stage: 'feed', expect: 'jingxuan' }));
    process.exit(2);
  }
  // 精选流是一整页可滚动的内联文本：每次滚动后抓全文，最后按 '@' 切卡片
  let buf = '';
  for (let i = 0; i < SCROLLS; i++) {
    const t = await bodyText();
    const feedCap = await captcha(t);
    if (feedCap) {
      // ★ 2026-11-22 硬检测 b：抓流途中命中验证码 → 立刻 ok:false + exit 3，不再「append 一句就当抓完了」
      console.log(JSON.stringify({ ok: false, reason: 'captcha', why: 'captcha', stage: 'feed', detail: feedCap, scrollAt: i, url: navUrl }));
      process.exit(3);
    }
    if (t && t.length > buf.length) buf = t;
    // ★ 2026-11-28 修：/jingxuan 改成内层容器滚动（div._bpJj4nI），window.scrollBy 完全空转。
    //   改为「先找最深的可滚动容器滚它，找不到再退 window」
    await ev(`(() => {
      const pick = () => {
        let best = null, bestScore = 0;
        const all = document.querySelectorAll('div,section,main');
        for (const el of all) {
          const st = getComputedStyle(el);
          if (!/(auto|scroll|overlay)/.test(st.overflowY)) continue;
          const can = el.scrollHeight - el.clientHeight;
          if (can < 200) continue;
          const score = can * Math.min(el.clientWidth, 900);
          if (score > bestScore) { bestScore = score; best = el; }
        }
        return best;
      };
      const box = pick();
      if (box) { box.scrollTop = box.scrollTop + 1600; return 'container:' + box.scrollTop; }
      window.scrollBy(0, 1600); return 'window:' + window.scrollY;
    })()`);
    await sleep(2800);
  }
  const cards = [];
  {
    // ★ 2026-11-28 修「作者/赞数错位一格」：
    //   页面卡片在文本流里的真实顺序是  时长 / 赞数 / 标题 / @作者 / ·时间
    //   所以「@作者」之前那一段（sec_k）才是这位作者自己的数据，原代码却把它算到了下一位作者头上。
    //   做法：按 '@' 切段 → sec[0] 是第 1 张卡的元数据，sec[k] 的第 1 行是第 k 位作者、其后才是第 k+1 张卡的元数据。
    const segs = ('\n' + buf).split(/(?=@[^\n@]{1,40}\n)/);
    const chunks = [];   // 每张卡的「时长/赞数/标题」原始文本
    const authors = [];  // 每位作者 {author, timeLine}
    for (const seg of segs) {
      const lines = seg.split('\n').map(s => s.trim()).filter(Boolean);
      if (!lines.length) continue;
      if (lines[0].startsWith('@')) {
        const author = lines[0].replace(/^@/, '').slice(0, 30);
        const timeLine = (lines.find(x => /·|小时前|分钟前|天前|昨天|月.*日/.test(x)) || '').slice(0, 20);
        authors.push({ author, timeLine });
        const rest = lines.slice(1).filter(x => x !== timeLine);
        chunks.push(rest.join('\n'));
      } else {
        chunks.push(lines.join('\n'));
      }
    }
    // chunks[0] 是第 1 张卡的元数据；作者 k 对应 chunks[k]
    for (let i = 0; i < authors.length; i++) {
      const { author, timeLine } = authors[i];
      const meta = chunks[i] || chunks[i + 1] || '';
      const card = '@' + author + '\n' + meta;
      const lines = card.split('\n').map(s => s.trim()).filter(Boolean);
      if (!lines.length) continue;
      const rest = lines.slice(1);
      const desc = (rest.find(x => x.indexOf('#') >= 0) || rest.find(x => x.length > 8) || '').slice(0, 160);
      const tags = (card.match(/#[^\s#]+/g) || []).slice(0, 6);
      // 赞数解析（2026-11-21 修）：必须带单位；排除「第4集」「-37」这类标题数字
      const withUnit = [];
      const reNum = /(\d+(?:\.\d+)?)\s*([万亿wW])?/g;
      let m;
      while ((m = reNum.exec(card)) !== null) {
        const start = m.index;
        const before = card.slice(Math.max(0, start - 3), start);
        const after = card.slice(start + m[0].length, start + m[0].length + 2);
        // 排除：第N集/N集/N天/-N/+N/·N 等
        if (/第\s*$/.test(before)) continue;
        if (/[-+·]\s*$/.test(before)) continue;
        if (/^\s*(集|天|季|话|期|章|年|月|日)/.test(after)) continue;
        // 紧贴汉字结尾的裸数字（如「甄嬛传25」）不是赞数；独立成行/带「赞」前缀的不受影响
        if (/[\u4e00-\u9fa5]$/.test(before) && !/赞/.test(before) && !m[2] && card.slice(start + m[0].length).trim() === '') continue;
        withUnit.push({ v: m[1], u: (m[2] || '').replace(/[wW]/, '万') });
      }
      const last = withUnit.length ? withUnit[withUnit.length - 1] : null;
      // 只有带单位（万/亿）或数值 >= 10 才当成赞数，个位数多半是标题里的杂数字
      let like = '';
      if (last) {
        const n = parseFloat(last.v);
        if (last.u || n >= 10) like = last.v + last.u;
      }
      if (!desc) continue;
      cards.push({ author, timeLine, desc, tags, like });
    }
  }
  // ★ 2026-11-22 硬检测 a 的收尾版：落盘前再核一次 URL。
  //   一是「滚到一半被弹走」，二是防止视频页/热榜的卡片混进来还被当精选成功。
  let endUrl = navUrl;
  try { endUrl = String((await ev('location.href')) || navUrl); } catch (e) {}
  if (endUrl.indexOf('jingxuan') < 0) {
    console.log(JSON.stringify({ ok: false, reason: 'bounced-to-' + endUrl, why: 'bounced-to-' + endUrl, stage: 'feed-end', cards: cards.length }));
    process.exit(2);
  }
  // ★ 2026-11-22 硬检测 c：cards=0 绝不允许静默成功（今晚的 ok:true + feedCount:0 就是这里漏的）
  if (!cards.length) {
    console.log(JSON.stringify({
      ok: false, reason: 'no-cards', why: 'no-cards', stage: 'feed',
      url: endUrl, scrolls: SCROLLS, bufLen: buf.length,
      atSigns: (buf.match(/\n@/g) || []).length,
      hotCount: out.hotCount, sample: buf.slice(0, 300),
    }));
    process.exit(4);
  }
  out.feedCount = cards.length;
  out.cards = cards;
  out.feed = cards.map(c => [c.author, c.timeLine, c.desc, (c.tags || []).join(' '), '赞' + c.like].filter(Boolean).join(' | ')).join('\n');

  fs.writeFileSync(path.join(OUT, 'hot-' + dateStr + '.txt'), out.hot, 'utf8');
  fs.writeFileSync(path.join(OUT, 'feed-' + dateStr + '.txt'), out.feed, 'utf8');
  console.log(JSON.stringify({ ok: true, hotCount: out.hotCount, feedCount: out.feedCount, date: dateStr, files: [path.join(OUT, 'hot-' + dateStr + '.txt'), path.join(OUT, 'feed-' + dateStr + '.txt')] }));
  cdp.close();
  process.exit(0);
})().catch(e => { console.log(JSON.stringify({ ok: false, reason: 'exception', why: 'exception', error: String(e && e.message || e) })); process.exit(1); });
