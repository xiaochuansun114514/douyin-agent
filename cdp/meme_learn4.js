#!/usr/bin/env node
'use strict';
/**
 * meme_learn4.js —— 学梗（博主路线 v4，2026-11-10）
 *
 * 走的链路（每步都实测过能走通）：
 *   1) 搜「账号名」→ 点账号卡片 → 进博主主页
 *   2) 主页视频卡片是 <a href="/video/<id>"> → 直接拿 id（不用点卡片，避免坐标漂移）
 *   3) 逐个 `goto_video --aweme <id>` 打开 → 读「文案 + 正文(含开头评论)」
 *
 * 用法：node op.js read -- node meme_learn4.js --accounts "梗百科,白泽梗百科,十万个梗百科" --n 3
 * 输出：E:\douyin\_agent\intel\meme-learn4-<date>.txt
 */
const L = require('./cdp_lib');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const OUT = 'data/intel';
const CDP = 'E:/claude/dy-agent/cdp';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };

const ACCOUNTS = String(arg('accounts', '梗百科')).split(',').map(s => s.trim()).filter(Boolean);
const N = Number(arg('n', '3'));

const OPEN_ACCOUNT = (name) => `(() => {
  const norm = s => String(s||'').replace(/\\s+/g,' ').trim();
  const want = ${JSON.stringify(name)};
  const links = [...document.querySelectorAll('a[href*="/user/"]')]
    .filter(a => norm(a.innerText).includes(want));
  if (!links.length) return null;
  const a = links[0];
  a.scrollIntoView({ block: 'center' });
  const r = a.getBoundingClientRect();
  return { href: a.href, x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) };
})()`;

const VIDS = `(() => {
  const norm = s => String(s||'').replace(/\\s+/g,' ').trim();
  const seen = new Set(); const out = [];
  for (const a of document.querySelectorAll('a[href*="/video/"]')) {
    const id = (a.href.match(/video\\/(\\d+)/) || [])[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, text: norm(a.innerText).slice(0, 80) });
  }
  return out.slice(0, 20);
})()`;

const READ = `(() => {
  const norm = s => String(s||'').replace(/\\s+/g,' ').trim();
  const desc = norm((document.querySelector('[data-e2e="video-desc"]') || document.querySelector('h1') || {}).innerText || '');
  const body = norm(document.body ? document.body.innerText : '');
  const i = body.indexOf('全部评论');
  return { url: location.href, desc: desc.slice(0, 260), after: i >= 0 ? body.slice(Math.max(0, i - 400), i + 700) : body.slice(0, 900) };
})()`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const o = await L.open(); const cdp = o.cdp;
  const ev = (e) => L.evaluate(cdp, e);
  const date = new Date().toISOString().slice(0, 10);
  const lines = ['# 学梗(博主 v4) ' + new Date().toISOString() + '  ' + ACCOUNTS.join(' / ')];
  let done = 0;
  try {
    for (const acc of ACCOUNTS) {
      const url = 'https://www.douyin.com/search/' + encodeURIComponent(acc) + '?type=user';
      await ev('(() => { window.onbeforeunload = null; location.href = ' + JSON.stringify(url) + '; return 1; })()');
      await sleep(6500);
      const card = await ev(OPEN_ACCOUNT(acc));
      if (!card) { lines.push('\n## ' + acc + '\n[没找到账号]'); continue; }
      await ev('(() => { location.href = ' + JSON.stringify(card.href) + '; return 1; })()');
      await sleep(7000);
      const vids = (await ev(VIDS)) || [];
      lines.push('\n## ' + acc + '（主页视频 ' + vids.length + '）');
      for (let i = 0; i < Math.min(N, vids.length); i++) {
        const v = vids[i];
        try {
          execFileSync('node', ['op.js', 'read', '--', 'node', 'goto_video.js', '--aweme', v.id], { cwd: CDP, encoding: 'utf8', timeout: 180000, windowsHide: true });
        } catch (e) {}
        await sleep(3000);
        let d = null;
        for (let w = 0; w < 8; w++) {
          d = await ev(READ);
          if (d && /全部评论|条评论/.test(String(d.after || ''))) break;
          await sleep(1200);
        }
        lines.push('');
        lines.push('### [' + v.id + '] ' + (v.text || '').slice(0, 70));
        if (d) {
          if (d.desc) lines.push('文案: ' + d.desc);
          lines.push('正文: ' + String(d.after || '').slice(0, 800));
        }
        done++;
      }
    }
    lines.push('\n## 完成 ' + done);
    const file = path.join(OUT, `meme-learn4-${date}.txt`);
    fs.appendFileSync(file, lines.join('\n') + '\n', 'utf8');
    console.log(JSON.stringify({ ok: true, file, done }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 160) }));
  } finally { cdp.close(); }
})();
