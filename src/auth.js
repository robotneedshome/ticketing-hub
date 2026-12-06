// Who may use the dashboard. Two modes:
//  • proxy    — SSO_KEY is set: a reverse proxy signs people in and adds X-Sso-Key + Remote-User (it must overwrite
//               any client-sent values). Nothing is served without them.
//  • password — otherwise: one password, chosen on first visit. Choosing it needs the setup code printed in the
//               server log, so nobody who merely finds a fresh install can claim it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { get, run, DATA } from './db.js';
import { conf, save } from './settings.js';

const { SSO_KEY = '', SSO_USER = '' } = process.env;
export const mode = SSO_KEY ? 'proxy' : 'password';
const DAYS = 30;
const COOKIE = 'th_session';
const PW = '_password';
const scrypt = promisify(crypto.scrypt);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

run('CREATE TABLE IF NOT EXISTS auth_sessions (token TEXT PRIMARY KEY, expires TEXT NOT NULL)');

// The in-container command line (src/cli.js) authenticates with a token only someone with the data folder can read.
const cliToken = crypto.randomBytes(32).toString('hex');
const cliFile = path.join(DATA, '.cli-token');
fs.rmSync(cliFile, { force: true });
fs.writeFileSync(cliFile, cliToken, { mode: 0o600 });

const setupCode = crypto.randomBytes(5).toString('hex');
export const needsSetup = () => mode === 'password' && !conf(PW);
export function announce() {
  if (needsSetup()) console.log(`\n  First run: open the dashboard and enter this setup code to choose a password:  ${setupCode}\n`);
}

async function hash(password, salt = crypto.randomBytes(16)) {
  const k = await scrypt(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `${salt.toString('hex')}:${k.toString('hex')}`;
}
const verify = async (password, stored) => safeEq(await hash(password, Buffer.from(stored.split(':')[0], 'hex')), stored);
const checkNew = (p) => { if (typeof p !== 'string' || p.length < 10 || p.length > 200) throw bad('use a password of at least 10 characters'); return p; };

// Slow guessing down: after 5 wrong tries each further one waits longer (up to a minute).
let fails = 0, lockedUntil = 0;
// The try is counted before the slow hash runs, so a burst of parallel guesses can't slip past.
function throttle() {
  if (Date.now() < lockedUntil) throw bad(`too many tries — wait ${Math.ceil((lockedUntil - Date.now()) / 1000)} seconds`, 429);
  if (++fails >= 5) lockedUntil = Date.now() + Math.min(60, 2 ** (fails - 4)) * 1000;
}
const passed = () => { fails = 0; lockedUntil = 0; };
const failed = (msg) => { throw bad(msg, 403); };

const cookieOf = (req) => (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
const isHttps = (req) => req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
function startSession(req, res) {
  const token = crypto.randomBytes(32).toString('base64url');
  run('DELETE FROM auth_sessions WHERE expires < ?', new Date().toISOString());
  run('INSERT INTO auth_sessions VALUES (?,?)', sha(token), new Date(Date.now() + DAYS * 864e5).toISOString());
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: isHttps(req), maxAge: DAYS * 864e5, path: '/' });
}

/** The signed-in user's name, or null. */
export function user(req) {
  if (req.headers['x-cli-token'] && safeEq(req.headers['x-cli-token'], cliToken)) return 'cli';
  if (mode === 'proxy') {
    const key = req.headers['x-sso-key'], name = req.headers['remote-user'];
    if (!key || !name || !safeEq(key, SSO_KEY)) return null;
    return SSO_USER && !safeEq(name, SSO_USER) ? null : name;
  }
  const t = cookieOf(req);
  return t && conf(PW) && get('SELECT 1 FROM auth_sessions WHERE token=? AND expires > ?', sha(t), new Date().toISOString()) ? 'owner' : null;
}

/** Refuse writes that another website makes the browser send. */
export function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const { origin } = req.headers;
  let ok = req.headers['sec-fetch-site'] !== 'cross-site';
  if (origin) { try { ok = new URL(origin).host === req.headers.host; } catch { ok = false; } }
  return ok ? next() : res.status(403).json({ error: 'request came from another site' });
}

export async function setup(req, res) {
  if (!needsSetup()) throw bad('a password is already set', 409);
  throttle();
  if (!safeEq(String(req.body?.code || '').trim().toLowerCase(), setupCode)) failed('that setup code isn’t right — it’s in the server log');
  const h = await hash(checkNew(req.body?.password));
  if (!needsSetup()) throw bad('a password is already set', 409);
  save(PW, h); passed();
  startSession(req, res);
}
export async function login(req, res) {
  if (mode !== 'password' || needsSetup()) throw bad('no password has been set yet', 409);
  throttle();
  if (!(await verify(String(req.body?.password || '').slice(0, 200), conf(PW)))) failed('wrong password');
  passed();
  startSession(req, res);
}
export function logout(req, res) {
  const t = cookieOf(req);
  if (t) run('DELETE FROM auth_sessions WHERE token=?', sha(t));
  res.clearCookie(COOKIE, { path: '/' });
}
export async function changePassword(req, res) {
  if (mode !== 'password') throw bad('sign-in is handled by your reverse proxy');
  throttle();
  if (!(await verify(String(req.body?.current || '').slice(0, 200), conf(PW)))) failed('your current password isn’t right');
  passed();
  save(PW, await hash(checkNew(req.body?.password)));
  run('DELETE FROM auth_sessions'); // signs out every other browser
  startSession(req, res);
}
/** From the command line only: forget the password and go back to first-run setup. */
export function reset(req) {
  if (req.user !== 'cli') throw bad('only from the command line', 403);
  if (mode !== 'password') throw bad('sign-in is handled by your reverse proxy');
  save(PW, ''); run('DELETE FROM auth_sessions');
  return setupCode;
}
