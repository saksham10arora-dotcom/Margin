// Exams: the lectures and the old papers go in; what to study first, an answer
// to every question, and a paper to sit come out.

import { call, node, escapeHtml, answerHtml, dress, sourceHtml, linkCites, trouble, strength, percent, plural, dayName, examTime, until, marks } from './common.js';
import { startTest } from './test.js';

const COVERED = { yes: 'Yes', partly: 'Partly', no: 'Not taught' };
const row = (m, c, cls = '') => `<section class="row ${cls}"><div class="m">${m}</div><div class="c">${c}</div></section>`;
const whenHtml = (e) => (e.date ? `${dayName(examTime(e.date))}<br>${until(examTime(e.date))}` : 'No date');
const read = (file) => new Promise((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(r.result);
  r.onerror = () => no(r.error);
  r.readAsDataURL(file);
});

export class Exams {
  constructor(app) { this.app = app; this.drafts = new Map(); }

  async draw(main, path) {
    this.main = main;
    main.onclick = null;
    if (path === 'new') return this.form();
    if (path) {
      const [id, what] = path.split('/');
      return this.exam(id, what);
    }
    let exams;
    try { ({ exams } = await call('GET', '/exams')); } catch (e) { main.innerHTML = row('', trouble(e)); return; }
    exams.sort((a, b) => (a.date || '9') < (b.date || '9') ? -1 : 1);
    const ahead = exams.filter((e) => !e.date || until(examTime(e.date)) !== 'past');
    const past = exams.filter((e) => !ahead.includes(e));
    const line = (e) => `<div class="row exam"><div class="m">${whenHtml(e)}</div><div class="c"><h2><a href="#exams/${e.id}">${escapeHtml(e.name)}</a></h2>
      <span class="quiet-text">${e.state === 'working' ? `${escapeHtml(e.message)}${e.total ? `, ${e.done} of ${e.total}` : ''}` : e.state === 'stopped' ? `Not finished: ${escapeHtml(e.message)}`
    : `${plural(e.questions, 'question')} ${e.papers ? `from ${plural(e.papers, 'paper')}` : 'written from your lectures'}${e.last ? `. Last practice paper: ${marks(e.last.marks)} of ${marks(e.last.of)}` : ''}`}</span></div></div>`;
    main.innerHTML = row('', `<h1>Exams</h1>${exams.length ? '' : '<p>Give Margin the lectures and last years\' papers. It finds what is asked again and again, answers every question from your own lectures, tells you what they never taught, then sets you a paper and marks it.</p>'}
      <div class="actions"><a class="btn" style="text-decoration:none" href="#exams/new">Prepare for an exam</a></div>`)
      + `<div class="gap-s">${ahead.map(line).join('')}${past.length ? `${row('', '<h2 class="gap-s">Done</h2>')}${past.map(line).join('')}` : ''}</div>`;
  }

  // --- a new one ---------------------------------------------------------------------------

