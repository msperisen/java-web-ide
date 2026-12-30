import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shares } from '../public/js/toolstack.js';

const sum = (a) => a.reduce((x, y) => x + y, 0);

test('the shown tool windows fill the area, whatever their kept weights', () => {
  const weight = { ai: 1.47, mr: 0.53, maven: 0.2 };
  assert.deepEqual(shares(['mr'], weight), [1]); // dragged small beside another, then alone
  assert.deepEqual(shares(['gradle'], weight), [1]); // never dragged
  assert.deepEqual(shares([], weight), []);
  const two = shares(['mr', 'maven'], weight);
  assert.ok(Math.abs(sum(two) - 2) < 1e-9);
  assert.ok(Math.abs(two[0] / two[1] - 0.53 / 0.2) < 1e-9); // the proportions stay
});
