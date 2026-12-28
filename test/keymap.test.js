import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as K from '../public/js/keymap.js';
import { normalizeKeymap, normalize as normalizeSettings } from '../server/settings.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// the actions' keys as main.js has them: {id: key text}
const mainJs = ['main.js', 'menu-actions.js'].map((f) => fs.readFileSync(path.join(here, '../public/js', f), 'utf8')).join('\n');
const ACTIONS = Object.fromEntries([...mainJs.matchAll(/\{ id: '(\w+)', label: '[^']*',(?: keys: '([^']*)',)?/g)].map((m) => [m[1], m[2] || '']));
const KEYED = Object.fromEntries([...mainJs.matchAll(/\{ id: '(\w+)', label: '[^']*', keys: '([^']*)', (?:scope|builtin)/g)].map((m) => [m[1], m[2]]));
// off the Mac: `keysOther` where an action has one
const KEYED_OTHER = { ...KEYED, ...Object.fromEntries([...mainJs.matchAll(/\{ id: '(\w+)', [^\n]*?keysOther: '([^']*)'/g)].map((m) => [m[1], m[2]])) };

test('a key text: one spelling, shown as on the Mac and elsewhere', () => {
  assert.equal(K.normalize('Mod+Shift+O'), 'Shift+Mod+O');
  assert.equal(K.normalize('shift+mod+o'), 'Shift+Mod+O', 'modifiers in any case');
  assert.equal(K.normalize('Ctrl+Alt+H', false), 'Alt+Mod+H', 'off the Mac Ctrl is Mod');
  assert.equal(K.normalize('Mod+Hyper+O'), '', 'an unknown modifier');
  assert.equal(K.normalize('Mod+'), '');
  assert.deepEqual(['Shift+Mod+O', 'Ctrl+Alt+H', 'Alt+Up', 'Shift+Escape', 'Mod+BracketLeft', 'Alt+Enter', 'Mod+Backspace', 'F12'].map((k) => K.display(k)),
    ['⇧⌘O', '⌃⌥H', '⌥↑', '⇧Esc', '⌘[', '⌥⏎', '⌘⌫', 'F12']);
  assert.deepEqual(['Shift+Mod+O', 'Ctrl+Alt+H', 'Alt+Up'].map((k) => K.display(k, false)), ['Ctrl+Shift+O', 'Ctrl+Alt+H', 'Alt+↑']);
});

test('a key press: what it is, what it matches (⌘ on the Mac, Ctrl elsewhere)', () => {
  const ev = (code, m = {}) => ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...m });
  assert.equal(K.fromEvent(ev('KeyO', { metaKey: true, shiftKey: true })), 'Shift+Mod+O');
  assert.equal(K.fromEvent(ev('KeyO', { ctrlKey: true, shiftKey: true }), false), 'Shift+Mod+O');
  assert.equal(K.fromEvent(ev('KeyH', { ctrlKey: true, altKey: true })), 'Ctrl+Alt+H');
  assert.equal(K.fromEvent(ev('ArrowUp', { altKey: true })), 'Alt+Up');
  assert.equal(K.fromEvent(ev('Digit1', { metaKey: true })), 'Mod+1');
  assert.equal(K.fromEvent(ev('ShiftLeft', { shiftKey: true })), null, 'a modifier alone');
  assert.equal(K.fromEvent(ev('KeyO', { metaKey: true }), false), null, 'the Windows key');
  assert.ok(K.matches(ev('KeyB', { metaKey: true }), 'Mod+B'));
  assert.ok(!K.matches(ev('KeyB', { metaKey: true, shiftKey: true }), 'Mod+B'), 'more modifiers: no');
  assert.ok(K.matches(ev('KeyB', { ctrlKey: true }), 'Mod+B', false));
  assert.ok(!K.matches(ev('KeyB'), ''), 'no key matches nothing');
});

test('Monaco’s keybinding of a key text', () => {
  const KM = { CtrlCmd: 2048, Shift: 1024, Alt: 512, WinCtrl: 256 };
  const KC = { KeyO: 45, F8: 66, UpArrow: 16, Space: 10, Slash: 90, Digit1: 22 };
  assert.equal(K.toMonaco('Shift+Mod+O', KM, KC), 2048 | 1024 | 45);
  assert.equal(K.toMonaco('Ctrl+Space', KM, KC), 256 | 10);
  assert.equal(K.toMonaco('Ctrl+Space', KM, KC, false), 2048 | 10, 'off the Mac Ctrl is CtrlCmd');
  assert.equal(K.toMonaco('Alt+Up', KM, KC), 512 | 16);
  assert.equal(K.toMonaco('Mod+Slash', KM, KC), 2048 | 90);
  assert.equal(K.toMonaco('', KM, KC), 0);
});

test('keys no page gets, keys that type', () => {
  assert.match(K.reserved('Mod+W'), /browser/);
  assert.match(K.reserved('Shift+Mod+T'), /browser/);
  assert.match(K.reserved('Mod+H'), /macOS/);
  assert.equal(K.reserved('Mod+H', false), null, 'Ctrl+H off the Mac is free');
  assert.match(K.reserved('A'), /types/);
  assert.match(K.reserved('Shift+A'), /types/);
  assert.match(K.reserved('Escape'), /types/);
  assert.match(K.reserved('Up'), /types/);
  assert.equal(K.reserved('Shift+Escape'), null, 'Hide Tool Window’s');
  assert.equal(K.reserved('F12'), null);
  assert.equal(K.reserved('Shift+F8'), null);
  assert.equal(K.reserved('Alt+W'), null);
});

test('a shortcut pressed in a search field; the field keeps its editing keys', () => {
  const ev = (code, m = {}) => ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...m });
  assert.equal(K.shortcutPress(ev('KeyB', { metaKey: true })), 'Mod+B');
  assert.equal(K.shortcutPress(ev('KeyH', { ctrlKey: true, altKey: true })), 'Ctrl+Alt+H');
  assert.equal(K.shortcutPress(ev('KeyO', { metaKey: true, shiftKey: true })), 'Shift+Mod+O');
  assert.equal(K.shortcutPress(ev('F12')), 'F12', 'an F-key alone');
  assert.equal(K.shortcutPress(ev('F6', { shiftKey: true })), 'Shift+F6');
  assert.equal(K.shortcutPress(ev('Enter', { altKey: true })), 'Alt+Enter');
  assert.equal(K.shortcutPress(ev('ArrowUp', { altKey: true, metaKey: true })), 'Alt+Mod+Up', '⌥⌘ with an arrow: no editing key');
  assert.equal(K.shortcutPress(ev('KeyB', { ctrlKey: true }), false), 'Mod+B', 'Ctrl off the Mac');
  for (const [code, m, mac] of [['KeyA', { metaKey: true }], ['KeyC', { metaKey: true }], ['KeyV', { metaKey: true }], ['KeyZ', { metaKey: true, shiftKey: true }],
    ['ArrowLeft', { altKey: true }], ['ArrowLeft', { metaKey: true, shiftKey: true }], ['Backspace', { altKey: true }], ['KeyA', { ctrlKey: true }], ['KeyE', { ctrlKey: true }],
    ['KeyA', { ctrlKey: true }, false], ['KeyY', { ctrlKey: true }, false], ['ArrowLeft', { ctrlKey: true }, false],
    ['KeyB'], ['KeyB', { shiftKey: true }], ['Escape'], ['ArrowDown'], ['Enter'], ['Tab']])
    assert.equal(K.shortcutPress(ev(code, m), mac ?? true), null, `${code} ${JSON.stringify(m || {})} stays the field's`);
});

test('a search by key: at least its modifiers, its key if it has one, the closest first', () => {
  const keys = { decl: 'Mod+B', impl: 'Alt+Mod+B', symbol: 'Alt+Mod+O', rename: 'F2', file: 'Shift+Mod+O', calls: 'Ctrl+Alt+H', none: '' };
  const find = (q, mac = true) => K.findByKey(keys, K.parseQuery(q, mac), mac);
  assert.deepEqual(find('⌘B'), ['decl', 'impl'], 'exactly it first, then with more modifiers');
  assert.deepEqual(find('⌥⌘B'), ['impl']);
  assert.deepEqual(find('⌥⌘'), ['impl', 'symbol'], 'modifiers alone');
  assert.deepEqual(find('⌘'), ['decl', 'impl', 'symbol', 'file'], '⌘ alone first, then one modifier more');
  assert.deepEqual(find('cmd shift'), ['file']);
  assert.deepEqual(find('ctrl alt h'), ['calls']);
  assert.deepEqual(find('Ctrl+Alt+', false), ['impl', 'symbol', 'calls'], 'off the Mac: Ctrl is ⌘ and ⌃');
  assert.deepEqual(find('F2'), ['rename']);
  assert.equal(K.parseQuery('go to'), null, 'words');
  assert.equal(K.parseQuery('b'), null, 'a letter alone is a word');
  assert.equal(K.showQuery(K.parseQuery('alt cmd')), '⌥⌘');
  assert.equal(K.showQuery(K.parseQuery('⌥⌘'), false), 'Ctrl+Alt+');
});

test('keys pressed in a search field: modifiers alone while it is free', () => {
  const ev = (key, code, m = {}) => ({ key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...m });
  assert.equal(K.searchPress(ev('Meta', 'MetaLeft', { metaKey: true }), true, true), '⌘');
  assert.equal(K.searchPress(ev('Alt', 'AltLeft', { metaKey: true, altKey: true }), true, true), '⌥⌘', 'while ⌘ is held');
  assert.equal(K.searchPress(ev('b', 'KeyB', { metaKey: true, altKey: true }), true, true), '⌥⌘B');
  assert.equal(K.searchPress(ev('Shift', 'ShiftLeft', { shiftKey: true }), true, true), null, '⇧ alone: a capital comes');
  assert.equal(K.searchPress(ev('Meta', 'MetaLeft', { metaKey: true }), true, false), null, 'words in the field: no');
  assert.equal(K.searchPress(ev('a', 'KeyA', { metaKey: true }), true, true), '⌘A', 'free: ⌘A searches');
  assert.equal(K.searchPress(ev('a', 'KeyA', { metaKey: true }), true, false), null, 'words: ⌘A selects them');
  assert.equal(K.searchPress(ev('b', 'KeyB', { metaKey: true }), true, false), '⌘B');
  assert.equal(K.searchPress(ev('b', 'KeyB'), true, true), null, 'a letter types');
  assert.equal(K.searchPress(ev('Control', 'ControlLeft', { ctrlKey: true }), false, true), 'Ctrl+', 'off the Mac');
});

test('a shortcut typed into a search', () => {
  assert.equal(K.looseParse('⇧⌘O'), 'Shift+Mod+O');
  assert.equal(K.looseParse('cmd+shift+o'), 'Shift+Mod+O');
  assert.equal(K.looseParse('ctrl alt h'), 'Ctrl+Alt+H');
  assert.equal(K.looseParse('ctrl alt h', false), 'Alt+Mod+H');
  assert.equal(K.looseParse('⌘['), 'Mod+BracketLeft');
  assert.equal(K.looseParse('⌥⏎'), 'Alt+Enter');
  assert.equal(K.looseParse('f12'), 'F12');
  assert.equal(K.looseParse('Go to'), null, 'words');
  assert.equal(K.looseParse('o'), null, 'a letter alone: a name');
});

test('the keymap: the actions’ keys, a preset’s, the person’s own', () => {
  const defaults = { gotoFile: 'Shift+Mod+O', paramInfo: 'Mod+P', rename: 'Shift+F6', back: 'Mod+BracketLeft', gitPush: 'Shift+Mod+K' };
  assert.deepEqual(K.resolve(defaults), defaults);
  const vs = K.resolve(defaults, { preset: 'vscode' });
  assert.deepEqual(vs, { gotoFile: 'Mod+P', paramInfo: 'Shift+Mod+Space', rename: 'F2', back: 'Ctrl+Minus', gitPush: '' });
  assert.equal(K.resolve(defaults, { preset: 'vscode' }, false).back, 'Alt+Left', 'per system');
  const own = K.resolve(defaults, { preset: 'vscode', keys: { rename: 'Ctrl+R', gitPush: 'Alt+Mod+K', back: '' } });
  assert.deepEqual([own.rename, own.gitPush, own.back], ['Ctrl+R', 'Alt+Mod+K', ''], 'own changes win; "" is no key');
  assert.equal(K.presetKeys(defaults, 'vscode').rename, 'F2', 'what Reset goes back to');
  assert.deepEqual(K.conflicts({ a: 'Mod+B', b: 'Mod+B', c: 'F2', d: '' }), [['Mod+B', ['a', 'b']]]);
});

test('the IDE’s keymap: the presets name its actions; no key twice, on either system', () => {
  assert.ok(Object.keys(KEYED).length > 50, 'main.js read');
  for (const k of Object.values(KEYED)) assert.notEqual(K.normalize(k), '', `a key main.js has: ${k}`);
  for (const [name, p] of Object.entries(K.PRESETS)) {
    for (const id of Object.keys(p.keys)) assert.ok(id in KEYED, `${name}: ${id} is an action with a key`);
    for (const mac of [true, false]) {
      const keys = K.resolve(mac ? KEYED : KEYED_OTHER, { preset: name }, mac);
      assert.deepEqual(K.conflicts(keys), [], `${name} (${mac ? 'Mac' : 'others'}): no key twice`);
      for (const [id, k] of Object.entries(keys)) if (k) assert.equal(K.reserved(k, mac), null, `${name}: ${id} ${k}`);
    }
  }
  assert.ok('keymap' in ACTIONS, 'Keymap… is an action');
  assert.equal(KEYED_OTHER.gotoSymbol, 'Alt+Shift+Mod+N', 'off the Mac: IntelliJ’s Ctrl+Alt+Shift+N');
});

test('the keymap as the settings keep it', () => {
  assert.deepEqual(normalizeKeymap(undefined), { preset: 'intellij', keys: {} });
  assert.deepEqual(normalizeKeymap({ preset: 'emacs', keys: { rename: 'F2', gitPush: '', bad: 'Mod+<script>', 'x y': 'F3', n: 5 } }), { preset: 'intellij', keys: { rename: 'F2', gitPush: '' } });
  assert.equal(normalizeKeymap({ preset: 'vscode' }).preset, 'vscode');
  assert.deepEqual(normalizeSettings({}).keymap, { preset: 'intellij', keys: {} }, 'in the settings');
});
