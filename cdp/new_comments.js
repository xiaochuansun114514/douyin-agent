const L = require('./cdp_lib');
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const AID = arg('aweme', '');
(async () => {
  const o = await L.open();
  const cdp = o.cdp;
  try {
    const r = await L.evaluate(cdp, `(async () => {
      const norm = s => String(s || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
      const uis = window.userInfoStore;
      const me = String(uis.curLoginUserInfo.uid);
      try {
        const res = await fetch('/aweme/v1/web/comment/list/?aweme_id=${AID}&cursor=0&count=15&item_type=0', { credentials: 'include' });
        const j = await res.json();
        return (j.comments || []).slice(0, 10).map(c => ({
          nick: norm((c.user || {}).nickname || ''),
          text: norm(c.text || '').slice(0, 40),
          digg: c.digg_count,
          replies: c.reply_comment_total,
          isMine: String((c.user || {}).uid) === me,
          cid: String(c.cid),
        }));
      } catch (e) { return { error: String(e.message) }; }
    })()`);
    console.log(JSON.stringify(r, null, 1));
  } finally { cdp.close(); }
})();
