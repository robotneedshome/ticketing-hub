// Worker-side browser for platforms without an API: plain headless Chromium via Playwright.
// Lean by design: a worker process launches ONE persistent profile for ONE source, then closes it and exits, so no
// browser stays resident. The persistent profile (data/profiles/<source>) keeps cookies + "remember this device"
// state between runs, so 2FA codes are only needed when a session expires.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { TZ } from './time.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function openProfile(dataDir, source) {
  const dir = path.join(dataDir, 'profiles', source);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A crashed run can leave Chromium's singleton lock behind → "profile in use".
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) fs.rmSync(path.join(dir, f), { force: true });
  const context = await chromium.launchPersistentContext(dir, {
    headless: true,
    viewport: { width: 1366, height: 900 },
    locale: 'en-GB',
    timezoneId: TZ,
    acceptDownloads: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  context.setDefaultTimeout(30000);
  const page = context.pages()[0] || (await context.newPage());
  const close = () => context.close().catch(() => {});
  return { context, page, close };
}

// ---------- generic helpers for portal logins ----------

export async function firstVisible(page, selector) {
  for (const el of await page.locator(selector).all()) if (await el.isVisible().catch(() => false)) return el;
  return null;
}

const USER_SEL = 'input[type=email], input[autocomplete=username], input[name*=email i], input[id*=email i], input[name*=user i], input[id*=user i], input[name*=login i], input[id*=login i]';
const PASS_SEL = 'input[type=password]';
const SUBMIT_SEL = 'button[type=submit], input[type=submit], button:has-text("Log in"), button:has-text("Login"), button:has-text("Sign in"), button:has-text("Continue"), button:has-text("Next")';
const CODE_SEL = 'input[autocomplete=one-time-code], input[name*=otp i], input[id*=otp i], input[name*=code i], input[id*=code i], input[name*=token i], input[id*=token i], input[name*=verif i], input[id*=verif i], input[inputmode=numeric]';

export const hasPasswordField = async (page) => !!(await firstVisible(page, PASS_SEL));
// Present in the page is enough: portals often keep "Log out" inside a closed account menu (WeGotTickets does).
export const hasLogout = async (page) => (await page.locator('a[href*="logout" i], a[href*="log_out" i], a[href*="signout" i], a[href*="sign_out" i], a:has-text("Log out"), a:has-text("Logout"), a:has-text("Sign out"), button:has-text("Log out"), button:has-text("Sign out")').count()) > 0;
// Human checks (CAPTCHA / Turnstile). We never try to get past these: the run stops and says so.
const HUMAN_CHECK_SEL = '.cf-turnstile, iframe[src*="challenges.cloudflare.com"], .g-recaptcha, iframe[src*="recaptcha"], .h-captcha, iframe[src*="hcaptcha"]';
export const hasHumanCheck = async (page) => (await page.locator(HUMAN_CHECK_SEL).count()) > 0;

export async function findCodeInput(page) {
  for (const el of await page.locator(CODE_SEL).all()) {
    if (!(await el.isVisible().catch(() => false))) continue;
    const meta = `${await el.getAttribute('name')} ${await el.getAttribute('id')} ${await el.getAttribute('type')}`.toLowerCase();
    if (/post|promo|discount|voucher|coupon|hidden|csrf/.test(meta)) continue;
    return el;
  }
  return null;
}

async function clickSubmit(page, near) {
  const btn = await firstVisible(page, SUBMIT_SEL);
  if (btn) await btn.click();
  else await near.press('Enter');
}

const settle = async (page) => {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await sleep(1000);
};

/**
 * Fill + submit a username/password form (single page or two-step), then handle a one-time code if one is asked
 * for: ctx.requestCode() sends an alert and waits for the code to be typed into the dashboard.
 * Selectors can be overridden per portal once recon shows the real form.
 */
export async function loginWithForm(page, ctx, { user, pass, userSel = USER_SEL, passSel = PASS_SEL, codeLabel }) {
  if (await hasHumanCheck(page)) throw Object.assign(new Error('the login page has a "verify you are human" check, which the hub will not try to get past — upload CSV exports instead'), { needsLogin: true });
  let u = await firstVisible(page, userSel);
  if (!u) throw new Error('login form not found (no username field)');
  await u.fill('');
  await u.type(user, { delay: 40 });
  let p = await firstVisible(page, passSel);
  if (!p) { // two-step: username → Next → password
    await clickSubmit(page, u);
    await page.waitForSelector(passSel, { state: 'visible', timeout: 20000 }).catch(() => {});
    p = await firstVisible(page, passSel);
    if (!p) throw new Error('password field never appeared');
  }
  await p.fill('');
  await p.type(pass, { delay: 40 });
  await clickSubmit(page, p);
  await settle(page);
  await ctx.dump('after-login');

  const codeInput = await findCodeInput(page);
  if (codeInput && !(await hasPasswordField(page))) {
    // Tick any "remember this device / trust this browser" box so the next run can skip the code.
    for (const cb of await page.locator('input[type=checkbox]').all()) {
      const label = (await cb.evaluate((el) => (el.closest('label')?.innerText || el.labels?.[0]?.innerText || el.name || '')).catch(() => '')).toLowerCase();
      if (/remember|trust|don.t ask|device/.test(label) && !(await cb.isChecked().catch(() => true))) await cb.check().catch(() => {});
    }
    const code = await ctx.requestCode(codeLabel || 'Enter the login code the platform just sent you');
    await codeInput.fill(code.trim());
    await clickSubmit(page, codeInput);
    await settle(page);
    await ctx.dump('after-code');
    if (await findCodeInput(page)) throw Object.assign(new Error('the login code was not accepted'), { needsLogin: true });
  }
  if (await hasPasswordField(page)) {
    const msg = (await page.evaluate(() => document.body.innerText).catch(() => '')).replace(/\s+/g, ' ').match(/[^.]*(invalid|incorrect|wrong|failed|locked|captcha)[^.]*/i)?.[0];
    throw Object.assign(new Error(`login failed${msg ? ` — "${msg.trim().slice(0, 140)}"` : ' (still on the login form)'}`), { needsLogin: true });
  }
}

export { settle, sleep };
