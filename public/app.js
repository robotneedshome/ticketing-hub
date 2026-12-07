// Dashboard front end — plain JS, no build step, no third-party scripts.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const nf = new Intl.NumberFormat('en-GB');
const money = (p, cur = 'GBP') => p == null ? '—' : new Intl.NumberFormat('en-GB', { style: 'currency', currency: cur || 'GBP', maximumFractionDigits: Math.abs(p) >= 100000 ? 0 : 2 }).format(p / 100);
const SERIES = ['dice', 'gigantic', 'seetickets', 'wegottickets', 'other', 'venue'];
const colour = (src) => `var(--s-${SERIES.includes(src) ? src : 'other'})`;
// Platform mark: its colour (the key to the bars and charts) plus its own logo where there is one.
const logoOf = (src) => state?.platforms.find((p) => p.id === src)?.logo;
const mark = (src) => `<i class="swatch" style="background:${colour(src)}"></i>${logoOf(src) ? `<img class="logo-icon" src="/logos/${logoOf(src).icon}" alt="">` : ''}`;
const ago = (iso) => {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return 'just now'; if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
const fmtDate = (d) => d ? new Date(`${d}T12:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const dow = (d) => d ? new Date(`${d}T12:00`).toLocaleDateString('en-GB', { weekday: 'short' }) : '';
const time = (s) => s && s.length > 10 ? s.slice(11, 16) : '';

let state = null;
const open = new Set();
const picked = new Set();
const seriesCache = new Map();

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: opts.body && typeof opts.body === 'string' && !opts.raw ? { 'Content-Type': 'application/json' } : {}, ...opts });
  if (res.status === 401) { location.href = '/login'; throw new Error('signed out'); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

/** auto: a timed refresh, which mustn't wipe something half-typed in an open show. */
async function load(auto = false) {
  const q = new URLSearchParams({ past: '1', hidden: $('#optHidden').checked ? '1' : '0' });
  state = await api(`/api/state?${q}`);
  seriesCache.clear();
  renderTotals(); renderBanner(); renderSync();
  if (!auto || !document.activeElement?.matches('#rows input:not([type=checkbox])')) renderRows();
  const busy = state.sources.some((s) => ['running', 'queued', 'awaiting_code'].includes(s.state));
  clearTimeout(load.t);
  load.t = setTimeout(() => load(true).catch(console.error), busy ? 2000 : 60000);
}

// ---------- sync now ----------
let syncAsked = false, syncedAt = 0;
function renderSync() {
  const btn = $('#btnSync'), on = state.sources.filter((s) => s.configured);
  const busy = on.some((s) => ['running', 'queued'].includes(s.state));
  if (syncAsked && !busy) { syncAsked = false; if (on.every((s) => s.state === 'ok')) { syncedAt = Date.now(); setTimeout(renderSync, 3100); } }
  btn.hidden = !on.length;
  btn.disabled = busy;
  btn.textContent = busy ? 'Syncing…' : Date.now() - syncedAt < 3000 ? 'Synced ✓' : 'Sync now';
  btn.title = on.map((s) => `${s.label}: synced ${ago(s.lastOk)}`).join('\n');
}
$('#btnSync').onclick = async () => {
  const btn = $('#btnSync');
  btn.disabled = true; btn.textContent = 'Syncing…'; syncAsked = true;
  try { await post('/api/sync'); await load(true); } catch (e) { syncAsked = false; renderSync(); alert(e.message); }
};

function renderTotals() {
  const t = state.totals;
  const tiles = [
    ['Upcoming shows', nf.format(t.shows), ''],
    ['Tickets sold', nf.format(t.sold), ''],
    ['Gross', money(t.gross), 'face value, all platforms'],
    ...(t.rebate ? [['Your rebates', money(t.rebate), 'kept out of gross and update emails']] : []),
    ['Last 24 hours', `+${nf.format(t.d1)}`, money(t.d1Gross)],
    ['Last 7 days', `+${nf.format(t.d7)}`, money(t.d7Gross)],
  ];
  $('#totals').innerHTML = tiles.map(([k, v, s]) => `<div class="tile"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${esc(s)}&nbsp;</div></div>`).join('');
}

function renderBanner() {
  const issues = state.sources.filter((s) => s.configured && (s.stale || ['error', 'needs_login', 'awaiting_code'].includes(s.state)));
  const el = $('#banner'), none = !state.sources.some((s) => s.configured);
  $('#sources').hidden = !none;
  if (none) $('#sources').innerHTML = '<div class="src"><span class="src-name">No platforms connected yet</span><div class="src-meta">Add your API keys or logins and sales will start syncing.</div><div class="src-actions"><a class="btn small primary" href="/settings">Connect a platform</a></div></div>';
  if (!issues.length) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = '⚠︎ ' + issues.map((s) => {
    const why = s.state === 'awaiting_code' ? 'is waiting for a login code' : s.state === 'needs_login' ? 'needs its login or key checked' : s.stale ? `is stale — last good sync ${ago(s.lastOk)}` : 'failed its last sync';
    return `<b>${esc(s.label)}</b> ${why}`;
  }).join(' · ') + `. Figures from there are from the last good sync. <a href="/settings#${issues[0].id}">Open settings</a>`;
}

function soldCell(sh) {
  const cap = sh.capacity;
  const pct = cap ? Math.round((sh.sold / cap) * 100) : null;
  const segs = cap ? sh.platforms.filter((p) => p.sold > 0).map((p) => `<i style="width:${Math.min(100, (p.sold / cap) * 100)}%;background:${colour(p.source)}" title="${esc(p.label)}: ${nf.format(p.sold)}"></i>`).join('') : '';
  return `<div class="sold-line">${nf.format(sh.sold)}${cap || !sh.past ? `<span class="cap"> / ${cap ? nf.format(cap) : '?'}</span>` : ''}${pct != null ? `<span class="pct">${pct}%</span>` : ''}</div>${cap ? `<div class="bar" aria-hidden="true">${segs}</div>` : ''}`;
}
const delta = (n, approx) => n ? `<span${approx ? ' class="approx" title="Approximate — from sync-to-sync changes, history shorter than the window"' : ''}>+${nf.format(n)}${approx ? '≈' : ''}</span>` : '<span class="d-zero">0</span>';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const freqText = (s) => `${{ daily: 'Daily', weekdays: 'Mon–Fri', weekly: `${DAYS[s.weekday]}s` }[s.freq]} ${s.time}`;

// ---------- projected finish (dashboard only, never in emails) ----------
function projCell(sh) {
  const p = sh.projection;
  if (!p) return '';
  if (p.status === 'soldout') return 'Sold out';
  if (p.status !== 'ok') return '<span class="d-zero" title="Not enough sales yet to project from">too early</span>';
  const range = p.basis === 'history' ? `${nf.format(p.lo)}–${nf.format(p.hi)}` : 'at recent pace';
  return `${p.sellOut ? 'Sell-out' : nf.format(p.finish)}${!p.sellOut && sh.capacity ? `<span class="pct">${Math.round((p.finish / sh.capacity) * 100)}%</span>` : ''}<div class="sub">${range}</div>`;
}
function projText(sh) {
  const p = sh.projection;
  if (!p || p.status !== 'ok') return '';
  const of = sh.capacity ? ` of ${nf.format(sh.capacity)}` : '';
  const head = p.sellOut ? `<b>Heading for a sell-out</b> (${nf.format(sh.capacity)})` : `<b>Heading for about ${nf.format(p.finish)}</b>${of}`;
  if (p.basis === 'pace') return `<div class="proj"><p>${head}, if sales carry on at the last fortnight’s pace.</p><p class="sub">Once at least five past shows have day-by-day sales, projections will learn from those instead.</p></div>`;
  const chance = p.sellOutChance != null && !p.sellOut && p.sellOutChance >= 5 ? ` Chance of selling out: about ${Math.round(p.sellOutChance / 5) * 5}%.` : '';
  return `<div class="proj"><p>${head}${p.lo <= sh.sold && sh.capacity && p.hi >= sh.capacity ? '. The likely range is wide, though: anywhere from barely moving to a sell-out.' : `, with a 2 in 3 chance of landing between ${nf.format(p.lo)} and ${nf.format(p.hi)}.`}${chance}</p>
    ${p.like.length ? `<table class="proj-like"><thead><tr><th>Most similar past shows</th><th class="num">At this point</th><th class="num">Finished on</th></tr></thead><tbody>${p.like.map((l) => `<tr><td>${esc(l.name)} <span class="sub">${fmtDate(l.date)}</span></td><td class="num">${nf.format(l.then)}</td><td class="num">${nf.format(l.final)}</td></tr>`).join('')}</tbody></table>` : ''}
    <p class="sub">Advance sales only, learned from ${nf.format(p.shows)} of your past shows. At this stage it’s typically been about ${p.typical}% out, and it re-tunes itself each time a show finishes. Not included in emails.</p></div>`;
}
function schedBox(sh) {
  if (sh.past) return '';
  const s = sh.schedule;
  const when = s?.next ? `Next: ${new Date(`${s.next.date}T12:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} at ${s.next.time}` : s && !s.recipients.length ? 'Nobody left to send to' : s && sh.hidden ? 'Paused while the show is hidden' : 'No more before the show';
  return `<div class="venue-box"><h5>Regular email updates</h5><div class="sched-line"><span>${s ? `${esc(freqText(s))} to ${s.recipients.length} ${s.recipients.length === 1 ? 'person' : 'people'}. ${when}.` : 'Off'}</span><button type="button" class="btn small" data-sched="${esc(sh.id)}">${s ? 'Change' : 'Set up'}</button></div></div>`;
}

// ---------- upcoming / past, and search across both ----------
let view = 'upcoming';
const plain = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'’‘`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Everything a show can be found by: names, venues, platforms, and its date written the usual ways. */
function searchText(sh) {
  const d = sh.date ? new Date(`${sh.date}T12:00`) : null;
  const dates = d ? [d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }), d.toLocaleDateString('en-GB'), sh.date] : [];
  return ` ${plain([sh.name, sh.venue, ...sh.platforms.flatMap((p) => [p.name, p.venue, p.city, p.label]), ...dates].join(' '))}`;
}
/** Every word has to start a word of the show, in any order: "band town 2019", "22 dec". A 2 doesn’t find 2019 or the 22nd. */
function matches(sh, words) {
  const text = searchText(sh);
  return words.every((w) => (/^\d{1,2}$/.test(w) ? new RegExp(` ${w}(?!\\d)`).test(text) : text.includes(` ${w}`)));
}
const searchWords = () => plain($('#search').value).split(' ').filter(Boolean);
function visibleShows() {
  const words = searchWords();
  return words.length ? state.shows.filter((s) => matches(s, words)) : state.shows.filter((s) => !!s.past === (view === 'past'));
}
function renderFinder(rows) {
  const q = searchWords().length ? $('#search').value.trim() : '', n = { past: state.shows.filter((s) => s.past).length };
  n.upcoming = state.shows.length - n.past;
  for (const b of document.querySelectorAll('[data-view]')) { b.setAttribute('aria-pressed', String(!q && b.dataset.view === view)); $('span', b).textContent = nf.format(n[b.dataset.view]); }
  const sum = (f) => rows.reduce((a, s) => a + (f(s) || 0), 0);
  const oneCurrency = new Set(rows.map((s) => s.currency)).size === 1;
  $('#summary').textContent = rows.length && (q || view === 'past') ? `${q ? `${nf.format(rows.length)} ${rows.length === 1 ? 'show' : 'shows'} found, ` : ''}${nf.format(sum((s) => s.sold))} tickets${oneCurrency ? `, ${money(sum((s) => s.gross), rows[0].currency)} gross` : ''}` : '';
  $('#pastHint').hidden = !!q || view !== 'past' || picked.size > 0;
  // Nothing on show is still selling: the projection and 24h/7d columns would all be blank.
  $('#showsTable').classList.toggle('all-past', rows.length > 0 && rows.every((s) => s.past));
  $('#showsTable').parentElement.hidden = !rows.length;
  const el = $('#empty');
  el.hidden = rows.length > 0;
  el.innerHTML = q ? `No shows match “${esc(q)}”.` : !state.shows.length ? 'No shows yet. Connect a platform in <a href="/settings">Settings</a>, or upload a CSV.' : view === 'past' ? 'No past shows yet.' : 'No upcoming shows.';
}

function renderRows() {
  const rows = visibleShows();
  renderFinder(rows);
  const staleSrc = new Set(state.sources.filter((s) => s.stale || ['error', 'needs_login'].includes(s.state)).map((s) => s.id));
  $('#rows').innerHTML = rows.map((sh) => {
    const chips = sh.platforms.map((p) => `<span class="chip ${staleSrc.has(p.source) && p.origin === 'sync' ? 'stale' : ''}" title="${esc(p.label)}${p.origin === 'csv' ? ' (CSV upload)' : ''}${staleSrc.has(p.source) ? ' — stale source' : ''}">${mark(p.source)}${esc(p.label)}${p.origin === 'csv' ? ' · CSV' : ''}${staleSrc.has(p.source) && p.origin === 'sync' ? ' <span class="warnmark">!</span>' : ''}</span>`).join('');
    const main = `<tr class="show ${sh.past ? 'past' : ''} ${open.has(sh.id) ? 'open' : ''}" data-id="${esc(sh.id)}">
      <td class="c-pick"><input type="checkbox" data-pick="${esc(sh.id)}" ${picked.has(sh.id) ? 'checked' : ''} aria-label="Select ${esc(sh.name)}"></td>
      <td class="date">${fmtDate(sh.date)}<span class="dow">${dow(sh.date)} ${time(sh.startsAt)}</span></td>
      <td><div class="show-name">${esc(sh.name)}${sh.platforms.length && sh.platforms.every((p) => p.status === 'cancelled') ? '<span class="tag">cancelled</span>' : ''}${sh.hidden ? '<span class="tag">hidden</span>' : ''}${sh.manual ? '<span class="tag" title="Linked by hand">linked</span>' : ''}${sh.schedule ? `<span class="tag" title="Regular email updates">✉︎ ${esc(freqText(sh.schedule))}</span>` : ''}</div><div class="show-venue">${esc(sh.venue || '')}</div></td>
      <td><div class="chips">${chips}</div></td>
      <td class="num">${soldCell(sh)}</td>
      <td class="num live">${projCell(sh)}</td>
      <td class="num">${money(sh.gross, sh.currency)}${sh.rebate ? `<div class="sub rebate" title="Your rebate — not in gross, never in update emails">+${money(sh.rebate, sh.currency)} rebate</div>` : ''}</td>
      <td class="num live">${sh.past ? '' : delta(sh.d1, sh.approx)}</td>
      <td class="num live">${sh.past ? '' : delta(sh.d7, sh.approx)}</td></tr>`;
    return main + (open.has(sh.id) ? `<tr class="detail"><td colspan="${rows.every((s) => s.past) ? 6 : 9}">${detail(sh)}</td></tr>` : '');
  }).join('');
  for (const sh of rows) if (open.has(sh.id)) { drawChart(sh); loadVenueReports(sh); }
  updateLinkBar();
}

function detail(sh) {
  const title = (p) => (p.name === sh.name && p.venue ? p.venue : p.name); // no need to repeat the show's own name
  const plat = sh.platforms.map((p) => `<tr>
    <td><span class="chip">${mark(p.source)}${esc(p.label)}${p.origin === 'csv' ? ' · CSV' : ''}</span>${p.missing ? '<div class="sub">no longer listed on the platform</div>' : ''}</td>
    <td>${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(title(p))}</a>` : esc(title(p))}<div class="sub">${[title(p) !== p.venue && p.venue, !(sh.past && p.status === 'on sale') && p.status, `updated ${ago(p.updatedAt)}`].filter(Boolean).map(esc).join(' · ')}</div></td>
    <td class="num">${nf.format(p.sold ?? 0)}${p.capacity != null ? ` / ${nf.format(p.capacity)}` : sh.past ? '' : ' / ?'}</td>
    <td class="num">${money(p.gross, p.currency)}${p.rebate ? `<div class="sub rebate">+${money(p.rebate, p.currency)} rebate</div>` : ''}</td>
    <td class="num">${delta(p.d1.qty, !p.d1.exact && p.d1.partial)}</td>
    <td class="num">${delta(p.d7.qty, !p.d7.exact && p.d7.partial)}</td>
    <td><div class="row-actions">
      ${sh.platforms.length > 1 && p.origin !== 'manual' ? `<button class="btn small" data-unlink="${esc(p.eventId)}" title="Show this listing as its own row">Split off</button>` : ''}
      ${p.linked && p.origin !== 'manual' ? `<button class="btn small" data-relink="${esc(p.eventId)}" title="Forget the manual link; group automatically by date + venue">Auto-group</button>` : ''}
      ${p.origin === 'csv' || p.origin === 'manual' ? `<button class="btn small danger" data-del="${esc(p.eventId)}">Delete</button>` : ''}
    </div></td></tr>`).join('');
  const ignored = sh.ignored.length ? `<div class="ignored">Not counted (a newer live sync exists for the same platform): ${sh.ignored.map((i) => `${esc(i.label)} CSV from ${ago(i.updatedAt)} <button class="btn small danger" data-del="${esc(i.eventId)}">Delete</button>`).join(' · ')}</div>` : '';
  return `<div class="detail-grid">
    <div class="panel"><h4>Sales velocity</h4><div class="chart" id="chart-${cssId(sh.id)}"><p class="chart-note">Loading…</p></div>${projText(sh)}</div>
    <div class="panel"><h4>Platforms</h4>
      <table class="plat-table"><thead><tr><th>Platform</th><th>Listing</th><th class="num">Sold / allocation</th><th class="num">Gross</th><th class="num">24h</th><th class="num">7d</th><th></th></tr></thead><tbody>${plat}</tbody></table>
      ${ignored}
      ${venueBox(sh)}
      ${schedBox(sh)}
      <form class="meta-form" data-meta="${esc(sh.id)}">
        <label>Show name <input name="name" value="${esc(sh.name)}" size="22"></label>
        <label>Capacity override <input name="capacity" type="number" min="0" value="${sh.capacityOverride ?? ''}" placeholder="${sh.capacity ?? ''}" style="width:110px"></label>
        <button class="btn small">Save</button>
        <button type="button" class="btn small" data-upshow="${esc(sh.id)}">Upload CSV…</button>
        <button type="button" class="btn small" data-mail="${esc(sh.id)}">Email update…</button>
        <button type="button" class="btn small" data-hide="${esc(sh.id)}" data-hidden="${sh.hidden ? 1 : 0}">${sh.hidden ? 'Unhide' : 'Hide show'}</button>
      </form>
    </div></div>`;
}
function venueBox(sh) {
  const v = sh.platforms.find((p) => p.source === 'venue');
  const today = new Date().toLocaleDateString('en-CA', { timeZone: state.tz });
  return `<div class="venue-box"><h5>${mark('venue')}Venue box office</h5>
    <form class="meta-form venue-form" data-venue="${esc(sh.id)}" style="margin-top:0">
      <label>Total sold so far <input name="sold" type="number" min="0" required style="width:110px" value="${v?.sold ?? ''}"></label>
      <label>Gross £ (optional) <input name="gross" type="number" min="0" step="0.01" style="width:110px"></label>
      <label>Venue allocation <input name="capacity" type="number" min="0" style="width:100px" placeholder="${v?.capacity ?? ''}"></label>
      <label>Reported on <input name="asOf" type="date" value="${today}" max="${today}"></label>
      <button class="btn small primary">Add report</button>
    </form>
    ${v ? `<div class="venue-reports" id="vr-${cssId(v.eventId)}" data-event="${esc(v.eventId)}">Loading reports…</div>` : '<p class="hint" style="margin-top:6px">Enter the running total from the venue\'s email; each report is kept with its date, so the chart and 24h/7d pick it up.</p>'}
  </div>`;
}
async function loadVenueReports(sh) {
  const v = sh.platforms.find((p) => p.source === 'venue');
  const el = v && document.getElementById(`vr-${cssId(v.eventId)}`);
  if (!el) return;
  const rows = await api(`/api/events/${encodeURIComponent(v.eventId)}/venue-reports`).catch(() => []);
  el.innerHTML = rows.map((r) => `<div><span>${new Date(r.ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span><b>${nf.format(r.sold)} sold</b>${r.gross != null ? `<span>${money(r.gross)}</span>` : ''}<button class="btn small danger" data-vdel="${esc(v.eventId)}" data-ts="${esc(r.ts)}" title="Delete this report">✕</button></div>`).join('') || 'No reports yet.';
}
const cssId = (id) => id.replace(/[^a-zA-Z0-9_-]/g, '_');

// ---------- velocity chart: cumulative total (top) + tickets per day/week by platform (bottom), shared x ----------
async function drawChart(sh) {
  const host = document.getElementById(`chart-${cssId(sh.id)}`);
  if (!host) return;
  let data = seriesCache.get(sh.id);
  if (!data) {
    try { data = await api(`/api/shows/${encodeURIComponent(sh.id)}/series`); seriesCache.set(sh.id, data); }
    catch (e) { host.innerHTML = `<p class="chart-note">${esc(e.message)}</p>`; return; }
  }
  const dates = data.platforms.flatMap((p) => p.days.map((d) => d.date)).sort();
  if (!dates.length) { host.innerHTML = '<p class="chart-note">No sales history yet — it builds up from each sync.</p>'; return; }
  const today = new Date().toLocaleDateString('en-CA', { timeZone: state.tz });
  const end = sh.date && sh.date < today ? sh.date : today;
  const days = [];
  for (let d = new Date(`${dates[0]}T12:00Z`); d.toISOString().slice(0, 10) <= (end > dates.at(-1) ? end : dates.at(-1)); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
  // With a projection the axis runs on to the show: dashed line = expected, shaded = likely range.
  const proj = sh.projection?.status === 'ok' && sh.date >= today ? sh.projection : null;
  const ahead = new Map(); // future date → expected total at the end of that day
  if (proj) proj.path.forEach((v, i) => { const d = new Date(Date.parse(`${today}T12:00Z`) + i * 864e5).toISOString().slice(0, 10); if (i) { ahead.set(d, v); if (d > days.at(-1)) days.push(d); } });
  const weekly = days.length > 84;
  const bucketOf = (d) => { if (!weekly) return d; const x = new Date(`${d}T12:00Z`); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };
  const buckets = [...new Set(days.map(bucketOf))];
  const idx = Object.fromEntries(buckets.map((b, i) => [b, i]));
  const plats = data.platforms.map((p) => ({ ...p, per: new Array(buckets.length).fill(0), base: 0 }));
  for (const p of plats) for (const d of p.days) { p.per[idx[bucketOf(d.date)]] += d.qty; if (d.base != null && !p.base) p.base = d.base; }
  let run = plats.reduce((a, p) => a + p.base, 0);
  const cum = buckets.map((_, i) => (run += plats.reduce((a, p) => a + p.per[i], 0)));
  const now = idx[bucketOf(today)] ?? buckets.length - 1; // last bucket with real sales
  const future = [];
  for (const [d, v] of ahead) { const i = idx[bucketOf(d)]; if (i > now) future[i - now - 1] = v; }
  const nowSold = cum[Math.min(now, cum.length - 1)];
  const part = (v) => (proj.finish > sh.sold ? (v - sh.sold) / (proj.finish - sh.sold) : 1);
  const edge = (end) => future.map((v) => nowSold + (end - nowSold) * Math.max(0, Math.min(1, part(v))));
  const W = 560, L = 44, R = 10, H1 = 150, H2 = 96, GAP = 40, T = 8;
  const n = buckets.length, slot = (W - L - R) / n;
  const x = (i) => L + slot * (i + 0.5);
  const cap = data.show.capacity;
  const yMax1 = niceMax(Math.max(...cum, cap || 0, proj?.hi || proj?.finish || 0, 1));
  const y1 = (v) => T + H1 - (v / yMax1) * H1;
  const stackMax = niceMax(Math.max(1, ...buckets.map((_, i) => plats.reduce((a, p) => a + Math.max(0, p.per[i]), 0))));
  const top2 = T + H1 + GAP;
  const y2 = (v) => top2 + H2 - (v / stackMax) * H2;
  const ticks = (max) => [0, max / 2, max];
  let svg = `<svg viewBox="0 0 ${W} ${top2 + H2 + 22}" role="img" aria-label="Sales velocity for ${esc(sh.name)}">`;
  for (const v of ticks(yMax1)) svg += `<line class="gridline" x1="${L}" x2="${W - R}" y1="${y1(v)}" y2="${y1(v)}"/><text x="${L - 6}" y="${y1(v) + 4}" text-anchor="end">${nf.format(v)}</text>`;
  if (cap) svg += `<line class="capline" x1="${L}" x2="${W - R}" y1="${y1(cap)}" y2="${y1(cap)}"/><text x="${W - R}" y="${y1(cap) - 4}" text-anchor="end">capacity ${nf.format(cap)}</text>`;
  if (future.length) {
    const line = (vals) => vals.map((v, k) => `L${x(now + 1 + k).toFixed(1)},${y1(v).toFixed(1)}`).join('');
    const start = `M${x(now).toFixed(1)},${y1(nowSold).toFixed(1)}`;
    if (proj.basis === 'history') svg += `<path class="projband" d="${start}${line(edge(proj.hi))}${edge(proj.lo).map((v, k) => [k, v]).reverse().map(([k, v]) => `L${x(now + 1 + k).toFixed(1)},${y1(v).toFixed(1)}`).join('')}Z"/>`;
    svg += `<path class="projline" d="${start}${line(future)}"/><circle cx="${x(n - 1)}" cy="${y1(future.at(-1))}" r="3" fill="var(--surface-1)" stroke="var(--text-primary)" stroke-width="1.5"/>`;
  }
  const past = cum.slice(0, now + 1);
  svg += `<path class="cumline" d="${past.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y1(v).toFixed(1)}`).join('')}"/>`;
  if (n <= 40) svg += past.map((v, i) => `<circle cx="${x(i)}" cy="${y1(v)}" r="2.5" fill="var(--text-primary)"/>`).join('');
  svg += `<text x="${L}" y="${top2 - 14}" style="fill:var(--text-primary)">Tickets per ${weekly ? "week" : "day"}</text>`;
  for (const v of ticks(stackMax)) svg += `<line class="gridline" x1="${L}" x2="${W - R}" y1="${y2(v)}" y2="${y2(v)}"/><text x="${L - 6}" y="${y2(v) + 4}" text-anchor="end">${nf.format(v)}</text>`;
  const bw = Math.max(1.5, Math.min(18, slot - 2));
  buckets.forEach((_, i) => {
    let acc = 0;
    plats.forEach((p) => {
      const v = Math.max(0, p.per[i]); if (!v) return;
      const yTop = y2(acc + v), yBot = y2(acc);
      const h = Math.max(1, yBot - yTop - (acc ? 2 : 0)); // 2px surface gap between stacked fills
      svg += `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${yTop.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(2, bw / 2)}" fill="${colour(p.source)}"/>`;
      acc += v;
    });
  });
  const lbl = (i) => new Date(`${buckets[i]}T12:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const step = Math.max(1, Math.ceil(n / 6));
  for (let i = 0; i < n; i += step) svg += `<text x="${x(i)}" y="${top2 + H2 + 16}" text-anchor="middle">${lbl(i)}</text>`;
  svg += `<line class="cross" id="cx-${cssId(sh.id)}" x1="0" x2="0" y1="${T}" y2="${top2 + H2}" visibility="hidden"/>`;
  svg += `<rect class="hit" x="${L}" y="0" width="${W - L - R}" height="${top2 + H2}"/></svg>`;
  const legend = plats.length > 1 ? `<div class="legend">${plats.map((p) => `<span>${mark(p.source)}${esc(p.label)}</span>`).join('')}</div>` : '';
  const notes = plats.filter((p) => p.basis === 'snapshots' && p.source !== 'venue').map((p) => p.label);
  const venueNote = plats.some((p) => p.source === 'venue') ? '<p class="chart-note">Venue: from the box-office reports you entered — each report\'s increase lands on the day it was reported.</p>' : '';
  host.innerHTML = `<div class="chart-label">Total tickets sold${future.length ? `, and projected to the show (dashed${proj.basis === 'history' ? '; shaded = likely range' : ''})` : ''}</div><div class="chart-wrap">${svg}</div>
    ${legend}
    ${venueNote}${notes.length ? `<p class="chart-note">${esc(notes.join(', '))}: built from sync-to-sync changes (no order timestamps), so daily figures start when tracking began.</p>` : ''}`;
  const svgEl = host.querySelector('svg'), cross = host.querySelector('.cross'), tip = $('#tip');
  const hit = host.querySelector('.hit');
  hit.addEventListener('mousemove', (ev) => {
    const pt = svgEl.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
    const p = pt.matrixTransform(svgEl.getScreenCTM().inverse());
    const i = Math.max(0, Math.min(n - 1, Math.floor((p.x - L) / slot)));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    const head = weekly ? `Week of ${lbl(i)}` : new Date(`${buckets[i]}T12:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    if (i > now) tip.innerHTML = `<div class="t-head">${head}</div><div class="t-row"><span>Projected total</span><b>${nf.format(future[i - now - 1])}</b></div>`;
    else tip.innerHTML = `<div class="t-head">${head}</div><div class="t-row"><span>Total sold</span><b>${nf.format(cum[i])}</b></div>` +
      plats.map((pl) => `<div class="t-row"><span><i class="swatch" style="background:${colour(pl.source)}"></i>${esc(pl.label)}</span><span>${pl.per[i] > 0 ? '+' : ''}${nf.format(pl.per[i])}</span></div>`).join('');
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = `${Math.min(window.innerWidth - r.width - 8, ev.clientX + 14)}px`;
    tip.style.top = `${Math.max(8, ev.clientY - r.height - 10)}px`;
  });
  hit.addEventListener('mouseleave', () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; });
}
function niceMax(v) { const p = 10 ** Math.floor(Math.log10(v)); const m = v / p; return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((s) => m <= s) || 10) * p; }

