import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeReview } from '../public/js/review-merge.js';

test('a review again: still there keeps its marks, new is new, fixed and unmentioned are listed', () => {
  const prev = { at: 1, head: 'h0', findings: [
    { severity: 'must-fix', title: 'NPE', dismissed: true },
    { severity: 'nit', title: 'name', posted: true },
    { severity: 'consider', title: 'split it' },
    { severity: 'should-fix', title: 'no test' },
  ] };
  const v = { summary: 's', verdict: 'request changes', fixed: ['p3', 'p9', 'p1'], findings: [
    { severity: 'must-fix', title: 'NPE', previous: 'p1', line: 5 },
    { severity: 'nit', title: 'name', previous: 'p2' },
    { severity: 'should-fix', title: 'leak' },
  ] };
  const r = mergeReview(prev, v, { at: 2, head: 'h1' });
  assert.deepEqual(r.findings.map((x) => [x.title, x.since, !!x.dismissed, !!x.posted]), [['NPE', 'still', true, false], ['name', 'still', false, true], ['leak', 'new', false, false]]);
  assert.equal(r.findings[0].previous, undefined);
  assert.deepEqual(r.fixed.map((x) => x.title), ['split it'], 'p1 is still there, p9 does not exist');
  assert.deepEqual(r.unaccounted.map((x) => x.title), ['no test']);
  assert.deepEqual(r.compared, { at: 1, head: 'h0' });
  const first = mergeReview(null, v, { at: 2 });
  assert.equal(first.compared, undefined);
  assert.equal(first.findings[2].since, undefined, 'a first review: nothing to compare');
});
