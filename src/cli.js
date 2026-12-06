// In-container helper : `docker compose exec ticketing node src/cli.js sync <source|all> [--recon]`
//                      `docker compose exec ticketing node src/cli.js status`
//                      `docker compose exec ticketing node src/cli.js log <source> | reset-password`
// Talks to the running app on localhost with the token it leaves in the data folder at startup.
import fs from 'node:fs';
import path from 'node:path';

const [cmd, src, flag] = process.argv.slice(2);
const token = fs.readFileSync(path.join(process.env.DATA_DIR || path.resolve('data'), '.cli-token'), 'utf8');
const h = { 'X-Cli-Token': token, 'Content-Type': 'application/json' };
const base = `http://127.0.0.1:${process.env.PORT || 8080}`;
if (cmd === 'sync') {
  const body = src && src !== 'all' ? { source: src, recon: flag === '--recon' } : {};
  console.log(await (await fetch(`${base}/api/sync`, { method: 'POST', headers: h, body: JSON.stringify(body) })).text());
} else if (cmd === 'status') {
  const s = await (await fetch(`${base}/api/state`, { headers: h })).json();
  for (const x of s.sources) console.log(x.id.padEnd(13), String(x.state).padEnd(13), x.lastOk || '-', x.lastError || '');
  console.log(`${s.shows.length} upcoming shows · sold ${s.totals.sold}`);
} else if (cmd === 'log') {
  for (const r of (await (await fetch(`${base}/api/sources/${src}/log`, { headers: h })).json()).reverse()) console.log(r.ts.slice(5, 19), r.level, r.msg);
} else if (cmd === 'reset-password') {
  const r = await (await fetch(`${base}/api/auth/reset`, { method: 'POST', headers: h })).json();
  console.log(r.error || `Password cleared and everyone signed out. Open the dashboard and use this setup code: ${r.code}`);
} else console.log('usage: node src/cli.js sync <source|all> [--recon] | status | log <source> | reset-password');