// ---------- linking ----------
function updateLinkBar() {
  const n = picked.size;
  $('#linkBar').hidden = n === 0; $('#linkHint').hidden = n > 0 || view === 'past' || searchWords().length > 0;
  $('#linkCount').textContent = `${n} selected`;
  $('#btnLink').disabled = n < 2;
}

// ---------- events ----------
document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('button, input[type=checkbox], tr.show');
  if (!t) return;
  try {
    if (t.matches('[data-pick]')) { ev.stopPropagation(); t.checked ? picked.add(t.dataset.pick) : picked.delete(t.dataset.pick); updateLinkBar(); return; }
    if (t.matches('tr.show')) { const id = t.dataset.id; open.has(id) ? open.delete(id) : open.add(id); renderRows(); return; }
    if (t.dataset.sched) return openSched(t.dataset.sched);
    if (t.dataset.mail) return openSend(t.dataset.mail);
    if (t.dataset.upshow) { openUpload(undefined, t.dataset.upshow); return; }
    if (t.dataset.vdel) { if (!confirm('Delete this venue report?')) return; await api(`/api/events/${encodeURIComponent(t.dataset.vdel)}/venue-reports?ts=${encodeURIComponent(t.dataset.ts)}`, { method: 'DELETE' }); return load(); }
    if (t.dataset.unlink) { await post('/api/unlink', { eventId: t.dataset.unlink }); return load(); }
    if (t.dataset.relink) { await post('/api/relink-auto', { eventId: t.dataset.relink }); return load(); }
    if (t.dataset.del) { if (!confirm('Delete this listing and its figures (CSV upload or venue reports)?')) return; await api(`/api/events/${encodeURIComponent(t.dataset.del)}`, { method: 'DELETE' }); return load(); }
    if (t.dataset.hide) { await post(`/api/shows/${encodeURIComponent(t.dataset.hide)}/meta`, { hidden: t.dataset.hidden !== '1' }); open.delete(t.dataset.hide); return load(); }
  } catch (e) { alert(e.message); }
});

