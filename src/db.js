// SQLite store (Node's built-in node:sqlite — no native deps). Single writer: the web process.
// Workers (src/runner.js) never touch the DB; they hand normalised results back over IPC.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA = process.env.DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA, { recursive: true });

export const db = new DatabaseSync(path.join(DATA, 'ticketing.sqlite'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,            -- '<source>:<external_id>' (csv rows: '<source>:csv:<slug>')
  source TEXT NOT NULL,           -- dice | gigantic | seetickets | wegottickets | other
  origin TEXT NOT NULL,           -- sync | csv
  external_id TEXT NOT NULL,
  name TEXT, venue TEXT, city TEXT,
  starts_at TEXT,                 -- local 'YYYY-MM-DDTHH:MM' when known
  date TEXT,                      -- local 'YYYY-MM-DD'
  capacity INTEGER, sold INTEGER, gross INTEGER, currency TEXT,
  status TEXT, url TEXT,
  has_orders INTEGER DEFAULT 0,   -- 1 when order-level rows exist (exact 24h/7d + velocity)
  first_seen TEXT, updated_at TEXT, missing_since TEXT
);
CREATE TABLE IF NOT EXISTS snapshots (event_id TEXT NOT NULL, ts TEXT NOT NULL, sold INTEGER, gross INTEGER, PRIMARY KEY (event_id, ts));
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, ts TEXT NOT NULL, qty INTEGER NOT NULL, gross INTEGER);
CREATE INDEX IF NOT EXISTS orders_event_ts ON orders (event_id, ts);
CREATE TABLE IF NOT EXISTS links (event_id TEXT PRIMARY KEY, group_id TEXT NOT NULL);   -- manual grouping ('solo:<id>' = forced alone)
CREATE TABLE IF NOT EXISTS show_meta (group_id TEXT PRIMARY KEY, name TEXT, hidden INTEGER DEFAULT 0, capacity INTEGER);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, state TEXT, detail TEXT,
  last_attempt TEXT, last_ok TEXT, last_error TEXT, error_count INTEGER DEFAULT 0,
  count INTEGER, duration_ms INTEGER, alerted_state TEXT
);
CREATE TABLE IF NOT EXISTS log (ts TEXT, source TEXT, level TEXT, msg TEXT);
`);

// Promoter rebate / kick-back per listing (pence) — the promoter's own income, kept apart from face-value gross.
if (!db.prepare('PRAGMA table_info(events)').all().some((c) => c.name === 'rebate')) db.exec('ALTER TABLE events ADD COLUMN rebate INTEGER');

export const all = (sql, ...p) => db.prepare(sql).all(...p);
export const get = (sql, ...p) => db.prepare(sql).get(...p);
export const run = (sql, ...p) => db.prepare(sql).run(...p);
let depth = 0; // re-entrant: an inner tx() joins the outer transaction
export function tx(fn) {
  if (depth) { depth++; try { return fn(); } finally { depth--; } }
  db.exec('BEGIN'); depth = 1;
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } finally { depth = 0; }
}

export function log(source, level, msg) {
  run('INSERT INTO log VALUES (?,?,?,?)', new Date().toISOString(), source, level, String(msg).slice(0, 2000));
  run("DELETE FROM log WHERE ts < ?", new Date(Date.now() - 30 * 864e5).toISOString());
  (level === 'error' ? console.error : console.log)(`[${source}] ${msg}`);
}
