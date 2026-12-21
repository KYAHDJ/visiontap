#!/usr/bin/env node
'use strict';
// ECNL LOCAL MULTI-ACCOUNT LAUNCHER (Windows).  node ecnl-local-multi.js start [N] | status | stop [--browsers]
// One account = one Brave window (own profile + own debug port) + one answerer + one supervisor + one state folder.
//   A1 port 9333 state/ecnl (the account already used for the long test) | A2 9334 state/ecnl-a2 | A3 9335 state/ecnl-a3 | A4 9336 state/ecnl-a4
// Windows are tiled side by side as tall portrait strips (phone shape) on the main screen's work area so they never sit on top of each other.
// The owner signs in to each window himself (this program never types a password). Memory guard: needs ~1.2 GB free per NEW account
// (override with VT_FORCE=1 at your own risk). Never touches the owner's normal Brave.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', 'state');
const MAX = 4, BASE_PORT = 9333, PER_ACCOUNT_MB = 1200;
const acct = i => ({ name: `A${i + 1}`, port: BASE_PORT + i, dir: i === 0 ? path.join(ROOT, 'ecnl') : path.join(ROOT, `ecnl-a${i + 1}`) });
const MULTI = path.join(ROOT, 'ecnl-multi.json');
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };

function workArea() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; $a=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; "$($a.Left),$($a.Top),$($a.Width),$($a.Height)"'], { windowsHide: true, encoding: 'utf8' }).trim();
    const [x, y, w, h] = out.split(',').map(Number); if (w > 400 && h > 300) return { x, y, w, h };
  } catch (_) {}
  return { x: 0, y: 0, w: 1920, h: 1040 };
}
function slot(i, n, area) {
  // phone layout: n tall windows side by side, each full height (portrait, like a phone)
  const cw = Math.max(300, Math.floor(area.w / n));   // app-style windows (no tabs/address bar) can be as narrow as 340
  // when n windows do not fit they are spread evenly left to right (same top + height) and overlap a little
  const x = (n > 1 && n * cw > area.w) ? Math.round(i * (area.w - cw) / (n - 1)) : i * cw;
  return [area.x + x, area.y, cw, area.h];
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

const browserUp = port => { try { execFileSync('curl', ['-s', '-m', '2', `http://127.0.0.1:${port}/json/version`], { windowsHide: true, stdio: 'pipe' }); return true; } catch (_) { return false; } };
function start(n, grid) {
  n = Math.max(1, Math.min(MAX, n || 1)); grid = Math.max(n, Math.min(MAX, grid || n));   // grid = how many tiles to cut the screen into (so 1 account can already sit in its own quarter)
  const area = workArea(), reg = readJson(MULTI) || { accounts: {} };
  console.log(`screen work area ${area.w}x${area.h} at ${area.x},${area.y}; tiling ${grid} slot(s), starting ${n}`);
  const freeMB = os.freemem() / 1048576;
  let started = 0;
  for (let i = 0; i < n; i++) {
    const a = acct(i), old = reg.accounts[a.name];
    if (old && alive(old.pid)) { console.log(`${a.name}: already running (supervisor ${old.pid})`); continue; }
    // a supervisor may run that the registry does not know (started by a parallel launch): adopt it instead of starting a second one
    const lockPid = (() => { try { const p = Number(fs.readFileSync(path.join(a.dir, 'supervisor.pid'), 'utf8')); const sj = readJson(path.join(a.dir, 'supervisor.json')) || {}; return p && alive(p) && Date.now() - (sj.updatedAt || 0) < 300000 ? p : 0; } catch (_) { return 0; } })();
    if (lockPid) { reg.accounts[a.name] = Object.assign({}, old || { port: a.port, dir: a.dir, window: slot(i, grid, area), startedAt: Date.now() }, { pid: lockPid }); console.log(`${a.name}: already running (supervisor ${lockPid}, adopted)`); continue; }
    const need = (i === 0 && !old) ? PER_ACCOUNT_MB : PER_ACCOUNT_MB;
    if (!process.env.VT_FORCE && !browserUp(a.port) && freeMB - started * PER_ACCOUNT_MB < need) { console.log(`${a.name}: NOT started - only ${Math.round(freeMB - started * PER_ACCOUNT_MB)} MB free, needs about ${need} MB (close other programs, or set VT_FORCE=1)`); continue; }
    if (started > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);   // stagger so the accounts share ONE keep-awake
    fs.mkdirSync(a.dir, { recursive: true });
    const dg = path.join(a.dir, 'digits.json'), src = path.join(ROOT, 'ecnl', 'digits.json');
    if (i > 0 && !fs.existsSync(dg) && fs.existsSync(src)) fs.copyFileSync(src, dg);   // share the learned digit shapes
    const win = slot(i, grid, area);
    const out = fs.openSync(path.join(a.dir, 'supervisor.out.txt'), 'a');
    const p = spawn(process.execPath, [path.join(__dirname, 'ecnl-local-supervisor.js'), '--name', a.name], {
      detached: true, windowsHide: true, stdio: ['ignore', out, out], cwd: __dirname,
      env: Object.assign({}, process.env, { VT_ECNL_PORT: String(a.port), VT_ECNL_STATE_DIR: a.dir, VT_WINDOW: win.join(',') }),
    });
    p.unref(); reg.accounts[a.name] = { pid: p.pid, port: a.port, dir: a.dir, window: win, startedAt: Date.now() };
    started++; console.log(`${a.name}: started (supervisor ${p.pid}, port ${a.port}, window ${win.join(',')}) - sign in to ECNL in that window`);
  }
  fs.writeFileSync(MULTI, JSON.stringify(reg, null, 1));
  startGuardian();
}

function startGuardian() {   // the safety net: watches all accounts and repairs them (see ecnl-guardian.js)
  try { const pid = Number(fs.readFileSync(path.join(ROOT, 'ecnl-guardian.pid'), 'utf8')); if (pid && alive(pid)) { console.log('guardian: already running'); return; } } catch (_) {}
  const out = fs.openSync(path.join(ROOT, 'ecnl-guardian.out.txt'), 'a');
  spawn(process.execPath, [path.join(__dirname, 'ecnl-guardian.js')], { detached: true, windowsHide: true, stdio: ['ignore', out, out] }).unref();
  console.log('guardian: started');
}

function status() {
  const reg = readJson(MULTI) || { accounts: {} };
  for (let i = 0; i < MAX; i++) {
    const a = acct(i), r = reg.accounts[a.name];
    if (!r) { console.log(`${a.name}: not started`); continue; }
    const sup = readJson(path.join(a.dir, 'supervisor.json')) || {}, st = readJson(path.join(a.dir, 'ecnl_stats.json')) || {};
    const ago = st.lastAnswerAt ? Math.round((Date.now() - st.lastAnswerAt) / 1000) + 's ago' : '-';
    console.log(`${a.name}: supervisor ${alive(r.pid) ? 'UP' : 'DOWN'} | page ${sup.state || '?'} | answerer ${st.status || '?'} | answers ${st.answersTotal || 0} | progress ${(st.progress || []).join('/') || '-'} | wallet ${st.wallet ?? '-'} | wrong ${st.notCounted || 0} | last answer ${ago} | refreshes ${sup.refreshes || 0}`);
  }
}

function stop(withBrowsers) {
  try { const g = Number(fs.readFileSync(path.join(ROOT, 'ecnl-guardian.pid'), 'utf8')); if (g) { execFileSync('taskkill', ['/PID', String(g), '/F'], { stdio: 'ignore', windowsHide: true }); console.log('guardian stopped'); } fs.unlinkSync(path.join(ROOT, 'ecnl-guardian.pid')); } catch (_) {}   // first, so it cannot restart what we stop
  const reg = readJson(MULTI) || { accounts: {} };
  for (const [name, r] of Object.entries(reg.accounts)) {
    if (alive(r.pid)) { try { execFileSync('taskkill', ['/PID', String(r.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); console.log(`${name}: supervisor + answerer stopped`); } catch (_) {} }
    if (withBrowsers) { try { execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='brave.exe'" | Where-Object { $_.CommandLine -like '*remote-debugging-port=${r.port} *' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], { windowsHide: true, stdio: 'ignore' }); console.log(`${name}: browser closed`); } catch (_) {} }
  }
  try { const k = Number(fs.readFileSync(path.join(ROOT, 'ecnl-awake.pid'), 'utf8')); if (k) { execFileSync('taskkill', ['/PID', String(k), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); console.log('keep-awake stopped'); } fs.unlinkSync(path.join(ROOT, 'ecnl-awake.pid')); } catch (_) {}
  fs.writeFileSync(MULTI, JSON.stringify({ accounts: {} }));
}

const cmd = process.argv[2] || 'status';
const gi = process.argv.indexOf('--grid');
if (cmd === 'start') start(Number(process.argv[3] || 1), gi > 0 ? Number(process.argv[gi + 1]) : 0); else if (cmd === 'status') status(); else if (cmd === 'stop') stop(process.argv.includes('--browsers')); else console.log('usage: node ecnl-local-multi.js start [N] | status | stop [--browsers]');