  form() {
    const { lectures } = this.app.shelf;
    const courses = new Map();
    for (const l of lectures) if (l.note) courses.set(l.course || 'On their own', [...(courses.get(l.course || 'On their own') || []), l]);
    let files = [];
    this.main.innerHTML = row('', `<h1>Prepare for an exam</h1><form id="new" class="gap-s" novalidate>
      <div class="field"><label for="name">Exam</label><input type="text" id="name" maxlength="100" placeholder="Operating Systems end term" autocomplete="off"></div>
      <div class="field"><label for="date">Date</label><input type="date" id="date"><small>Margin then tests you first on what you would have forgotten by that morning.</small></div>
      <div class="field"><span class="label">Lectures it covers</span><input type="search" id="filter" placeholder="Find a lecture" aria-label="Find a lecture" style="margin-bottom:10px">
        <div class="pick" id="pick">${[...courses].map(([name, ls], i) => `<details><summary><input type="checkbox" data-course="${i}" aria-label="All of ${escapeHtml(name)}">${escapeHtml(name)} <span>${ls.length}</span></summary>${
  ls.sort((a, b) => (a.place ?? 1e6) - (b.place ?? 1e6)).map((l) => `<label><input type="checkbox" value="${escapeHtml(l.key)}" data-in="${i}"> <span>${escapeHtml(l.title)}</span></label>`).join('')}</details>`).join('')}</div>
        <small id="picked">None chosen. Only lectures with a note are here.</small></div>
      <div class="field"><span class="label">Past papers</span><label class="drop" id="drop"><input type="file" id="files" multiple accept=".pdf,.txt,.md,image/*">Drop PDFs or photos here, or click to choose. Several years are better than one.</label>
        <ul class="files" id="files-list"></ul><small>No papers? Margin writes the questions these lectures are likely to bring.</small></div>
      <div id="problem"></div>
      <div class="actions"><button class="btn" type="submit">Prepare</button><a class="link" href="#exams">Cancel</a></div></form>`);
    const $ = (s) => this.main.querySelector(s);
    const boxes = () => [...this.main.querySelectorAll('.pick input[value]')];
    const sync = () => {
      const n = boxes().filter((b) => b.checked).length;
      $('#picked').textContent = n ? `${plural(n, 'lecture')} chosen.` : 'None chosen. Only lectures with a note are here.';
      this.main.querySelectorAll('[data-course]').forEach((c) => {
        const own = boxes().filter((b) => b.dataset.in === c.dataset.course);
        const on = own.filter((b) => b.checked).length;
        c.checked = on === own.length;
        c.indeterminate = on > 0 && on < own.length;
      });
    };
    $('#pick').addEventListener('change', (e) => {
      if (e.target.dataset.course !== undefined) boxes().filter((b) => b.dataset.in === e.target.dataset.course && !b.closest('label').hidden).forEach((b) => { b.checked = e.target.checked; });
      sync();
    });
    $('#filter').addEventListener('input', (e) => {
      const want = e.target.value.toLowerCase().split(/\s+/).filter(Boolean);
      this.main.querySelectorAll('.pick details').forEach((d) => {
        const course = d.querySelector('summary').textContent.toLowerCase();
        let any = false;
        d.querySelectorAll(':scope > label').forEach((l) => {
          l.hidden = !want.every((w) => `${course} ${l.textContent}`.toLowerCase().includes(w));
          any ||= !l.hidden;
        });
        d.hidden = !any;
        d.open = any && want.length > 0;
      });
    });
    const list = () => {
      $('#files-list').innerHTML = files.map((f, i) => `<li>${escapeHtml(f.name)}<button class="link" type="button" data-i="${i}">Remove</button></li>`).join('');
    };
    const add = (more) => { files = [...files, ...more].slice(0, 12); list(); };
    $('#files').addEventListener('change', (e) => { add(e.target.files); e.target.value = ''; });
    $('#files-list').addEventListener('click', (e) => { if (e.target.dataset.i) { files.splice(Number(e.target.dataset.i), 1); list(); } });
    const drop = $('#drop');
    ['dragover', 'dragleave', 'drop'].forEach((name) => drop.addEventListener(name, (e) => {
      e.preventDefault();
      drop.classList.toggle('over', name === 'dragover');
      if (name === 'drop') add(e.dataTransfer.files);
    }));
    $('#new').addEventListener('submit', async (e) => {
      e.preventDefault();
      const go = $('#new [type="submit"]');
      const say = (html) => { $('#problem').innerHTML = html; };
      const keys = boxes().filter((b) => b.checked).map((b) => b.value);
      if (!$('#name').value.trim()) { say('<p class="trouble" role="alert">Give the exam a name.</p>'); $('#name').focus(); return; }
      if (!keys.length) { say('<p class="trouble" role="alert">Choose the lectures it covers.</p>'); return; }
      go.disabled = true;
      go.textContent = files.length ? 'Opening the papers' : 'Starting';
      try {
        const sent = await Promise.all(files.map(async (f) => ({ name: f.name, data: await read(f) })));
        const exam = await call('POST', '/exams', { name: $('#name').value, date: $('#date').value || null, keys, files: sent });
        await this.app.reload();
        location.hash = `exams/${exam.id}`;
      } catch (err) {
        say(trouble(err));
        go.disabled = false;
        go.textContent = 'Prepare';
      }
    });
    $('#name').focus({ preventScroll: true });
  }

  // --- one exam -------------------------------------------------------------------------------

