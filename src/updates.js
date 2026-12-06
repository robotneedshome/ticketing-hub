// Sales updates: keep a list of people (band, agent, promoter…) and email some of them a summary of some shows, by hand
// or on a schedule you set per show (schedules.js). One email per recipient, so nobody sees anyone else's address.
// Replies go to the first admin address (ALERT_EMAIL). Rebates and projections are never included.
import { all, get, run, tx } from './db.js';
import { dashboard } from './store.js';
import { admins } from './alerts.js';
import { conf } from './settings.js';
import { TZ } from './time.js';

const DRY = process.env.MAIL_DRY_RUN === '1';
const FROM = () => conf('UPDATE_FROM') || conf('ALERT_FROM');
export const mailEnabled = () => DRY || !!(conf('RESEND_API_KEY') && FROM());

run(`CREATE TABLE IF NOT EXISTS recipients (id INTEGER PRIMARY KEY, name TEXT, email TEXT NOT NULL UNIQUE COLLATE NOCASE, added TEXT, last_sent TEXT)`);
run(`CREATE TABLE IF NOT EXISTS sends (ts TEXT, subject TEXT, shows TEXT, recipients TEXT, ok INTEGER, error TEXT)`);

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[a-z]{2,}$/i;

export const listRecipients = () => all('SELECT id, name, email, last_sent AS lastSent FROM recipients ORDER BY COALESCE(NULLIF(name,\'\'), email) COLLATE NOCASE');
export function addRecipient({ name, email }) {
  email = String(email || '').trim(); name = String(name || '').trim().slice(0, 80);
  if (!EMAIL.test(email) || email.length > 200) throw bad('that doesn’t look like an email address');
  const cur = get('SELECT id FROM recipients WHERE email=?', email);
  if (cur) { if (name) run('UPDATE recipients SET name=? WHERE id=?', name, cur.id); return cur.id; }
  return Number(run('INSERT INTO recipients (name, email, added) VALUES (?,?,?)', name, email, new Date().toISOString()).lastInsertRowid);
}
export const removeRecipient = (id) => run('DELETE FROM recipients WHERE id=?', Number(id));
export const lastSends = () => all('SELECT ts, subject, shows, recipients, ok, error FROM sends ORDER BY ts DESC LIMIT 10')
  .map((s) => ({ ...s, shows: JSON.parse(s.shows || '[]'), recipients: JSON.parse(s.recipients || '[]') }));