document.addEventListener('submit', async (ev) => {
  const f = ev.target;
  if (f.matches('.venue-form')) {
    ev.preventDefault();
    try {
      const r = await post(`/api/shows/${encodeURIComponent(f.dataset.venue)}/venue-report`, { sold: f.sold.value, gross: f.gross.value, capacity: f.capacity.value, asOf: f.asOf.value });
      if (r.group && r.group !== f.dataset.venue) { open.delete(f.dataset.venue); open.add(r.group); }
    } catch (e) { alert(e.message); }
    return load();
  }
  if (f.matches('.meta-form')) {
    ev.preventDefault();
    try { await post(`/api/shows/${encodeURIComponent(f.dataset.meta)}/meta`, { name: f.name.value, capacity: f.capacity.value === '' ? null : Number(f.capacity.value) }); } catch (e) { alert(e.message); }
    return load();
  }
});

$('#btnLink').onclick = async () => {
  const ids = state.shows.filter((s) => picked.has(s.id)).flatMap((s) => [...s.platforms.map((p) => p.eventId), ...s.ignored.map((i) => i.eventId)]);
  try { const r = await post('/api/link', { eventIds: ids }); picked.clear(); open.clear(); open.add(r.group); await load(); } catch (e) { alert(e.message); }
};
$('#btnLinkCancel').onclick = () => { picked.clear(); renderRows(); };
$('#optHidden').onchange = () => load();
$('#tabs').onclick = (ev) => { const b = ev.target.closest('[data-view]'); if (!b || !state) return; view = b.dataset.view; $('#search').value = ''; renderRows(); };
$('#search').oninput = () => state && renderRows();
$('#search').onkeydown = (ev) => { if (ev.key === 'Escape' && ev.target.value) { ev.preventDefault(); ev.target.value = ''; renderRows(); } };
document.addEventListener('keydown', (ev) => { if (ev.key === '/' && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.target.closest('input, textarea, select, dialog')) { ev.preventDefault(); $('#search').focus(); } });
$('#btnPastCsv').onclick = () => openUpload('other', '');

