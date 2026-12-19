// Hides (never removes) the Google ad wall / anchor ads on the local ECNL Chrome so the owner can sign in.
// Uses a constructed stylesheet over CDP (works with the site's CSP). Keeps re-applying; Ctrl+C to stop.
const { chromium } = require('./node_modules/playwright-core');
const CDP = process.env.VT_ECNL_CDP || 'http://127.0.0.1:9333';
const CSS = `
.fc-monetization-dialog-container,.fc-dialog-overlay,.fc-ab-root,.fc-consent-root,
ins.adsbygoogle,[id^="google_ads_iframe"],[id^="aswift"],iframe[src*="googleads"],iframe[src*="doubleclick"],
[id^="gpt_unit"],[class*="google-auto-placed"],.google-anno-skip,
body > div[style*="2147483647"]{display:none!important;visibility:hidden!important;pointer-events:none!important}
html,body{overflow:auto!important;position:static!important}`;
const EXPR = `(()=>{try{const id='__vt_hide';if(!window[id]){const s=new CSSStyleSheet();s.replaceSync(${JSON.stringify(CSS)});document.adoptedStyleSheets=[...document.adoptedStyleSheets,s];window[id]=1;}
 document.documentElement.style.setProperty('overflow','auto','important');if(!window.__vt_nopop){window.__vt_nopop=1;window.open=()=>null;}document.querySelectorAll('a[target=_blank]').forEach(a=>a.removeAttribute('target'));document.querySelectorAll('.fc-monetization-dialog-container,.fc-dialog-overlay,.fc-ab-root,.fc-consent-root,ins.adsbygoogle,[id^="google_ads_iframe"],[id^="aswift"]').forEach(e=>{e.style.setProperty('display','none','important');e.style.setProperty('visibility','hidden','important');e.style.setProperty('pointer-events','none','important')});return 1}catch(e){return String(e)}})()`;
(async () => {
  for (;;) {
    let b; try { b = await chromium.connectOverCDP(CDP, { timeout: 8000 }); } catch (_) { await new Promise(r => setTimeout(r, 3000)); continue; }
    try {
      const ctx = b.contexts()[0];
      // popups / extra tabs: close every tab that is not the ECNL site (the main ECNL tab stays)
      const all = ctx.pages(); const main = all.find(x => /ecnlmediamarket\.com/.test(x.url())) || all[0];
      for (const x of all) { if (x !== main && !/ecnlmediamarket\.com/.test(x.url())) await x.close().catch(() => {}); }
      for (const p of ctx.pages()) { if (!/^https?:/.test(p.url())) continue;
        const s = await ctx.newCDPSession(p); await s.send('Runtime.evaluate', { expression: EXPR }).catch(() => {}); await s.detach().catch(() => {}); }
    } catch (_) {}
    await b.close().catch(() => {});
    await new Promise(r => setTimeout(r, 1500));
  }
})();
