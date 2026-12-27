// Margin's library: everything you have watched, on one page of its own.
// Opened from the panel, or from the address bar with "mg".

import { call, trouble } from './common.js';
import { Notebook } from './notebook.js';
import { Exams } from './exams.js';
import { drawLectures } from './lectures.js';

const main = document.getElementById('main');
const root = document.documentElement;

const app = {
  shelf: null,
  leaving: [],
  /** Something to stop when this view is left. */
  onLeave(fn) { this.leaving.push(fn); },
  async reload() { this.shelf = await call('GET', '/shelf'); },
  route,
};
const notebook = new Notebook(app);
const exams = new Exams(app);

async function route() {
  app.leaving.splice(0).forEach((fn) => fn());
  document.getElementById('slip').hidden = true;
  const hash = location.hash.slice(1);
  const [view, rest] = [hash.split('/')[0], hash.split('/').slice(1).join('/')];
  const name = ['exams', 'lectures'].includes(view) ? view : 'notebook';
  document.querySelectorAll('[data-view]').forEach((a) => (a.dataset.view === name ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  main.onclick = null;
  scrollTo(0, 0);
  try {
    if (!app.shelf) await app.reload();
    if (name === 'exams') await exams.draw(main, rest);
    else if (name === 'lectures') drawLectures(main, app.shelf);
    else {
      const ask = hash.startsWith('q=') ? decodeURIComponent(hash.slice(2)) : '';
      if (ask) history.replaceState(null, '', '#'); // asked once, not again on every reload
      await notebook.draw(main, { ask });
    }
  } catch (e) {
    console.error(e);
    main.innerHTML = `<section class="row"><div class="m"></div><div class="c">${trouble(e)}<div class="actions"><button class="btn quiet" id="again">Try again</button></div></div></section>`;
    document.getElementById('again').addEventListener('click', () => { app.shelf = null; route(); });
  }
}

// Paper by day, night by night, or as you last chose.
const night = matchMedia('(prefers-color-scheme: dark)');
function light() {
  const chosen = localStorage.getItem('margin-page');
  const dark = chosen ? chosen === 'night' : night.matches;
  root.toggleAttribute('data-night', dark);
  document.getElementById('theme').textContent = dark ? 'Day' : 'Night';
}
document.getElementById('theme').addEventListener('click', () => {
  localStorage.setItem('margin-page', root.hasAttribute('data-night') ? 'day' : 'night');
  light();
});
night.addEventListener('change', light);
light();

addEventListener('hashchange', route);
// Back on this tab after watching or answering somewhere else: the page is brought up to date.
let away = 0;
document.addEventListener('visibilitychange', async () => {
  if (document.hidden) { away = Date.now(); return; }
  if (!app.shelf || Date.now() - away < 30000) return;
  await app.reload().catch(() => {});
  if (document.getElementById('memory') && !notebook.talk.length) notebook.page();
});
route();
