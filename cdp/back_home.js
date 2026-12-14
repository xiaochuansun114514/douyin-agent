const L = require('./cdp_lib');
(async () => {
  const o = await L.open(); const cdp = o.cdp;
  try {
    await L.evaluate(cdp, `(() => { window.onbeforeunload = null; location.replace('https://www.douyin.com/'); return 1; })()`);
    await new Promise(r => setTimeout(r, 9000));
    const r = await L.evaluate(cdp, `(() => ({ host: location.host, conv: !!window.conversationStore }))()`);
    console.log(JSON.stringify(r));
  } finally { cdp.close(); }
})();
