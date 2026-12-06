// Local preview: `npm run dev -- <dataDir> [sso]`, on http://localhost:8093. Emails are logged instead of sent.
// With "sso" it runs in reverse-proxy mode behind a tiny proxy that adds the sign-in headers.
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
const [dir = path.join(os.tmpdir(), 'ticketing-dev'), mode] = process.argv.slice(2);
fs.mkdirSync(dir, { recursive: true });
const sso = mode === 'sso';
Object.assign(process.env, { DATA_DIR: dir, PORT: sso ? '8094' : '8093', MAIL_DRY_RUN: '1', ...(sso ? { SSO_KEY: 'dev', SSO_USER: 'dev' } : {}) });
await import('../src/server.js');
if (sso) http.createServer((req, res) => {
  const p = http.request({ host: '127.0.0.1', port: 8094, path: req.url, method: req.method, headers: { ...req.headers, 'x-sso-key': 'dev', 'remote-user': 'dev' } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  p.on('error', (e) => { res.writeHead(502); res.end(e.message); });
  req.pipe(p);
}).listen(8093, () => console.log('dev proxy on http://localhost:8093'));
