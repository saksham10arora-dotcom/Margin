import { describe, expect, it } from 'vitest';
import { answerHtml, recall, strength, marks, plural, sourceHtml, until, examTime, DAY } from './common.js';
import { Quiz } from '../app/quiz.js';

describe('how much is left', () => {
  const at = 1_800_000_000;

  it('fades the way the sidecar says it does', () => {
    expect(recall(5, 0)).toBe(1);
    expect(recall(5, 5)).toBeCloseTo(0.9, 6); // stability is the days until 90%
    expect(recall(5, 50)).toBeLessThan(recall(5, 20));
  });

  it('says nothing about a topic you were never tested on', () => {
    expect(strength({ known: [] }, at)).toBeNull();
  });

  it('does not call a topic known the minute after you forgot it', () => {
    expect(strength({ known: [[3, at, 1]] }, at)).toBe(0.3);
    expect(strength({ known: [[3, at, 3]] }, at)).toBe(1);
    expect(strength({ known: [[3, at, 3], [3, at, 1]] }, at)).toBeCloseTo(0.65);
    expect(strength({ known: [[3, at, 3]] }, at + 30 * DAY)).toBeLessThan(0.7);
  });
});

describe('an answer', () => {
  it('turns [3] into a source and leaves code, formulas and links alone', () => {
    const html = answerHtml('A chain [3]. `a[1]` and $x[2]$ and [04:12](https://x.y/z)');
    expect(html.match(/class="cite"/g)).toHaveLength(1);
    expect(html).toContain('data-n="3"');
    expect(html).toContain('a[1]');
    expect(html).toContain('x[2]');
    expect(html).toContain('https://x.y/z');
  });

  it('never runs what a model or a lecture title wrote', () => {
    expect(answerHtml('<img src=x onerror=alert(1)> <script>alert(1)</script>')).not.toMatch(/<script|<img[^>]*onerror/i);
    const src = sourceHtml({ n: 1, title: '<b onclick=x>T</b>', head: '"><script>1</script>', url: 'https://x.y/?a="b', slide: null });
    expect(src).not.toMatch(/<script|<b onclick/);
  });
});

describe('small words', () => {
  it('counts and dates read naturally', () => {
    expect(plural(1, 'topic')).toBe('1 topic');
    expect(plural(2, 'topic')).toBe('2 topics');
    expect(marks(2.5)).toBe('2.5');
    expect(marks(0.1 + 0.2)).toBe('0.3');
    const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
    expect(until(day(0))).toBe('today');
    expect(until(day(1))).toBe('tomorrow');
    expect(until(day(12))).toBe('in 12 days');
    expect(until(day(-1))).toBe('past');
    expect(examTime('2027-01-08').getDate()).toBe(8);
  });
});

describe('the quiz in the panel', () => {
  it('reports only the first answer to a card, which is what you remembered', () => {
    const q = new Quiz([{ id: 'a' }, { id: 'b' }]);
    q.flip();
    expect(q.grade(false)).toEqual({ id: 'a' });
    q.flip();
    expect(q.grade(true)).toEqual({ id: 'b' });
    q.flip();
    expect(q.grade(true)).toBeNull(); // the second time round says nothing new
  });
});
