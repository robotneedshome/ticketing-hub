// Manual CSV fallback for any platform. Accepts either:
//  • a summary sheet — one row per event: name/event, date, venue, sold, capacity, gross; or
//  • an order/ticket list — one row per order: event, date, (venue), order date/purchased, quantity, price/total.
// Header names are matched loosely (case/punctuation-insensitive). Customer names/emails in a ticket list are
// never stored — only timestamps, quantities and amounts.
import crypto from 'node:crypto';
import { pence, num } from './money.js';

export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  const s = text.replace(/^﻿/, '');
  const delim = (s.split('\n')[0].match(/;/g) || []).length > (s.split('\n')[0].match(/,/g) || []).length ? ';' : s.split('\n')[0].includes('\t') ? '\t' : ',';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

const key = (h) => h.toLowerCase().replace(/[^a-z0-9]/g, '');
const COLS = {
  name: ['event', 'eventname', 'name', 'title', 'show', 'showname', 'eventtitle', 'performance'],
  date: ['date', 'eventdate', 'showdate', 'performancedate', 'startdate', 'start', 'datetime', 'eventstart'],
  venue: ['venue', 'venuename', 'location'],
  sold: ['sold', 'ticketssold', 'totalsold', 'qtysold', 'sales', 'issued', 'ticketsissued'],
  capacity: ['capacity', 'allocation', 'totalallocation', 'cap', 'available', 'inventory'],
  // Face value only. Platform rebates/kick-backs to the promoter are tracked separately (never in gross).
  gross: ['facevaluesales', 'facevaluerevenue', 'facevaluetotal', 'totalfacevalue', 'gross', 'revenue', 'grossrevenue', 'totalfacevalue', 'facevaluetotal', 'totalrevenue', 'netrevenue', 'income', 'grosssales', 'totalsales', 'salesvalue', 'totalvalue', 'takings'],
  unitPrice: ['facevalue', 'price', 'ticketprice', 'unitprice', 'value'],
  rebate: ['rebatesales', 'rebatetotal', 'totalrebate', 'rebaterevenue', 'rebates', 'kickbacksales', 'promoterrebate'],
  unitRebate: ['rebate', 'rebateperticket', 'kickback'],
  orderTs: ['orderdate', 'purchasedate', 'purchasedat', 'datepurchased', 'bookingdate', 'ordertime', 'transactiondate', 'purchased', 'saledate', 'datebooked'],
  qty: ['quantity', 'qty', 'tickets', 'numtickets', 'noftickets', 'numberoftickets'],
  price: ['price', 'total', 'amount', 'ordertotal', 'paid', 'ticketprice', 'facevalue'],
  orderId: ['orderid', 'order', 'ordernumber', 'orderno', 'bookingref', 'reference', 'ref', 'ticketid', 'barcode'],
};
function mapHeader(header) {
  const k = header.map(key); const m = {};
  // Synonyms are in priority order, e.g. "Face Value Sales" beats "Total Sales" when a file has both.
  for (const [f, names] of Object.entries(COLS)) for (const n of names) { const i = k.indexOf(n); if (i >= 0) { m[f] = i; break; } }
  return m;
}

/** UK-style dates: 31/12/2026, 31-12-26, 2026-12-31, "Sat 31 Dec 2026", with optional time. → {date, startsAt, iso} */
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
export function parseDate(s) {
  if (!s) return null;
  const t = String(s).trim();
  let y, mo, d;
  let m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = t.match(/(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/))) [d, mo, y] = [+m[1], +m[2], +m[3] < 100 ? 2000 + +m[3] : +m[3]];
  else if ((m = t.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})/))) [d, mo, y] = [+m[1], MONTHS[m[2].toLowerCase()], +m[3]];
  if (!y || !mo || !d) return null;
  const tm = t.replace(m[0], '').match(/(\d{1,2})[:.](\d{2})\s*(am|pm)?/i);
  let hh = tm ? +tm[1] : null; const mm = tm ? tm[2] : '00';
  if (tm?.[3]) hh = (hh % 12) + (/pm/i.test(tm[3]) ? 12 : 0);
  const date = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const startsAt = hh != null ? `${date}T${String(hh).padStart(2, '0')}:${mm}` : null;
  return { date, startsAt, iso: new Date(`${startsAt || `${date}T12:00`}:00`).toISOString() };
}

