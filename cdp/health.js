#!/usr/bin/env node
'use strict';
const L = require('./cdp_lib');
(async () => {
  let cdp;
  try {
    const o = await L.open(); cdp = o.cdp;
    const t = await L.evaluate(cdp, 'document.title');
    const u = await L.evaluate(cdp, 'location.href');
    const info = await L.evaluate(cdp, `(() => {
      const me = window.userInfoStore && window.userInfoStore.curLoginUserInfo;
      return {
        hasVideo: !!document.querySelector('video'),
        commentPanel: !!document.querySelector('[class*="comment"]'),
        uid: me ? String(me.uid) : null,
        nick: me ? me.nickname : null,
        fans: me ? me.followerCount : null,
      };
    })()`);
    console.log(JSON.stringify({ ok: true, title: t, url: u, ...info }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e.message }));
  } finally { if (cdp) cdp.close(); }
})();
