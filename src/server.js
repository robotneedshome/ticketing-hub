// Self-hosted ticket-sales hub: dashboard, JSON API and the sync scheduler.
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, log } from './db.js';
import { PLATFORMS, byId } from './sources/index.js';
import * as store from './store.js';
import * as jobs from './jobs.js';
import * as auth from './auth.js';
import { describeSettings, updateSettings } from './settings-page.js';
import { importCsv } from './csv.js';
import { alertsEnabled, sendAlert } from './alerts.js';
import * as updates from './updates.js';
import * as schedules from './schedules.js';
import { projections } from './projection.js';
import { TZ } from './time.js';

const { PORT = 8080 } = process.env;
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => { res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' }); next(); });

const wrap = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => { if (!e.status) console.error('[api]', req.method, req.path, e); res.status(e.status || 500).json({ error: e.message }); });
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

// ---------- open to anyone: health, and (password mode only) the sign-in page ----------
app.get('/healthz', (req, res) => res.json({ ok: true, sources: jobs.status().map((s) => ({ id: s.id, state: s.state, lastOk: s.lastOk, stale: s.stale })) }));
app.get('/favicon.svg', (req, res) => res.sendFile(path.join(PUBLIC, 'favicon.svg')));
app.use(auth.sameOrigin);
if (auth.mode === 'password') {
  for (const [url, file] of [['/login', 'login.html'], ['/login.js', 'login.js'], ['/theme.js', 'theme.js'], ['/styles.css', 'styles.css']]) app.get(url, (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(PUBLIC, file)));
  const json = express.json({ limit: '4kb' });
  app.get('/api/auth', (req, res) => res.json({ setup: auth.needsSetup() }));
  app.post('/api/auth/setup', json, wrap(async (req, res) => { await auth.setup(req, res); res.json({ ok: true }); }));
  app.post('/api/auth/login', json, wrap(async (req, res) => { await auth.login(req, res); res.json({ ok: true }); }));
}

