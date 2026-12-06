// Regular sales updates: one schedule per show. At its time every platform is synced first, then the email goes out.
// People who get several shows at the same time get one email covering them all. A schedule stops after the show.
// Problems (a failed sync, a refused email) are only ever reported to the admin addresses.
import crypto from 'node:crypto';
import { all, run, tx, log } from './db.js';
import { dashboard } from './store.js';
import { listRecipients, mailEnabled, sendUpdate } from './updates.js';
import { syncAllAndWait } from './jobs.js';
import { sendAlert } from './alerts.js';
import { TZ } from './time.js';

// A show's id changes when listings are linked, so a schedule remembers the listings and finds their show each time.
run(`CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY, event_ids TEXT NOT NULL, freq TEXT NOT NULL, weekday INTEGER, time TEXT NOT NULL,
  recipients TEXT NOT NULL, gross INTEGER, platforms INTEGER, note TEXT, last_slot TEXT)`);

export const DEFAULTS = { freq: 'daily', weekday: 1, time: '08:00', recipients: [], gross: true, platforms: true, note: '' };
const LATE_MIN = 180; // after downtime, still send if it's no more than this late
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

const read = (r) => ({ ...r, event_ids: JSON.parse(r.event_ids), recipients: JSON.parse(r.recipients), gross: !!r.gross, platforms: !!r.platforms });
const rows = () => all('SELECT * FROM schedules ORDER BY id DESC').map(read);
const idsOf = (show) => [...show.platforms, ...show.ignored].map((p) => p.eventId);
const showOf = (s, shows) => shows.find((sh) => idsOf(sh).some((id) => s.event_ids.includes(id)));

export function clock(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
const weekdayOf = (date) => new Date(`${date}T12:00Z`).getUTCDay();
const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const onDay = (s, date) => s.freq === 'daily' || (s.freq === 'weekdays' ? ![0, 6].includes(weekdayOf(date)) : weekdayOf(date) === s.weekday);
export const isDue = (s, c) => onDay(s, c.date) && s.last_slot !== c.date && mins(c.time) >= mins(s.time) && mins(c.time) - mins(s.time) <= LATE_MIN;

function next(s, show, c) {
  for (let i = 0; i < 8; i++) {
    const date = new Date(Date.parse(`${c.date}T12:00Z`) + i * 864e5).toISOString().slice(0, 10);
    if (show.date && date > show.date) return null;
    if (onDay(s, date) && s.last_slot !== date && (i > 0 || isDue(s, c) || mins(c.time) < mins(s.time))) return { date, time: s.time };
  }
  return null;
}

/** { showId: schedule } for the dashboard. */
export function forShows(shows) {
  const c = clock(), people = new Set(listRecipients().map((p) => p.id)), out = {};
  for (const s of rows()) {
    const show = showOf(s, shows);
    if (!show || out[show.id]) continue;
    const recipients = s.recipients.filter((id) => people.has(id));
    out[show.id] = { freq: s.freq, weekday: s.weekday, time: s.time, recipients, gross: s.gross, platforms: s.platforms, note: s.note || '', next: recipients.length && !show.hidden ? next(s, show, c) : null };
  }
  return out;
}

const allShows = () => dashboard({ includePast: true, includeHidden: true });
function removeFor(show) { for (const s of rows()) if (s.event_ids.some((id) => idsOf(show).includes(id))) run('DELETE FROM schedules WHERE id=?', s.id); }

export function save(showId, b) {
  const show = allShows().find((s) => s.id === showId);
  if (!show) throw bad('no such show', 404);
  if (show.past) throw bad('this show has already happened');
  const freq = ['daily', 'weekdays', 'weekly'].includes(b.freq) ? b.freq : 'daily';
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time || '') ? b.time : null;
  if (!time) throw bad('pick a time');
  const known = new Set(listRecipients().map((p) => p.id));
  const recipients = [...new Set((b.recipients || []).map(Number))].filter((id) => known.has(id));
  if (!recipients.length) throw bad('pick at least one person to send to');
  if (recipients.length > 50) throw bad('that’s more than 50 people');
  const c = clock();
  const sentToday = rows().some((s) => s.last_slot === c.date && s.event_ids.some((id) => idsOf(show).includes(id)));
  tx(() => {
    removeFor(show);
    // Set after today's time has passed → starts next time, rather than sending straight away.
    run('INSERT INTO schedules (event_ids,freq,weekday,time,recipients,gross,platforms,note,last_slot) VALUES (?,?,?,?,?,?,?,?,?)', JSON.stringify(idsOf(show)), freq,
      Math.min(6, Math.max(0, Math.round(Number(b.weekday) || 0))), time, JSON.stringify(recipients), b.gross === false ? 0 : 1, b.platforms === false ? 0 : 1, String(b.note || '').trim().slice(0, 4000), sentToday || mins(c.time) >= mins(time) ? c.date : null);
  });
}
export function remove(showId) {
  const show = allShows().find((s) => s.id === showId);
  if (!show) throw bad('no such show', 404);
  removeFor(show);
}

// ---------- sending ----------
const dueNow = (c) => {
  const shows = dashboard({});
  return rows().filter((s) => isDue(s, c)).map((s) => ({ s, show: showOf(s, shows) })).filter((x) => x.show);
};

/** One email per person per set of options: [{showIds, recipientIds, gross, platforms, note}]. */
export function bundle(due) {
  const perPerson = new Map();
  for (const { s, show } of due) for (const r of s.recipients) {
    const k = JSON.stringify([r, s.gross, s.platforms, s.note || '']);
    perPerson.set(k, (perPerson.get(k) || new Set()).add(show.id));
  }
  const out = new Map();
  for (const [k, shows] of perPerson) {
    const [r, gross, platforms, note] = JSON.parse(k), showIds = [...shows].sort();
    const key = JSON.stringify([showIds, gross, platforms, note]);
    if (!out.has(key)) out.set(key, { showIds, recipientIds: [], gross, platforms, note });
    out.get(key).recipientIds.push(r);
  }
  return [...out.values()];
}

let busy = false;
export async function tick({ sync = syncAllAndWait, send = sendUpdate, now = () => new Date() } = {}) {
  const at = clock(now()), day = at.date; // the sync can run past midnight, so stick to the time it started
  if (busy || !dueNow(at).length) return 0;
  busy = true;
  try {
    if (mailEnabled()) { log('updates', 'info', 'scheduled update: syncing first'); await sync(); }
    // Read again: a schedule may have been changed or switched off while the sync ran.
    const due = dueNow(at);
    const known = new Set(listRecipients().map((p) => p.id));
    for (const { s } of due) { run('UPDATE schedules SET last_slot=? WHERE id=?', day, s.id); s.recipients = s.recipients.filter((id) => known.has(id)); }
    let sent = 0;
    for (const b of bundle(due)) {
      const key = `hub-${day}-${crypto.createHash('sha256').update(JSON.stringify([b, due.map((x) => [x.s.id, x.s.time])])).digest('hex').slice(0, 32)}`;
      try { const r = await send(b, key); sent += r.sent; log('updates', 'info', `scheduled "${r.subject}" sent to ${r.sent}`); }
      catch (e) { log('updates', 'error', `scheduled update failed: ${e.message}`); await sendAlert('a scheduled sales update wasn’t sent', [e.message, 'It won’t be retried today. You can send it by hand from the dashboard.']); }
    }
    return sent;
  } finally { busy = false; }
}
export function start() { setInterval(() => tick().catch((e) => console.error('[schedules]', e)), 30000); }