// ---------- the email ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const nf = new Intl.NumberFormat('en-GB');
const money = (p, cur) => new Intl.NumberFormat('en-GB', { style: 'currency', currency: cur || 'GBP', maximumFractionDigits: Math.abs(p) >= 100000 ? 0 : 2 }).format((p || 0) / 100);
const longDate = (d, t) => d ? new Date(`${d}T12:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) + (t && t.length > 10 ? `, ${t.slice(11, 16)}` : '') : 'Date TBC';

function pickShows(ids) {
  const all = dashboard({ includePast: true, includeHidden: true });
  const shows = ids.map((id) => all.find((s) => s.id === id)).filter(Boolean);
  if (!shows.length) throw bad('pick at least one show');
  return shows.sort((a, b) => String(a.date || '9').localeCompare(String(b.date || '9')));
}

/** "Venue figure from 29 Nov": say so when part of the total is more than a day old (box-office reports, a failed sync). */
function olderFigures(s) {
  if (s.past) return null;
  const day = (ts) => new Date(ts).toLocaleDateString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });
  const old = s.platforms.map((p) => ({ label: p.label, ts: p.source === 'venue' ? get('SELECT MAX(ts) ts FROM snapshots WHERE event_id=?', p.eventId)?.ts : p.updatedAt })).filter((p) => p.ts && Date.now() - Date.parse(p.ts) > 864e5);
  return old.length ? old.map((p) => `${p.label} figure from ${day(p.ts)}`).join(' · ') : null;
}

export function compose({ showIds = [], subject = '', note = '', gross = true, platforms = true }) {
  const shows = pickShows([...new Set(showIds.map(String))].slice(0, 60));
  const subj = String(subject || '').trim().slice(0, 150) || (shows.length === 1 ? `Ticket update: ${shows[0].name}` : `Ticket update: ${shows.length} shows`);
  const msg = String(note || '').trim().slice(0, 4000);
  const asOf = new Date().toLocaleString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  const lines = (s) => {
    const pct = s.capacity ? Math.round((s.sold / s.capacity) * 100) : null;
    const approx = s.approx ? 'about ' : '';
    return {
      sold: `${nf.format(s.sold)}${s.capacity ? ` of ${nf.format(s.capacity)} (${pct}%)` : ''}`,
      remaining: s.capacity && s.capacity > s.sold ? `${nf.format(s.capacity - s.sold)} left` : s.capacity ? 'Sold out' : null,
      recent: s.past ? null : `${approx}+${nf.format(s.d1)} in the last 24 hours · ${approx}+${nf.format(s.d7)} in the last 7 days`,
      gross: gross && s.gross ? `${money(s.gross, s.currency)} gross (face value)` : null,
      split: platforms && s.platforms.length > 1 ? s.platforms.map((p) => `${p.label} ${nf.format(p.sold ?? 0)}`).join(' · ') : null,
      pct, older: olderFigures(s),
    };
  };

  const text = [
    msg, msg ? '' : null,
    ...shows.flatMap((s) => {
      const l = lines(s);
      return [`${s.name}`, `${longDate(s.date, s.startsAt)}${s.venue ? ` · ${s.venue}` : ''}`, `Sold: ${l.sold}${l.remaining ? ` · ${l.remaining}` : ''}`, l.recent, l.gross, l.split ? `By platform: ${l.split}` : null, l.older, ''];
    }),
    `Figures as of ${asOf}.`,
  ].filter((x) => x !== null).join('\n');

  const card = (s) => {
    const l = lines(s);
    const bar = l.pct != null ? `<div style="height:6px;background:#e6e6e3;border-radius:3px;margin:8px 0 6px;overflow:hidden"><div style="height:6px;width:${Math.min(100, l.pct)}%;background:#1f1f1e;border-radius:3px"></div></div>` : '';
    const row = (t, strong) => t ? `<div style="font-size:14px;color:${strong ? '#1f1f1e' : '#5f5e5a'};margin-top:3px">${esc(t)}</div>` : '';
    return `<div style="border:1px solid #e0dfdb;border-radius:10px;padding:14px 16px;margin:0 0 12px">
      <div style="font-size:16px;font-weight:600;color:#1f1f1e">${esc(s.name)}</div>
      <div style="font-size:13px;color:#5f5e5a;margin-top:2px">${esc(longDate(s.date, s.startsAt))}${s.venue ? ` · ${esc(s.venue)}` : ''}</div>
      <div style="font-size:22px;font-weight:600;color:#1f1f1e;margin-top:10px">${esc(l.sold)} <span style="font-size:14px;font-weight:400;color:#5f5e5a">sold${l.remaining ? ` · ${esc(l.remaining)}` : ''}</span></div>
      ${bar}${row(l.recent)}${row(l.gross, true)}${row(l.split ? `By platform: ${l.split}` : null)}${l.older ? `<div style="font-size:12px;color:#8a8984;margin-top:5px">${esc(l.older)}</div>` : ''}
    </div>`;
  };
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f6f6f4">
<div style="max-width:560px;margin:0 auto;padding:20px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f1f1e">
  ${msg ? `<div style="font-size:15px;line-height:1.5;white-space:pre-wrap;margin:0 0 16px">${esc(msg)}</div>` : ''}
  ${shows.map(card).join('')}
  <div style="font-size:12px;color:#8a8984;margin-top:6px">Figures as of ${esc(asOf)}, combined across ticket platforms.</div>
</div></body></html>`;
  return { subject: subj, text, html, shows };
}

/** With `key` (scheduled sends) a failed request is retried; Resend ignores a repeat of a key it has already accepted. */
export async function sendUpdate(body, key = null) {
  const ids = [...new Set((body.recipientIds || []).map(Number))];
  const people = ids.map((id) => get('SELECT * FROM recipients WHERE id=?', id)).filter(Boolean);
  if (!people.length) throw bad('pick at least one person to send to');
  if (people.length > 50) throw bad('that’s more than 50 people — send in smaller batches');
  if (!mailEnabled()) throw bad('email isn’t set up yet — add it on the Settings page');
  const mail = compose(body);
  const to = (p) => (p.name ? `${p.name.replace(/[<>"]/g, '')} <${p.email}>` : p.email);
  const payload = people.map((p) => ({ from: FROM(), to: [to(p)], subject: mail.subject, text: mail.text, html: mail.html, ...(admins().length ? { reply_to: admins()[0] } : {}) }));
  let ok = false, error = null;
  if (DRY) { console.log('[updates] DRY RUN', JSON.stringify(payload.map((p) => ({ to: p.to, subject: p.subject })))); ok = true; }
  else for (let attempt = 0; attempt < (key ? 4 : 1) && !ok; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 5000 * 3 ** attempt));
    let retry = true;
    try {
      const res = await fetch('https://api.resend.com/emails/batch', {
        method: 'POST', headers: { Authorization: `Bearer ${conf('RESEND_API_KEY')}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(30000),
      });
      ok = res.ok;
      retry = res.status === 429 || res.status >= 500;
      error = ok ? null : `Resend ${res.status}: ${(await res.text()).slice(0, 300)}`;
    } catch (e) { error = e.message; }
    if (!retry) break;
  }
  const now = new Date().toISOString();
  tx(() => {
    run('INSERT INTO sends VALUES (?,?,?,?,?,?)', now, mail.subject, JSON.stringify(mail.shows.map((s) => s.name)), JSON.stringify(people.map((p) => p.name || p.email)), ok ? 1 : 0, error);
    if (ok) for (const p of people) run('UPDATE recipients SET last_sent=? WHERE id=?', now, p.id);
  });
  if (!ok) throw Object.assign(new Error(`sending failed — ${error}`), { status: 502 });
  return { sent: people.length, subject: mail.subject };
}
