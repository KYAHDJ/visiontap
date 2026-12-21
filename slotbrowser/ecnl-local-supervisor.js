#!/usr/bin/env node
'use strict';
// ECNL LOCAL (Windows) SUPERVISOR - for the long local test run on the owner's PC.
// Keeps the ECNL test running: (1) own Brave window on a debug port with its OWN profile (the owner signs in there himself),
// (2) the answerer (ecnl-solver.js) - restarted if it crashes, NOT restarted when it stops on purpose (exit 2/3 = needs the owner),
// (3) refreshes the task page when the site blocks it or nothing happens for 3 min, (4) keeps Windows awake while it runs.
// It NEVER types a password, never solves a check. Ads: only HIDDEN visually (opacity 0 + pointer-events none), never removed or blocked
// (the ad overlay would otherwise sit on top of the colour buttons and swallow the clicks).
// Env: VT_ECNL_PORT (9333), VT_ECNL_STATE_DIR, VT_BRAVE (path to brave.exe), VT_ECNL_PROFILE, VT_STUCK_MS (180000)
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { chromium } = require('./node_modules/playwright-core');

const STATE_DIR = process.env.VT_ECNL_STATE_DIR || path.join(__dirname, '..', 'state', 'ecnl');
const PORT = Number(process.env.VT_ECNL_PORT || 9333);
const CDP = `http://127.0.0.1:${PORT}`;
const BRAVE = process.env.VT_BRAVE || 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
const WIN = (process.env.VT_WINDOW || '').split(',').map(Number).filter(n => !isNaN(n));   // x,y,w,h in screen pixels (set by ecnl-local-multi.js so windows do not overlap)
const PROFILE = process.env.VT_ECNL_PROFILE || path.join(STATE_DIR, 'brave-profile');
const TASK_URL = 'https://ecnlmediamarket.com/dashboard/tasks/colors';
const STUCK_MS = Number(process.env.VT_STUCK_MS || 180000);
// 2026-12-21: the page froze about 61 min after every browser start (all CDP calls hung, answers stopped, the supervisor itself hung waiting).
// Fix: fresh page every FRESH_MS (or when the page's JS memory passes FRESH_HEAP_MB), done right after an answer so no question is lost,
// and a time limit on every look so a frozen page is noticed within a minute instead of hanging forever.
const FRESH_MS = Number(process.env.VT_FRESH_MS || 40 * 60000);
const FRESH_HEAP_MB = Number(process.env.VT_FRESH_HEAP_MB || 200);
const LOOK_TIMEOUT_MS = 30000;
const withTimeout = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(t)); };
const SCHEDULE = [30000, 25000, 20000, 15000];
const STATS_FILE = path.join(STATE_DIR, 'ecnl_stats.json');
const SUP_FILE = path.join(STATE_DIR, 'supervisor.json');
const LOG = path.join(STATE_DIR, 'supervisor.log');
fs.mkdirSync(STATE_DIR, { recursive: true });

// 2026-12-21: ONE supervisor per account. Two (guardian relaunch racing another start) fought over the same browser: double answers, extra restarts.
// supervisor.pid = the owner of this account. Another live one with a fresh heartbeat (< 5 min) -> this one quits at once.
const LOCK = path.join(STATE_DIR, 'supervisor.pid');
function otherSupervisor() {
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8')); if (!pid || pid === process.pid) return 0;
    process.kill(pid, 0);   // throws when that process is gone
    let beat = fs.statSync(LOCK).mtimeMs; try { beat = Math.max(beat, JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'supervisor.json'), 'utf8')).updatedAt || 0); } catch (_) {}
    return Date.now() - beat < 300000 ? pid : 0;
  } catch (_) { return 0; }
}
function takeLock() {
  for (let i = 0; i < 3; i++) {
    try { const fd = fs.openSync(LOCK, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return true; }
    catch (_) { const o = otherSupervisor(); if (o) { console.log(`another supervisor (${o}) already runs this account - quitting`); return false; } try { fs.unlinkSync(LOCK); } catch (_) {} }
  }
  return false;
}
if (!takeLock()) process.exit(0);
process.on('exit', () => { try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.unlinkSync(LOCK); } catch (_) {} });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const d2 = n => String(n).padStart(2, '0');
const stamp = () => { const d = new Date(); return `${d.getFullYear()}-${d2(d.getMonth() + 1)}-${d2(d.getDate())} ${d2(d.getHours())}:${d2(d.getMinutes())}:${d2(d.getSeconds())}`; };
const log = l => { const s = `${stamp()} | ${l}`; try { fs.appendFileSync(LOG, s + '\n'); } catch (_) {} console.log(s); };
const sup = { startedAt: Date.now(), updatedAt: 0, state: 'starting', browserStarts: 0, solverStarts: 0, refreshes: 0, popupsClosed: 0, solverExit: null, note: '' };
const saveSup = () => { sup.updatedAt = Date.now(); try { fs.writeFileSync(SUP_FILE + '.tmp', JSON.stringify(sup)); fs.renameSync(SUP_FILE + '.tmp', SUP_FILE); } catch (_) {} };
const readStats = () => { try { return JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); } catch (_) { return null; } };