// ---------- CSV upload ----------
const dlg = $('#dlgUpload');
let lastUploadShow = '';
function openUpload(preset, showId) {
  $('#upSource').innerHTML = state.platforms.map((p) => `<option value="${p.id}" ${p.id === preset ? 'selected' : ''}>${esc(p.label)}</option>`).join('');
  const pick = showId ?? (state.shows.some((s) => s.id === lastUploadShow) ? lastUploadShow : '');
  $('#upShow').innerHTML = '<option value="">New event / events named in the file</option>' + [['Upcoming', false], ['Past', true]].map(([label, past]) => {
    const list = state.shows.filter((s) => !!s.past === past);
    return list.length ? `<optgroup label="${label}">${list.map((s) => `<option value="${esc(s.id)}" ${s.id === pick ? 'selected' : ''}>${esc(fmtDate(s.date))} · ${esc(s.name)}${s.venue ? ` · ${esc(s.venue)}` : ''}</option>`).join('')}</optgroup>` : '';
  }).join('');
  $('#upNew').hidden = !!$('#upShow').value;
  $('#upMsg').textContent = ''; $('#upMsg').className = 'msg';
  dlg.showModal();
}
$('#btnUpload').onclick = () => openUpload();
$('#upShow').onchange = () => { $('#upNew').hidden = !!$('#upShow').value; };
$('#formUpload').addEventListener('submit', async (ev) => {
  if (ev.submitter?.value === 'cancel') return;
  ev.preventDefault();
  const file = $('#upFile').files[0];
  if (!file) return;
  const showId = $('#upShow').value;
  const q = new URLSearchParams(showId ? { source: $('#upSource').value, show: showId } : { source: $('#upSource').value, name: $('#upName').value, date: $('#upDate').value, venue: $('#upVenue').value });
  const msg = $('#upMsg');
  try {
    const r = await api(`/api/upload?${q}`, { method: 'POST', body: await file.text(), raw: true, headers: { 'Content-Type': 'text/csv' } });
    msg.className = 'msg ok';
    lastUploadShow = r.group || showId;
    if (r.group && r.group !== showId && open.has(showId)) { open.delete(showId); open.add(r.group); }
    const L = { name: 'Event', date: 'Date', venue: 'Venue', sold: 'Sold', capacity: 'Allocation', gross: 'Gross (face value)', unitPrice: 'Price × sold', rebate: 'Your rebate', unitRebate: 'Rebate × sold', orderTs: 'Order date', qty: 'Quantity', price: 'Order value' };
    msg.textContent = `Imported ${r.events} event${r.events === 1 ? '' : 's'}${r.orderLevel ? ` from ${r.orders} orders` : ''}. Read: ${Object.entries(r.columns || {}).map(([k, v]) => `${L[k] || k} ← “${v}”`).join(' · ')}`;
    await load();
  } catch (e) { msg.className = 'msg err'; msg.textContent = e.message; }
});

