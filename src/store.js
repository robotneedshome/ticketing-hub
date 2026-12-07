// Applying sync/CSV results, grouping events into shows, and the numbers the dashboard shows.
import crypto from 'node:crypto';
import { all, get, run, tx } from './db.js';
import { platformLabel } from './sources/index.js';
import { TZ } from './time.js';

const nowIso = () => new Date().toISOString();
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const int = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Math.round(Number(v)));

function recordSnapshot(id, sold, gross, ts) {
  const last = get('SELECT sold, gross FROM snapshots WHERE event_id=? ORDER BY ts DESC LIMIT 1', id);
  if (!last || last.sold !== sold || last.gross !== gross) run('INSERT OR REPLACE INTO snapshots VALUES (?,?,?,?)', id, ts, sold, gross);
}

function upsertEvent(source, origin, e, ts) {
  const id = `${source}:${origin === 'csv' ? 'csv:' : ''}${e.externalId}`;
  const prev = get('SELECT capacity, first_seen FROM events WHERE id=?', id);
  let capacity = int(e.capacity);
  // "Sold + still available" falls to just "sold" once a platform closes sales, which would make every past show look
  // sold out. So from the show day keep the allocation seen while it was on sale, or leave it unknown.
  if (e.stockBased && e.date && e.date <= today()) {
    const before = prev && prev.first_seen.slice(0, 10) < e.date ? prev.capacity : null;
    capacity = e.date === today() ? Math.max(before ?? 0, capacity ?? 0) || null : before;
  }
  const v = [e.name || null, e.venue || null, e.city || null, e.startsAt || null, e.date || null, capacity, int(e.sold), int(e.gross), e.currency || 'GBP', e.status || null, e.url || null];
  if (prev) run('UPDATE events SET name=?,venue=?,city=?,starts_at=?,date=?,capacity=?,sold=?,gross=?,currency=?,status=?,url=?,updated_at=?,missing_since=NULL WHERE id=?', ...v, ts, id);
  else run('INSERT INTO events (id,source,origin,external_id,name,venue,city,starts_at,date,capacity,sold,gross,currency,status,url,first_seen,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, source, origin, String(e.externalId), ...v, ts, ts);
  if ('rebate' in e) run('UPDATE events SET rebate=? WHERE id=?', int(e.rebate), id);
  if (!prev && origin === 'sync') adoptHandLinkedShow(source, id, e.date);
  return id;
}

/** A platform that was CSV-only starts syncing: put its new live listing into the show its CSV/manual listing
 *  for the same date was hand-linked into, so the live figures take over in place (the CSV row is then ignored). */
function adoptHandLinkedShow(source, id, date) {
  if (!date || get('SELECT 1 FROM links WHERE event_id=?', id)) return;
  const g = get("SELECT l.group_id FROM events e JOIN links l ON l.event_id=e.id WHERE e.source=? AND e.origin!='sync' AND e.date=? AND l.group_id LIKE 'g:%' LIMIT 1", source, date);
  if (g) run('INSERT OR REPLACE INTO links VALUES (?,?)', id, g.group_id);
}

/** Orders (qty may be negative for returns) → orders table; then fill sold/gross that the source left null. */
function applyOrders(source, origin, orders, ts) {
  const touched = new Set();
  for (const o of orders || []) {
    const eventId = `${source}:${origin === 'csv' ? 'csv:' : ''}${o.eventExternalId}`;
    if (!get('SELECT 1 FROM events WHERE id=?', eventId)) continue; // order for an event outside the window
    run('INSERT OR REPLACE INTO orders VALUES (?,?,?,?,?)', `${eventId}|${o.id}`, eventId, o.ts, int(o.qty) ?? 0, int(o.gross));
    touched.add(eventId);
  }
  for (const id of touched) run('UPDATE events SET has_orders=1 WHERE id=?', id);
  return touched;
}

function deriveFromOrders(id) {
  const e = get('SELECT sold, gross, has_orders FROM events WHERE id=?', id);
  if (!e?.has_orders) return;
  const s = get('SELECT COALESCE(SUM(qty),0) q, COALESCE(SUM(gross),0) g FROM orders WHERE event_id=?', id);
  run('UPDATE events SET sold=COALESCE(sold, ?), gross=COALESCE(gross, ?) WHERE id=?', s.q, s.g, id);
}

/** A successful sync: upsert everything returned; events the source no longer lists are flagged, not deleted. */
export function applySync(source, result, eventsSince = null) {
  const ts = nowIso();
  return tx(() => {
    const seen = new Set();
    for (const e of result.events || []) seen.add(upsertEvent(source, 'sync', e, ts));
    applyOrders(source, 'sync', result.orders, ts);
    for (const id of seen) { deriveFromOrders(id); const r = get('SELECT sold, gross FROM events WHERE id=?', id); recordSnapshot(id, r.sold, r.gross, ts); }
    // Older shows weren't asked for, so their absence means nothing.
    for (const r of all("SELECT id FROM events WHERE source=? AND origin='sync' AND missing_since IS NULL AND (date IS NULL OR date > ?)", source, (eventsSince || '').slice(0, 10))) if (!seen.has(r.id)) run('UPDATE events SET missing_since=? WHERE id=?', ts, r.id);
    return seen.size;
  });
}

/** CSV import (see csv.js) for any platform. Rows replace earlier CSV rows for the same event. */
export function applyCsv(source, { events, orders }) {
  const ts = nowIso();
  return tx(() => {
    const ids = events.map((e) => upsertEvent(source, 'csv', e, ts));
    events.forEach((e, i) => run('UPDATE events SET rebate=? WHERE id=?', e.rebate ?? null, ids[i]));
    if (orders?.length) {
      for (const id of new Set(orders.map((o) => `${source}:csv:${o.eventExternalId}`))) run('DELETE FROM orders WHERE event_id=?', id);
      applyOrders(source, 'csv', orders, ts);
    }
    for (const id of ids) { deriveFromOrders(id); const r = get('SELECT sold, gross FROM events WHERE id=?', id); recordSnapshot(id, r.sold, r.gross, ts); }
    return ids;
  });
}

export function deleteEvent(id) {
  tx(() => { for (const t of ['orders', 'snapshots', 'links']) run(`DELETE FROM ${t} WHERE event_id=?`, id); run('DELETE FROM events WHERE id=?', id); });
}

export const lastOrderTs = (source) => get("SELECT MAX(o.ts) ts FROM orders o JOIN events e ON e.id=o.event_id WHERE e.source=? AND e.origin='sync'", source)?.ts || null;

// ---------- grouping events into shows ----------
const STOP = new Set(['the', 'london', 'uk', 'live', 'at', 'of', 'and', 'club', 'bar', 'room', 'rooms', 'hall', 'venue', 'theatre', 'centre', 'center', 'leicester', 'manchester', 'bristol', 'glasgow', 'birmingham', 'leeds']);
const tokens = (s) => new Set(String(s || '').toLowerCase().normalize('NFKD').replace(/['’‘`]/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)));
const overlap = (a, b) => [...a].some((w) => b.has(w));

/**
 * Manual links win (links.group_id; 'solo:<id>' forces an event alone). Everything else auto-groups when it is on
 * the same date as another platform's listing and shares a venue word (or, venue unknown on one side, a title word).
 */
export function groupEvents(events) {
  const manual = Object.fromEntries(all('SELECT event_id, group_id FROM links').map((r) => [r.event_id, r.group_id]));
  const groups = new Map();
  const add = (gid, e) => { if (!groups.has(gid)) groups.set(gid, []); groups.get(gid).push(e); };
  const auto = [];
  for (const e of events) (manual[e.id] ? add(manual[e.id], e) : auto.push(e));
  const autoGroups = [];
  for (const e of auto.sort((a, b) => a.id.localeCompare(b.id))) {
    const vt = tokens(e.venue), nt = tokens(e.name);
    const g = e.date && autoGroups.find((g) => g.date === e.date && g.members.every((m) => m.source !== e.source || m.origin !== e.origin) && g.members.some((m) => (m.venue && e.venue ? overlap(tokens(m.venue), vt) : overlap(tokens(m.name), nt))));
    if (g) g.members.push(e);
    else autoGroups.push({ date: e.date, members: [e] });
  }
  for (const g of autoGroups) {
    const gid = `auto:${g.members.map((m) => m.id).sort()[0]}`;
    for (const m of g.members) add(gid, m);
  }
  return groups;
}

export function linkEvents(eventIds) {
  const gid = `g:${crypto.randomBytes(6).toString('hex')}`;
  tx(() => {
    // Pull in any events already manually linked with the chosen ones, so linking merges whole shows.
    const existing = new Set(all(`SELECT group_id FROM links WHERE event_id IN (${eventIds.map(() => '?').join(',')})`, ...eventIds).map((r) => r.group_id).filter((g) => g.startsWith('g:')));
    const ids = new Set(eventIds);
    for (const g of existing) for (const r of all('SELECT event_id FROM links WHERE group_id=?', g)) ids.add(r.event_id);
    for (const id of ids) run('INSERT OR REPLACE INTO links VALUES (?,?)', id, gid);
    const meta = existing.size ? get(`SELECT name, hidden, capacity FROM show_meta WHERE group_id IN (${[...existing].map(() => '?').join(',')}) LIMIT 1`, ...existing) : null;
    if (meta) run('INSERT OR REPLACE INTO show_meta VALUES (?,?,?,?)', gid, meta.name, meta.hidden, meta.capacity);
  });
  return gid;
}
export const unlinkEvent = (id) => run('INSERT OR REPLACE INTO links VALUES (?,?)', id, `solo:${id}`);
export const resetLink = (id) => run('DELETE FROM links WHERE event_id=?', id);

export function setShowMeta(gid, { name, hidden, capacity }) {
  const cur = get('SELECT * FROM show_meta WHERE group_id=?', gid) || {};
  run('INSERT OR REPLACE INTO show_meta VALUES (?,?,?,?)', gid,
    name !== undefined ? (String(name).trim() || null) : cur.name ?? null,
    hidden !== undefined ? (hidden ? 1 : 0) : cur.hidden ?? 0,
    capacity !== undefined ? int(capacity) : cur.capacity ?? null);
}

// ---------- numbers ----------
/** Tickets/gross sold in the last `ms`. Exact from orders; otherwise from snapshots (flagged approx when history is short). */
function salesSince(e, ms) {
  const cutoff = new Date(Date.now() - ms).toISOString();
  if (e.has_orders) {
    const r = get('SELECT COALESCE(SUM(qty),0) q, COALESCE(SUM(gross),0) g FROM orders WHERE event_id=? AND ts>=?', e.id, cutoff);
    return { qty: r.q, gross: r.g, exact: true };
  }
  const base = get('SELECT sold, gross, ts FROM snapshots WHERE event_id=? AND ts<=? ORDER BY ts DESC LIMIT 1', e.id, cutoff)
    || get('SELECT sold, gross, ts FROM snapshots WHERE event_id=? ORDER BY ts ASC LIMIT 1', e.id);
  if (!base) return { qty: 0, gross: 0, exact: false, partial: true };
  return { qty: (e.sold ?? 0) - (base.sold ?? 0), gross: (e.gross ?? 0) - (base.gross ?? 0), exact: false, partial: base.ts > cutoff, since: base.ts };
}

/** CSV rows for a platform are ignored inside a show when a live-synced listing for that platform is newer. */
export function effectiveMembers(members) {
  return members.filter((m) => m.origin !== 'csv' || !members.some((o) => o.origin === 'sync' && o.source === m.source && o.updated_at >= m.updated_at));
}

export function dashboard({ includePast = false, includeHidden = false } = {}) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
  const events = all('SELECT * FROM events');
  const meta = Object.fromEntries(all('SELECT * FROM show_meta').map((m) => [m.group_id, m]));
  const shows = [];
  for (const [gid, members] of groupEvents(events)) {
    const live = effectiveMembers(members);
    const date = members.map((m) => m.date).filter(Boolean).sort()[0] || null;
    const past = date && date < today;
    const m = meta[gid] || {};
    if ((past && !includePast) || (m.hidden && !includeHidden)) continue;
    const platforms = live.map((e) => {
      const d1 = salesSince(e, 864e5), d7 = salesSince(e, 7 * 864e5);
      return {
        eventId: e.id, source: e.source, label: platformLabel(e.source), origin: e.origin, name: e.name, venue: e.venue, startsAt: e.starts_at,
        city: e.city, sold: e.sold, capacity: e.capacity, gross: e.gross, rebate: e.rebate ?? null, currency: e.currency, status: e.status, url: e.url,
        missing: !!e.missing_since, updatedAt: e.updated_at, d1, d7, linked: get('SELECT group_id FROM links WHERE event_id=?', e.id)?.group_id || null,
      };
    });
    const ignored = members.filter((x) => !live.includes(x)).map((e) => ({ eventId: e.id, source: e.source, label: platformLabel(e.source), origin: e.origin, updatedAt: e.updated_at }));
    const sum = (f) => platforms.reduce((a, p) => a + (f(p) || 0), 0);
    const capKnown = platforms.every((p) => p.capacity != null);
    const best = [...members].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0))[0];
    shows.push({
      id: gid, manual: gid.startsWith('g:'), date, past, hidden: !!m.hidden,
      name: m.name || best?.name || '(untitled)', venue: members.find((x) => x.venue)?.venue || null,
      startsAt: members.map((x) => x.starts_at).filter(Boolean).sort()[0] || null,
      sold: sum((p) => p.sold), capacity: m.capacity ?? (capKnown ? sum((p) => p.capacity) : null), capacityOverride: m.capacity ?? null,
      gross: sum((p) => p.gross), rebate: sum((p) => p.rebate), currency: platforms[0]?.currency || 'GBP',
      d1: sum((p) => p.d1.qty), d7: sum((p) => p.d7.qty), d1Gross: sum((p) => p.d1.gross), d7Gross: sum((p) => p.d7.gross),
      approx: platforms.some((p) => !p.d1.exact && p.d1.partial) || platforms.some((p) => !p.d7.exact && p.d7.partial),
      platforms, ignored,
    });
  }
  shows.sort((a, b) => (a.past === b.past ? (a.past ? -1 : 1) * String(a.date || '9').localeCompare(String(b.date || '9')) : a.past ? 1 : -1));
  return shows;
}

/** Daily series for the velocity chart: per platform, tickets sold per day + cumulative, from orders or snapshots. */
export function series(gid) {
  const show = dashboard({ includePast: true, includeHidden: true }).find((s) => s.id === gid);
  if (!show) return null;
  const day = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(ts));
  const out = [];
  for (const p of show.platforms) {
    const e = get('SELECT * FROM events WHERE id=?', p.eventId);
    const perDay = new Map();
    let basis;
    if (e.has_orders) {
      basis = 'orders';
      for (const o of all('SELECT ts, qty, gross FROM orders WHERE event_id=? ORDER BY ts', e.id)) {
        const d = day(o.ts); const c = perDay.get(d) || { qty: 0, gross: 0 }; c.qty += o.qty; c.gross += o.gross || 0; perDay.set(d, c);
      }
    } else {
      basis = 'snapshots';
      let prev = null;
      for (const s of all('SELECT ts, sold, gross FROM snapshots WHERE event_id=? ORDER BY ts', e.id)) {
        const d = day(s.ts); const c = perDay.get(d) || { qty: 0, gross: 0 };
        // First snapshot = everything sold before tracking began; kept as the starting level, not a one-day spike.
        if (prev) { c.qty += (s.sold ?? 0) - (prev.sold ?? 0); c.gross += (s.gross ?? 0) - (prev.gross ?? 0); }
        else { c.base = s.sold ?? 0; c.baseGross = s.gross ?? 0; }
        perDay.set(d, c); prev = s;
      }
    }
    out.push({ source: p.source, label: p.label, origin: p.origin, basis, days: [...perDay.entries()].sort().map(([date, v]) => ({ date, ...v })) });
  }
  return { show: { id: show.id, name: show.name, date: show.date, capacity: show.capacity, sold: show.sold }, platforms: out };
}

