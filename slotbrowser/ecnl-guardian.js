#!/usr/bin/env node
'use strict';
// ECNL GUARDIAN (Windows) - the safety net. One small hidden program that watches ALL registered accounts (state/ecnl-multi.json)
// and repairs them automatically, so the run keeps going without anybody looking.   Started by ecnl-local-multi.js; every supervisor
// also restarts it if it ever dies (and the guardian restarts any supervisor that dies), so they keep each other alive.
// What it fixes (it never types a password, never solves a check; accounts that need the owner are only reported):
//   1. supervisor process gone            -> start it again (through ecnl-local-multi.js start, which skips the healthy ones)
//   2. supervisor frozen (no heartbeat 4 min) -> kill it, start it again
//   3. no answer for 10 min (and the site is not simply blocking) -> 1st time: restart that account's browser,
//      then every further 10 min of silence: restart the whole account (supervisor + answerer + browser)
//   4. Windows memory nearly gone (free < 150 MB for 3 checks) -> restart the browser of the account that uses the most memory (max 1 per 10 min)
// Log: state/ecnl-guardian.log   Status: state/ecnl-guardian.json
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', 'state');
const MULTI = path.join(ROOT, 'ecnl-multi.json'), PIDF = path.join(ROOT, 'ecnl-guardian.pid'), LOG = path.join(ROOT, 'ecnl-guardian.log'), OUT = path.join(ROOT, 'ecnl-guardian.json');
const TICK = 30000, SILENT_MS = 10 * 60000, SUP_STALE_MS = 4 * 60000, LOW_MEM_MB = 150;
const d2 = n => String(n).padStart(2, '0');
const stamp = () => { const d = new Date(); return `${d.getFullYear()}-${d2(d.getMonth() + 1)}-${d2(d.getDate())} ${d2(d.getHours())}:${d2(d.getMinutes())}:${d2(d.getSeconds())}`; };
const log = l => { try { fs.appendFileSync(LOG, `${stamp()} | ${l}\n`); } catch (_) {} };
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

// one guardian only
try { const p = Number(fs.readFileSync(PIDF, 'utf8')); if (p && p !== process.pid && alive(p)) process.exit(0); } catch (_) {}
fs.writeFileSync(PIDF, String(process.pid));
const bye = () => { try { if (Number(fs.readFileSync(PIDF, 'utf8')) === process.pid) fs.unlinkSync(PIDF); } catch (_) {} process.exit(0); };
process.on('SIGINT', bye); process.on('SIGTERM', bye);
log('guardian started');

const kill = (pid, tree) => { try { execFileSync('taskkill', ['/PID', String(pid), ...(tree ? ['/T'] : []), '/F'], { stdio: 'ignore', windowsHide: true }); } catch (_) {} };
function braveProcs() {   // [{pid, ws(MB), cmd}]
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='brave.exe'\" | Select-Object ProcessId,WorkingSetSize,CommandLine | ConvertTo-Json -Compress"], { encoding: 'utf8', windowsHide: true, timeout: 40000 }).trim();
    if (!out) return []; const j = JSON.parse(out); return (Array.isArray(j) ? j : [j]).map(x => ({ pid: x.ProcessId, ws: (x.WorkingSetSize || 0) / 1048576, cmd: x.CommandLine || '' }));
  } catch (_) { return null; }
}
const ofAccount = (procs, r) => procs.filter(p => p.cmd.includes(path.join(r.dir, 'brave-profile')));
function recycleBrowser(name, r, why) {
  const procs = braveProcs(); if (!procs) return;
  const mine = ofAccount(procs, r), main = mine.find(p => p.cmd.includes(`remote-debugging-port=${r.port} `));
  log(`${name}: restarting BROWSER (${why})`);
  if (main) kill(main.pid, true); else mine.forEach(p => kill(p.pid, false));   // the account's supervisor starts a fresh one in ~10 s
}
function restartAccount(name, r, why) {
  log(`${name}: restarting WHOLE ACCOUNT (${why})`);
  if (r.pid && alive(r.pid)) kill(r.pid, true);   // supervisor + answerer
  recycleBrowser(name, r, why);
}
let launching = 0;
function relaunch(reg) {   // starts every registered account that is not running (the launcher skips healthy ones)
  if (Date.now() - launching < 60000) return; launching = Date.now();
  const n = Math.max(1, ...Object.keys(reg.accounts).map(k => Number(k.slice(1)) || 1));
  log(`relaunch via ecnl-local-multi.js start ${n}`);
  const out = fs.openSync(path.join(ROOT, 'ecnl-guardian.out.txt'), 'a');
  spawn(process.execPath, [path.join(__dirname, 'ecnl-local-multi.js'), 'start', String(n), '--grid', '4'], { detached: true, windowsHide: true, stdio: ['ignore', out, out], cwd: __dirname, env: Object.assign({}, process.env, { VT_FORCE: '1' }) }).unref();
}

