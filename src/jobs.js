// Scheduling + the worker queue. API sources (DICE) run whenever due; browser sources run one at a time so
// at most one Chromium exists, and only while a sync is running.
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { get, run, log } from './db.js';
import { DATA } from './db.js';
import { conf, save, forget } from './settings.js';
import { SOURCES, byId, configured, enabled, missing, workerEnv } from './sources/index.js';
import { applySync, lastOrderTs } from './store.js';
import { sendAlert } from './alerts.js';

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runner.js');
const running = new Map(); // source → { child, startedAt, prompt }
const queue = [];          // browser jobs waiting: { id, opts }

export function sourceRow(id) {
  return get('SELECT * FROM sources WHERE id=?', id) || { id, state: null, error_count: 0 };
}
function setSource(id, patch) {
  const cur = sourceRow(id);
  const n = { ...cur, ...patch };
  run('INSERT OR REPLACE INTO sources (id,state,detail,last_attempt,last_ok,last_error,error_count,count,duration_ms,alerted_state) VALUES (?,?,?,?,?,?,?,?,?,?)',
    id, n.state ?? null, n.detail ?? null, n.last_attempt ?? null, n.last_ok ?? null, n.last_error ?? null, n.error_count ?? 0, n.count ?? null, n.duration_ms ?? null, n.alerted_state ?? null);
}

/** Email once per new problem: needs a code, needs a re-login, or 2+ consecutive failures. Clears on success. */
async function maybeAlert(id, kind, lines) {
  const row = sourceRow(id);
  if (row.alerted_state === kind) return;
  setSource(id, { alerted_state: kind });
  await sendAlert(`${byId[id].label}: ${{ code: 'login code needed', login: 'needs you to log in again', error: 'sync failing' }[kind]}`, lines);
}

export function status() {
  return SOURCES.map((s) => {
    const r = sourceRow(s.id);
    const interval = s.intervalMin();
    const job = running.get(s.id);
    const isConfigured = configured(s);
    const ageMin = r.last_ok ? (Date.now() - Date.parse(r.last_ok)) / 60000 : null;
    return {
      id: s.id, label: s.label, kind: s.kind, configured: isConfigured, enabled: enabled(s), missing: missing(s), intervalMin: interval,
      state: job ? (job.prompt ? 'awaiting_code' : 'running') : queue.some((q) => q.id === s.id) ? 'queued' : !isConfigured ? 'unconfigured' : r.state || 'pending',
      prompt: job?.prompt || null, detail: r.detail, lastAttempt: r.last_attempt, lastOk: r.last_ok, lastError: r.last_error,
      errorCount: r.error_count, count: r.count, durationMs: r.duration_ms,
      stale: isConfigured && (ageMin === null ? !!r.last_attempt : ageMin > interval * 3),
    };
  });
}

export function enqueue(id, opts = {}) {
  const s = byId[id];
  if (!s) throw Object.assign(new Error('unknown source'), { status: 404 });
  if (!configured(s)) throw Object.assign(new Error(`${s.label} isn't connected — add it on the Settings page`), { status: 400 });
  if (running.has(id) || queue.some((q) => q.id === id)) return 'already';
  if (s.kind === 'api') start(id, opts);
  else { queue.push({ id, opts }); pump(); }
  return 'queued';
}

function pump() {
  const busy = [...running.keys()].some((k) => byId[k].kind === 'browser');
  if (busy || !queue.length) return;
  const { id, opts } = queue.shift();
  start(id, opts);
}

