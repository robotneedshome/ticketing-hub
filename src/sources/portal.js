// Shared login flow for the browser-scraped promoter portals.
import { loginWithForm, hasPasswordField, hasLogout, hasHumanCheck, settle } from '../browser.js';

/**
 * Open `homeUrl`; if the portal bounces to a login form (or we're sent to `loginUrl`), log in with the
 * .env credentials and come back. The persistent profile means this is usually a no-op.
 */
export async function ensureLoggedIn(ctx, { label, homeUrl, loginUrl, userKey, passKey, isLoginPage, form = {} }) {
  const { page } = ctx;
  await page.goto(homeUrl, { waitUntil: 'domcontentloaded' });
  await settle(page);
  const onLogin = async () => (isLoginPage ? await isLoginPage(page) : false) || (await hasPasswordField(page));
  if (!(await onLogin())) {
    if (!(await hasLogout(page))) { await ctx.dump('not-logged-in', { force: true }); throw new Error(`no login form and no "log out" link at ${page.url()} — check ${label}'s login URL`); }
    ctx.log('session still valid'); await ctx.dump('home'); return false;
  }
  ctx.log('session expired — logging in');
  if (loginUrl && !page.url().startsWith(loginUrl.split('?')[0])) { await page.goto(loginUrl, { waitUntil: 'domcontentloaded' }); await settle(page); }
  await ctx.dump('login-page');
  if (await hasHumanCheck(page)) {
    // A CAPTCHA / "verify you are human" box is there to keep software out: the hub stops rather than completing it.
    throw Object.assign(new Error(`${label}'s login now has a "verify you are human" check, which the hub won't complete — upload CSV exports instead`), { needsLogin: true });
  }
  await loginWithForm(page, ctx, { user: ctx.env[userKey], pass: ctx.env[passKey], codeLabel: `${label} sent you a login code — enter it here`, ...form });
  if (!(await hasLogout(page))) ctx.log('warning: logged in, but no "log out" link found on the landing page');
  ctx.log('logged in');
  if (homeUrl !== loginUrl && !page.url().startsWith(homeUrl)) { await page.goto(homeUrl, { waitUntil: 'domcontentloaded' }); await settle(page); }
  await ctx.dump('home');
  return true;
}
