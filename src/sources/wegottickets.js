// WeGotTickets — no public API: browser login to the client admin (credentials from the Settings page or .env).
// No human check on the login form (checked 2026-12-03).
// Data: Sales → `sales.php?date_range=current|past` = DataTables table #report_events, one row per TICKET TYPE:
//   Event title (links event_detail.php?type=ticket&id=N) | Ticket type | Venue | Event date (YYYY-MM-DD) |
//   Stock (= allocation; event page says "Sold 0 of 40") | Sales | Price | Net Revenue
// Rows are grouped into one event per title+venue+date. No order timestamps here → velocity from snapshots.
import { ensureLoggedIn } from './portal.js';
import { pence, num } from '../money.js';
import { settle } from '../browser.js';

export const usesBrowser = true;
const BASE = 'https://clients.wegottickets.com';
const LOGIN = process.env.WEGOTTICKETS_LOGIN_URL || `${BASE}/login.php`;
const RANGES = (process.env.WEGOTTICKETS_RANGES || 'current,past').split(',').map((s) => s.trim()).filter(Boolean);
const NEED = ['event title', 'venue', 'event date', 'stock', 'sales', 'net revenue'];

async function report(ctx, range) {
  const { page } = ctx;
  await page.goto(`${BASE}/sales.php?date_range=${encodeURIComponent(range)}`, { waitUntil: 'domcontentloaded' });
  await settle(page);
  await ctx.dump(`sales-${range}`);
  const got = await page.evaluate(() => {
    const tbl = document.querySelector('#report_events');
    if (!tbl) return null;
    const head = [...tbl.querySelectorAll('thead th')].map((th) => th.innerText.trim().toLowerCase());
    let nodes = [];
    // DataTables only keeps the visible page in the DOM; ask its API for every row.
    try { if (window.jQuery?.fn?.dataTable) nodes = window.jQuery('#report_events').DataTable().rows().nodes().toArray(); } catch {}
    if (!nodes.length) nodes = [...tbl.querySelectorAll('tbody tr')];
    const rows = nodes.map((tr) => {
      const tds = [...tr.querySelectorAll('td')];
      if (tds.length < head.length) return null; // "No data available in table"
      const a = tds[0].querySelector('a[href*="id="]');
      return { cells: tds.map((td) => td.textContent.replace(/\s+/g, ' ').trim()), href: a ? a.href : null };
    }).filter(Boolean);
    return { head, rows };
  });
  if (!got) throw new Error(`sales report table not found on ${page.url()} — has WeGotTickets changed its admin?`);
  const col = Object.fromEntries(NEED.map((n) => [n, got.head.indexOf(n)]));
  const missing = NEED.filter((n) => col[n] < 0);
  if (missing.length) throw new Error(`sales report columns changed — missing ${missing.join(', ')} (have: ${got.head.join(', ')})`);
  return got.rows.map((r) => ({
    title: r.cells[col['event title']], venue: r.cells[col.venue], date: r.cells[col['event date']],
    stock: num(r.cells[col.stock]), sales: num(r.cells[col.sales]), net: pence(r.cells[col['net revenue']]),
    ticketId: Number((r.href || '').match(/[?&]id=(\d+)/)?.[1]) || null,
  }));
}

export async function sync(ctx) {
  await ensureLoggedIn(ctx, { label: 'WeGotTickets', homeUrl: LOGIN, loginUrl: LOGIN, userKey: 'WEGOTTICKETS_USERNAME', passKey: 'WEGOTTICKETS_PASSWORD' });
  const byKey = new Map();
  for (const range of RANGES) {
    const rows = await report(ctx, range);
    ctx.log(`${range}: ${rows.length} ticket-type rows`);
    for (const r of rows) {
      if (!r.title || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
      const key = `${r.title}|${r.venue}|${r.date}`;
      const e = byKey.get(key) || { title: r.title, venue: r.venue, date: r.date, ids: [], cap: 0, sold: 0, gross: 0 };
      if (r.ticketId) e.ids.push(r.ticketId);
      e.cap += r.stock || 0; e.sold += r.sales || 0; e.gross += r.net || 0;
      byKey.set(key, e);
    }
  }
  const events = [...byKey.values()].map((e) => {
    const id = e.ids.length ? Math.min(...e.ids) : null;
    return {
      externalId: id ? `t${id}` : `k${Buffer.from(`${e.title}|${e.venue}|${e.date}`).toString('base64url').slice(0, 40)}`,
      name: e.title, venue: e.venue, date: e.date, startsAt: null,
      capacity: e.cap || null, sold: e.sold, gross: e.gross, currency: 'GBP',
      status: e.date < new Date().toISOString().slice(0, 10) ? 'past' : 'on sale',
      url: id ? `${BASE}/event.php?tick_id=${id}` : null,
    };
  });
  ctx.log(`${events.length} events`);
  return { events };
}