const HISTORY = '2'; // raise this when an update needs every show read again
function start(id, opts) {
  const s = byId[id];
  const startedAt = Date.now();
  // The first sync of an account (and one after an update that needs it) reads its whole history: past shows are what
  // the projections learn from. After that, only shows from the last 180 days are re-read.
  const full = !!conf(`_full_${id}`) || conf(`_history_${id}`) !== HISTORY;
  const input = { recon: !!opts.recon, ordersSince: null, eventsSince: full ? null : new Date(Date.now() - 180 * 864e5).toISOString() };
  const last = full ? null : lastOrderTs(id);
  if (last) input.ordersSince = new Date(Date.parse(last) - 2 * 864e5).toISOString();
  setSource(id, { last_attempt: new Date().toISOString() });
  log(id, 'info', `sync started${opts.recon ? ' (recon)' : ''}${opts.manual ? ' (manual)' : ''}`);
  const child = fork(RUNNER, [id], {
    env: { ...workerEnv(s), RUNNER_INPUT: JSON.stringify(input) },
    execArgv: ['--max-old-space-size=192', '--disable-warning=ExperimentalWarning'],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const job = { child, startedAt, prompt: null, done: false };
  running.set(id, job);
  const finish = (patch) => {
    if (job.done) return;
    job.done = true;
    running.delete(id);
    setSource(id, { ...patch, duration_ms: Date.now() - startedAt });
    pump();
  };
  child.on('message', async (m) => {
    if (m.type === 'log') log(id, 'info', m.msg);
    else if (m.type === 'need-code') {
      job.prompt = m.prompt;
      log(id, 'warn', `waiting for a login code: ${m.prompt}`);
      await maybeAlert(id, 'code', [`${s.label} asked for a one-time login code.`, 'Open Settings on the ticketing dashboard and type the code into the box for that platform within 15 minutes.']);
    } else if (m.type === 'result') {
      try {
        if (m.result.recon) { log(id, 'info', 'recon finished — pages saved in data/debug'); finish({ state: 'recon', detail: 'recon pages saved' }); return; }
        const n = applySync(id, m.result, input.eventsSince);
        log(id, 'info', `ok — ${n} events`);
        if (full) { forget(`_full_${id}`); save(`_history_${id}`, HISTORY); }
        finish({ state: 'ok', detail: null, last_ok: new Date().toISOString(), last_error: null, error_count: 0, count: n, alerted_state: null });
      } catch (e) {
        log(id, 'error', `storing results failed: ${e.message}`);
        finish({ state: 'error', last_error: `storing results failed: ${e.message}`, error_count: sourceRow(id).error_count + 1 });
      }
    } else if (m.type === 'error') {
      const count = sourceRow(id).error_count + 1;
      log(id, 'error', m.message);
      finish({ state: m.needsLogin ? 'needs_login' : 'error', last_error: m.message, error_count: count });
      if (m.needsLogin) await maybeAlert(id, 'login', [`${s.label} sync stopped: ${m.message}`, 'Scheduled syncs for it are paused until you press "Try again" or update its details on the Settings page.']);
      else if (count >= 2) await maybeAlert(id, 'error', [`${s.label} has failed ${count} times in a row.`, `Last error: ${m.message}`, 'Its figures on the dashboard are from the last good sync (marked stale).']);
    }
  });
  child.on('exit', (code) => {
    if (!job.done) { log(id, 'error', `worker exited (${code}) without a result`); finish({ state: 'error', last_error: `worker exited (${code}) without a result`, error_count: sourceRow(id).error_count + 1 }); }
  });
}

/** Sync every working platform and wait for it, for up to maxMs. Ones stuck on a login don't hold things up. */
export async function syncAllAndWait(maxMs = 10 * 60000) {
  const ids = SOURCES.filter((s) => configured(s) && sourceRow(s.id).state !== 'needs_login').map((s) => s.id);
  for (const id of ids) enqueue(id);
  const until = Date.now() + maxMs;
  const busy = () => ids.some((id) => (running.has(id) && !running.get(id).prompt) || (queue.some((q) => q.id === id) && ![...running.values()].some((j) => j.prompt)));
  while (busy() && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
}

/** New credentials: forget the old login and its errors, then fetch the account from scratch. */
export function assertIdle(id) { if (running.has(id)) throw Object.assign(new Error(`${byId[id].label} is syncing — try again in a minute`), { status: 409 }); }
export function reconnect(id) {
  assertIdle(id);
  fs.rmSync(path.join(DATA, 'profiles', id), { recursive: true, force: true });
  fs.rmSync(path.join(DATA, 'sessions', `${id}.json`), { force: true });
  save(`_full_${id}`, '1');
  setSource(id, { state: null, last_error: null, error_count: 0, alerted_state: null });
  if (configured(byId[id])) enqueue(id, { manual: true });
}

export function submitCode(id, code) {
  const job = running.get(id);
  if (!job?.prompt) throw Object.assign(new Error(`${byId[id]?.label || id} isn't waiting for a code`), { status: 409 });
  job.prompt = null;
  job.child.send({ type: 'code', code: String(code).trim().slice(0, 32) });
}

/** Every minute: start anything due. Sources needing a login stay paused until someone presses Try again. */
export function startScheduler() {
  const tick = () => {
    for (const s of SOURCES) {
      if (!configured(s) || running.has(s.id) || queue.some((q) => q.id === s.id)) continue;
      const r = sourceRow(s.id);
      if (r.state === 'needs_login') continue;
      const due = !r.last_attempt || Date.now() - Date.parse(r.last_attempt) >= s.intervalMin() * 60000;
      if (due) enqueue(s.id);
    }
  };
  // Nothing was running when the process started — clear any stale in-flight state from a previous container.
  for (const s of SOURCES) if (['running', 'queued', 'awaiting_code'].includes(sourceRow(s.id).state)) setSource(s.id, { state: 'error', last_error: 'interrupted by a restart' });
  setTimeout(tick, 15000);
  setInterval(tick, 60000);
}
