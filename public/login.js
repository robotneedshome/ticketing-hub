const $ = (s) => document.querySelector(s);
const form = $('#form'), msg = $('#msg');
const { setup } = await (await fetch('/api/auth')).json();
if (setup) {
  $('#title').textContent = 'Set up your ticket hub';
  $('#intro').innerHTML = 'Choose a password for this dashboard. The setup code is in the server log: run <code>docker compose logs ticketing</code>.';
  $('#codeRow').hidden = $('#againRow').hidden = false;
  form.code.required = form.again.required = true;
  form.password.minLength = 10;
  $('#go').textContent = 'Set password';
} else $('#intro').hidden = true;
form.password.autocomplete = setup ? 'new-password' : 'current-password';
form.hidden = false;
(setup ? form.code : form.password).focus();
form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  msg.textContent = '';
  if (setup && form.password.value !== form.again.value) { msg.textContent = 'The two passwords don’t match.'; return; }
  $('#go').disabled = true;
  const res = await fetch(`/api/auth/${setup ? 'setup' : 'login'}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: form.code.value, password: form.password.value }) }).catch(() => null);
  if (res?.ok) { location.href = setup ? '/settings' : '/'; return; }
  msg.textContent = (await res?.json().catch(() => null))?.error || 'Couldn’t reach the server.';
  $('#go').disabled = false;
});
