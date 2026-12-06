const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401) { location.href = '/login'; throw new Error('signed out'); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}
const when = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const BUSY = ['running', 'queued'];

// Status, retry and log only appear while something is wrong (or while new details are being checked).
const checking = new Set();
const broken = (g) => g.configured && (g.stale || g.lastError || g.state === 'awaiting_code');
function statusOf(g) {
  if (!g.platform || !g.configured) return '';
  if (BUSY.includes(g.state)) return checking.has(g.id) || g.stale ? '<p class="state info">↻ Checking…</p>' : '';
  if (g.state === 'awaiting_code') return `<p class="state info">✉︎ ${esc(g.prompt)}</p><div class="field-row"><input data-code inputmode="numeric" autocomplete="one-time-code" aria-label="Login code" placeholder="Code"><button type="button" class="btn primary" data-sendcode="${g.id}">Send code</button></div>`;
  if (broken(g)) return `<p class="state critical">✕ Not syncing${g.lastOk ? ` since ${when(g.lastOk)}` : ''}</p>${g.lastError ? `<p class="src-err">${esc(g.lastError)}</p>` : ''}
    <div class="btn-row"><button type="button" class="btn small" data-retry="${g.id}">Try again</button><button type="button" class="btn small" data-log="${g.id}">View log</button></div><div class="log" data-logbox hidden></div>`;
  return checking.has(g.id) && g.state === 'ok' ? '<p class="state good">✓ Working</p>' : '';
}
function fieldHtml(g, f) {
  const id = `f-${f.key}`;
  const saved = f.secret && f.set ? `Saved${f.hint ? `, ending ${esc(f.hint)}` : ''}${f.from === 'env' ? ' (from .env)' : ''}. Leave blank to keep it.` : !f.secret && f.from === 'env' ? 'From .env. Saving a change here overrides it.' : '';
  return `<div class="field"><label for="${id}">${esc(f.label)}${f.required || !g.platform ? '' : ' (optional)'}</label>
    <div class="field-row"><input id="${id}" name="${esc(f.key)}" ${f.secret ? `type="password" autocomplete="new-password" placeholder="${f.set ? '••••••••••••' : ''}"` : `type="text" autocomplete="off" value="${esc(f.value)}" placeholder="${esc(f.placeholder || '')}"`} spellcheck="false" aria-describedby="${id}-h">
    ${f.secret && f.set ? `<button type="button" class="btn danger" data-remove="${esc(f.key)}" aria-label="Remove ${esc(f.label)}">Remove</button>` : ''}</div>
    <p class="hint" id="${id}-h">${[f.help && esc(f.help), saved].filter(Boolean).join(' ')}</p></div>`;
}
const cardHtml = (g) => `<form class="panel stack" data-group="${g.id}" id="${g.id}" novalidate>
  ${g.platform ? `<div class="set-head"><h3>${g.logo ? `<img class="logo-full${g.logo.mono ? ' mono' : ''}" src="/logos/${g.logo.full}" alt="${esc(g.label)}">` : esc(g.label)}</h3></div>` : ''}
  <p class="hint">${esc(g.help)}</p>
  ${g.platform ? `<div class="status" data-state>${statusOf(g)}</div>` : ''}
  ${g.fields.map((f) => fieldHtml(g, f)).join('')}
  ${g.platform ? `<label class="toggle"><input type="checkbox" name="_enabled" ${g.enabled ? 'checked' : ''}> Sync this platform</label>` : ''}
  <p class="msg" role="status"></p>
  <div class="btn-row"><button class="btn primary">${g.platform ? 'Save and check' : 'Save'}</button>${g.platform ? '' : '<button type="button" class="btn" data-test>Send a test email</button>'}</div></form>`;

function draw(data, only) {
  for (const g of data.groups) {
    const old = $(`[data-group="${g.id}"]`);
    if (!old) $(g.platform ? '#platforms' : '#email').insertAdjacentHTML('beforeend', cardHtml(g));
    else if (g.id === only) old.outerHTML = cardHtml(g);
    else if (g.platform) { // refresh the status without touching anything half-typed
      const el = $('[data-state]', old), html = statusOf(g);
      if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
    }
  }
  $('#account').hidden = $('#signOut').hidden = data.auth !== 'password';
  clearTimeout(draw.t);
  if (data.groups.some((g) => BUSY.includes(g.state))) draw.t = setTimeout(async () => draw(await api('/api/settings')), 2500);
}
function say(form, text, ok) { const m = $('.msg', form); m.className = `msg ${ok ? 'ok' : 'err'}`; m.textContent = text; }

async function saveGroup(form, remove = []) {
  const id = form.dataset.group;
  const values = Object.fromEntries([...form.querySelectorAll('.field input')].filter((i) => !remove.includes(i.name)).map((i) => [i.name, remove.length ? undefined : i.value]));
  const btn = $('.btn.primary', form); btn.disabled = true;
  try {
    checking.add(id);
    const data = await api(`/api/settings/${id}`, { values, remove, ...(form._enabled && !remove.length ? { enabled: form._enabled.checked } : {}) });
    draw(data, id);
    say($(`[data-group="${id}"]`), remove.length ? 'Removed.' : 'Saved.', true);
  } catch (e) { say(form, e.message, false); btn.disabled = false; }
}
document.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  if (f.dataset.group) return saveGroup(f);
  try { await api('/api/auth/password', { current: f.current.value, password: f.password.value }); f.reset(); say(f, 'Password changed.', true); } catch (e) { say(f, e.message, false); }
});
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  const form = b.closest('form');
  if (b.dataset.remove && confirm('Remove this saved key or password?')) return saveGroup(form, [b.dataset.remove]);
  if ('test' in b.dataset) {
    b.disabled = true;
    try { const r = await api('/api/alerts/test', {}); say(form, r.ok ? 'Test email sent to your address.' : 'Resend refused it. Check the key, and that the sender’s domain is verified.', r.ok); } catch (e) { say(form, e.message, false); }
    b.disabled = false;
  }
  try {
    if (b.dataset.retry) { checking.add(b.dataset.retry); await api('/api/sync', { source: b.dataset.retry }); return draw(await api('/api/settings')); }
    if (b.dataset.sendcode) { await api(`/api/sources/${b.dataset.sendcode}/code`, { code: $('[data-code]', form).value }); checking.add(b.dataset.sendcode); return draw(await api('/api/settings')); }
    if (b.dataset.log) {
      const box = $('[data-logbox]', form);
      if (!box.hidden) { box.hidden = true; return; }
      box.innerHTML = (await api(`/api/sources/${b.dataset.log}/log`)).map((l) => `<div class="${l.level === 'error' ? 'src-err' : ''}"><time>${when(l.ts)}</time> ${esc(l.msg)}</div>`).join('') || 'Nothing logged yet.';
      box.hidden = false;
    }
  } catch (e) { say(form, e.message, false); }
  if (b.id === 'signOut') { await api('/api/auth/logout', {}); location.href = '/login'; }
});
draw(await api('/api/settings'));
if (location.hash) $(`[data-group="${CSS.escape(location.hash.slice(1))}"]`)?.scrollIntoView();
