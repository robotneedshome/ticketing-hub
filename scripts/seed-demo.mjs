// Fake data for a local preview only: `DATA_DIR=/path/to/empty/folder node scripts/seed-demo.mjs`
const { applySync, applyCsv } = await import('../src/store.js');
const { run } = await import('../src/db.js');
const day = (n) => new Date(Date.now() + n * 864e5).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const events = [
  { externalId: '101', name: 'Paper Lanterns + support', venue: 'The Old Foundry', city: 'London', startsAt: `${day(24)}T19:30`, date: day(24), capacity: 200, status: 'on sale' },
  { externalId: '102', name: 'Night Ferry — album launch', venue: 'Harbour Hall', city: 'London', startsAt: `${day(52)}T19:00`, date: day(52), capacity: 300, status: 'on sale' },
  { externalId: '103', name: 'Winter all-dayer', venue: 'The Signal Box', city: 'Bristol', startsAt: `${day(9)}T14:00`, date: day(9), capacity: 150, status: 'on sale' },
];
const orders = []; let k = 0;
for (const [ext, n, spread] of [['101', 120, 40], ['102', 90, 60], ['103', 60, 30]]) for (let i = 0; i < n; i++) {
  const ago = Math.floor(Math.pow(Math.random(), 1.6) * spread);
  orders.push({ id: `o${k++}`, eventExternalId: ext, ts: new Date(Date.now() - ago * 864e5 - Math.random() * 864e5).toISOString(), qty: 1 + (Math.random() < 0.3 ? 1 : 0), gross: 1500 });
}
for (const o of orders) o.gross *= o.qty;
applySync('dice', { events: events.map((e) => ({ ...e, sold: null, gross: null })), orders });
// Gigantic-ish listing for the Old Foundry show, synced via snapshots over a few days.
const gig = (sold, ts) => { applySync('gigantic', { events: [{ externalId: 'G55', name: 'PAPER LANTERNS', venue: 'Old Foundry, London', startsAt: `${day(24)}T19:30`, date: day(24), capacity: 50, sold, gross: sold * 1650 }] }); run('UPDATE snapshots SET ts=? WHERE event_id=? AND ts=(SELECT MAX(ts) FROM snapshots WHERE event_id=?)', ts, 'gigantic:G55', 'gigantic:G55'); };
[[5, 9], [9, 6], [14, 3], [18, 1], [21, 0]].forEach(([s, d]) => gig(s, new Date(Date.now() - d * 864e5).toISOString()));
applyCsv('wegottickets', { events: [{ externalId: 'x1', name: 'Night Ferry album launch', venue: 'Harbour Hall', date: day(52), startsAt: `${day(52)}T19:00`, sold: 22, capacity: 40, gross: 22 * 1400, status: 'csv' }], orders: [] });
applyCsv('other', { events: [{ externalId: 'x2', name: 'Acoustic night', venue: 'The Assembly', date: day(-12), sold: 64, capacity: 80, gross: 64 * 1000 }], orders: [] });
run("INSERT OR REPLACE INTO sources (id,state,last_attempt,last_ok,error_count,count) VALUES ('dice','ok',?,?,0,3)", new Date().toISOString(), new Date().toISOString());
run("INSERT OR REPLACE INTO sources (id,state,last_attempt,last_ok,last_error,error_count,count) VALUES ('gigantic','error',?,?,'login form not found (no username field)',3,1)", new Date().toISOString(), new Date(Date.now() - 2 * 864e5).toISOString());
console.log('seeded');
