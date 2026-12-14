#!/usr/bin/env node
'use strict';
/** goto_video.js —— 只导航到指定视频详情页（优先 SPA 路由，兜底 Page.navigate），带验证码护栏 */
const L = require('./cdp_lib');
const C = require('./dy_comments');
const aid = process.argv[process.argv.indexOf('--aweme') + 1];
(async () => {
  let cdp;
  const out = { ok: false, tool: 'goto_video', aweme: aid };
  try {
    if (!/^\d{6,}$/.test(String(aid))) throw new Error('need --aweme <id>');
    const o = await L.open(); cdp = o.cdp;
    let st = await C.pageState(cdp);
    if (st.captcha) { out.captcha = true; throw new Error('已在验证码页'); }
    out.from = { url: st.url, videoId: st.videoId };
    if (st.videoId === aid) { out.ok = true; out.method = 'already'; out.page = st; }
    else {
      await L.evaluate(cdp, `(() => { history.pushState(null, '', '/video/${aid}'); window.dispatchEvent(new PopStateEvent('popstate')); return true; })()`);
      let done = false;
      for (let i = 0; i < 20; i++) {
        await L.sleep(700);
        st = await C.pageState(cdp);
        if (st.captcha) { out.captcha = true; throw new Error('SPA 切页后验证码'); }
        if (st.videoId === aid && st.items > 0) { out.ok = true; out.method = 'spa-pushstate'; done = true; break; }
      }
      if (!done) {
        await cdp.send('Page.navigate', { url: 'https://www.douyin.com/video/' + aid });
        for (let i = 0; i < 30; i++) {
          await L.sleep(800);
          try {
            st = await C.pageState(cdp);
            if (st.captcha) { out.captcha = true; throw new Error('navigate 后验证码'); }
            if (st.videoId === aid && st.items > 0) { out.ok = true; out.method = 'navigate'; done = true; break; }
          } catch (e) { /* navigating */ }
        }
      }
      if (!done) throw new Error('导航失败');
      await L.sleep(1200);
      out.page = await C.pageState(cdp);
      out.load = await C.loadAllComments(cdp, { maxRounds: 8, waitMs: 1000 });
    }
    console.log(JSON.stringify(out));
  } catch (e) {
    out.error = e.message;
    if (cdp) { try { out.page = await C.pageState(cdp); } catch { } }
    console.log(JSON.stringify(out));
    process.exitCode = e && out.captcha ? 4 : 1;
  } finally { if (cdp) cdp.close(); }
})();
