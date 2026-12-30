import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeReview, numberFindings, findingReference, findingMarkdown } from '../public/js/review-merge.js';

test('a review again: still there keeps its marks, new is new, fixed and unmentioned are listed', () => {
  const prev = { at: 1, head: 'h0', findings: [
    { severity: 'must-fix', title: 'NPE', dismissed: true },
    { severity: 'nit', title: 'name', posted: true },
    { severity: 'consider', title: 'split it' },
    { severity: 'should-fix', title: 'no test' },
  ] };
  const v = { summary: 's', verdict: 'request changes', fixed: ['F3', 'F9', 'F1'], findings: [
    { severity: 'must-fix', title: 'NPE', previous: 'F1', line: 5 },
    { severity: 'nit', title: 'name', previous: ' f2', n: 77 },
    { severity: 'should-fix', title: 'leak' },
  ] };
  const r = mergeReview(prev, v, { at: 2, head: 'h1' });
  assert.deepEqual(r.findings.map((x) => [x.title, x.since, !!x.dismissed, !!x.posted]), [['NPE', 'still', true, false], ['name', 'still', false, true], ['leak', 'new', false, false]]);
  assert.equal(r.findings[0].previous, undefined);
  assert.deepEqual(r.fixed.map((x) => x.title), ['split it'], 'F1 is still there, F9 does not exist');
  assert.deepEqual(r.unaccounted.map((x) => x.title), ['no test']);
  assert.deepEqual([r.findings, r.fixed, r.unaccounted].map((l) => l.map((x) => x.n)), [[1, 2, 5], [3], [4]], 'each keeps its id; the new one gets the next, not one the AI made up');
  assert.deepEqual(r.compared, { at: 1, head: 'h0' });
  const first = mergeReview(null, v, { at: 2 });
  assert.equal(first.compared, undefined);
  assert.equal(first.findings[2].since, undefined, 'a first review: nothing to compare');
});

test('finding ids: kept over reviews, never used again, also for reviews from before there were ids', () => {
  const f = (title, previous) => ({ severity: 'nit', title, ...(previous ? { previous } : {}) });
  const one = mergeReview(null, { findings: [f('a'), f('b')] }, { at: 1 });
  assert.deepEqual(one.findings.map((x) => x.n), [1, 2]);
  const two = mergeReview(one, { findings: [f('c')], fixed: ['F1', 'F2'] }, { at: 2 });
  assert.deepEqual(two.findings.map((x) => x.n), [3]);
  const three = mergeReview(two, { findings: [f('d'), f('c, moved', 'F3'), f('c, its other half', 'F3')], fixed: [] }, { at: 3 });
  assert.deepEqual(three.findings.map((x) => [x.title, x.n, x.since]), [['d', 4, 'new'], ['c, moved', 3, 'still'], ['c, its other half', 5, 'still']]);
  const none = mergeReview(three, { findings: [], fixed: ['F3', 'F4', 'F5'] }, { at: 4 });
  assert.equal(mergeReview(none, { findings: [f('e')] }, { at: 5 }).findings[0].n, 6, 'the count goes on after a review without findings');

  const old = { findings: [f('x'), f('y')], fixed: [f('z')] };
  numberFindings(old);
  assert.deepEqual([old.findings.map((x) => x.n), old.fixed[0].n, old.next], [[1, 2], 3, 4]);
  assert.deepEqual(numberFindings(structuredClone(old)), old, 'once numbered it stays as it is');
  assert.equal(numberFindings(null), null);
});

test('copying a finding: its reference, all of it as Markdown', () => {
  const x = { n: 3, severity: 'must-fix', title: 'NPE', file: 'src/A.java', line: 4, endLine: 5, body: 'It is `null`.', suggestion: 'if (a == null) return;' };
  assert.equal(findingReference(x), 'F3 src/A.java:4-5');
  assert.equal(findingReference({ n: 4 }), 'F4');
  assert.equal(findingMarkdown(x, 'Must fix'), '**F3 · Must fix: NPE**\n`src/A.java:4-5`\n\nIt is `null`.\n\n```java\nif (a == null) return;\n```');
});