/** Put a listing into an existing show for good. An auto-grouped show becomes a hand-linked one (keeping its name/capacity override). */
export function pinIntoShow(show, eventId) {
  const members = [...show.platforms.map((p) => p.eventId), ...show.ignored.map((i) => i.eventId)];
  if (members.includes(eventId) && show.id.startsWith('g:')) return show.id;
  return tx(() => {
    if (show.id.startsWith('g:')) { run('INSERT OR REPLACE INTO links VALUES (?,?)', eventId, show.id); return show.id; }
    const groupId = linkEvents([...new Set([...members, eventId])]);
    const m = get('SELECT * FROM show_meta WHERE group_id=?', show.id);
    if (m) run('INSERT OR REPLACE INTO show_meta VALUES (?,?,?,?)', groupId, m.name, m.hidden, m.capacity);
    return groupId;
  });
}
export const findShow = (gid) => dashboard({ includePast: true, includeHidden: true }).find((x) => x.id === gid) || null;

// ---------- manual venue box-office reports ----------
// Venues tend to email occasional totals. Each report = "total sold so far" (+ optional gross/capacity) as of a date,
// stored as a snapshot on a per-show 'venue' listing that is manually linked into the show.
const dateTs = (d) => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
  return !d || d >= today ? new Date().toISOString() : new Date(`${d}T18:00:00`).toISOString();
};

