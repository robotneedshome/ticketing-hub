// Light/dark: follows the system unless overridden with the header menu. The choice is kept in this browser.
// Loaded in <head> without defer, so the page never flashes the wrong colours.
(() => {
  const system = matchMedia('(prefers-color-scheme: dark)');
  const read = () => { try { return localStorage.getItem('theme'); } catch { return null; } };
  let choice = read();
  const apply = () => {
    if (!['light', 'dark'].includes(choice)) choice = 'system';
    document.documentElement.dataset.theme = choice === 'system' ? (system.matches ? 'dark' : 'light') : choice;
    const menu = document.getElementById('theme');
    if (menu) menu.value = choice;
  };
  apply();
  system.addEventListener('change', apply);
  addEventListener('storage', (ev) => { if (ev.key === 'theme' || ev.key === null) { choice = read(); apply(); } });
  addEventListener('pageshow', () => { choice = read() || choice; apply(); });
  document.addEventListener('DOMContentLoaded', apply);
  document.addEventListener('change', (ev) => {
    if (ev.target.id !== 'theme') return;
    choice = ev.target.value;
    try { choice === 'system' ? localStorage.removeItem('theme') : localStorage.setItem('theme', choice); } catch {}
    apply();
  });
})();
