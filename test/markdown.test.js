// public/js/md-doc.js: a Markdown file for the preview (lines, anchors, links); the image route's reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as marked from 'marked';
import { toHtml, frontMatter, slug, target, between } from '../public/js/md-doc.js';
import { Workspace } from '../server/workspace.js';

/** {text of a block's first line: its data-line}, each checked against the source. */
function linesOf(src) {
  const { html } = toHtml(marked, src);
  return [...html.matchAll(/<(\w+) data-line="(\d+)"[^>]*>/g)].map((m) => [m[1], Number(m[2])]);
}

test('every block knows its line: lists, nested ones, quotes, code, tables', () => {
  const src = ['# Title', '', 'Text', 'more', '', '- one', '- two', '  - inner', '', '  para of two', '- three', '', '> quote', '>', '> second', '', '```java', 'class A {}', '', '```', '', '| a | b |', '|---|---|', '| 1 | 2 |', '', '## End'].join('\n');
  assert.deepEqual(linesOf(src), [
    ['h1', 1], ['p', 3], ['ul', 6], ['li', 6], ['p', 6], ['li', 7], ['p', 7], ['ul', 8], ['li', 8], ['p', 10], ['li', 11], ['p', 11],
    ['blockquote', 13], ['p', 13], ['p', 15], ['pre', 17], ['table', 22], ['h2', 26],
  ]);
  assert.deepEqual(linesOf(src.replace(/\n/g, '\r\n')), linesOf(src), 'Windows line ends');
});

test('the lines hold in a real file (README.md)', () => {
  const src = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const at = src.split('\n');
  const heads = linesOf(src).filter(([tag]) => /^h\d$/.test(tag));
  assert.ok(heads.length > 15);
  for (const [tag, line] of heads) assert.match(at[line - 1], new RegExp(`^#{${tag[1]}} `), `line ${line}`);
});

test('front matter: apart, the lines after it stay; a rule is none', () => {
  const src = '---\ntitle: x\ntags: [a]\n---\n# Head';
  assert.equal(toHtml(marked, src).yaml, 'title: x\ntags: [a]');
  assert.deepEqual(linesOf(src), [['h1', 5]]);
  assert.equal(frontMatter('---\nSome text\n---\n').yaml, null);
  assert.equal(frontMatter('# a\n---\nb: c\n---\n').yaml, null);
});

test('anchors as GitHub makes them', () => {
  const seen = new Map();
  assert.equal(slug('What’s new? (v2.0)', seen), 'whats-new-v20');
  assert.equal(slug('Setup', seen), 'setup');
  assert.equal(slug('Setup', seen), 'setup-1');
  assert.equal(slug('HTTP / WebSocket API'), 'http--websocket-api');
  assert.equal(slug('Über_uns'), 'über_uns');
});

test('links: in the project, in the file, on the web; nowhere else', () => {
  const t = (href) => target(href, 'docs/guide/a.md');
  assert.deepEqual(t('b.md'), { rel: 'docs/guide/b.md', line: null, anchor: null });
  assert.deepEqual(t('../img/x%20y.png?raw=true'), { rel: 'docs/img/x y.png', line: null, anchor: null });
  assert.deepEqual(t('/src/App.java#L12-L20'), { rel: 'src/App.java', line: 12, anchor: null });
  assert.deepEqual(t('./b.md#set-up'), { rel: 'docs/guide/b.md', line: null, anchor: 'set-up' });
  assert.deepEqual(t('#top'), { anchor: 'top' });
  assert.deepEqual(t('../../'), { rel: '', line: null, anchor: null });
  assert.deepEqual(t('https://example.com/x'), { url: 'https://example.com/x' });
  assert.deepEqual(t('//example.com/x'), { url: 'https://example.com/x' });
  for (const bad of ['../../../etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'vscode://x', '', '#']) assert.equal(t(bad), null, bad);
  assert.equal(t('%E0%A4%A.md').rel, 'docs/guide/%E0%A4%A.md', 'a broken escape stays as it is');
});

test('between lines and heights, both ways', () => {
  const marks = [[1, 0], [5, 100], [6, 400]];
  assert.equal(between(marks, 3), 50);
  assert.equal(between(marks, 5.5), 250);
  assert.equal(between(marks, 250, 1), 5.5);
  assert.deepEqual([between(marks, 0), between(marks, 99), between([], 3)], [0, 400, 0]);
});

test('an image of the project is read; nothing else through that way', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-md-')));
  const out = path.join(os.tmpdir(), path.basename(dir) + '.png');
  let ws;
  try {
    fs.writeFileSync(path.join(dir, 'a.png'), Buffer.from([1, 0, 2]));
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'x');
    fs.writeFileSync(out, 'x');
    fs.symlinkSync(out, path.join(dir, 'link.png'));
    ws = new Workspace(dir);
    const img = await ws.readImage('a.png');
    assert.equal(img.type, 'image/png');
    assert.deepEqual([...img.data], [1, 0, 2]);
    await assert.rejects(ws.readImage('secret.txt'), { status: 415 });
    await assert.rejects(ws.readImage('../' + path.basename(out)));
    await assert.rejects(ws.readImage('link.png'));
  } finally { ws?.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(out, { force: true }); }
});
