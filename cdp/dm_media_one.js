#!/usr/bin/env node
'use strict';
/**
 * dm_media_one.js —— 只取「当前打开会话」里最后一条**对方发的**图片/表情，下载并打印元数据
 *
 * 为什么要有它（2026-11-15）：dm_media3 是按会话取最后 N 条里的所有图，
 * 跨会话 + 跨多条消息混在一起，结果我读到的图根本不是对方刚发的那张（把「小猫说没关系」认成了别的）。
 *
 * 用法：
 *   node op.js dm -- node dm_media_one.js              # 当前会话最后一条对方图片
 *   node op.js dm -- node dm_media_one.js --all        # 最多 3 条对方图片（从新到旧）
 *
 * 输出：JSON {cid, items:[{file, ts, text, senderMine}]}，file 可直接 read_image
 */
const fs = require('fs');
const { execFileSync } = require('child_process');
const L = require('./cdp_lib');

const ALL = process.argv.includes('--all');
const ME = 'YOUR_UID';
const OUTDIR = 'data/dm_media';

// ★ 2026-11-29 修：以前必须先手动 dm_open_row 才有图，否则报 no-conversation。
//   根因两个：(1) 没绑到 chat 弹窗页时 conversationStore 根本不存在；(2) curConversationId 为空。
//   现在自己兜底：先切到 chat 页；cur 为空就用 --cid 调 store 的 setCurConversation。
const ARG_CID = (() => {
  const i = process.argv.indexOf('--cid');
  return i > 0 ? String(process.argv[i + 1] || '') : '';
})();

const PULL = `(function () {
  var st = window.conversationStore || {};
  if (!st || !st.conversationMap) return { err: 'no-store', cid: '' };
  var want = ${JSON.stringify(ARG_CID)};
  var cid = st.curConversationId || '';
  if (!cid && want && typeof st.setCurConversation === 'function') {
    try { st.setCurConversation(want); cid = st.curConversationId || want; } catch (e) { cid = want; }
  }
  if (!cid && want) cid = want;
  var c = st.conversationMap && st.conversationMap.get(cid);
  if (!c) return { err: 'no-conversation', cid: cid };
  var list = [];
  try { list = c.getMessageList() || []; } catch (e) { return { err: 'no-list', cid: cid }; }
  var items = [];
  for (var i = list.length - 1; i >= 0 && items.length < 10; i--) {
    var m = list[i];
    var mine = String(m.sender) === '${ME}';
    var urls = [];
    var walk = function (o) {
      if (!o) return;
      if (typeof o === 'string') { if (o.indexOf('http') === 0) urls.push(o); return; }
      if (typeof o !== 'object') return;
      for (var k in o) { try { walk(o[k]); } catch (e) {} }
    };
    var j = {};
    try { j = JSON.parse(m.content || '{}'); } catch (e) {}
    walk(j);
    // ★ 2026-11-29 修：抖音现在把图/表情塞在 content.inline_pic（base64 的 WEBP/GIF），
    //   content 里那条 im-resource 链接下回来是密文（文件头随机）。优先用 inline_pic。
    var b64 = '';
    if (j && typeof j.inline_pic === 'string' && j.inline_pic.length > 200) {
      b64 = j.inline_pic.replace(/\\s+/g, '');
    }
    var img = urls.filter(function (u) { return /douyinpic|byteimg|aweme_im|im-resource|emoticon/.test(u); });
    if (!img.length && !b64) continue;
    items.push({
      mine: mine,
      type: Number(m.type),
      ts: Number(m.createdAt || 0),
      text: String(j.text || j.display_name || j.content_title || '').slice(0, 40),
      url: img.length ? img[0] : '',
      b64: b64
    });
  }
  return { cid: cid, total: list.length, items: items };
})()`;

function dl(url, out) {
  execFileSync('curl', ['-s', '-L', '--max-time', '30', '-A', 'Mozilla/5.0', '-o', out, url], { windowsHide: true });
  return fs.existsSync(out) && fs.statSync(out).size > 500;
}
function sniff(file) {
  const b = fs.readFileSync(file);
  if (b.slice(8, 12).toString() === 'WEBP') return '.webp';
  if (b.slice(0, 4).toString() === 'RIFF') return '.webp';
  if (b[0] === 0x89 && b[1] === 0x50) return '.png';
  if (b[0] === 0xff && b[1] === 0xd8) return '.jpg';
  if (b.slice(0, 3).toString() === 'GIF') return '.gif';
  return '.bin';
}

(async () => {
  const res = { ok: false };
  // ★ 自己找 chat 弹窗页；找不到才退回 L.open() 的默认页
  let o = null;
  try {
    const t = await L.mainTarget({ urlHas: 'chat?isPopup=1' });
    if (t) o = await L.open(t);
  } catch (e) {}
  if (!o) o = await L.open();
  const cdp = o.cdp;
  try {
    const data = await L.evaluate(cdp, PULL);
    res.cid = data.cid;
    res.total = data.total;
    res.foundAll = (data.items || []).length;
    res.foundIncoming = (data.items || []).filter(x => !x.mine).length;
    if (data.err) throw new Error(data.err);
    const items = data.items || [];
    // ★ 只取「对方发的」——之前取最后一条图（可能是自己发的大表情），才会认错图
    const incoming = items.filter(x => !x.mine);
    const picked = ALL ? incoming.slice(0, 3) : incoming.slice(0, 1);
    res.items = [];
    for (const it of picked) {
      const stamp = Date.now() + Math.floor(Math.random() * 1000);
      const base = OUTDIR + '/one_' + stamp;
      if (it.b64) {
        // inline_pic 直接落盘，不走网络
        try {
          const buf = Buffer.from(it.b64, 'base64');
          const tmp = base + '.tmp';
          fs.writeFileSync(tmp, buf);
          const ext = sniff(tmp);
          const file = base + ext;
          fs.renameSync(tmp, file);
          res.items.push({ file, mine: it.mine, type: it.type, ts: it.ts, text: it.text, via: 'inline_pic', bytes: buf.length });
          continue;
        } catch (e) {}
      }
      if (!it.url) { res.items.push({ err: 'no-url-no-b64', type: it.type }); continue; }
      if (!dl(it.url, base + '.tmp')) { res.items.push({ err: 'download-failed', url: it.url.slice(0, 60) }); continue; }
      const ext = sniff(base + '.tmp');
      const file = base + ext;
      fs.renameSync(base + '.tmp', file);
      const sz = fs.existsSync(file) ? fs.statSync(file).size : 0;
      res.items.push({ file, mine: it.mine, type: it.type, ts: it.ts, text: it.text, via: 'url', bytes: sz });
    }
    res.ok = res.items.some(x => x.file);
  } catch (e) { res.error = String(e && e.message || e).slice(0, 140); }
  finally { console.log(JSON.stringify(res).slice(0, 900)); cdp.close(); }
})();
