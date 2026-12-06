// Worker process: `node src/runner.js <source>` — forked by the web process for every sync, so one source
// crashing, hanging or leaking memory can't touch the dashboard or the other sources. Talks over IPC:
//   child → parent: {type:'log',msg} {type:'need-code',prompt} {type:'result',result} {type:'error',message,needsLogin}
//   parent → child: {type:'code',code}
import fs from 'node:fs';
import path from 'node:path';

const source = process.argv[2];
const input = JSON.parse(process.env.RUNNER_INPUT || '{}');
const DATA = process.env.DATA_DIR || path.resolve('data');
const send = (m) => (process.send ? process.send(m) : console.log(JSON.stringify(m)));
const log = (msg) => send({ type: 'log', msg: String(msg) });
const needsLogin = (msg) => Object.assign(new Error(msg), { needsLogin: true });

let pendingCode = null;
process.on('message', (m) => {
  if (m?.type === 'code' && pendingCode) pendingCode(m.code);
});

const CODE_WAIT_MS = (Number(process.env.CODE_WAIT_MIN) || 15) * 60000;
function requestCode(prompt) {
  if (!process.send) throw needsLogin('a login code is needed — run the login from the dashboard');
  send({ type: 'need-code', prompt });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pendingCode = null; reject(needsLogin('no login code entered within the time limit')); }, CODE_WAIT_MS);
    pendingCode = (code) => { clearTimeout(t); pendingCode = null; log('login code received'); resolve(String(code)); };
  });
}

// Session cookies (incl. browser-session-only ones Chromium drops on exit) saved after each good run and
// restored at the next launch, so one login lasts as long as the portal keeps the session alive.
const sessFile = path.join(DATA, 'sessions', `${source}.json`);
async function restoreSession(context) {
  try {
    const { cookies } = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    const now = Date.now() / 1000;
    await context.addCookies(cookies.filter((c) => c.expires === -1 || c.expires > now));
  } catch {}
}
async function saveSession(context) {
  try {
    const { cookies } = await context.storageState();
    fs.mkdirSync(path.dirname(sessFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(sessFile, JSON.stringify({ savedAt: new Date().toISOString(), cookies }), { mode: 0o600 });
  } catch (e) { log(`could not save session: ${e.message}`); }
}

// Page dumps: always keep the last error page (data/debug/<source>/), and every step when input.recon is set.
let step = 0;
const debugDir = path.join(DATA, 'debug', source);
async function dump(page, label, { force = false } = {}) {
  if (!page || (!input.recon && !force)) return;
  try {
    fs.mkdirSync(debugDir, { recursive: true, mode: 0o700 });
    const base = path.join(debugDir, `${input.recon ? String(++step).padStart(2, '0') + '-' : ''}${label}`);
    fs.writeFileSync(`${base}.html`, `<!-- ${page.url()} -->\n${await page.content()}`, { mode: 0o600 });
    await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
    try { fs.chmodSync(`${base}.png`, 0o600); } catch {}
  } catch (e) { log(`dump failed: ${e.message}`); }
}

const hardTimeout = setTimeout(() => { send({ type: 'error', message: 'worker timed out' }); process.exit(2); }, (Number(process.env.WORKER_TIMEOUT_MIN) || 25) * 60000);

(async () => {
  const mod = await import(`./sources/${source}.js`);
  const ctx = { env: process.env, input, log, requestCode, dataDir: DATA, dump: async () => {} };
  let browser = null;
  try {
    if (mod.usesBrowser) {
      const { openProfile } = await import('./browser.js');
      browser = await openProfile(DATA, source);
      await restoreSession(browser.context);
      ctx.page = browser.page;
      ctx.context = browser.context;
      ctx.dump = (label, o) => dump(browser.page, label, o);
      if (input.recon) {
        fs.rmSync(debugDir, { recursive: true, force: true });
        log('recon mode: dumping every step to data/debug/' + source);
        // Also keep the portal's own JSON/XHR responses — an SPA's data endpoints beat scraping its DOM.
        let n = 0;
        browser.context.on('response', async (r) => {
          try {
            if (!/json/i.test(r.headers()['content-type'] || '') || n >= 80) return;
            const body = await r.text();
            const dir = path.join(debugDir, 'net'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(dir, `${String(++n).padStart(2, '0')}.json`), JSON.stringify({ url: r.url(), method: r.request().method(), status: r.status(), body: body.slice(0, 50000) }), { mode: 0o600 });
          } catch {}
        });
      }
    }
    const result = await mod.sync(ctx);
    if (browser) await saveSession(browser.context);
    send({ type: 'result', result });
  } catch (e) {
    if (browser) await dump(browser.page, 'error', { force: true });
    const offline = e.message === 'fetch failed' || e.name === 'TimeoutError';
    send({ type: 'error', message: offline ? `couldn’t reach the platform (${e.cause?.code || 'no answer in time'})` : e.message || String(e), needsLogin: !!e.needsLogin });
  } finally {
    if (browser) await browser.close();
    clearTimeout(hardTimeout);
    setTimeout(() => process.exit(0), 200);
  }
})();
