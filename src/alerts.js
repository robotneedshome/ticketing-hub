// Email alerts via Resend (resend.com). Silent no-op until a key, a sender and your address are set.
import { conf } from './settings.js';

/** The people who run the hub. Problems only ever go to these addresses, never to the sales-update recipients. */
export const admins = () => conf('ALERT_EMAIL').split(/[,;\s]+/).filter(Boolean);
export const alertsEnabled = () => !!(conf('RESEND_API_KEY') && admins().length && conf('ALERT_FROM'));

export async function sendAlert(subject, lines) {
  if (!alertsEnabled()) return false;
  const text = [...lines, '', conf('PUBLIC_URL')].join('\n').trim();
  if (process.env.MAIL_DRY_RUN === '1') { console.log('[alert] DRY RUN', subject); return true; }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${conf('RESEND_API_KEY')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: conf('ALERT_FROM'), to: admins(), subject: `[ticketing] ${subject}`, text }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) console.error('[alert] resend', res.status, (await res.text()).slice(0, 200));
    return res.ok;
  } catch (e) { console.error('[alert]', e.message); return false; }
}
