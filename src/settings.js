// Keys and logins entered on the Settings page. Each value is sealed with AES-256-GCM in the settings table.
// The sealing key is data/secret.key (0600, created on first run) or SETTINGS_KEY from the environment, so a copy
// of the database alone doesn't reveal anything; a copy of the whole data folder does.
// A value saved here wins over the environment variable of the same name; .env keeps working as the fallback.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, run, DATA } from './db.js';

run('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)');

function sealingKey() {
  if (process.env.SETTINGS_KEY) return crypto.createHash('sha256').update(process.env.SETTINGS_KEY).digest();
  const file = path.join(DATA, 'secret.key');
  try { fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  if (k.length !== 32) throw new Error(`${file} is damaged — restore it from a backup, or delete it and enter your keys again`);
  return k;
}
const KEY = sealingKey();

function seal(name, value) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv).setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(value, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function unseal(name, blob) {
  const b = Buffer.from(blob, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12)).setAAD(Buffer.from(name));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

const saved = new Map();
for (const r of all('SELECT key, value FROM settings')) {
  try { saved.set(r.key, unseal(r.key, r.value)); } catch { console.error(`[settings] couldn't decrypt ${r.key} — enter it again on the Settings page`); }
}

/** Effective value: saved on the Settings page, else the environment. A value saved as '' is deliberately blank. */
export const conf = (k) => String((saved.has(k) ? saved.get(k) : process.env[k]) || '').trim();
export const origin = (k) => (!conf(k) ? null : saved.has(k) ? 'settings' : 'env');
export function save(k, value) {
  const v = String(value ?? '');
  run('INSERT OR REPLACE INTO settings VALUES (?,?,?)', k, seal(k, v), new Date().toISOString());
  saved.set(k, v);
}
export function forget(k) { run('DELETE FROM settings WHERE key=?', k); saved.delete(k); }
