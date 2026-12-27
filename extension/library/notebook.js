// The notebook: ask anything you have watched, and the page of everything you
// have learned, in ink that fades the way your memory does.

import {
  call, stream, node, escapeHtml, answerHtml, dress, sourceHtml, linkCites, thin, trouble, strength, FAINT, percent, plural, dayName, examTime, until, now, DAY, Problem,
} from './common.js';
import { startTest } from './test.js';

export class Notebook {
  constructor(app) {
    this.app = app;
    this.at = 0;        // days ahead on the dial
    this.scope = '';    // '', 'exam:<id>' or 'course:<name>'
    this.talk = [];
  }

  // --- what is being looked at ----------------------------------------------------------

  /** The lectures in scope, or null for all of them. */
  keys() {
    const { lectures, exams } = this.app.shelf;
    if (this.scope.startsWith('exam:')) return exams.find((e) => e.id === this.scope.slice(5))?.keys ?? null;
    if (this.scope.startsWith('course:')) return lectures.filter((l) => (l.course || 'On their own') === this.scope.slice(7)).map((l) => l.key);
    return null;
  }

  async draw(main, { ask = '' } = {}) {
    const { lectures, exams } = this.app.shelf;
    if (!lectures.length) {
      main.innerHTML = `<section class="row"><div class="m"></div><div class="c"><h1>Nothing in the notebook yet</h1>
        <p>Open a lecture on YouTube, Udemy, Coursera or DeepLearning.AI and press Margin's button. What you watch lands here.</p></div></section>`;
      return;
    }
    const courses = [...new Set(lectures.filter((l) => l.note).map((l) => l.course || 'On their own'))];
    const upcoming = exams.filter((e) => e.date && until(examTime(e.date)) !== 'past');
    main.innerHTML = `
      <section class="row"><div class="m" id="recent"></div><div class="c">
        <form class="ask" id="ask"><textarea id="q" rows="1" maxlength="1500" aria-label="Your question" placeholder="Ask anything you've watched"></textarea>
          <button class="btn" type="submit" hidden>Ask</button></form>
        <div class="ask-under"><span>Looking in <select class="scope" id="scope" aria-label="Which lectures">
          <option value="">all ${lectures.length} lectures</option>
          ${exams.length ? `<optgroup label="Exams">${exams.map((e) => `<option value="exam:${e.id}">${escapeHtml(e.name)}</option>`).join('')}</optgroup>` : ''}
          <optgroup label="Courses">${courses.map((c) => `<option value="course:${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}</optgroup>
        </select></span></div>
      </div></section>
      <div id="talk"></div>
      <div id="hits" class="hits" hidden></div>
      <section id="memory" class="gap">
        <div class="row"><div class="m"></div><div class="c">
          <p class="when" id="when" aria-live="polite"></p>
          <div class="dial" id="dial"></div>
          <p class="legend"><span><i>In ink</i> you know it</span><span><i class="f">Faded</i> you are losing it</span><span><i class="p">Pencil</i> never tested</span></p>
          <div class="actions" style="margin:0 0 30px"><button class="btn" id="test" type="button">Test me</button><span class="quiet-text" id="test-what"></span></div>
        </div></div>
        <div id="page" class="ruled"></div>
      </section>`;
    this.main = main;
    this.upcoming = upcoming;
    const scope = main.querySelector('#scope');
    if ([...scope.options].some((o) => o.value === this.scope)) scope.value = this.scope; else this.scope = '';
    scope.addEventListener('change', () => { this.scope = scope.value; this.talk = []; this.page(); });
    this.wireAsk();
    this.page();
    this.drawRecent();
    main.querySelector('#test').addEventListener('click', () => this.test());
    if (ask) this.ask(ask); else if (matchMedia('(min-width: 721px)').matches) main.querySelector('#q').focus({ preventScroll: true });
  }

  // --- the page that fades ------------------------------------------------------------------

  page() {
    const keys = this.keys();
    const inScope = keys && new Set(keys);
    const { lectures, topics } = this.app.shelf;
    const by = new Map(lectures.map((l) => [l.key, l]));
    this.topics = topics.filter((t) => !inScope || inScope.has(t.key));
    const courses = new Map();
    for (const l of lectures) { // most recently watched course first, its lectures in course order
      if (l.note && (!inScope || inScope.has(l.key))) courses.set(l.course || 'On their own', []);
    }
    for (const t of this.topics) courses.get(by.get(t.key)?.course || 'On their own')?.push(t);
    const place = (t) => by.get(t.key)?.place ?? 1e6;
    const page = this.main.querySelector('#page');
    page.innerHTML = [...courses].filter(([, ts]) => ts.length).map(([name, ts]) => `
      <div class="row course"><div class="m"><b>${escapeHtml(name)}</b></div><div class="c words">${
  ts.sort((a, b) => place(a) - place(b) || a.key.localeCompare(b.key) || (a.t ?? 0) - (b.t ?? 0))
    .map((t) => `<button class="word" type="button" data-id="${t.id}" aria-haspopup="dialog">${escapeHtml(t.title)}</button>`).join(' ')
}</div></div>`).join('');
    this.main.querySelector('#memory').hidden = !this.topics.length;
    page.onclick = (e) => { const w = e.target.closest('.word'); if (w) this.slip(w); };
    this.dial();
    this.fade();
  }

  dial() {
    const exam = this.scope.startsWith('exam:') && this.app.shelf.exams.find((e) => e.id === this.scope.slice(5));
    const ahead = (e) => Math.ceil((examTime(e.date) - Date.now()) / 86400000);
    const shown = (exam ? [exam] : this.upcoming).filter((e) => e.date && ahead(e) > 0).sort((a, b) => ahead(a) - ahead(b));
    const span = Math.max(30, ...shown.map((e) => ahead(e)));
    this.at = Math.min(this.at, span);
    const at = (d) => `calc(${(d / span) * 100}% + ${8 - 16 * (d / span)}px)`; // the middle of the thumb there
    // One label for exams that fall together: names on top of each other cannot be read.
    const ticks = [];
    for (const e of shown) if (!ticks.length || (ahead(e) - ahead(ticks.at(-1))) / span > 0.22) ticks.push(e);
    const dial = this.main.querySelector('#dial');
    dial.innerHTML = `<input type="range" min="0" max="${span}" step="1" value="${this.at}" aria-label="The page as it will be on">
      <button class="tick" type="button" data-d="0" style="left:0">Today</button>
      ${ticks.filter((e) => ahead(e) / span > 0.14).map((e) => `<button class="tick${ahead(e) / span > 0.86 ? ' end' : ''}" type="button" data-d="${ahead(e)}" style="left:${ahead(e) / span > 0.86 ? '100%' : at(ahead(e))}" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</button>`).join('')}
      ${ticks.length ? '' : `<button class="tick end" type="button" data-d="${span}" style="left:100%">In a month</button>`}`;
    const range = dial.querySelector('input');
    range.addEventListener('input', () => { this.at = Number(range.value); this.fade(); });
    dial.addEventListener('click', (e) => {
      if (!e.target.dataset?.d) return;
      range.value = e.target.dataset.d;
      this.at = Number(range.value);
      this.fade();
    });
  }

  fade() {
    const at = now() + this.at * DAY;
    const by = new Map(this.topics.map((t) => [t.id, t]));
    let tested = 0; let faint = 0;
    for (const w of this.main.querySelectorAll('.word')) {
      const k = strength(by.get(w.dataset.id), at);
      w.classList.toggle('untested', k === null);
      if (k === null) continue;
      tested += 1;
      if (k < FAINT) faint += 1;
      // Recall lives between about 0.4 and 1; spread over the whole range of the ink.
      w.style.setProperty('--k', Math.max(0, Math.min(1, (k - 0.45) / 0.5)).toFixed(3));
    }
    const day = new Date(Date.now() + this.at * 86400000);
    const total = this.topics.length;
    const strong = tested - faint;
    this.main.querySelector('#when').textContent = !tested
      ? `${plural(total, 'topic')} learned, none tested yet.`
      : this.at === 0 ? `${plural(strong, 'topic')} in ink today${faint ? `, ${faint} fading` : ''}.`
        : `On ${dayName(day, true)}: ${strong} still in ink, ${faint} faded.`;
    this.main.querySelector('#test-what').textContent = faint ? 'What is fading comes first.' : tested ? 'Starts with topics you were never asked about.' : 'Answer a question and its topic turns to ink.';
  }

  /** What to be tested for: the exam in scope, or the day on the dial. */
  by() {
    const exam = this.scope.startsWith('exam:') && this.app.shelf.exams.find((e) => e.id === this.scope.slice(5));
    if (exam?.date && examTime(exam.date) > new Date()) return examTime(exam.date) / 1000;
    return this.at ? now() + this.at * DAY : null;
  }

  test(topic = null) {
    startTest(this.app, { keys: this.keys(), topic, by: this.by() });
  }

  slip(word) {
    const slip = document.getElementById('slip');
    const topic = this.topics.find((t) => t.id === word.dataset.id);
    const lecture = this.app.shelf.lectures.find((l) => l.key === topic.key);
    const k = strength(topic);
    const later = this.at ? strength(topic, now() + this.at * DAY) : null;
    const link = topic.t === null || !lecture?.url ? lecture?.url : `${lecture.url}`;
    slip.innerHTML = `<h3>${escapeHtml(topic.title)}</h3>
      <p>${escapeHtml(lecture?.title || '')}</p>
      <p>${k === null ? 'Never tested, so Margin cannot say how well you know it.'
    : topic.known.every(([, , g]) => g === 1) ? 'You forgot it last time.' : `You would recall it ${percent(k)} of the time today${later === null ? '' : `, and ${percent(later)} on ${dayName(new Date(Date.now() + this.at * 86400000))}`}.`}</p>
      <div class="actions"><button class="btn" data-do="test" ${topic.cards ? '' : 'hidden'}>Test me</button>
        <button class="link" data-do="ask">Explain it</button>
        ${link ? '<a class="link" data-do="watch" target="_blank" rel="noopener">Watch that part</a>' : ''}
        ${lecture?.obsidian ? `<a class="link" href="${escapeHtml(lecture.obsidian)}">Open the note</a>` : ''}</div>`;
    const watch = slip.querySelector('[data-do="watch"]');
    if (watch) watch.href = momentUrl(lecture, topic.t);
    slip.hidden = false;
    const box = word.getClientRects()[0];
    const left = Math.min(Math.max(12, box.left), innerWidth - slip.offsetWidth - 12);
    const below = box.bottom + 8 + slip.offsetHeight < innerHeight || box.top < slip.offsetHeight + 16;
    slip.style.left = `${left + scrollX}px`;
    slip.style.top = `${(below ? word.getClientRects()[word.getClientRects().length - 1].bottom + 6 : box.top - slip.offsetHeight - 6) + scrollY}px`;
    word.setAttribute('aria-expanded', 'true');
    slip.querySelector('button:not([hidden])')?.focus({ preventScroll: true });
    const close = (e) => {
      if (e?.type === 'keydown' ? e.key !== 'Escape' : e && slip.contains(e.target)) return;
      slip.hidden = true;
      word.removeAttribute('aria-expanded');
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('keydown', close, true);
      if (e?.type === 'keydown') word.focus();
    };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('keydown', close, true);
    slip.onclick = (e) => {
      const what = e.target.dataset?.do;
      if (what === 'test') { close(); this.test(topic.id); }
      if (what === 'ask') { close(); this.ask(`Explain ${topic.title}`, [topic.key]); }
    };
  }

  // --- asking -----------------------------------------------------------------------------------

  wireAsk() {
    const form = this.main.querySelector('#ask');
    const q = this.main.querySelector('#q');
    const button = form.querySelector('button');
    let timer = 0;
    q.addEventListener('input', () => {
      button.hidden = q.value.trim().length < 2;
      clearTimeout(timer);
      timer = setTimeout(() => this.search(q.value.trim()), 90);
    });
    q.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
      if (e.key === 'Escape') { q.value = ''; q.dispatchEvent(new Event('input')); }
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (q.value.trim().length >= 2) this.ask(q.value.trim());
    });
  }

  async search(text) {
    const hits = this.main.querySelector('#hits');
    const memory = this.main.querySelector('#memory');
    this.searched = text;
    if (text.length < 2) { hits.hidden = true; memory.hidden = !this.topics.length; return; }
    let found;
    try { found = await call('GET', `/shelf/search?q=${encodeURIComponent(text)}`); } catch (e) {
      hits.hidden = false;
      hits.innerHTML = `<div class="row"><div class="m"></div><div class="c">${trouble(e)}</div></div>`;
      return;
    }
    if (this.searched !== text) return; // you typed on
    const keys = this.keys();
    const results = keys ? found.results.filter((r) => keys.includes(r.lecture.key)) : found.results;
    hits.hidden = false;
    memory.hidden = true;
    const words = text.split(/\s+/).filter((w) => w.length > 1).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const lit = (s) => (words.length ? escapeHtml(s).replace(new RegExp(`(?<![\\p{L}\\p{N}&])(${words.join('|')})`, 'giu'), '<mark>$1</mark>') : escapeHtml(s));
    hits.innerHTML = results.map(({ lecture, moments }) => `<div class="row hit"><div class="m">${escapeHtml(lecture.course || '')}</div><div class="c">
      <h3>${lit(lecture.title || '')}</h3>${moments.map((m) => `<a class="moment" href="${escapeHtml(m.url || lecture.url || '#')}" target="_blank" rel="noopener">${m.at ? `<time>${m.at}</time>` : ''}<b>${lit(m.head || (m.kind === 'said' ? 'Said in the lecture' : 'In your notes'))}</b><span>${lit(m.quote || '')}</span></a>`).join('')}</div></div>`).join('')
      || '<div class="row"><div class="m"></div><div class="c quiet-text">Those words are not in these lectures. Press Enter to ask anyway.</div></div>';
  }

  async ask(question, only = null) {
    const q = this.main.querySelector('#q');
    const talk = this.main.querySelector('#talk');
    q.value = '';
    this.searched = '';
    this.main.querySelector('#ask button').hidden = true;
    this.main.querySelector('#hits').hidden = true;
    this.main.querySelector('#memory').hidden = !this.topics.length;
    this.stop?.abort();
    const mine = this.stop = new AbortController();
    const before = this.talk.slice(-3);
    const row = node(`<section class="row answer-row gap"><div class="m"></div><div class="c"><h2 class="asked-q"></h2><div class="answer"><p class="looking">Looking through your lectures</p></div><div class="actions" hidden></div></div></section>`);
    row.querySelector('.asked-q').textContent = question;
    if (before.length) talk.append(row); else talk.replaceChildren(row);
    row.scrollIntoView({ block: before.length ? 'start' : 'nearest', behavior: 'smooth' });
    const margin = row.querySelector('.m');
    const answer = row.querySelector('.answer');
    linkCites(answer, margin);
    let text = '';
    let queued = false;
    const paint = () => {
      queued = false;
      if (mine.signal.aborted || !text) return;
      answer.innerHTML = answerHtml(text);
      thin(answer);
      dressMath(answer);
    };
    try {
      let done = null;
      let failed = null;
      await stream('/shelf/ask', { question, keys: only || this.keys(), before }, (e) => {
        if (e.looking) {
          const names = [...new Set(e.looking.map((s) => s.title))].slice(0, 5);
          if (!text) margin.innerHTML = names.map((n) => `<p class="src-where" style="margin-bottom:8px">${escapeHtml(n)}</p>`).join('');
        }
        if (e.again) { text = ''; answer.innerHTML = '<p class="looking">Looking further</p>'; }
        if (e.text) { text += e.text; if (!queued) { queued = true; requestAnimationFrame(paint); } }
        if (e.done) done = e.done;
        if (e.error) failed = new Problem(e.error);
      }, mine.signal);
      if (mine.signal.aborted) return;
      if (failed) throw failed;
      if (!done) throw new Problem('The answer was cut off. Ask again.');
      this.finish(row, done);
      this.talk.push({ question, answer: done.answer });
    } catch (e) {
      margin.innerHTML = '';
      answer.innerHTML = trouble(e);
      const actions = row.querySelector('.actions');
      actions.hidden = false;
      actions.innerHTML = '<button class="btn quiet" type="button">Ask again</button>';
      actions.firstElementChild.addEventListener('click', () => { row.remove(); this.ask(question, only); });
    }
  }

  finish(row, done) {
    const answer = row.querySelector('.answer');
    answer.innerHTML = answerHtml(done.answer);
    dress(answer);
    row.querySelector('.m').innerHTML = done.sources.map(sourceHtml).join('');
    const actions = row.querySelector('.actions');
    actions.hidden = false;
    actions.innerHTML = '<button class="link" type="button" data-do="more">Ask a follow-up</button><button class="link" type="button" data-do="copy">Copy</button>';
    actions.onclick = async (e) => {
      if (e.target.dataset.do === 'more') { const q = this.main.querySelector('#q'); q.focus(); q.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
      if (e.target.dataset.do === 'copy') { await navigator.clipboard.writeText(done.answer.replace(/ ?\[\d+\](?!\()/g, '')); e.target.textContent = 'Copied'; }
    };
    this.drawRecent();
  }

  async drawRecent() {
    let asked;
    try { ({ asked } = await call('GET', '/shelf/asked')); } catch { return; }
    const here = this.main.querySelector('#recent');
    if (!here) return;
    const once = [...new Map(asked.map((a) => [a.question.toLowerCase(), a])).values()].slice(0, 4);
    here.innerHTML = once.length ? `<span>Asked before</span>${once.map((a) => `<button class="link" type="button" data-id="${a.id}" style="display:block;margin:5px 0 0 auto;text-align:right;text-decoration:none">${escapeHtml(a.question.length > 58 ? `${a.question.slice(0, 56)}…` : a.question)}</button>`).join('')}` : '';
    here.onclick = (e) => {
      const old = asked.find((a) => a.id === e.target.dataset?.id);
      if (!old) return;
      const row = node('<section class="row answer-row gap"><div class="m"></div><div class="c"><h2 class="asked-q"></h2><div class="answer"></div><div class="actions" hidden></div></div></section>');
      row.querySelector('.asked-q').textContent = old.question;
      this.main.querySelector('#talk').replaceChildren(row);
      linkCites(row.querySelector('.answer'), row.querySelector('.m'));
      this.talk = [{ question: old.question, answer: old.answer }];
      this.finish(row, old);
    };
  }
}

function dressMath(el) {
  window.renderMathInElement(el, {
    delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false }], throwOnError: false,
  });
}

/** A lecture's page at a moment, the way each site takes it. */
export function momentUrl(lecture, t) {
  if (!lecture?.url || t === null || t === undefined) return lecture?.url || '#';
  const s = Math.floor(t);
  if (lecture.platform === 'youtube') return `${lecture.url}${lecture.url.includes('?') ? '&' : '?'}t=${s}s`;
  return `${lecture.url.split('#')[0]}#t=${s}`;
}
