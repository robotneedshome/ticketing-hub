// Gigantic — Dashboard Reporting API (key from Gigantic → GIGANTIC_API_KEY). Spec:
// https://dashboard.gigantic.com/api_docs/view.php?spec=dashboard-reporting-api&raw=1 (servers: /endpoints).
// Three reports per sync (limit is 60 requests/minute):
//  • event_overview          per event: tickets, face value, promoter rebate (→ sold / gross / rebate)
//  • promoter_sales_figures  per ticket type: sold + available (→ capacity)
//  • promoter_daily_sales_tt per day × event × ticket type: tickets + income (→ daily "orders" for the
//                            velocity chart and 24h/7d; day-level, so they're stamped at midday, or now for today)
// Face value and rebate stay separate: gross is face value only; the rebate is the promoter's own and never goes in emails.
import { pence } from '../money.js';
import { TZ } from '../time.js';

const BASE = process.env.GIGANTIC_API_BASE || 'https://dashboard.gigantic.com/endpoints/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENT = { amp: '&', pound: '£', quot: '"', apos: "'", '#39': "'", lt: '<', gt: '>', euro: '€', nbsp: ' ' };
const decode = (s) => String(s ?? '').replace(/&(#?\w+);/g, (m, k) => ENT[k] ?? (k[0] === '#' ? String.fromCharCode(Number(k.slice(1))) : m)).trim();
const money = (s) => pence(decode(s));
const ukDate = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
const localDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
const key = (title, date) => `${decode(title).toLowerCase()}|${String(date).slice(0, 10)}`;

async function report(ctx, id, params) {
  const token = ctx.env.GIGANTIC_API_KEY.replace(/^Bearer\s+/i, '').trim();
  const url = new URL('report.php', BASE);
  url.search = new URLSearchParams({ report: id, ...params });
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'X-Api-Version': '1.0.0', Accept: 'application/json', 'User-Agent': 'ticketing-hub/1.0' }, signal: AbortSignal.timeout(90000) });
    const text = await res.text();
    if (res.status === 429) { const wait = Number(res.headers.get('retry-after')) || 30; ctx.log(`rate limited — waiting ${wait}s`); await sleep(wait * 1000); continue; }
    if (res.headers.get('cf-mitigated')) throw new Error(`Gigantic's bot check blocked the API request (${id}) — ask Gigantic to let API calls through`);
    if (res.status === 401) throw Object.assign(new Error('Gigantic refused the API key (401) — check it on the Settings page'), { needsLogin: true });
    let json; try { json = JSON.parse(text); } catch { throw new Error(`Gigantic ${id}: HTTP ${res.status}, not JSON: ${text.slice(0, 150)}`); }
    if (!res.ok) throw new Error(`Gigantic ${id}: HTTP ${res.status} ${json.message || ''} ${json.error || ''}`.trim());
    return json.data || [];
  }
  throw new Error(`Gigantic ${id}: still rate limited`);
}

export async function sync(ctx) {
  // The promoter account this key can see (describe gives its id; there's normally exactly one).
  const promoter = ctx.env.GIGANTIC_PROMOTER_ID || (await describePromoter(ctx));
  const from = new Date(ctx.input.eventsSince || '2014-01-01'), to = new Date(Date.now() + 3 * 365 * 864e5);

  const overview = await report(ctx, 'event_overview', { promoter_id: promoter, start_time: ukDate(from), end_time: ukDate(to) });
  await sleep(1100);
  const types = await report(ctx, 'promoter_sales_figures', { promoter_id: promoter, event_date_after: '1' });
  const capByCode = new Map();
  for (const t of types) capByCode.set(t.event_code, (capByCode.get(t.event_code) || 0) + (Number(t.sold) || 0) + (Number(t.available) || 0));

  const events = overview.filter((e) => e.event_code).map((e) => {
    const starts = String(e.start_time || '').replace(' ', 'T').slice(0, 16) || null;
    return {
      externalId: e.event_code,
      name: decode(e.title) || e.event_code,
      venue: decode(e.venue).replace(/\s*\bDO NOT USE\b\s*/i, '') || null, // Gigantic's note on retired venue records
      startsAt: starts,
      date: starts?.slice(0, 10) || null,
      capacity: capByCode.get(e.event_code) || null,
      stockBased: true, // sold + available: only true while it's on sale (see store.js)
      sold: Number(e.tickets) || 0,
      gross: money(e.total_face_value) ?? 0,
      rebate: money(e.total_rebate),
      currency: 'GBP',
      status: 'on sale',
    };
  });
  ctx.log(`${events.length} events in the window (${types.length} ticket-type rows)`);

  // Daily sales → one "order" per day × event × ticket type (ids are stable, so re-fetching a day just updates it).
  const codeByKey = new Map(events.map((e) => [key(e.name, e.date), e.externalId]));
  const since = ctx.input.ordersSince ? new Date(ctx.input.ordersSince) : new Date('2014-01-01');
  await sleep(1100);
  const daily = await report(ctx, 'promoter_daily_sales_tt', { promoter_id: promoter, start_time: ukDate(since), end_time: ukDate(new Date()) });
  const today = localDay();
  const orders = [];
  let unmatched = 0;
  for (const r of daily) {
    const code = codeByKey.get(key(r.event, r.event_time));
    if (!code) { unmatched++; continue; }
    const day = String(r.date).slice(0, 10);
    const ts = day === today ? new Date().toISOString() : new Date(`${day}T12:00:00Z`).toISOString();
    orders.push({ id: `d:${day}:${decode(r.tt_heading)}|${decode(r.tt_label)}`, eventExternalId: code, ts, qty: Number(r.sold) || 0, gross: money(r.income) ?? 0 });
  }
  ctx.log(`${orders.length} daily sales rows since ${ukDate(since)}${unmatched ? ` (${unmatched} for events outside the window)` : ''}`);
  return { events, orders, ordersIncremental: true };
}

async function describePromoter(ctx) {
  const token = ctx.env.GIGANTIC_API_KEY.replace(/^Bearer\s+/i, '').trim();
  const url = new URL('report.php', BASE);
  url.search = new URLSearchParams({ report: 'event_overview', describe: 'true' });
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'X-Api-Version': '1.0.0', Accept: 'application/json', 'User-Agent': 'ticketing-hub/1.0' }, signal: AbortSignal.timeout(60000) });
  if (res.status === 401) throw Object.assign(new Error('Gigantic refused the API key (401) — check it on the Settings page'), { needsLogin: true });
  const d = await res.json();
  const opts = d.filters?.find((f) => f.name === 'promoter_id')?.options || [];
  if (!opts.length) throw new Error('Gigantic: this key has no promoter account attached');
  if (opts.length > 1) ctx.log(`key sees ${opts.length} promoters — using "${opts[0].label}" (set the Promoter ID on the Settings page to choose)`);
  await sleep(1100);
  return opts[0].value;
}