  async exam(id, what) {
    let exam;
    try { exam = await call('GET', `/exams/${encodeURIComponent(id)}`); } catch (e) { this.main.innerHTML = row('', trouble(e)); return; }
    if (what === 'paper') { this.paper(exam); return; }
    this.whole(exam);
    if (exam.state !== 'working') return;
    let shown = JSON.stringify([exam.state, exam.message, exam.done]);
    const timer = setInterval(async () => {
      let next;
      try { next = await call('GET', `/exams/${id}`); } catch { return; } // asked again in a moment
      const state = JSON.stringify([next.state, next.message, next.done]);
      if (state === shown) return;
      shown = state;
      const open = [...this.main.querySelectorAll('details[open]')].map((d) => d.dataset.q);
      const y = scrollY;
      this.whole(next, open);
      scrollTo(0, y);
      if (next.state !== 'working') { clearInterval(timer); await this.app.reload(); }
    }, 1200);
    this.app.onLeave(() => clearInterval(timer));
  }

  whole(exam, open = []) {
    const { topics: shelf } = this.app.shelf;
    const known = (t) => {
      const ks = t.lecture_topics.map((tid) => shelf.find((x) => x.id === tid)).filter(Boolean).map((x) => strength(x)).filter((k) => k !== null);
      return ks.length ? ks.reduce((a, b) => a + b, 0) / ks.length : null;
    };
    const working = exam.state === 'working';
    const ready = exam.questions.length > 0 && exam.topics.length > 0;
    const missing = exam.topics.filter((t) => t.covered === 'no');
    const best = exam.attempts.at(-1);
    this.main.innerHTML = row(whenHtml(exam), `<h1>${escapeHtml(exam.name)}</h1>
      <p class="quiet-text">${plural(exam.keys.length, 'lecture')}, ${exam.papers.length ? plural(exam.papers.length, 'past paper') : 'no past papers'}${exam.questions.length ? `, ${plural(exam.questions.length, 'question')}` : ''}</p>
      ${working ? `<p class="looking" role="status">${escapeHtml(exam.message)}${exam.total ? `, ${exam.done} of ${exam.total} done` : ''}</p><div class="progress"><i style="width:${exam.total ? (exam.done / exam.total) * 100 : 4}%"></i></div><p class="quiet-text">You can close this page. It carries on.</p>` : ''}
      ${exam.state === 'stopped' ? `<p class="trouble" role="alert">${escapeHtml(exam.message)}</p>` : ''}
      <div class="actions">${exam.state === 'stopped' ? '<button class="btn" data-do="start">Carry on</button>' : ''}
        ${ready ? `<a class="btn ${working ? 'quiet' : ''}" style="text-decoration:none" href="#exams/${exam.id}/paper">Sit a practice paper</a><button class="btn quiet" data-do="test">Test me on these lectures</button>` : ''}
        ${exam.obsidian_uri ? `<a class="link" href="${escapeHtml(exam.obsidian_uri)}">Open in Obsidian</a>` : ''}
        ${working ? '' : '<button class="link" data-do="remove">Delete</button>'}</div>
      ${best ? `<p class="gap-s">Last practice paper: <b>${marks(best.marks)} of ${marks(best.of)}</b>, ${new Date(best.at * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}.</p>` : ''}`)
      + (ready ? `${row('', `<h2>Study first</h2>${exam.papers.length ? '' : '<p class="quiet-text">These are likely questions, written from your lectures. No past paper was given.</p>'}
        <table class="first"><thead><tr><th>Topic</th><th class="num">Asked</th><th class="num">Marks</th><th>In your lectures</th><th class="num">You know it</th></tr></thead><tbody>${
  exam.topics.map((t, i) => `<tr><td><a href="#t${i}" data-jump="t${i}">${escapeHtml(t.topic)}</a></td><td class="num">${t.times}${t.times === 1 ? ' time' : ' times'}</td><td class="num">${marks(t.marks)}</td><td class="${t.covered === 'no' ? 'no' : ''}">${t.covered ? COVERED[t.covered] : ''}</td><td class="num">${known(t) === null ? '' : percent(known(t))}</td></tr>`).join('')}</tbody></table>
        ${missing.length && !working ? `<p class="gap-s verdict">Your lectures never teach <b class="no">${escapeHtml(missing.map((t) => t.topic).join(', '))}</b>. The answers below for ${missing.length === 1 ? 'it' : 'those'} are Margin's own: find a lecture on ${missing.length === 1 ? 'it' : 'them'}.</p>` : ''}`, 'gap')}
        ${exam.topics.map((t, i) => `${row('', `<h2 id="t${i}">${escapeHtml(t.topic)}</h2>`, 'gap')}${exam.questions.filter((q) => q.topic === t.topic && !q.same_as).map((q) => this.question(q, exam, open.includes(q.id))).join('')}`).join('')}` : '');
    this.main.querySelectorAll('.q').forEach((el) => {
      const d = el.querySelector('details');
      const q = exam.questions.find((x) => x.id === d.dataset.q);
      dress(d.querySelector('summary'));
      const fill = () => {
        if (!d.open || d.dataset.filled) return;
        d.dataset.filled = '1';
        const body = d.querySelector('.answer');
        body.innerHTML = q.answer ? answerHtml(q.answer) : '<p class="looking">Being answered</p>';
        dress(body);
        el.querySelector('.m').insertAdjacentHTML('beforeend', `<div class="gap-s">${(q.sources || []).map(sourceHtml).join('')}</div>`);
        linkCites(body, el.querySelector('.m'));
      };
      d.addEventListener('toggle', fill);
      fill();
    });
    this.main.onclick = async (e) => {
      const jump = e.target.closest('[data-jump]');
      if (jump) { e.preventDefault(); document.getElementById(jump.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
      const what = e.target.dataset?.do;
      if (what === 'test') startTest(this.app, { keys: exam.keys, by: exam.date && examTime(exam.date) > new Date() ? examTime(exam.date) / 1000 : null });
      if (what === 'start') { await call('POST', `/exams/${exam.id}/start`).catch(() => {}); this.app.route(); }
      if (what === 'remove') {
        if (e.target.dataset.sure) { await call('DELETE', `/exams/${exam.id}`).catch(() => {}); await this.app.reload(); location.hash = 'exams'; } else {
          e.target.dataset.sure = '1';
          e.target.textContent = 'Delete this exam? Its note in Obsidian stays';
        }
      }
    };
  }

  question(q, exam, open) {
    const papers = [...new Set([q, ...exam.questions.filter((x) => x.same_as === q.id)].map((x) => x.paper).filter(Boolean))];
    return `<div class="row q answer-row"><div class="m">${q.marks ? `<span class="q-marks">${marks(q.marks)} marks</span>` : ''}${papers.map(escapeHtml).join('<br>')}${q.covered === 'no' ? '<br><span class="no">Not taught</span>' : ''}</div>
      <div class="c"><details data-q="${q.id}"${open ? ' open' : ''}><summary>${answerHtml(q.text)}</summary><div class="answer"></div></details></div></div>`;
  }

  // --- a paper to sit ----------------------------------------------------------------------------

  async paper(exam) {
    const by = new Map(exam.questions.map((q) => [q.id, q]));
    let draft = this.drafts.get(exam.id);
    if (!draft) {
      try {
        const { questions } = await call('POST', `/exams/${exam.id}/practice`, { count: Math.min(5, exam.questions.length) });
        draft = questions.map((id) => ({ q: id, text: '', photos: [] }));
        this.drafts.set(exam.id, draft);
      } catch (e) { this.main.innerHTML = row('', trouble(e)); return; }
    }
    const of = draft.reduce((n, a) => n + (by.get(a.q).marks || 5), 0);
    this.main.innerHTML = row(`<span class="q-marks">${marks(of)} marks</span>`, `<h1>${escapeHtml(exam.name)}</h1><p>Type your answers, or write them on paper and add a photo. Margin marks them as an examiner would.</p>`)
      + draft.map((a, i) => `<div class="row q write gap-s"><div class="m"><span class="q-marks">${marks(by.get(a.q).marks || 5)} marks</span></div><div class="c">
        <div class="answer" style="margin-bottom:12px">${answerHtml(`**${i + 1}.** ${by.get(a.q).text}`)}</div>
        <textarea data-i="${i}" aria-label="Your answer to question ${i + 1}" placeholder="Your answer"></textarea>
        <div class="photos" data-i="${i}"></div>
        <label class="link" style="cursor:pointer">Add a photo<input type="file" accept="image/*" multiple data-i="${i}" style="position:absolute;opacity:0;width:1px"></label></div></div>`).join('')
      + row('', '<div id="problem"></div><div class="actions"><button class="btn" data-do="hand">Hand it in</button><button class="link" data-do="other">Different questions</button></div>', 'gap');
    this.main.querySelectorAll('.q .answer').forEach((el) => dress(el));
    const photos = (i) => {
      this.main.querySelector(`.photos[data-i="${i}"]`).innerHTML = draft[i].photos.map((p, n) => `<button type="button" data-photo="${n}" title="Remove this photo"><img src="${p}" alt="Photo ${n + 1} of your answer"></button>`).join('');
    };
    this.main.querySelectorAll('textarea').forEach((t) => {
      t.value = draft[t.dataset.i].text;
      photos(t.dataset.i);
      t.addEventListener('input', () => { draft[t.dataset.i].text = t.value; });
    });
    this.main.querySelectorAll('input[type="file"]').forEach((f) => f.addEventListener('change', async () => {
      draft[f.dataset.i].photos.push(...await Promise.all([...f.files].map(read)));
      draft[f.dataset.i].photos.splice(6);
      photos(f.dataset.i);
      f.value = '';
    }));
    this.main.onclick = async (e) => {
      const photo = e.target.closest('[data-photo]');
      if (photo) { const i = photo.parentElement.dataset.i; draft[i].photos.splice(Number(photo.dataset.photo), 1); photos(i); return; }
      const b = e.target.closest('button');
      if (b?.dataset.do === 'other') { this.drafts.delete(exam.id); this.paper(exam); }
      if (b?.dataset.do !== 'hand') return;
      b.disabled = true;
      b.textContent = 'Marking';
      try {
        const attempt = await call('POST', `/exams/${exam.id}/sit`, { answers: draft });
        this.drafts.delete(exam.id);
        await this.app.reload();
        this.result(exam, attempt, by);
      } catch (err) {
        this.main.querySelector('#problem').innerHTML = trouble(err);
        b.disabled = false;
        b.textContent = 'Hand it in';
      }
    };
  }

  result(exam, attempt, by) {
    scrollTo(0, 0);
    this.main.innerHTML = row(`<span class="score">${marks(attempt.marks)}</span><br>of ${marks(attempt.of)}`, `<h1>${escapeHtml(exam.name)}</h1>
      <div class="actions"><button class="btn" data-do="again">Another paper</button><a class="link" href="#exams/${exam.id}">Back to the exam</a></div>`)
      + attempt.answers.map((a, i) => {
        const q = by.get(a.q);
        return `<div class="row q answer-row gap-s"><div class="m"><span class="score" style="font-size:26px">${marks(a.marks)}</span><br>of ${marks(a.of)}</div><div class="c">
          <div class="answer">${answerHtml(`**${i + 1}.** ${q.text}`)}</div>
          <div class="answer verdict gap-s">${a.right ? `<p><b>Right.</b> ${escapeHtml(a.right)}</p>` : ''}${a.missing ? `<div class="missing"><b>Missing.</b> ${answerHtml(a.missing)}</div>` : ''}${a.fix ? `<p><b>Revise.</b> ${escapeHtml(a.fix)}</p>` : ''}</div>
          <details data-q="${q.id}"><summary class="link" style="font-size:14.5px">See a full-marks answer</summary><div class="answer"></div></details></div></div>`;
      }).join('');
    this.main.querySelectorAll('.q').forEach((el) => {
      el.querySelectorAll('.answer').forEach((x) => dress(x));
      const d = el.querySelector('details');
      d.addEventListener('toggle', () => {
        if (!d.open || d.dataset.filled) return;
        d.dataset.filled = '1';
        const q = by.get(d.dataset.q);
        const body = d.querySelector('.answer');
        body.innerHTML = answerHtml(q.answer || '');
        dress(body);
        el.querySelector('.m').append(node(`<div class="gap-s">${(q.sources || []).map(sourceHtml).join('')}</div>`));
        linkCites(body, el.querySelector('.m'));
      });
    });
    this.main.onclick = (e) => { if (e.target.dataset?.do === 'again') { scrollTo(0, 0); this.paper(exam); } };
  }
}