const info = { startedAt: Date.now(), accounts: {}, fixes: 0, lowMemChecks: 0, lastMemRecycle: 0 };
const lastFix = {}, fixCount = {};
let memLow = 0, tick = 0;

function check() {
  tick++;
  const reg = readJson(MULTI); const now = Date.now();
  if (!reg || !reg.accounts || !Object.keys(reg.accounts).length) { info.note = 'no accounts registered'; save(); return; }
  info.note = '';
  let needRelaunch = false;
  for (const [name, r] of Object.entries(reg.accounts)) {
    const sup = readJson(path.join(r.dir, 'supervisor.json')) || {}, st = readJson(path.join(r.dir, 'ecnl_stats.json')) || {};
    const a = info.accounts[name] = info.accounts[name] || {};
    a.supervisor = alive(r.pid) ? 'up' : 'DOWN'; a.page = sup.state || '?'; a.progress = (st.progress || []).join('/') || '-';
    if (!alive(r.pid)) { needRelaunch = true; a.note = 'supervisor was down'; continue; }
    if (sup.updatedAt && now - sup.updatedAt > SUP_STALE_MS) { log(`${name}: supervisor frozen (no heartbeat ${Math.round((now - sup.updatedAt) / 1000)} s) -> killing it`); kill(r.pid, true); needRelaunch = true; info.fixes++; continue; }
    if (['login_required', 'needs_owner', 'human_check'].includes(sup.state) || ['login_required', 'needs_owner'].includes(st.status)) { a.note = 'needs the owner (sign-in / check) - not touched'; continue; }
    if (sup.state === 'blocked_by_site') { a.note = 'site is blocking - waiting'; continue; }
    const lastAns = Math.max(st.lastAnswerAt || 0, r.startedAt || 0, lastFix[name] || 0, info.startedAt - 0);
    const silent = now - lastAns;
    a.silentMin = Math.round(silent / 60000);
    if ((st.lastAnswerAt || 0) > (lastFix[name] || 0)) fixCount[name] = 0;   // it answered again after the last fix
    if (silent > SILENT_MS) {
      lastFix[name] = now; info.fixes++;
      if (!fixCount[name]) { fixCount[name] = 1; recycleBrowser(name, r, `no answer for ${Math.round(silent / 60000)} min`); }
      else { fixCount[name]++; restartAccount(name, r, `still no answer (${Math.round(silent / 60000)} min), fix #${fixCount[name]}`); needRelaunch = true; }
    }
  }
  if (needRelaunch) relaunch(reg);
  // memory guard (every 2nd tick = 60 s)
  if (tick % 2 === 0) {
    const freeMB = os.freemem() / 1048576; info.freeMB = Math.round(freeMB);
    memLow = freeMB < LOW_MEM_MB ? memLow + 1 : 0; info.lowMemChecks = memLow;
    if (memLow >= 3 && now - info.lastMemRecycle > 600000) {
      const procs = braveProcs();
      if (procs) {
        let worst = null, worstMB = 0;
        for (const [name, r] of Object.entries(reg.accounts)) { const mb = ofAccount(procs, r).reduce((s, p) => s + p.ws, 0); if (mb > worstMB) { worstMB = mb; worst = [name, r]; } }
        if (worst) { info.lastMemRecycle = now; info.fixes++; memLow = 0; recycleBrowser(worst[0], worst[1], `Windows memory nearly gone (${Math.round(freeMB)} MB free); this account's Brave used ${Math.round(worstMB)} MB`); }
      }
    }
  }
  save();
}
function save() { info.updatedAt = Date.now(); try { fs.writeFileSync(OUT + '.tmp', JSON.stringify(info, null, 1)); fs.renameSync(OUT + '.tmp', OUT); } catch (_) {} }
setInterval(() => { try { check(); } catch (e) { log('check error: ' + (e.message || e)); } }, TICK);
setTimeout(() => { try { check(); } catch (e) { log('check error: ' + (e.message || e)); } }, 15000);
process.on('uncaughtException', e => log('uncaught: ' + (e.message || e)));
