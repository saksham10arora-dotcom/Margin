// Every lecture, by course.

import { escapeHtml, plural } from './common.js';

const when = (s) => (s ? new Date(s * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: new Date(s * 1000).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) : '');

export function drawLectures(main, shelf) {
  const written = shelf.lectures.filter((l) => l.note).length;
  main.onclick = null;
  main.innerHTML = `<section class="row"><div class="m"></div><div class="c"><h1>Lectures</h1>
    <p class="quiet-text">${plural(shelf.lectures.length, 'lecture')} watched with Margin, ${written} with a note.</p>
    <input class="find" type="search" placeholder="Find a lecture" aria-label="Find a lecture"></div></section><div id="list" class="gap-s"></div>`;
  const find = main.querySelector('.find');
  const draw = () => {
    const want = find.value.toLowerCase().split(/\s+/).filter(Boolean);
    const courses = new Map();
    for (const l of shelf.lectures) {
      const text = `${l.title} ${l.course || ''} ${l.author || ''} ${l.gist || ''}`.toLowerCase();
      if (want.every((w) => text.includes(w))) courses.set(l.course || 'On their own', [...(courses.get(l.course || 'On their own') || []), l]);
    }
    main.querySelector('#list').innerHTML = [...courses].map(([name, ls]) => `
      <section class="row gap"><div class="m"></div><div class="c"><h2>${escapeHtml(name)}</h2></div></section>
      ${ls.sort((a, b) => (a.place ?? 1e6) - (b.place ?? 1e6) || (b.last ?? 0) - (a.last ?? 0)).map((l) => `<div class="row lecture"><div class="m" style="padding-top:3px">${when(l.last)}</div><div class="c">
        <div class="title">${l.url ? `<a href="${escapeHtml(l.url)}" target="_blank" rel="noopener">${escapeHtml(l.title || 'Untitled')}</a>` : escapeHtml(l.title || 'Untitled')}</div>
        ${l.gist ? `<p>${escapeHtml(l.gist)}</p>` : ''}
        <div class="links">${l.obsidian ? `<a href="${escapeHtml(l.obsidian)}">Open the note</a>` : '<span>No note yet</span>'}${l.slides ? `<span>${plural(l.slides, 'slide')}</span>` : ''}</div></div></div>`).join('')}`).join('')
      || '<section class="row"><div class="m"></div><div class="c quiet-text">No lecture matches that.</div></section>';
  };
  find.addEventListener('input', draw);
  draw();
}
