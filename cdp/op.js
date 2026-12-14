#!/usr/bin/env node
'use strict';
/**
 * op.js —— 客户端操作互斥锁包装器
 *
 * 客户端只有一份 UI 状态：回私信要进「消息」面板，回评论要进「作品→视频→评论」，
 * 两者同时操作会互相打断。所以所有会动客户端界面的脚本都必须经过这个包装器串行执行。
 *
 * 用法：
 *   node op.js <kind> -- <command...>
 *   kind: dm | comment | read | any   （只用于日志标记，锁是全局的）
 *
 * 例：
 *   node op.js dm -- node dm_send.js --nick "奶淋" --text "在呢喵"
 *   node op.js comment -- node reply_comment.js --aweme "限流" --comment "xx" --text "yy"
 *
 * 行为：
 *   - 抢锁（O_EXCL 创建 .oplock），拿到才执行子命令
 *   - 锁被占则轮询等待，最多等 WAIT_MS（默认 120s）
 *   - 锁超过 STALE_MS（默认 180s）视为僵死，自动清理
 *   - 子命令结束（无论成败）释放锁
 *   - 输出子命令的原始 stdout，末尾追加一行 {"opLock":...} 便于排查
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const LOCK = path.join(__dirname, '.oplock');
const WAIT_MS = parseInt(process.env.OP_LOCK_WAIT_MS || '120000', 10);
const STALE_MS = parseInt(process.env.OP_LOCK_STALE_MS || '180000', 10);

function nowIso() { return new Date().toISOString(); }

function tryAcquire(kind) {
  try {
    const fd = fs.openSync(LOCK, 'wx');
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, kind, at: nowIso() }));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return false;
  }
}

function lockInfo() {
  try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return null; }
}

function isStale(info) {
  if (!info || !info.at) return true;
  const age = Date.now() - new Date(info.at).getTime();
  if (age > STALE_MS) return true;
  // 进程已不存在也算僵死
  if (info.pid) {
    try { process.kill(info.pid, 0); } catch { return true; }
  }
  return false;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

(async () => {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf('--');
  const kind = sep > 0 ? argv[0] : 'any';
  const cmd = sep > 0 ? argv.slice(sep + 1) : argv;
  if (!cmd.length) {
    console.log(JSON.stringify({ ok: false, error: 'usage: node op.js <kind> -- <command...>' }));
    process.exit(2);
  }

  const started = Date.now();
  let waited = 0;
  while (!tryAcquire(kind)) {
    const info = lockInfo();
    if (isStale(info)) {
      console.error(`[op] stale lock from ${info && info.pid} (${info && info.kind}), removing`);
      try { fs.unlinkSync(LOCK); } catch {}
      continue;
    }
    if (Date.now() - started > WAIT_MS) {
      console.log(JSON.stringify({ ok: false, error: 'lock wait timeout', holder: info }));
      process.exit(3);
    }
    await sleep(400);
    waited += 400;
  }

  let code = 1;
  try {
    if (waited > 0) console.error(`[op] acquired after ${waited}ms (kind=${kind})`);
    const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit', cwd: process.cwd(), windowsHide: true });
    code = r.status === null ? 1 : r.status;
  } finally {
    try { fs.unlinkSync(LOCK); } catch {}
  }
  console.log(JSON.stringify({ opLock: { kind, waitedMs: waited, exit: code } }));
  process.exit(code);
})();