// ---------- hand-sent email updates ----------
const sendDlg = $('#dlgSend');
const sendSel = { show: null, people: new Set() };
let people = [];
async function openSend(showId) {
  const sh = state.shows.find((s) => s.id === showId);
  sendSel.show = showId;
  $('#sendShow').textContent = [sh.name, fmtDate(sh.date), sh.venue].filter(Boolean).join(' · ');
  $('#sendMsg').textContent = ''; $('#sendMsg').className = 'msg';
  $('#sendSubject').value = '';
  await loadPeople();
  if (!sendDlg.open) sendDlg.showModal();
  preview();
}
async function loadPeople() {
  const r = await api('/api/recipients');
  people = r.recipients;
  for (const id of [...sendSel.people]) if (!people.some((p) => p.id === id)) sendSel.people.delete(id);
  $('#sendPeople').innerHTML = people.map((p) => `<label><input type="checkbox" data-sperson="${p.id}" ${sendSel.people.has(p.id) ? 'checked' : ''}>
    <span><b>${esc(p.name || p.email)}</b><span class="sub">${p.name ? esc(p.email) + ' · ' : ''}${p.lastSent ? `last sent ${ago(p.lastSent)}` : 'not sent yet'}</span></span>
    <button type="button" class="btn small danger" data-sdel="${p.id}" title="Remove from the list">✕</button></label>`).join('') || '<p class="hint">Nobody yet — add people below. They stay on this list for next time.</p>';
  $('#sendLog').innerHTML = r.sends.length ? '<h5>Recently sent</h5>' + r.sends.slice(0, 5).map((s) => `<div class="${s.ok ? '' : 'bad'}">${new Date(s.ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · ${esc(s.subject)} → ${esc(s.recipients.join(', '))}${s.ok ? '' : ` — <b>failed</b>: ${esc(s.error || '')}`}</div>`).join('') : '';
  if (!r.mail) { $('#sendMsg').className = 'msg err'; $('#sendMsg').textContent = 'Email isn’t set up yet. Add it under Settings.'; }
  updateSendBtn();
}
function updateSendBtn() {
  const n = sendSel.people.size;
  $('#sendGo').disabled = !n;
  $('#sendGo').textContent = n ? `Send to ${n} ${n === 1 ? 'person' : 'people'}` : 'Send';
}
const sendBody = () => ({ showIds: [sendSel.show], recipientIds: [...sendSel.people], subject: $('#sendSubject').value, note: $('#sendNote').value, gross: $('#sendGross').checked, platforms: $('#sendSplit').checked });
async function preview() {
  clearTimeout(preview.t);
  updateSendBtn();
  try {
    const r = await post('/api/updates/preview', sendBody());
    $('#sendPreview').srcdoc = r.html;
    $('#prevSubject').textContent = `Subject: ${r.subject}`;
    $('#sendSubject').placeholder = r.subject;
  } catch (e) { $('#prevSubject').textContent = e.message; }
}
const previewSoon = () => { clearTimeout(preview.t); preview.t = setTimeout(preview, 300); };
sendDlg.addEventListener('change', (ev) => {
  const t = ev.target;
  if (t.dataset.sperson) { t.checked ? sendSel.people.add(Number(t.dataset.sperson)) : sendSel.people.delete(Number(t.dataset.sperson)); return updateSendBtn(); }
  previewSoon();
});
sendDlg.addEventListener('input', (ev) => { if (ev.target.matches('#sendSubject, #sendNote')) previewSoon(); });
sendDlg.addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-sdel]');
  if (!b) return;
  ev.preventDefault();
  const p = people.find((x) => x.id === Number(b.dataset.sdel));
  if (!confirm(`Remove ${p?.name || p?.email} from the list?`)) return;
  await api(`/api/recipients/${b.dataset.sdel}`, { method: 'DELETE' });
  sendSel.people.delete(Number(b.dataset.sdel));
  loadPeople();
});
$('#formPerson').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  try { const r = await post('/api/recipients', { name: f.name.value, email: f.email.value }); sendSel.people.add(r.id); f.reset(); await loadPeople(); }
  catch (e) { $('#sendMsg').className = 'msg err'; $('#sendMsg').textContent = e.message; }
});
$('#sendGo').onclick = async () => {
  const btn = $('#sendGo'), msg = $('#sendMsg');
  btn.disabled = true; btn.textContent = 'Sending…';
  try {
    const r = await post('/api/updates/send', sendBody());
    msg.className = 'msg ok'; msg.textContent = `Sent “${r.subject}” to ${r.sent} ${r.sent === 1 ? 'person' : 'people'}.`;
    sendSel.people.clear(); $('#sendNote').value = '';
  } catch (e) { msg.className = 'msg err'; msg.textContent = e.message; }
  await loadPeople();
};
$('#sendClose').onclick = () => sendDlg.close();