function refreshFromSnapshots(id) {
  const last = get('SELECT sold, gross FROM snapshots WHERE event_id=? ORDER BY ts DESC LIMIT 1', id);
  run('UPDATE events SET sold=?, gross=?, updated_at=? WHERE id=?', last?.sold ?? 0, last?.gross ?? null, new Date().toISOString(), id);
}

export function addVenueReport(gid, { sold, gross, capacity, asOf }) {
  const s = int(sold);
  if (s == null || s < 0) throw Object.assign(new Error('enter the total tickets the venue has sold'), { status: 400 });
  const show = dashboard({ includePast: true, includeHidden: true }).find((x) => x.id === gid);
  if (!show) throw Object.assign(new Error('no such show'), { status: 404 });
  return tx(() => {
    let ev = show.platforms.find((p) => p.source === 'venue')?.eventId;
    let groupId = gid;
    if (!ev) {
      ev = `venue:manual:${crypto.randomBytes(5).toString('hex')}`;
      const ts = new Date().toISOString();
      run('INSERT INTO events (id,source,origin,external_id,name,venue,starts_at,date,capacity,sold,gross,currency,status,first_seen,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ev, 'venue', 'manual', ev.split(':').pop(), show.name, show.venue, show.startsAt, show.date, null, 0, null, 'GBP', 'box office', ts, ts);
      groupId = pinIntoShow(show, ev);
    }
    if (capacity !== undefined && capacity !== null && capacity !== '') run('UPDATE events SET capacity=? WHERE id=?', int(capacity), ev);
    run('INSERT OR REPLACE INTO snapshots VALUES (?,?,?,?)', ev, dateTs(asOf), s, gross === '' || gross == null ? null : int(Number(gross) * 100));
    refreshFromSnapshots(ev);
    return { eventId: ev, group: groupId };
  });
}

export const venueReports = (eventId) => all('SELECT ts, sold, gross FROM snapshots WHERE event_id=? ORDER BY ts DESC', eventId);

export function deleteVenueReport(eventId, ts) {
  if (!eventId.startsWith('venue:manual:')) throw Object.assign(new Error('not a venue report'), { status: 400 });
  run('DELETE FROM snapshots WHERE event_id=? AND ts=?', eventId, ts);
  if (!get('SELECT 1 FROM snapshots WHERE event_id=?', eventId)) deleteEvent(eventId);
  else refreshFromSnapshots(eventId);
}
