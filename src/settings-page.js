// What the Settings page shows and may change. Saved secrets are never sent back to the browser: a secret field only
// reports that it's filled in, where from, and (for long API keys, not passwords) its last four characters.
import { conf, origin, save } from './settings.js';
import { SOURCES, byId, enabled, configured, ENABLED_KEY } from './sources/index.js';
import * as jobs from './jobs.js';

const EMAIL = {
  id: 'email', label: 'Email', help: 'For problem alerts to you, and the sales updates you send or schedule for other people. Uses Resend (resend.com): create an API key there and verify the domain you send from.',
  fields: [
    { key: 'RESEND_API_KEY', label: 'Resend API key', secret: true },
    { key: 'ALERT_EMAIL', label: 'Admin email addresses', help: 'Anything that goes wrong is emailed here and nowhere else. Separate several with commas. Replies to sales updates go to the first one.', check: 'emails' },
    { key: 'ALERT_FROM', label: 'Send alerts from', placeholder: 'Ticket hub <tickets@example.com>', check: 'sender' },
    { key: 'UPDATE_FROM', label: 'Send updates from', placeholder: 'Your Name <you@example.com>', help: 'Leave blank to use the same sender as alerts.', check: 'sender' },
    { key: 'PUBLIC_URL', label: 'Dashboard address', placeholder: 'https://tickets.example.com', help: 'Linked at the end of alerts.', check: 'url' },
  ],
};
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const ADDRESS = '[^\\s@<>",;]+@[^\\s@<>",;]+\\.[a-z]{2,}';
const CHECKS = {
  emails: [new RegExp(`^${ADDRESS}(\\s*[,;]\\s*${ADDRESS})*$`, 'i'), 'needs to be one or more email addresses, separated by commas'],
  sender: [new RegExp(`^(${ADDRESS}|[^<>]+<${ADDRESS}>)$`, 'i'), 'needs to look like Name <you@example.com>'],
  url: [/^https?:\/\/[^\s]+$/i, 'needs to start with https:// or http://'],
};

export function describeSettings() {
  const status = Object.fromEntries(jobs.status().map((s) => [s.id, s]));
  const field = ({ check, ...f }) => {
    const v = conf(f.key);
    return { ...f, set: !!v, from: origin(f.key), ...(f.secret ? { hint: !f.password && v.length >= 20 ? v.slice(-4) : null } : { value: v }) };
  };
  return [
    ...SOURCES.map((s) => ({
      id: s.id, label: s.label, platform: true, kind: s.kind, help: s.help, fields: s.fields.map(field), enabled: enabled(s), configured: configured(s),
      logo: s.logo, state: status[s.id].state, stale: status[s.id].stale, prompt: status[s.id].prompt, lastOk: status[s.id].lastOk, lastError: ['error', 'needs_login'].includes(status[s.id].state) ? status[s.id].lastError : null,
    })),
    { ...EMAIL, fields: EMAIL.fields.map(field) },
  ];
}

/** {values: {KEY: text}, remove: [KEY], enabled}. A blank secret means "keep what's saved"; `remove` clears it. */
export function updateSettings(groupId, { values = {}, remove = [], enabled: on }) {
  const source = byId[groupId];
  const group = source || (groupId === EMAIL.id ? EMAIL : null);
  if (!group) throw Object.assign(new Error('no such settings group'), { status: 404 });
  const changes = [];
  for (const f of group.fields) {
    if (remove.includes(f.key)) { if (conf(f.key)) changes.push([f.key, '']); continue; }
    if (typeof values[f.key] !== 'string') continue;
    const v = values[f.key].trim();
    if (f.secret && !v) continue;
    if (v.length > 4000 || /[\u0000-\u001f\u007f]/.test(v)) throw bad(`${f.label} has characters that can’t be used`);
    if (v && f.check && !CHECKS[f.check][0].test(v)) throw bad(`${f.label} ${CHECKS[f.check][1]}`);
    if (v !== conf(f.key)) changes.push([f.key, v]);
  }
  if (source && changes.length) jobs.assertIdle(source.id);
  for (const [k, v] of changes) save(k, v);
  const toggled = source && typeof on === 'boolean' && on !== enabled(source);
  if (toggled) save(ENABLED_KEY(source.id), on ? '' : 'off');
  if (source && changes.length) jobs.reconnect(source.id);
  else if (toggled && configured(source)) jobs.enqueue(source.id, { manual: true });
}
