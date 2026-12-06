// Source registry: metadata only (no heavy imports — the web process loads this; workers load the module itself).
// To add a platform: write src/sources/<id>.js exporting sync(ctx), then describe it here. `fields` drives the
// Settings page and which credentials the worker is given; `logo` files live in public/logos (mono = black artwork, inverted in dark mode); see README "Adding a platform".
import { conf } from '../settings.js';

const mins = (k, d) => Math.max(5, Number(conf(k)) || d);

export const SOURCES = [
  {
    id: 'dice', label: 'DICE', kind: 'api', logo: { icon: 'dice-icon.png', full: 'dice-full.svg', mono: true }, intervalMin: () => mins('DICE_INTERVAL_MIN', 60),
    help: 'Uses DICE’s official partner API. Create the token in MIO. You need the Ticket Holder API token; the Event API token won’t work.',
    fields: [{ key: 'DICE_API_TOKEN', label: 'Ticket Holder API token', secret: true, required: true }],
  },
  {
    id: 'gigantic', label: 'Gigantic', kind: 'api', logo: { icon: 'gigantic-icon.svg', full: 'gigantic-full.svg', mono: true }, intervalMin: () => mins('GIGANTIC_INTERVAL_MIN', 60),
    help: 'Uses Gigantic’s Dashboard Reporting API. Gigantic issue the key on request: ask your account contact for API access.',
    fields: [
      { key: 'GIGANTIC_API_KEY', label: 'API key', secret: true, required: true },
      { key: 'GIGANTIC_PROMOTER_ID', label: 'Promoter ID', help: 'Only needed if your key covers more than one promoter.' },
    ],
  },
  {
    id: 'wegottickets', label: 'WeGotTickets', kind: 'browser', logo: { icon: 'wegottickets-icon.png', full: 'wegottickets-full.webp' }, intervalMin: () => mins('SCRAPE_INTERVAL_MIN', 360),
    help: 'WeGotTickets has no API, so the hub signs in to your client admin with a browser and reads the sales report. Check their terms allow this for your account.',
    fields: [
      { key: 'WEGOTTICKETS_USERNAME', label: 'Username', required: true },
      { key: 'WEGOTTICKETS_PASSWORD', label: 'Password', secret: true, password: true, required: true },
    ],
  },
];
// Platforms a CSV can be uploaded for (the sources above + a catch-all for door sales, other sellers…).
export const PLATFORMS = [...SOURCES.map((s) => ({ id: s.id, label: s.label, logo: s.logo })), { id: 'venue', label: 'Venue', logo: { icon: 'venue-icon.svg' } }, { id: 'other', label: 'Other' }];
export const byId = Object.fromEntries(SOURCES.map((s) => [s.id, s]));
export const platformLabel = (id) => (PLATFORMS.find((p) => p.id === id) || { label: id }).label;
const enabledKey = (id) => `_enabled_${id}`;
export const enabled = (s) => conf(enabledKey(s.id)) !== 'off';
export const ENABLED_KEY = enabledKey;
export const missing = (s) => s.fields.filter((f) => f.required && !conf(f.key)).map((f) => f.label);
export const configured = (s) => enabled(s) && !missing(s).length;

/** A worker gets its own platform's credentials and nobody else's. */
export function workerEnv(s) {
  const env = { ...process.env };
  for (const k of ['SSO_KEY', 'SETTINGS_KEY', 'RESEND_API_KEY', ...SOURCES.flatMap((x) => x.fields.map((f) => f.key))]) delete env[k];
  for (const f of s.fields) if (conf(f.key)) env[f.key] = conf(f.key);
  return env;
}
