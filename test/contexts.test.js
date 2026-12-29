// public/js/contexts.js: actions of context menus – what they act on, the menu made of them, where
// their keys count; and that the menus and actions of the IDE name each other (menu-actions.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Contexts, keyPlace } from '../public/js/contexts.js';
import { quote, plainValue } from '../public/js/debug-expr.js';

const actions = [
  { id: 'set', label: 'Debug: Set Value…', text: () => 'Set Value…', context: 'v', enabled: (t) => t.simple, run: (t) => t.name },
  { id: 'copy', label: 'Debug: Copy Value', context: 'v', run: (t) => t.name },
  { id: 'build', label: 'Build', scope: 'global', run: () => 'built' },
];
const [set, copy, build] = actions;
const opts = { byId: (id) => actions.find((a) => a.id === id), keyOf: (id) => ({ set: 'F2' }[id] || '') };

test('what an action acts on: the row clicked last, while its window shows; else why not', () => {
  const ctx = new Contexts();
  const root = { isConnected: true, offsetParent: {} };
  ctx.define('v', { label: 'a variable', root: () => root, resolve: (t) => (t.gone ? null : t), describe: (t) => t.name, menu: [] });
  assert.deepEqual(ctx.check(build), { ok: true, target: undefined });
  assert.match(ctx.check(set).why, /first select a variable/);
  ctx.set('v', { name: 'x', simple: true });
  assert.equal(ctx.check(set).target.name, 'x');
  const before = ctx.snapshot();
  ctx.set('v', { name: 'list' });
  assert.match(ctx.check(set).why, /not for list/);
  assert.ok(ctx.check(copy).ok);
  assert.equal(ctx.check(set, before).target.name, 'x', 'a dialog acts on what was selected when it opened');
  root.offsetParent = null;
  assert.equal(ctx.target('v'), null, 'its window is hidden');
  root.offsetParent = {};
  ctx.set('v', { name: 'x', gone: true });
  assert.equal(ctx.target('v'), null, 'the value is gone');
});

test('a target may have a window of its own: a merge request’s files are not in the bottom one', () => {
  const ctx = new Contexts();
  const bottom = { isConnected: true, offsetParent: null }, mr = { isConnected: true, offsetParent: {} };
  ctx.define('change', { label: 'a changed file', root: (t) => t.root || bottom, menu: [] });
  ctx.set('change', { path: 'A.java', root: mr });
  assert.equal(ctx.target('change').path, 'A.java', 'the bottom window is hidden, the merge request shows');
  mr.offsetParent = null;
  assert.equal(ctx.target('change'), null);
});

test('a menu: what applies, its key, no stray separators', () => {
  const ctx = new Contexts();
  ctx.define('v', { label: 'a variable', menu: ['set', '-', 'copy', '-', { id: 'build', if: (t) => t.top, text: () => 'Build It' }] });
  assert.deepEqual(ctx.items('v', { simple: true, top: true }, opts).map((x) => (x === '-' ? x : [x.label, x.key])), [['Set Value…', 'F2'], '-', ['Debug: Copy Value', ''], '-', ['Build It', '']]);
  const items = ctx.items('v', { name: 'n' }, opts);
  assert.deepEqual(items.map((x) => x.id), ['copy']);
  assert.equal(items[0].run(), 'n');
});

test('where a key counts', () => {
  const always = (id) => id === 'tab';
  assert.equal(keyPlace({ context: 'v' }, always), 'v');
  assert.equal(keyPlace({ context: 'tab' }, always), 'ide');
  assert.equal(keyPlace({ context: 'v', scope: 'global' }, always), 'ide');
  assert.equal(keyPlace({ scope: 'editor' }, always), 'ide');
});

test('the IDE’s menus and actions name each other; every id once', () => {
  const js = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js');
  const main = fs.readFileSync(path.join(js, 'main.js'), 'utf8'), menus = fs.readFileSync(path.join(js, 'menu-actions.js'), 'utf8');
  const ids = [...(main + menus).matchAll(/^ {4,6}(?:\.\.\.\(.*\[)?\{ id: '(\w+)', label:/gm)].map((m) => m[1]);
  assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], 'twice');
  const contexts = new Set([...menus.matchAll(/ctx\.define\('(\w+)'/g)].map((m) => m[1]));
  for (const m of menus.matchAll(/context: '(\w+)'/g)) assert.ok(contexts.has(m[1]), `context ${m[1]}`);
  const inMenus = [...menus.matchAll(/menu: \[([^\]]*)\]/g)].flatMap((m) => [...m[1].matchAll(/(?:^|[\s,{])(?:id: )?'(\w+)'/g)].map((x) => x[1]));
  assert.ok(inMenus.length > 50);
  for (const id of inMenus) assert.ok(ids.includes(id), `an action ${id}`);
  const editorMenu = /const EDITOR_MENU = \{([^]*?)\n\};/.exec(main)[1];
  for (const m of editorMenu.matchAll(/(\w+): \[/g)) assert.ok(ids.includes(m[1]), `an action ${m[1]}`);
});

test('a value as text: copied without quotes, written as a literal', () => {
  assert.equal(plainValue({ value: '"a \\"b\\"\\n\\\\n"' }), 'a "b"\n\\n');
  assert.equal(quote('a "b"\n\\n'), '"a \\"b\\"\\n\\\\n"');
  assert.equal(plainValue({ value: "'c'" }), 'c');
  assert.equal(plainValue({ value: '42' }), '42');
  assert.equal(plainValue({ value: 'Item@12 "x"', ref: 3 }), null, 'an object: ask for its toString()');
  assert.equal(plainValue({ value: '"xx…"', long: 4 }), null, 'cut: ask for all of it');
});
