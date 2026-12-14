// 检查二级追问：只看"楼层最后一条是不是对方说的"（即对方在等我回）
const L = require('./cdp_lib');

(async () => {
  const o = await L.open(); const cdp = o.cdp;
  const aweme = process.argv[2] || '7700574277162028329';
  try {
    const r = await L.evaluate(cdp, `(async () => {
      const ME = 'YOUR_UID';
      const A = ${JSON.stringify(aweme)};
      const res = await fetch('/aweme/v1/web/comment/list/?aweme_id=' + A + '&cursor=0&count=50&item_type=0', { credentials:'include' });
      const j = await res.json();
      const tops = j.comments || [];
      const pending = [];
      for (const t of tops) {
        try {
          const r2 = await fetch('/aweme/v1/web/comment/list/reply/?aweme_id=' + A + '&comment_id=' + t.cid + '&cursor=0&count=50&item_type=0', { credentials:'include' });
          const j2 = await r2.json();
          const rs = j2.comments || [];
          if (!rs.length) continue;
          // ★回复列表不是按时间排序的，必须先按 create_time 排序
          const sorted = rs.slice().sort((a,b) => (a.create_time||0) - (b.create_time||0));
          const last = sorted[sorted.length - 1];
          const lastMine = String((last.user||{}).uid||'') === ME;
          const anyMine = sorted.some(c => String((c.user||{}).uid||'') === ME);
          if (!lastMine && anyMine) {
            pending.push({
              parent: (t.text||'').slice(0,18),
              parentCid: t.cid,
              nick: (last.user||{}).nickname,
              text: (last.text||'').slice(0,34),
              lastTime: last.create_time
            });
          }
        } catch(e) {}
      }
      return { tops: tops.length, pending };
    })()`);
    console.log(JSON.stringify(r, null, 1));
  } catch (e) {
    console.log(JSON.stringify({ error: e.message }));
  } finally { cdp.close(); }
})();
