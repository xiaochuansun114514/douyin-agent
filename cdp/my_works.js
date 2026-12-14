#!/usr/bin/env node
'use strict';
/**
 * my_works.js —— 零交互拉自己的作品列表（含 aweme_id / 播放量 / 标题）
 * 再顺手验证评论接口能不能按 aweme_id 拉到评论
 */
const L = require('./cdp_lib');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 2026-10-28 修：如果页面停在视频页（比如刚 open_video_comments 回来），
// window.userInfoStore 不存在 → 返回 {"error":"no userInfoStore"} →
// comment_check.ps1 解析不到最新作品 id，会退回到上一支老视频（静默查错）。
// 现在：探不到就自己回个人主页重试一次，别让上层拿到坏数据。
async function ensureProfile(cdp) {
  const ok = await L.evaluate(cdp, `!!(window.userInfoStore && window.userInfoStore.curLoginUserInfo)`);
  if (ok) return 'already-profile';
  await L.evaluate(cdp, `(() => { window.onbeforeunload = null; location.href='https://www.douyin.com/user/self'; return 1; })()`);
  for (let i = 0; i < 16; i++) {
    await sleep(1500);
    const hit = await L.evaluate(cdp, `!!(window.userInfoStore && window.userInfoStore.curLoginUserInfo)`).catch(() => false);
    if (hit) return 'navigated-' + ((i + 1) * 1.5) + 's';
  }
  return 'still-missing';
}

(async () => {
  let cdp;
  try {
    const o = await L.open(); cdp = o.cdp;
    const profile = await ensureProfile(cdp);
    if (profile === 'still-missing') {
      console.log(JSON.stringify({ error: 'no userInfoStore（已尝试回主页仍失败）', profile }));
      return;
    }
    const data = await L.evaluate(cdp, `(async () => {
      const me = window.userInfoStore && window.userInfoStore.curLoginUserInfo;
      if (!me) return { error: 'no userInfoStore' };
      const secUid = me.secUid || me.sec_uid || '';
      const uid = String(me.uid || '');
      const out = { uid, secUid, nick: me.nickname, works: [], apiTry: null };
      const urls = [
        '/aweme/v1/web/aweme/post/?sec_user_id=' + encodeURIComponent(secUid) + '&count=20&max_cursor=0&device_platform=webapp&aid=6383',
        '/aweme/v1/web/aweme/post/?sec_user_id=' + encodeURIComponent(secUid) + '&count=20&max_cursor=0&aid=1128&cookie_enabled=true',
      ];
      for (const u of urls) {
        try {
          const res = await fetch(u, { credentials: 'include' });
          const txt = await res.text();
          let j = null; try { j = JSON.parse(txt); } catch (e) {}
          if (!j) { out.apiTry = { url: u.slice(0,60), status: res.status, notJson: true }; continue; }
          const list = j.aweme_list || [];
          out.apiTry = { url: u.slice(0,60), status: res.status, status_code: j.status_code, n: list.length };
          if (list.length) {
            out.works = list.map(a => ({
              id: String(a.aweme_id),
              desc: String(a.desc || '').slice(0, 40),
              play: a.statistics ? a.statistics.play_count : null,
              digg: a.statistics ? a.statistics.digg_count : null,
              comment: a.statistics ? a.statistics.comment_count : null,
              create: a.create_time,
            }));
            // 顺手测第一条的评论接口
            const aid = out.works[0].id;
            const cu = '/web/api/third_party/aweme/api/comment/read/aweme/v1/web/comment/list/select/?aweme_id=' + aid + '&cursor=0&count=10';
            try {
              const cr = await fetch(cu, { credentials: 'include' });
              const ctxt = await cr.text();
              let cj = null; try { cj = JSON.parse(ctxt); } catch (e) {}
              const cl = cj && (cj.comments || (cj.data && cj.data.comments) || []);
              out.apiTry.commentCheck = { status: cr.status, isJson: !!cj, status_code: cj && cj.status_code, n: Array.isArray(cl) ? cl.length : null,
                sample: Array.isArray(cl) && cl[0] ? { text: String(cl[0].text||'').slice(0,30), digg: cl[0].digg_count, cid: String(cl[0].cid), replyTotal: cl[0].reply_comment_total } : null };
            } catch (e) { out.apiTry.commentCheck = { error: String(e && e.message || e) }; }
            break;
          }
        } catch (e) { out.apiTry = { url: u.slice(0,60), error: String(e && e.message || e) }; }
      }
      return out;
    })()`);
    if (data && data.error === 'no userInfoStore') {
      // 极小概率：navigate 后 SPA 还没把 store 挂上，再等一轮
      await sleep(4000);
      const retry = await L.evaluate(cdp, `(async () => {
        const me = window.userInfoStore && window.userInfoStore.curLoginUserInfo;
        if (!me) return { error: 'no userInfoStore' };
        return { retried: true, uid: String(me.uid || '') };
      })()`);
      if (retry && retry.error) {
        console.log(JSON.stringify({ error: 'no userInfoStore', profile, retry }));
        return;
      }
    }
    data.profile = profile;
    console.log(JSON.stringify(data, null, 1));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e.message }));
  } finally { if (cdp) cdp.close(); }
})();