const slug = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

export function importCsv(text, { defaultName, defaultDate, defaultVenue } = {}) {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('the CSV has no data rows');
  const h = mapHeader(rows[0]);
  const cell = (r, f) => (h[f] >= 0 ? (r[h[f]] ?? '').trim() : '');
  const orderLevel = h.orderTs >= 0;
  const grossIncludesRebate = h.gross >= 0 && ['totalsales', 'total', 'totalvalue'].includes(key(rows[0][h.gross]));
  const looked = Object.fromEntries(Object.entries(h).map(([f, i]) => [f, rows[0][i]]));
  if (!orderLevel && h.sold === undefined) throw new Error(`couldn't find a "sold" column or an order-date column — headers were: ${rows[0].join(', ')}`);
  const events = new Map(); const orders = [];
  rows.slice(1).forEach((r, i) => {
    const name = cell(r, 'name') || defaultName;
    const when = parseDate(cell(r, 'date') || defaultDate);
    if (!name || !when) return;
    const venue = cell(r, 'venue') || defaultVenue || null;
    const ext = slug(`${name.toLowerCase()}|${when.date}`);
    const e = events.get(ext) || { externalId: ext, name, venue, date: when.date, startsAt: when.startsAt, capacity: null, sold: orderLevel ? null : 0, gross: orderLevel ? null : 0, status: 'csv' };
    if (orderLevel) {
      const ts = parseDate(cell(r, 'orderTs'));
      if (!ts) return;
      const qty = num(cell(r, 'qty')) ?? 1;
      orders.push({ id: cell(r, 'orderId') ? `${cell(r, 'orderId')}#${i}` : `row${i}`, eventExternalId: ext, ts: ts.iso, qty, gross: pence(cell(r, 'price')) ?? 0 });
      if (h.capacity >= 0) e.capacity = num(cell(r, 'capacity'));
    } else {
      e.sold += num(cell(r, 'sold')) ?? 0;
      const sold = num(cell(r, 'sold')) ?? 0;
      // A real revenue column wins; otherwise a per-ticket price/face value × tickets sold.
      const rebate = h.rebate >= 0 ? (pence(cell(r, 'rebate')) ?? 0) : h.unitRebate >= 0 ? (pence(cell(r, 'unitRebate')) ?? 0) * sold : null;
      let gross = h.gross >= 0 ? (pence(cell(r, 'gross')) ?? 0) : h.unitPrice >= 0 ? (pence(cell(r, 'unitPrice')) ?? 0) * sold : 0;
      // A "Total Sales" column with no face-value column includes the rebate — take it back out.
      if (rebate && h.gross >= 0 && grossIncludesRebate) gross -= rebate;
      e.gross += gross;
      if (rebate != null) e.rebate = (e.rebate || 0) + rebate;
      if (h.capacity >= 0) e.capacity = (e.capacity || 0) + (num(cell(r, 'capacity')) ?? 0);
    }
    events.set(ext, e);
  });
  if (!events.size) throw new Error('no rows had both an event name and a date (add Event/Date columns, or fill the defaults on the upload form)');
  const used = orderLevel ? ['name', 'date', 'venue', 'orderTs', 'qty', 'price', 'capacity'] : ['name', 'date', 'venue', 'sold', 'capacity', h.gross >= 0 ? 'gross' : 'unitPrice', h.rebate >= 0 ? 'rebate' : 'unitRebate'];
  const columns = Object.fromEntries(used.filter((f) => looked[f] !== undefined).map((f) => [f, looked[f]]));
  return { events: [...events.values()], orders, orderLevel, columns, header: rows[0] };
}
