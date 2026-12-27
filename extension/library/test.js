// Being tested: one question at a time, from your own notes. You say how it
// went, and the topic's ink follows. Stop whenever you like: there is no
// streak to keep and no number to reach.

import { call, escapeHtml, answerHtml, dress, sourceHtml, trouble, plural } from './common.js';

const GRADES = [[1, 'Forgot', 'g1'], [2, 'Shaky', 'g2'], [3, 'Knew it', '']];

export async function startTest(app, { keys = null, topic = null, by = null }) {
  const main = document.getElementById('main');
  main.innerHTML = '<section class="row"><div class="m"></div><div class="c"><p class="looking">Choosing questions</p></div></section>';
  scrollTo(0, 0);
  let cards;
  try {
    ({ cards } = await call('POST', '/shelf/cards', { keys, topic, by, limit: topic ? 20 : 12 }));
  } catch (e) {
    main.innerHTML = `<section class="row"><div class="m"></div><div class="c">${trouble(e)}</div></section>`;
    return;
  }
  const tally = { 1: 0, 2: 0, 3: 0 };
  let i = 0;
  let open = false;
  const leave = async () => {
    document.removeEventListener('keydown', onKey);
    await app.reload();
    app.route();
  };

  function draw() {
    open = false;
    const card = cards[i];
    if (!card) {
      const n = tally[1] + tally[2] + tally[3];
      main.innerHTML = `<section class="row"><div class="m"></div><div class="c">${n
        ? `<h1>${tally[3]} of ${n} known</h1><p>${tally[1] ? `${plural(tally[1], 'topic')} you forgot will come back first.` : 'Nothing forgotten this time.'}</p>`
        : '<h1>Nothing left to ask</h1><p>Every question in these notes is still fresh in your head.</p>'}
        <div class="actions">${n && !topic ? '<button class="btn" data-do="more">More questions</button>' : ''}<button class="btn quiet" data-do="leave">Back to the notebook</button></div></div></section>`;
      return;
    }
    main.innerHTML = `<section class="row answer-row"><div class="m"><span>${i + 1} of ${cards.length}</span></div><div class="c">
      <div class="card-q answer" style="font-family:var(--display)">${answerHtml(card.front, { folder: card.folder })}</div>
      <div class="actions" id="ask-actions"><button class="btn" data-do="show">Show the answer<kbd>space</kbd></button><button class="link" data-do="leave">Stop</button></div>
      <div id="back" hidden></div></div></section>`;
    dress(main.querySelector('.card-q'));
    main.querySelector('[data-do="show"]').focus({ preventScroll: true });
  }

  function show() {
    if (open || !cards[i]) return;
    open = true;
    const card = cards[i];
    const back = main.querySelector('#back');
    main.querySelector('#ask-actions').hidden = true;
    back.hidden = false;
    back.innerHTML = `<div class="answer card-a">${answerHtml(card.back, { folder: card.folder })}</div>
      <div class="actions">${GRADES.map(([g, name, cls]) => `<button class="btn ${cls}" data-grade="${g}">${name}<kbd>${g}</kbd></button>`).join('')}<button class="link" data-do="leave">Stop</button></div>`;
    main.querySelector('.m').innerHTML = sourceHtml({ ...card.source, n: '' });
    main.querySelector('.m').addEventListener('error', (e) => e.target.remove(), true);
    dress(back);
  }

  async function grade(g) {
    const card = cards[i];
    if (!open || !card) return;
    tally[g] += 1;
    i += 1;
    draw();
    try { await call('POST', '/shelf/answer', { card: card.id, key: card.key, grade: g }); } catch (e) {
      main.querySelector('.c')?.insertAdjacentHTML('beforeend', trouble(e));
    }
  }

  function onKey(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (!main.isConnected || !cards) return;
    if (e.key === ' ' && !open) { e.preventDefault(); show(); }
    if (open && ['1', '2', '3'].includes(e.key)) grade(Number(e.key));
    if (e.key === 'Escape') leave();
  }
  document.addEventListener('keydown', onKey);
  app.onLeave(() => document.removeEventListener('keydown', onKey));
  main.onclick = (e) => {
    const b = e.target.closest('button');
    if (b?.dataset.grade) grade(Number(b.dataset.grade));
    if (b?.dataset.do === 'show') show();
    if (b?.dataset.do === 'leave') leave();
    if (b?.dataset.do === 'more') { document.removeEventListener('keydown', onKey); startTest(app, { keys, topic, by }); }
  };
  draw();
}