// ---------- regular email updates ----------
const schDlg = $('#dlgSched');
let schId = null; const schSel = new Set();
async function schPeople() {
  const r = await api('/api/recipients');
  $('#schPeople').innerHTML = r.recipients.map((p) => `<label><input type="checkbox" value="${p.id}" ${schSel.has(p.id) ? 'checked' : ''}><span><b>${esc(p.name || p.email)}</b>${p.name ? `<span class="sub">${esc(p.email)}</span>` : ''}</span></label>`).join('') || '<p class="hint">Nobody yet. Add people below.</p>';
  if (!r.mail) schSay('Email isn’t set up yet. Add it under Settings.');
}
function schSay(text) { $('#schMsg').className = 'msg err'; $('#schMsg').textContent = text; }
async function openSched(id) {
  const sh = state.shows.find((s) => s.id === id), s = sh.schedule || state.scheduleDefaults;
  schId = id; schSel.clear(); s.recipients.forEach((x) => schSel.add(x));
  $('#schShow').textContent = `${sh.name}, ${fmtDate(sh.date)}`;
  $('#schFreq').value = s.freq; $('#schDay').value = s.weekday; $('#schTime').value = s.time; $('#schNote').value = s.note;
  $('#schGross').checked = s.gross; $('#schSplit').checked = s.platforms;
  $('#schDayRow').hidden = s.freq !== 'weekly'; $('#schOff').hidden = !sh.schedule; $('#schMsg').textContent = '';
  await schPeople();
  schDlg.showModal();
}
$('#schFreq').onchange = () => { $('#schDayRow').hidden = $('#schFreq').value !== 'weekly'; };
$('#schPeople').addEventListener('change', (ev) => { const id = Number(ev.target.value); ev.target.checked ? schSel.add(id) : schSel.delete(id); });
$('#schAdd').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  try { const r = await post('/api/recipients', { name: f.name.value, email: f.email.value }); schSel.add(r.id); f.reset(); $('#schMsg').textContent = ''; await schPeople(); } catch (e) { schSay(e.message); }
});
$('#schSave').onclick = async () => {
  try {
    await post(`/api/shows/${encodeURIComponent(schId)}/schedule`, { freq: $('#schFreq').value, weekday: Number($('#schDay').value), time: $('#schTime').value.slice(0, 5), recipients: [...schSel], note: $('#schNote').value, gross: $('#schGross').checked, platforms: $('#schSplit').checked });
    schDlg.close(); await load();
  } catch (e) { schSay(e.message); }
};
$('#schOff').onclick = async () => { try { await api(`/api/shows/${encodeURIComponent(schId)}/schedule`, { method: 'DELETE' }); schDlg.close(); await load(); } catch (e) { schSay(e.message); } };
$('#schClose').onclick = () => schDlg.close();

load().catch((e) => { document.querySelector('main').innerHTML = `<p class="empty">${esc(e.message)}</p>`; });
