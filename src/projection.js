// Projected finish: where a show's advance sales are heading, learned from how your past shows sold.
//
// For a show with d days to go, every past show says how much it still had to sell at the same point. Those are
// averaged, with more say for shows like this one: same name (a yearly event), same venue, similar size, similar time on
// sale, more recent. A share of the answer comes from the last fortnight's pace instead of the total so far.
// How much each kind of likeness counts is tuned by back-testing: hide the ending of each past show, predict it from the
// others, keep the settings with the smallest error. The same misses give the likely range. Both are redone whenever the
// history changes, so every finished show improves it.
// This is for the dashboard only; update emails never include it (updates.js doesn't import this file).
import { all } from './db.js';
import { groupEvents, effectiveMembers } from './store.js';
import { TZ } from './time.js';

const MAX = 400;       // days before the show that curves go back
const MIN_SOLD = 15;   // past shows smaller than this are too noisy to learn from
const MIN_SHOWS = 5;   // with fewer past shows than this, fall back to recent pace
const CHECK_DAYS = [90, 60, 42, 28, 21, 14, 10, 7, 4, 2, 1];
const START = { name: 2, venue: 0.7, size: 0.5, lead: 1, age: 0.1, mix: 0.25 };
const OPTIONS = { name: [0, 1, 2, 3, 4], venue: [0, 0.7, 1.4], size: [0, 0.5, 1, 1.5], lead: [0, 0.5, 1, 2], age: [0, 0.1, 0.3], mix: [0, 0.25, 0.5, 0.75] };

const localDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
const dayNo = (s) => Math.floor(Date.parse(`${s.slice(0, 10)}T00:00:00Z`) / 864e5);
const tsDay = (ts) => dayNo(localDay(new Date(ts)));
const COMMON = new Set(['the', 'and', 'with', 'live', 'presents', 'present', 'tour', 'album', 'launch', 'party', 'plus', 'support', 'guests']);
const words = (s) => new Set(String(s || '').toLowerCase().normalize('NFKD').replace(/['’]s\b/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !/^\d+$/.test(w) && !COMMON.has(w)));
const likeness = (a, b) => (a.size && b.size ? [...a].filter((w) => b.has(w)).length / Math.min(a.size, b.size) : 0);

/** sold[d] = tickets sold by the end of the day d days before the show; final[d] = what those same listings ended on.
 *  A listing without order dates only counts from its first reading on, so final can differ by day. */
function curve(id, members) {
  const date = members.map((m) => m.date).filter(Boolean).sort()[0];
  if (!date) return null;
  const D = dayNo(date);
  const lists = [];
  for (const e of members) {
    const per = new Float64Array(MAX + 1);
    const at = (ts) => Math.min(MAX, Math.max(0, D - tsDay(ts)));
    let from = -1, total = 0, opening = 0;
    if (e.has_orders) {
      from = MAX;
      for (const o of all('SELECT ts, qty FROM orders WHERE event_id=?', e.id)) { per[at(o.ts)] += o.qty; total += o.qty; }
    } else {
      let prev = null;
      for (const s of all('SELECT ts, sold FROM snapshots WHERE event_id=? ORDER BY ts', e.id)) {
        if (prev === null) { if (tsDay(s.ts) >= D - 2) break; from = at(s.ts); opening = s.sold ?? 0; }
        per[at(s.ts)] += (s.sold ?? 0) - (prev ?? 0); total += (s.sold ?? 0) - (prev ?? 0); prev = s.sold ?? 0;
      }
    }
    if (from < 0 || !total) continue;
    for (let d = MAX - 1; d >= 0; d--) per[d] += per[d + 1];
    lists.push({ from, per, total, opening });
  }
  const sold = new Float64Array(MAX + 2), final = new Float64Array(MAX + 2), seen = new Float64Array(MAX + 2);
  // seen[d]: only sales we watched happen. A first reading of 31 is a running total, not 31 sold that day.
  for (let d = 0; d <= MAX; d++) for (const l of lists) if (l.from >= d) { sold[d] += l.per[d]; final[d] += l.total; seen[d] += l.per[d] - l.opening; }
  let first = 0;
  for (let d = MAX; d >= 0; d--) if (sold[d] > 0) { first = d; break; }
  // Sold out early: steady sales, then nothing for the last week or more. What it "still had to sell" after that says
  // nothing about demand, so it has no say from then on.
  const N = final[0];
  let quiet = 0;
  while (quiet < MAX && sold[quiet] >= 0.98 * N) quiet++;
  const soldOutAt = quiet >= 7 && sold[quiet] - sold[Math.min(MAX, quiet + 14)] >= 0.05 * N ? quiet : -1;
  const named = members.reduce((a, m) => ((m.name?.length || 0) > (a.name?.length || 0) ? m : a), members[0]);
  return { id, D, date, N, sold, final, seen, first, soldOutAt, name: named.name, nameW: words(named.name), venueW: words(members.find((m) => m.venue)?.venue) };
}

const fortnight = (s, d) => Math.max(0, s.seen[d] - s.seen[Math.min(MAX, d + 14)]);
/** Everything about a show at one moment that the estimate needs. */
const moment = (s, d) => ({ s, d, c: s.sold[d], pace: fortnight(s, d), lead: s.first - d });
const usable = (b, d) => b.sold[d] >= 3 && b.soldOutAt <= d;

function weightOf(t, b, P) {
  return Math.exp(
    P.name * likeness(t.s.nameW, b.nameW) + P.venue * (likeness(t.s.venueW, b.venueW) > 0.5 ? 1 : 0)
    - P.size * Math.abs(Math.log((t.c + 5) / (b.sold[t.d] + 5))) - P.lead * Math.abs(Math.log((Math.max(0, t.lead) + 3) / (Math.max(0, b.first - t.d) + 3)))
    - (P.age * Math.abs(t.s.D - b.D)) / 365);
}

function estimate(t, history, P, part = 1) {
  const { d } = t;
  const at = (b, arr, k) => arr[k] * part + arr[Math.min(MAX, k + 1)] * (1 - part); // today is only partly over
  let base = 0, left = 0, pace = 0, logs = 0, weights = 0;
  const used = [];
  for (const b of history) {
    if (b === t.s || !usable(b, d)) continue;
    const had = at(b, b.sold, d);
    if (had < 1) continue;
    const w = weightOf(t, b, P), n = w / (had + 10);
    base += n * had; left += n * (b.final[d] - had); pace += n * fortnight(b, d); logs += w * Math.log(Math.max(1, b.final[d] / had)); weights += w;
    used.push({ b, w, n, had });
  }
  if (!base) return null;
  // Averaging growth on a log scale keeps one freak show (a livestream that quintupled in its last week) from dominating.
  const grow = Math.exp(logs / weights) - 1;
  const byTotal = t.c * grow, byPace = pace > 0 && left > 0 ? t.pace * Math.min(20, (base * grow) / pace) : byTotal;
  return { finish: Math.max(t.c, t.c + (1 - P.mix) * byTotal + P.mix * byPace), used };
}

// ---------- back-testing ----------
// A show expected to double can miss by far more than one that's nearly done, so misses are compared per unit of growth.
const scaleOf = (finish, c) => Math.log(finish / c) + 0.15;
export const cases = (history) => history.flatMap((s) => CHECK_DAYS.filter((d) => s.sold[d] >= 8 && s.soldOutAt <= d).map((d) => moment(s, d)));
export function misses(tests, history, P) {
  const out = [];
  for (const t of tests) { const e = estimate(t, history, P); if (e) out.push({ d: t.d, c: t.c, finish: e.finish, miss: Math.log(t.s.final[t.d] / e.finish), scale: scaleOf(e.finish, t.c) }); }
  return out;
}
const score = (ms) => (ms.length ? ms.reduce((a, m) => a + Math.abs(m.miss), 0) / ms.length : Infinity);

/** One pass per setting, twice; a change has to earn its place (2% better), so a few odd shows can't swing it. */
export function tune(history) {
  let P = { ...START };
  const tests = cases(history);
  if (history.length < 10 || tests.length < 40) return { P, ms: misses(tests, history, P) };
  let best = score(misses(tests, history, P));
  for (let round = 0; round < 2; round++) for (const k of Object.keys(OPTIONS)) for (const v of OPTIONS[k]) {
    if (v === P[k]) continue;
    const Q = { ...P, [k]: v }, s = score(misses(tests, history, Q));
    if (s < best * 0.98) { best = s; P = Q; }
  }
  return { P, ms: misses(tests, history, P) };
}

/** How far out the estimate has been at about this stage and size: the range that held two times in three, and the typical miss. */
export function spread(ms, d, c, finish) {
  const k = scaleOf(finish, c);
  const near = ms.map((m) => ({ v: (m.miss / m.scale) * k, w: Math.exp(-2.5 * Math.abs(Math.log((m.d + 3) / (d + 3))) - 0.7 * Math.abs(Math.log((m.c + 5) / (c + 5)))) })).sort((a, b) => a.v - b.v);
  const total = near.reduce((a, m) => a + m.w, 0);
  if (!total) return null;
  const q = (p, arr) => { let acc = 0; for (const m of arr) { acc += m.w; if (acc >= p * total) return m.v; } return arr.at(-1).v; };
  const chance = (over) => near.filter((m) => m.v >= over).reduce((a, m) => a + m.w, 0) / total;
  return { chance, lo: q(1 / 6, near), hi: q(5 / 6, near), typical: q(0.5, near.map((m) => ({ v: Math.abs(m.v), w: m.w })).sort((a, b) => a.v - b.v)) };
}

// ---------- for the dashboard ----------
export function buildCurves() {
  const today = dayNo(localDay());
  const past = [], upcoming = new Map();
  for (const [id, members] of groupEvents(all("SELECT * FROM events WHERE COALESCE(status,'') != 'cancelled'"))) {
    const c = curve(id, effectiveMembers(members));
    if (!c) continue;
    if (c.D >= today) upcoming.set(id, c);
    else if (c.N >= MIN_SOLD) past.push(c);
  }
  return { past, upcoming, today };
}

let learned = { key: null };
function learn(past) {
  const key = past.map((s) => `${s.id}:${s.N}:${s.date}`).sort().join('|');
  if (learned.key !== key) learned = { key, ...tune(past) };
  return learned;
}

/** { showId: projection } for the given dashboard shows. */
export function projections(shows) {
  const todo = shows.filter((s) => !s.past && s.date);
  if (!todo.length) return {};
  const { past, upcoming, today } = buildCurves();
  const enough = past.length >= MIN_SHOWS;
  const { P, ms } = enough ? learn(past) : {};
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  const out = {};
  for (const show of todo) {
    const s = upcoming.get(show.id);
    const d = dayNo(show.date) - today;
    const cap = show.capacity || null;
    if (cap && show.sold >= cap) { out[show.id] = { status: 'soldout' }; continue; }
    if (!s || show.sold < 8 || d > MAX - 14 || s.first - d < 3) { out[show.id] = { status: 'early' }; continue; }
    const t = { ...moment(s, d), c: show.sold };
    const limit = (v) => Math.round(Math.max(show.sold, cap ? Math.min(cap, v) : v));
    const e = enough ? estimate(t, past, P, Math.max(0.05, hour / 24)) : null;
    if (!e || e.used.length < MIN_SHOWS) {
      const perDay = t.pace / Math.min(14, Math.max(1, t.lead)), raw = show.sold + perDay * d;
      out[show.id] = { status: 'ok', basis: 'pace', finish: limit(raw), sellOut: !!cap && raw >= cap, path: straight(show.sold, limit(raw), d) };
      continue;
    }
    const r = spread(ms, d, show.sold, e.finish);
    const lo = limit(e.finish * Math.exp(Math.min(0, r.lo))), hi = limit(e.finish * Math.exp(Math.max(0, r.hi)));
    const wsum = e.used.reduce((a, u) => a + u.w, 0);
    out[show.id] = {
      status: 'ok', basis: 'history', finish: limit(e.finish), lo, hi, sellOut: !!cap && e.finish >= cap, sellOutChance: cap ? Math.round(r.chance(Math.log(cap / e.finish)) * 100) : null, typical: Math.round((Math.exp(r.typical) - 1) * 100),
      shows: past.length, like: e.used.sort((a, b) => b.w - a.w).slice(0, 3).filter((u) => u.w / wsum > 0.04).map((u) => ({ name: u.b.name, date: u.b.date, then: Math.round(u.had), final: u.b.final[d] })),
      path: shape(e.used, show.sold, limit(e.finish), d),
    };
  }
  return out;
}

const straight = (from, to, d) => Array.from({ length: d + 1 }, (_, i) => Math.round(from + ((to - from) * i) / Math.max(1, d)));
/** Expected total at the end of each day from today to the show, following how the similar shows filled up. */
function shape(used, from, to, d) {
  const gain = (k) => Math.exp(used.reduce((a, u) => a + u.w * Math.log(Math.max(1, (u.b.sold[k] + u.b.final[d] - u.b.final[k]) / u.had)), 0) / used.reduce((a, u) => a + u.w, 0)) - 1;
  const total = gain(0);
  return total > 0 ? Array.from({ length: d + 1 }, (_, i) => Math.round(from + (to - from) * Math.min(1, gain(d - i) / total))) : straight(from, to, d);
}
