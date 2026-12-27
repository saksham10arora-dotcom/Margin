// What every part of the library page uses: talking to the sidecar, drawing an
// answer, and working out how much of a topic is still in your head.

import { renderMarkdown, decodeEntities } from '../app/render.js';
import { escapeHtml, formatTs } from '../app/util.js';

export { escapeHtml, formatTs };
export const SIDECAR = 'http://localhost:8766';
export const DAY = 86400;
export const now = () => Date.now() / 1000;

export class Problem extends Error {}

/** One request. This is an extension page, so it may talk to the sidecar itself. */
export async function call(method, path, body) {
  let res;
  try {
    res = await fetch(SIDECAR + path, {
      method,
      headers: { 'X-Margin': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Problem('Margin\'s helper is not running on this Mac. Start it with scripts/start.sh, then try again.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* nothing in the body */ }
  if (!res.ok) throw new Problem(typeof data?.detail === 'string' ? data.detail : `Margin's helper answered with an error (${res.status}).`);
  return data;
}

/** A request answered in pieces: `on(event)` for each line of JSON. */
export async function stream(path, body, on, signal) {
  let res;
  try {
    res = await fetch(SIDECAR + path, {
      method: 'POST', signal, headers: { 'X-Margin': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (e) {
    if (e.name === 'AbortError') return;
    throw new Problem('Margin\'s helper is not running on this Mac. Start it with scripts/start.sh, then try again.');
  }
  if (!res.ok) throw new Problem((await res.json().catch(() => null))?.detail || `Margin's helper answered with an error (${res.status}).`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += value;
      const lines = rest.split('\n');
      rest = lines.pop();
      lines.filter(Boolean).forEach((line) => on(JSON.parse(line)));
    }
  } catch (e) {
    if (e.name !== 'AbortError') throw new Problem('The answer was cut off. Ask again.');
  }
}

// --- memory ---------------------------------------------------------------------------

/** The chance of recalling a card `days` after its last answer (FSRS, as in sidecar/memory.py). */
export const recall = (stability, days) => (1 + (19 / 81) * Math.max(0, days) / stability) ** -0.5;

/**
 * How much of a topic is there at time `at`: 0 to 1, or null when it was never
 * tested. A card you forgot counts as gone until you get it right: the formula
 * alone says 100% in the minute after you were told the answer.
 */
export function strength(topic, at = now()) {
  if (!topic.known.length) return null;
  return topic.known.reduce((sum, [s, last, grade]) => sum + Math.min(grade === 1 ? 0.3 : 1, recall(s, (at - last) / DAY)), 0) / topic.known.length;
}

/** Below this you would be guessing. */
export const FAINT = 0.7;

export const percent = (x) => `${Math.round(x * 100)}%`;

// --- words -------------------------------------------------------------------------------

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const dayName = (date, long = false) => date.toLocaleDateString(undefined, long
  ? { weekday: 'long', day: 'numeric', month: 'long' } : { weekday: 'short', day: 'numeric', month: 'short' });
/** An exam's date (YYYY-MM-DD) as nine that morning, here. */
export const examTime = (iso) => (iso ? new Date(`${iso}T09:00`) : null);
export function until(date) {
  const day = (d) => Math.floor((d.getTime() - d.getTimezoneOffset() * 60000) / 86400000);
  const n = day(date) - day(new Date());
  return n < 0 ? 'past' : n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;
}
export const marks = (x) => String(Math.round(x * 100) / 100);

// --- drawing ------------------------------------------------------------------------------

export function node(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

const CITE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$[^$\n]+\$)|[ \t]?\[(\d{1,2})\](?!\()/g;

/** Markdown with [3] as a small number that points at source 3. */
export function answerHtml(text, { folder = '' } = {}) {
  const marked = String(text).replace(CITE, (m, skip, n) => skip ?? `\uE000${n}\uE001`);
  return renderMarkdown(marked, { folder })
    .replace(/\uE000(\d+)\uE001/g, '<button class="cite" type="button" data-n="$1" aria-label="Source $1">$1</button>');
}

let mermaid = null;
export async function dress(scope) {
  thin(scope);
  window.renderMathInElement?.(scope, {
    delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false }], throwOnError: false,
  });
  scope.querySelectorAll('a[href^="http"]').forEach((a) => { a.target = '_blank'; a.rel = 'noopener'; });
  scope.querySelectorAll('[data-vault-path]').forEach((img) => {
    img.src = `${SIDECAR}/vault-files/${img.dataset.vaultPath.split('/').map(encodeURIComponent).join('/')}`;
    img.addEventListener('error', () => img.closest('figure')?.remove(), { once: true });
  });
  const blocks = [...scope.querySelectorAll('.mermaid-block')];
  if (!blocks.length) return;
  mermaid ??= new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = 'vendor/mermaid.min.js';
    s.onload = ok;
    s.onerror = no;
    document.head.append(s);
  });
  const asText = (b, src) => { b.classList.add('failed'); b.textContent = src; };
  try {
    await mermaid;
    const css = getComputedStyle(document.documentElement);
    const hex = (name) => css.getPropertyValue(name).trim();
    window.mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', theme: 'base', fontFamily: 'system-ui, sans-serif',
      themeVariables: { background: hex('--hex-page'), primaryColor: hex('--hex-fill'), primaryTextColor: hex('--hex-ink'), primaryBorderColor: hex('--hex-red'), lineColor: hex('--hex-ink'), fontSize: '14px' },
    });
  } catch {
    blocks.forEach((b) => asText(b, decodeEntities(b.dataset.src)));
    return;
  }
  for (const [i, b] of blocks.entries()) {
    const src = decodeEntities(b.dataset.src);
    try {
      b.innerHTML = (await window.mermaid.render(`mmd-${Date.now()}-${i}`, src)).svg;
    } catch {
      asText(b, src);
    }
  }
}

export const slideUrl = (slide) => (!slide ? null : slide.frame ? SIDECAR + slide.frame
  : `${SIDECAR}/vault-files/${slide.vault.split('/').map(encodeURIComponent).join('/')}`);

/** One number for each source in a paragraph, a list or a table: more is noise. */
export function thin(answer) {
  answer.querySelectorAll('.cite').forEach((c) => {
    const block = c.closest('ul, ol, table, p') || answer;
    if (block.querySelector(`.cite[data-n="${c.dataset.n}"]`) !== c) c.remove();
  });
}

/** Sources, for the margin: the slide, the lecture, the moment. */
export function sourceHtml(s) {
  const slide = slideUrl(s.slide);
  const inner = `${slide ? `<img src="${escapeHtml(slide)}" alt="" loading="lazy">` : ''}
    <span class="src-title"><b>${s.n}</b> ${escapeHtml(s.head || s.title || '')}</span>
    <span class="src-where">${escapeHtml(s.head ? s.title || '' : s.course || '')}${s.at ? ` <time>${s.at}</time>` : ''}</span>`;
  return s.url ? `<a class="src" data-n="${s.n}" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${inner}</a>` : `<div class="src" data-n="${s.n}">${inner}</div>`;
}

/** A number in an answer lights its source in the margin, and a click goes there. */
export function linkCites(answer, margin) {
  const find = (e) => {
    const n = e.target.closest?.('.cite')?.dataset.n;
    return n && margin.querySelector(`.src[data-n="${n}"]`);
  };
  answer.addEventListener('pointerover', (e) => find(e)?.classList.add('lit'));
  answer.addEventListener('pointerout', (e) => find(e)?.classList.remove('lit'));
  answer.addEventListener('click', (e) => {
    const src = find(e);
    if (src?.href) window.open(src.href, '_blank', 'noopener');
  });
  margin.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.remove(); }, true);
}

/** What went wrong, in the page. */
export const trouble = (e) => `<p class="trouble" role="alert">${escapeHtml(e instanceof Problem ? e.message : `Something in Margin broke: ${e?.message || e}`)}</p>`;