const portUp = () => new Promise(res => { const req = http.get(CDP + '/json/version', { timeout: 3000 }, r => { r.resume(); res(r.statusCode === 200); }); req.on('error', () => res(false)); req.on('timeout', () => { req.destroy(); res(false); }); });

// ---- 1) browser
// memory savers (2026-12-20: 4 accounts starved a 7.7 GB laptop): fewer processes (no per-ad-iframe process), smaller JS heap. Ads still load; nothing is blocked.
const LOW_MEM = ['--enable-low-end-device-mode', '--disable-features=site-per-process,IsolateOrigins', '--disable-site-isolation-trials', '--renderer-process-limit=2', '--js-flags=--max-old-space-size=384'];
function startBrowser() {
  sup.browserStarts++; log(`starting Brave (port ${PORT}, profile ${PROFILE})`);
  fs.mkdirSync(PROFILE, { recursive: true });
  const p = spawn(BRAVE, [`--remote-debugging-port=${PORT}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', ...LOW_MEM, ...(WIN.length === 4 ? [`--window-position=${WIN[0]},${WIN[1]}`, `--window-size=${WIN[2]},${WIN[3]}`] : ['--window-size=900,950']), ...(WIN.length === 4 ? [`--app=${TASK_URL}`] : [TASK_URL])], { detached: true, stdio: 'ignore' });
  p.unref();
}

// close this account's Brave completely (the loop below then starts a fresh one). 5 min cooldown. Used when the page is stuck / unreachable.
let lastKill = 0;
function killBrowser(why) {
  if (Date.now() - lastKill < 300000) return; lastKill = Date.now();
  log('RESTARTING BROWSER: ' + why); sup.browserKills = (sup.browserKills || 0) + 1;
  const ps = "Get-CimInstance Win32_Process -Filter \"Name='brave.exe'\" | Where-Object { $_.CommandLine -like '*remote-debugging-port=" + PORT + " *' } | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }";
  try { spawn('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore', windowsHide: true }).unref(); } catch (_) {}
}
async function hardReload(page) { try { const cs = await page.context().newCDPSession(page); await cs.send('Page.reload', { ignoreCache: true }); await cs.detach().catch(() => {}); } catch (_) { await page.goto(TASK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); } }
// the guardian (ecnl-guardian.js) watches all accounts; every supervisor makes sure it is running
const GUARD_PID = path.join(STATE_DIR, '..', 'ecnl-guardian.pid');
function ensureGuardian() {
  try { const pid = Number(fs.readFileSync(GUARD_PID, 'utf8')); if (pid) { process.kill(pid, 0); return; } } catch (_) {}
  try { const out = fs.openSync(path.join(STATE_DIR, '..', 'ecnl-guardian.out.txt'), 'a'); spawn(process.execPath, [path.join(__dirname, 'ecnl-guardian.js')], { detached: true, windowsHide: true, stdio: ['ignore', out, out] }).unref(); log('guardian started by this supervisor'); } catch (e) { log('could not start guardian: ' + e.message); }
}

// ---- 2) answerer
let solver = null, solverStop = false, solverStartedAt = 0, stopTimes = [], reloadRequested = false;
function startSolver() {
  if (solver || solverStop) return;
  sup.solverStarts++; solverStartedAt = Date.now(); log("starting the answerer (ecnl-solver.js)");
  const out = fs.openSync(path.join(STATE_DIR, 'solver.out.log'), 'a');
  solver = spawn(process.execPath, [path.join(__dirname, 'ecnl-solver.js')], { windowsHide: true, stdio: ['ignore', out, out], env: Object.assign({}, process.env, { VT_ECNL_CDP: CDP, VT_ECNL_STATE_DIR: STATE_DIR }) });
  solver.on('exit', code => {
    solver = null; sup.solverExit = code; log(`answerer exited with code ${code}`);
    if (code === 2 || code === 3) {
      // 3 = picture/colour/number unclear (it skipped instead of guessing), 2 = the site said an answer was wrong. Auto-recover with a budget so a rare odd picture
      // does not stop the account for good: reload the page (new question) and restart the answerer. Too many in a short time -> wait for the owner.
      const now = Date.now(); stopTimes = stopTimes.filter(t => now - t.at < 3600000); stopTimes.push({ at: now, code });
      const n3 = stopTimes.filter(t => t.code === 3).length, n2 = stopTimes.filter(t => t.code === 2).length;
      if (n3 <= 8 && n2 <= 3) { log(`answerer stopped on purpose (exit ${code}) -> new question + restart in 20 s (${n3} x exit 3, ${n2} x exit 2 in the last hour)`); reloadRequested = true; setTimeout(startSolver, 20000); }
      else { solverStop = true; sup.state = 'needs_owner'; sup.note = `answerer stopped on purpose too often (exit ${code}) - see ecnl_answers.log`; log('NOT restarting: too many on-purpose stops in the last hour, the answerer asks for the owner'); }
    }
    saveSup();
  });
}

// ---- 3) keep Windows awake (only while this program runs; changes no setting)
// ONE shared keep-awake for all accounts: the first supervisor starts it (detached, pid in state/ecnl-awake.pid); the others reuse it.
// It ends by itself when no supervisor is running any more.
let awake = null;
const AWAKE_PID = path.join(STATE_DIR, '..', 'ecnl-awake.pid');
function keepAwake() {
  try { const pid = Number(fs.readFileSync(AWAKE_PID, 'utf8')); if (pid) { process.kill(pid, 0); return; } } catch (_) {}
  const ps = "Add-Type -Namespace W -Name P -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'; while($true){ [W.P]::SetThreadExecutionState([uint32]2147483649) | Out-Null; Start-Sleep -Seconds 30; if(-not (Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'ecnl-local-supervisor' })){ break } }";
  awake = spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { stdio: 'ignore', windowsHide: true });
  awake.unref(); try { fs.writeFileSync(AWAKE_PID, String(awake.pid)); } catch (_) {}
  log('keep-awake started (shared, pid ' + awake.pid + ')');
}

// ---- 4) page check (hide ads visually, close stray popup tabs, detect block/login/check)
const HIDE_CSS = 'ins.adsbygoogle,#google-anno-sa,.fc-monetization-dialog-container,.fc-dialog-overlay,.fc-ab-root,.fc-consent-root{opacity:0!important;pointer-events:none!important}html,body{overflow:auto!important}';
const PAGE_JS = `(()=>{try{
 let s=document.getElementById('vt-hide-ads');if(!s){s=document.createElement('style');s.id='vt-hide-ads';(document.head||document.documentElement).appendChild(s)}s.textContent=${JSON.stringify(HIDE_CSS)};
 const t=document.body?document.body.innerText:'';const head=(document.title+' '+t.slice(0,600));
 return JSON.stringify({url:location.href,hasTask:!!document.querySelector('img[alt^="Task question"]'),
  blocked:/just a moment|attention required|access denied|error 10\\d\\d|too many requests|temporarily unavailable|bad gateway|service unavailable|ERR_/i.test(head),
  human:/verify you are human|performing security verification|checking your browser/i.test(head),
  login:/\\/(login|auth|signin|sign-in|register)/i.test(location.pathname),adwall:/ad ?blocker detected|ad provider didn.t load/i.test(t.slice(0,3000))})
}catch(e){return JSON.stringify({err:String(e)})}})()`;
let placed = false;
async function placeWindow(ctx, page) {
  if (placed || WIN.length !== 4) return; placed = true;
  try { const cs = await ctx.newCDPSession(page); const w = await cs.send('Browser.getWindowForTarget'); await cs.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: WIN[0], top: WIN[1], width: WIN[2], height: WIN[3], windowState: 'normal' } }); await cs.detach().catch(() => {}); log(`window placed at ${WIN.join(',')}`); } catch (e) { log('could not place window: ' + e.message); }
}
async function look() {
  let browser = null;
  // the whole look has a time limit: a frozen page used to hang this forever (supervisor frozen -> guardian kill after 4 min)
  const r = await withTimeout(lookInner(b => { browser = b; }), LOOK_TIMEOUT_MS, 'look').catch(e => { log('page did not answer: ' + e.message); return null; });
  if (!r && browser) withTimeout(browser.close(), 5000, 'close').catch(() => {});
  return r;
}
async function lookInner(setB) {
  let browser;
  try { browser = await chromium.connectOverCDP(CDP, { timeout: 20000 }); } catch (_) { return null; }
  setB(browser);
  try {
    const ctx = browser.contexts()[0]; const all = ctx.pages();
    const main = all.find(x => /ecnlmediamarket\.com/.test(x.url())) || all[0];
    if (!main) return { browser, none: true };
    for (const x of all) if (x !== main && !/ecnlmediamarket\.com/.test(x.url()) && !/^(about:blank|chrome:|brave:)/.test(x.url())) { await x.close().catch(() => {}); sup.popupsClosed++; }
    await placeWindow(ctx, main);
    const sess = await ctx.newCDPSession(main);
    const r = await sess.send('Runtime.evaluate', { expression: PAGE_JS, returnByValue: true });
    await sess.detach().catch(() => {});
    const snap = r && r.result && r.result.value ? JSON.parse(r.result.value) : null;
    if (!snap || snap.err) return { browser, page: main, snap: { url: main.url(), hasTask: false, blocked: true, human: false, login: false } };
    try { const hs = await ctx.newCDPSession(main); const h = await hs.send('Runtime.getHeapUsage'); await hs.detach().catch(() => {}); snap.heapMB = Math.round(h.usedSize / 1048576); } catch (_) {}
    return { browser, page: main, snap };
  } catch (e) { await browser.close().catch(() => {}); return null; }
}

(async () => {
  log('ecnl local supervisor started'); keepAwake(); setInterval(keepAwake, 60000); setTimeout(ensureGuardian, 20000); setInterval(ensureGuardian, 60000);   // re-check every minute: if the shared one died (or its owner stopped), this account starts it
  let adwallStreak = 0, lastAdwall = 0, cannotLookSince = 0, refreshStreak = 0, portDownSince = 0, lastRefresh = 0, noTaskSince = 0, blockedSince = 0, blockedIdx = 0, okSince = 0, lastSolverKick = 0, lastBrowserStart = 0, pageFreshAt = Date.now(), lastHeapLog = 0;
  const closeB = b => withTimeout(b.close(), 5000, 'close').catch(() => {});
  const bye = () => { process.exit(0); };
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
  for (;;) {
    const now = Date.now();
    if (!(await portUp())) {
      if (!portDownSince) portDownSince = now;
      sup.state = 'browser_down'; saveSup();
      if (now - lastBrowserStart > 30000 && (now - portDownSince > 10000 || !lastBrowserStart)) { lastBrowserStart = now; placed = false; pageFreshAt = now; startBrowser(); }
      await sleep(4000); continue;
    }
    portDownSince = 0; startSolver();
    const l = await look();
    if (!l || l.none) { sup.state = 'cannot_look'; saveSup(); if (!cannotLookSince) cannotLookSince = now; else if (now - cannotLookSince > 60000) { cannotLookSince = 0; killBrowser('browser did not answer for 1 min'); } if (l && l.browser) await closeB(l.browser); await sleep(5000); continue; }
    cannotLookSince = 0;
    if (reloadRequested) { reloadRequested = false; pageFreshAt = now; await hardReload(l.page); await closeB(l.browser); await sleep(4000); continue; }
    const s = l.snap, st = readStats(); let wait = 5000;
    if (s.heapMB != null) { sup.heapMB = s.heapMB; sup.pageAgeMin = Math.round((now - pageFreshAt) / 60000); if (now - lastHeapLog > 600000) { lastHeapLog = now; log(`page memory ${s.heapMB} MB, page age ${sup.pageAgeMin} min`); } }
    try {
      if (s.login) { sup.state = 'login_required'; sup.note = 'waiting for the owner to sign in'; noTaskSince = 0; }
      else if (s.human) { sup.state = 'human_check'; sup.note = 'human check on screen - owner does it'; noTaskSince = 0; }
      else if (s.blocked) {
        sup.state = 'blocked_by_site'; noTaskSince = 0;
        if (!blockedSince) { blockedSince = now; blockedIdx = 0; lastRefresh = now; log('BLOCK started'); }
        const delay = SCHEDULE[Math.min(blockedIdx, SCHEDULE.length - 1)];
        if (now - lastRefresh >= delay) { lastRefresh = now; blockedIdx++; sup.refreshes++; log(`site blocking -> refresh (waited ${delay / 1000} s)`); await l.page.goto(TASK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); }
        wait = 2000;
      } else if (!/\/dashboard\/tasks\/colors/.test(s.url)) {
        sup.state = 'wrong_page'; noTaskSince = noTaskSince || now;
        if (now - noTaskSince > 60000 && now - lastRefresh > 60000) { lastRefresh = now; sup.refreshes++; log('not on colors page for 60 s -> opening it'); await l.page.goto(TASK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); }
      } else if (!s.hasTask) {
        sup.state = 'no_task'; if (!noTaskSince) noTaskSince = now;
        if (now - noTaskSince > STUCK_MS && now - lastRefresh > 60000) { lastRefresh = now; sup.refreshes++; refreshStreak++; log(`no question for 3 min -> refresh (#${refreshStreak} in a row)`); if (refreshStreak >= 4) { refreshStreak = 0; killBrowser('page never came back after 4 refreshes'); } else if (refreshStreak >= 2) await hardReload(l.page); else await l.page.goto(TASK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); }
      } else if (s.adwall) {
        // the site shows 'ad blocker detected - the ad provider did not load' and holds the task. Reload (same as its own reload button); if it keeps coming, restart the browser.
        sup.state = 'adwall'; sup.note = 'site says the ad provider did not load';
        if (now - lastAdwall > 45000) { lastAdwall = now; adwallStreak++; sup.refreshes++; log(`site shows the ad-provider wall (#${adwallStreak} in a row) -> reload`); if (adwallStreak >= 3) { adwallStreak = 0; killBrowser('ad-provider wall came back 3 times'); } else await l.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); }
      } else {
        adwallStreak = 0; noTaskSince = 0; refreshStreak = 0; if (sup.state !== 'ok') okSince = now; sup.state = 'ok'; sup.note = '';
        if (blockedSince) { log(`BLOCK ended after ${Math.round((now - blockedSince) / 1000)} s`); blockedSince = 0; blockedIdx = 0; }
        const lastAns = Math.max((st && st.lastAnswerAt) || 0, okSince) || now;
        if (now - lastAns > STUCK_MS && now - lastRefresh > 60000 && !solverStop) { lastRefresh = now; pageFreshAt = now; sup.refreshes++; log('question showing but no answer for 3 min -> reload'); await l.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); }
        else {
          // planned fresh page (prevents the ~61 min freeze): right after an answer, so no question is lost; forced if no answer comes for 10 more min
          const age = now - pageFreshAt, justAnswered = st && st.lastAnswerAt && now - st.lastAnswerAt < 7000, heavy = (s.heapMB || 0) > FRESH_HEAP_MB;
          if (!solverStop && ((justAnswered && (age > FRESH_MS || heavy)) || age > FRESH_MS + 600000)) {
            lastRefresh = now; pageFreshAt = now; sup.freshReloads = (sup.freshReloads || 0) + 1;
            log(`planned fresh page (age ${Math.round(age / 60000)} min, page memory ${s.heapMB ?? '?'} MB) -> reload`);
            await l.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          }
        }
      }
    } finally { await closeB(l.browser); }
    // answerer alive but silent for 2 min (not waiting for the owner) -> restart it
    if (solver && st && now - solverStartedAt > 120000 && now - (st.updatedAt || 0) > 120000 && now - lastSolverKick > 120000 && !['login_required', 'needs_owner'].includes(st.status)) { lastSolverKick = now; log('answerer silent for 2 min -> restarting it'); try { solver.kill(); } catch (_) {} }
    saveSup(); await sleep(wait);
  }
})().catch(e => { log('supervisor crashed: ' + (e.message || e)); process.exit(1); });