// ---------- everything below needs a signed-in user ----------
app.use((req, res, next) => {
  req.user = auth.user(req);
  if (req.user) return next();
  if (auth.mode === 'password' && req.method === 'GET' && !req.path.startsWith('/api/')) return res.redirect('/login');
  res.status(401).json({ error: 'sign in first' });
});
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use((req, res, next) => (req.path === '/api/upload' ? next() : express.json({ limit: '1mb' })(req, res, next)));
app.use(express.static(PUBLIC, { index: 'index.html', extensions: ['html'], setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

app.post('/api/auth/logout', wrap((req, res) => { auth.logout(req, res); res.json({ ok: true }); }));
app.post('/api/auth/password', wrap(async (req, res) => { await auth.changePassword(req, res); res.json({ ok: true }); }));
app.post('/api/auth/reset', wrap((req, res) => res.json({ code: auth.reset(req) })));
app.get('/api/settings', wrap((req, res) => res.json({ auth: auth.mode, groups: describeSettings() })));
app.post('/api/settings/:group', wrap((req, res) => { updateSettings(req.params.group, req.body || {}); res.json({ auth: auth.mode, groups: describeSettings() }); }));

app.get('/api/state', wrap((req, res) => {
  const shows = store.dashboard({ includePast: req.query.past === '1', includeHidden: req.query.hidden === '1' });
  const projected = projections(shows), scheduled = schedules.forShows(shows);
  for (const s of shows) { s.projection = projected[s.id] || null; s.schedule = scheduled[s.id] || null; }
  const upcoming = shows.filter((s) => !s.past);
  const sum = (f) => upcoming.reduce((a, s) => a + (f(s) || 0), 0);
  res.json({
    generatedAt: new Date().toISOString(), user: req.user, tz: TZ, alerts: alertsEnabled(), platforms: PLATFORMS, scheduleDefaults: schedules.DEFAULTS,
    sources: jobs.status(), shows,
    totals: { shows: upcoming.length, sold: sum((s) => s.sold), gross: sum((s) => s.gross), rebate: sum((s) => s.rebate), d1: sum((s) => s.d1), d7: sum((s) => s.d7), d1Gross: sum((s) => s.d1Gross), d7Gross: sum((s) => s.d7Gross) },
  });
}));

app.get('/api/shows/:id/series', wrap((req, res) => {
  const s = store.series(req.params.id);
  if (!s) throw Object.assign(new Error('no such show'), { status: 404 });
  res.json(s);
}));

app.post('/api/sync', wrap((req, res) => {
  const ids = req.body?.source ? [req.body.source] : jobs.status().filter((s) => s.configured && s.state !== 'needs_login').map((s) => s.id);
  const out = {};
  for (const id of ids) { try { out[id] = jobs.enqueue(id, { manual: true, recon: !!req.body?.recon }); } catch (e) { out[id] = e.message; } }
  res.json({ ok: true, queued: out });
}));
app.post('/api/sources/:id/code', wrap((req, res) => {
  const code = String(req.body?.code || '').trim();
  if (!/^[A-Za-z0-9-]{3,32}$/.test(code)) throw bad('that doesn’t look like a login code');
  jobs.submitCode(req.params.id, code);
  res.json({ ok: true });
}));
app.get('/api/sources/:id/log', wrap((req, res) => {
  if (!byId[req.params.id]) throw Object.assign(new Error('unknown source'), { status: 404 });
  res.json(all('SELECT ts, level, msg FROM log WHERE source=? ORDER BY ts DESC LIMIT 60', req.params.id));
}));

app.post('/api/link', wrap((req, res) => {
  const ids = (req.body?.eventIds || []).map(String);
  if (ids.length < 2) throw bad('pick at least two listings to link');
  res.json({ ok: true, group: store.linkEvents(ids) });
}));
app.post('/api/unlink', wrap((req, res) => { store.unlinkEvent(String(req.body?.eventId)); res.json({ ok: true }); }));
app.post('/api/relink-auto', wrap((req, res) => { store.resetLink(String(req.body?.eventId)); res.json({ ok: true }); }));
app.post('/api/shows/:id/meta', wrap((req, res) => { store.setShowMeta(req.params.id, req.body || {}); res.json({ ok: true }); }));
app.post('/api/shows/:id/schedule', wrap((req, res) => { schedules.save(req.params.id, req.body || {}); res.json({ ok: true }); }));
app.delete('/api/shows/:id/schedule', wrap((req, res) => { schedules.remove(req.params.id); res.json({ ok: true }); }));
app.post('/api/shows/:id/venue-report', wrap((req, res) => res.json({ ok: true, ...store.addVenueReport(req.params.id, req.body || {}) })));
app.get('/api/events/:id/venue-reports', wrap((req, res) => res.json(store.venueReports(req.params.id))));
app.delete('/api/events/:id/venue-reports', wrap((req, res) => { store.deleteVenueReport(req.params.id, String(req.query.ts || '')); res.json({ ok: true }); }));
app.delete('/api/events/:id', wrap((req, res) => {
  const e = all('SELECT origin FROM events WHERE id=?', req.params.id)[0];
  if (!e) throw Object.assign(new Error('no such listing'), { status: 404 });
  if (e.origin === 'sync') throw bad('only CSV-imported or manual listings can be deleted (synced ones come back on the next sync)');
  store.deleteEvent(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/upload', express.text({ type: () => true, limit: '8mb' }), wrap((req, res) => {
  const source = String(req.query.source || '');
  if (!PLATFORMS.some((p) => p.id === source)) throw bad('pick which platform the CSV came from');
  // Either an existing show (its name/date/venue fill in for files without Event/Date columns, and the
  // import is pinned into that show), or a new event typed on the form.
  const show = req.query.show ? store.findShow(String(req.query.show)) : null;
  if (req.query.show && !show) throw bad('that show no longer exists — reload the page');
  const defaults = show ? { defaultName: show.name, defaultDate: show.date || '', defaultVenue: show.venue || '' }
    : { defaultName: req.query.name || '', defaultDate: req.query.date || '', defaultVenue: req.query.venue || '' };
  const parsed = importCsv(String(req.body || ''), defaults);
  let group = null;
  if (show) {
    if (parsed.events.length !== 1) throw bad(`this file has ${parsed.events.length} events in it — choose "New event / events named in the file" instead of a single show`);
    // Re-uploading for a show replaces that platform's earlier CSV figures there rather than adding a second listing.
    const prev = show.platforms.concat(show.ignored).find((p) => p.source === source && p.origin === 'csv');
    if (prev) {
      const ext = prev.eventId.split(':').slice(2).join(':');
      for (const o of parsed.orders) o.eventExternalId = ext;
      parsed.events[0].externalId = ext;
    }
  }
  const ids = store.applyCsv(source, parsed);
  if (show) group = store.pinIntoShow(show, ids[0]);
  log('csv', 'info', `${source} upload${show ? ` for "${show.name}"` : ''}: ${ids.length} events; columns used ${JSON.stringify(parsed.columns)}; header ${JSON.stringify(parsed.header)}`);
  res.json({ ok: true, events: ids.length, orders: parsed.orders.length, orderLevel: parsed.orderLevel, columns: parsed.columns, group });
}));

// ---------- sales updates ----------
app.get('/api/recipients', wrap((req, res) => res.json({ recipients: updates.listRecipients(), sends: updates.lastSends(), mail: updates.mailEnabled() })));
app.post('/api/recipients', wrap((req, res) => res.json({ ok: true, id: updates.addRecipient(req.body || {}) })));
app.delete('/api/recipients/:id', wrap((req, res) => { updates.removeRecipient(req.params.id); res.json({ ok: true }); }));
app.post('/api/updates/preview', wrap((req, res) => { const m = updates.compose(req.body || {}); res.json({ subject: m.subject, html: m.html, text: m.text }); }));
app.post('/api/updates/send', wrap(async (req, res) => {
  const r = await updates.sendUpdate(req.body || {});
  log('updates', 'info', `sent "${r.subject}" to ${r.sent} people`);
  res.json({ ok: true, ...r });
}));

app.post('/api/alerts/test', wrap(async (req, res) => {
  if (!alertsEnabled()) throw bad('fill in the Resend key, sender and your address first');
  res.json({ ok: await sendAlert('test alert', ['This is a test from the ticketing hub.']) });
}));

app.listen(PORT, () => {
  console.log(`[ticketing] listening on ${PORT} · sign-in: ${auth.mode === 'proxy' ? 'reverse proxy (SSO)' : 'password'} · alerts ${alertsEnabled() ? 'on' : 'off'}`);
  auth.announce();
  jobs.startScheduler();
  schedules.start();
});
