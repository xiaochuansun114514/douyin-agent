// 一键发布：上传 → 填标题 → 填正文 → 等到指定时刻 → 发布 → 回主页
// 用法: node publish_now.js --file <mp4> --title-file <txt> --body-file <txt> [--at 20:00] [--dry]
const L = require('./cdp_lib');
const fs = require('fs');

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d; }
const has = (n) => process.argv.includes('--' + n);
const FILE = arg('file');
const TITLE = fs.readFileSync(arg('title-file'), 'utf8').replace(/\r\n/g, '\n').trim();
const BODY = fs.readFileSync(arg('body-file'), 'utf8').replace(/\r\n/g, '\n').trim();
const AT = arg('at', '');          // 例如 "20:00"（本地时间）
const DRY = has('dry');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function msUntil(hhmm) {
  if (!hhmm) return 0;
  const [h, m] = hhmm.split(':').map(Number);
  const now = new Date();
  const t = new Date(now);
  t.setHours(h, m, 0, 0);
  return Math.max(0, t.getTime() - now.getTime());
}

async function ev(cdp, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval');
  return r.result && r.result.value;
}

(async () => {
  const out = { ok: false, steps: [], at: AT, dry: DRY };
  const o = await L.open(); const cdp = o.cdp;
  try {
    // 1) 进投稿页
    await ev(cdp, `(() => { window.onbeforeunload = null; location.href='https://creator.douyin.com/creator-micro/content/upload'; return 1; })()`);
    out.steps.push('at-upload');
    // ★ 2026-10-26 修复：以前固定 sleep(8000)，热点/弱网下页面要 15s+ 才出 file input，导致发布失败。改成轮询等待。
    let ready = false;
    for (let i = 0; i < 40; i++) {
      await sleep(1200);
      try {
        const st = await ev(cdp, `(() => ({ n: document.querySelectorAll('input[type=file]').length, len: document.body ? document.body.innerText.length : 0 }))()`);
        if (st && st.n > 0 && st.len > 50) { ready = true; out.waitSec = Math.round((i + 1) * 1.2); break; }
      } catch (e) {}
    }
    if (!ready) out.steps.push('upload-input-timeout');
    // 关掉可能的弹窗
    await ev(cdp, `(() => { const b=[...document.querySelectorAll('button')].find(x=>(x.innerText||'').includes('我知道')); if(b) b.click(); return 1; })()`);

    // 2) 塞文件
    await cdp.send('DOM.enable');
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const q = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' });
    if (!q.nodeId) throw new Error('file input 未找到');
    await cdp.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [FILE] });
    out.steps.push('file-set');

    // 3) 等上传完成
    let done = false;
    for (let i = 0; i < 120; i++) {
      await sleep(3000);
      const st = await ev(cdp, `(() => {
        const t = document.body.innerText.replace(/\\s+/g,' ');
        return { p: location.pathname, hasDesc: t.includes('作品描述'), head: t.slice(0,80) };
      })()`);
      if (st.p.includes('/post/video') && st.hasDesc) { done = true; out.steps.push('uploaded-i' + i); break; }
    }
    if (!done) {
      // ★ 2026-11-18：19:55 定时那次上传 240s 没等到 hasDesc → 「上传超时」。
      // 先确认是不是其实发出去了（避免重试后重复），再重试一次。
      out.steps.push('upload-timeout-check');
      await ev(cdp, `(() => { location.href='https://creator.douyin.com/creator-micro/content/manage'; return 1; })()`);
      await sleep(6000);
      const dup = await ev(cdp, `(() => {
        const t = (document.body.innerText || '').replace(/\s+/g, ' ');
        return { has: t.indexOf(${JSON.stringify(TITLE.slice(0, 12))}) >= 0 };
      })()`);
      if (dup && dup.has) { out.steps.push('already-published'); out.ok = true; out.note = '上传被判超时，但其实已经发出去了'; console.log(JSON.stringify(out)); cdp.close(); return; }
      throw new Error('上传超时');
    }
    await sleep(3000);

    // 4) 填标题（第一个 input，通常限 30 字）
    const tf = await ev(cdp, `(() => {
      const T = ${JSON.stringify(TITLE)};
      const inp = [...document.querySelectorAll('input')].find(x => x.type === 'text' && x.offsetParent);
      if (!inp) return { ok:false };
      inp.focus();
      const set = Object.getOwnPropertyDescriptor(inp.__proto__, 'value').set;
      set.call(inp, T.slice(0, 30));
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok:true, v: inp.value.slice(0,30) };
    })()`);
    out.title = tf;
    out.steps.push('title:' + (tf && tf.ok ? 'ok' : 'fail'));

    // 5) 填正文
    // ★★ 2026-12-04 22:00 真因确认：Douyin 的简介是他们自家富文本编辑器，
    //    用 execCommand('insertText') 塞进去的字不进它的内部 state，
    //    发出去 desc 里只剩标题（EP13/14/15/16 四条全中）。
    //    唯一走通的路：点中编辑框 + CDP Input.insertText 真键盘输入。
    const focusBox = await ev(cdp, `(() => {
      const eds = [...document.querySelectorAll('[contenteditable=true]')].filter(e => e.offsetParent);
      if (!eds.length) return { ok:false };
      const el = eds[eds.length - 1];
      el.focus();
      const sel = window.getSelection(), rg = document.createRange();
      rg.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(rg);
      const r = el.getBoundingClientRect();
      return { ok:true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!focusBox || !focusBox.ok) {
      out.body = { ok:false, reason:'no-editor' };
      out.steps.push('body:no-editor');
    } else {
      await L.mouseClick(cdp, focusBox.x, focusBox.y);
      await sleep(400);
      await L.insertText(cdp, BODY);
      await sleep(800);
      const bf = await ev(cdp, `(() => {
        const eds = [...document.querySelectorAll('[contenteditable=true]')].filter(e => e.offsetParent);
        const el = eds[eds.length - 1];
        return { ok:true, len: (el.innerText||'').length, now:(el.innerText||'').slice(0,60) };
      })()`);
      out.body = bf;
      out.steps.push('body:' + (bf && bf.ok ? 'ok' : 'fail'));
      // 收掉话题联想下拉，否则会挡住「发布」按钮
      await L.key(cdp, 'keyDown', 'Escape', 'Escape', 27);
      await L.key(cdp, 'keyUp', 'Escape', 'Escape', 27);
      await sleep(300);
    }
    const bf = out.body || {};

    const bodyOk = !!(bf && bf.ok && bf.len > 10);
    out.bodyOk = bodyOk;

    if (DRY) { out.steps.push('dry-stop'); out.ok = true; console.log(JSON.stringify(out)); return; }

    if (!bodyOk) {
      // 正文没进去就别发——发出去就是一条没简介没标签的作品
      out.ok = false;
      out.reason = 'body-empty';
      out.steps.push('abort-body-empty');
      console.log(JSON.stringify(out));
      process.exit(4);
    }

    // 6) 等到指定时刻
    const wait = msUntil(AT);
    if (wait > 0) { out.waitMs = wait; out.steps.push('wait-' + Math.round(wait / 1000) + 's'); await sleep(wait); }

    // 7) 点发布（三级降级匹配，兼容文案变化）
    const pub = await ev(cdp, `(() => {
      const clean = (s) => (s || '').replace(/\\s+/g, '').trim();
      const bs = [...document.querySelectorAll('button')].filter(x => x.offsetParent);
      // 排除导航/标签页文案（点了不提交）
      const BAD = ['作品发布','发布视频','发布图文','发布全景视频','发布文章','发布合集','首页','内容管理'];
      const usable = bs.filter(x => !BAD.includes(clean(x.innerText)));

      // 一级：精确「发布」/「立即发布」
      let b = usable.find(x => { const t = clean(x.innerText); return t === '发布' || t === '立即发布'; });
      let how = 'exact';

      // 二级：主按钮样式（semi-button-primary）且文案含发布/提交
      if (!b) {
        b = usable.find(x => {
          const t = clean(x.innerText);
          const cls = String(x.className || '');
          return (t === '发布' || t.includes('发布') || t.includes('提交')) && /primary/i.test(cls);
        });
        how = 'primary';
      }
      // 三级：文案以发布结尾、≤4字、且不在页头区域
      if (!b) {
        b = usable.find(x => {
          const t = clean(x.innerText);
          if (!(t.endsWith('发布') && t.length <= 4)) return false;
          const r = x.getBoundingClientRect();
          return r.top > 200;  // 页头一般在顶部 200px 内
        });
        how = 'endswith-lower';
      }
      if (!b) return { ok:false, cands: bs.map(x=>clean(x.innerText)).filter(Boolean).slice(0,25) };
      b.click();
      return { ok:true, how, t: clean(b.innerText) };
    })()`);
    out.publish = pub;
    out.steps.push('publish:' + (pub && pub.ok ? 'clicked' : 'nobtn'));
    await sleep(8000);
    out.afterUrl = await ev(cdp, 'location.href');
    out.ok = !!(pub && pub.ok);

    // ★ 2026-10-26 新增：发布成功后自己回写 queue/_state.json。
    // 以前只有 run_daily.py 会写，手动直发就不记录 → 第二天可能重复发。
    if (out.ok) {
      try {
        const stPath = 'queue\\_state.json';
        const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
        const scriptId = (String(FILE).match(/(dy(?:[a-z]*_?)?\d+|dy_fish_day\d+)\.mp4$/i) || [])[1] || (String(FILE).match(/([^\\/]+)\.mp4$/i) || [])[1];
        const sid = scriptId ? scriptId + '.json' : null;
        if (sid) {
          st.used = Array.isArray(st.used) ? st.used : [];
          if (!st.used.includes(sid)) st.used.push(sid);
        }
        const d = new Date();
        const pad = n => String(n).padStart(2, '0');
        st.last = {
          id: scriptId || 'unknown',
          at: d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()),
          date: d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()),
          mp4: FILE,
          title: out.title && out.title.v ? out.title.v : '',
          note: 'publish_now 直接发布自动记录'
        };
        fs.writeFileSync(stPath, JSON.stringify(st, null, 1), 'utf8');
        out.stateWritten = true;
      } catch (e) {
        out.stateWritten = false;
        out.stateError = String(e.message).slice(0, 120);
      }
    }

    console.log(JSON.stringify(out));
  } catch (e) {
    out.error = e.message; console.log(JSON.stringify(out));
  } finally { cdp.close(); }
})();
