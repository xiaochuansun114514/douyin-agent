/**
 * post_comment.js —— 在自己（或任意）视频下发一条**顶级评论**（不是回复）
 * 2026-11-11 补：发布后要发「置顶评论」引导互动，之前没有这个工具，导致置顶评论一直没发成。
 *
 * 用法：
 *   node op.js comment -- node post_comment.js --aweme <id> --text "今天发晚了，你们周末都在干嘛"
 * 前置：页面可以是任意页（会自己 goto_video）
 * 校验：发完后页面上能看到这段文字才算成功。
 */
const L = require('./cdp_lib');
const { execFileSync } = require('child_process');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const AWEME = arg('aweme', '');
const TEXT = arg('text', '');

(async () => {
  const out = { ok: false, aweme: AWEME };
  try {
    if (!AWEME || !TEXT) throw new Error('need --aweme and --text');
    // 用现成的站内打开（直接 location.href 会白屏）
    execFileSync('node', ['goto_video.js', '--aweme', AWEME], { cwd: __dirname, encoding: 'utf8', timeout: 200000, windowsHide: true });
  } catch (e) { /* 打不开就算了，下面还会再判断 */ }

  const o = await L.open(); const cdp = o.cdp; const ev = (e) => L.evaluate(cdp, e);
  try {
    // ★ 2026-11-11 实测：评论区那个框不是原生 contenteditable，
    //   必须先点 #comment-input-container，Draft.js 编辑器(.public-DraftEditor-content)才会出现并聚焦。
    let box = null;
    for (let i = 0; i < 12; i++) {
      await L.settle(1200);
      box = await ev(`(() => {
        const c = document.querySelector('#comment-input-container');
        if (!c) return null;
        const inner = c.querySelector('[class*="comment-input-inner"]') || c;
        inner.scrollIntoView({ block: 'center' });
        const r = inner.getBoundingClientRect();
        if (r.width < 80) return null;
        return { x: Math.round(r.x + 60), y: Math.round(r.y + r.height / 2) };
      })()`);
      if (box) break;
    }
    out.box = box;
    if (!box) throw new Error('评论区输入区没出现');

    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await L.sleep(200);
    }
    await L.sleep(1600);
    const focused = await ev(`(() => { const a = document.activeElement; return !!(a && a.isContentEditable); })()`);
    out.focused = focused;

    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await L.sleep(500);
    await cdp.send('Input.insertText', { text: TEXT });
    await L.sleep(800);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await L.sleep(2600);

    out.landed = await ev(`(() => document.body.innerText.includes(${JSON.stringify(TEXT.slice(0, 10))}))()`);
    out.ok = !!out.landed;
    if (!out.ok) out.error = '提交后页面没看到这条评论';
  } catch (e) {
    out.error = String(e && e.message || e).slice(0, 160);
  } finally {
    console.log(JSON.stringify(out));
    cdp.close();
  }
})();
