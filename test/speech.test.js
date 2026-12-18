// Reading answers aloud (public/js/speech.js): what is said, in which pieces, with which voice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speakable, sentences, stablePrefix, languageOf, localVoices, voicesFor, voiceName, pickVoice, Speaker } from '../public/js/speech.js';

test('Markdown as it is said: no markup, code blocks named, paths as file names', () => {
  const md = '## The fix\n\nThe bug is in `server/maven.js:142`: **classOfFile** strips the name. See [the docs](https://x.y/z) or https://example.com/a.\n\n- first point\n- [x] done, with `fitTop()`\n\n```java\nint a = 1;\nint b = 2;\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> quoted\n\n---\n\nSee src/main/java/shop/Item.java for it.';
  assert.deepEqual(speakable(md).split('\n'), [
    'The fix.',
    'The bug is in maven.js line 142: classOfFile strips the name. See the docs or link.',
    'first point.',
    'done, with fitTop().',
    'code block, Java, 2 lines.',
    'A, B.',
    '1, 2.',
    'quoted.',
    'See Item.java for it.',
  ]);
  assert.equal(speakable('```\nx\n```', 'de'), 'Codeblock, 1 Zeile.', 'in the answer’s language');
  assert.equal(speakable('A *word* and _another_ one, snake_case_name stays.'), 'A word and another one, snake_case_name stays.');
});

test('sentences: at a stop before a capital, long ones at a comma; paragraphs apart', () => {
  assert.deepEqual(sentences('One. Two! e.g. three\nFour'), ['One.', 'Two! e.g. three', 'Four']);
  const long = `${'word '.repeat(30).trim()}, ${'more '.repeat(30).trim()}.`;
  const parts = sentences(long, 220);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => p.length <= 220));
});

test('a streaming answer: only its complete paragraphs, never inside an open code block', () => {
  assert.equal(stablePrefix('still typing'), '');
  assert.equal(stablePrefix('Para one.\n\nPara tw'), 'Para one.');
  assert.equal(stablePrefix('Intro.\n\n```js\nx\n\ny'), 'Intro.\n', 'the code block is not done');
  assert.equal(stablePrefix('Intro.\n\n```js\nx\n```\n\nAfter'), 'Intro.\n\n```js\nx\n```');
});

test('language and voice: German or English; the chosen voice when it speaks it, else the best local one', () => {
  assert.equal(languageOf('Das ist ein Fehler in der Datei, und er wird nicht behoben.'), 'de');
  assert.equal(languageOf('This is the fix for the bug in the file.'), 'en');
  const v = (name, lang, local = true, def = false) => ({ name, lang, localService: local, default: def, voiceURI: name });
  const voices = [v('Google Deutsch', 'de-DE', false), v('Eddy (Deutsch (Deutschland))', 'de-DE'), v('Anna', 'de-DE', true, true), v('Anna (Premium)', 'de-DE'),
    v('Karen', 'en-AU'), v('Fred', 'en-US'), v('Samantha', 'en-US'), v('Daniel', 'en-GB'), v('Seifenblasen', 'en-US'), v('Zarvox', 'en-US'), v('Microsoft Katja Online (Natural)', 'de-DE', false), v('Amélie', 'fr-CA')];
  assert.deepEqual(localVoices(voices).map((x) => x.name), ['Anna (Premium)', 'Anna', 'Eddy (Deutsch (Deutschland))', 'Karen', 'Daniel', 'Samantha', 'Fred', 'Amélie'], 'no network or novelty voices; by language, the better first');
  assert.deepEqual(voicesFor(voices).map((x) => x.lang.slice(0, 2)).includes('fr'), false, 'only the languages answers are read in');
  assert.deepEqual(['Eddy (Deutsch (Deutschland))', 'Anna (Premium)', 'Ava (Enhanced)', 'Samantha'].map((name) => voiceName({ name })), ['Eddy', 'Anna (Premium)', 'Ava (Enhanced)', 'Samantha']);
  assert.equal(pickVoice(voices, 'de').name, 'Anna (Premium)');
  assert.equal(pickVoice(voices, 'de', 'Anna').name, 'Anna', 'the chosen one');
  assert.equal(pickVoice(voices, 'en', 'Anna').name, 'Samantha', 'the chosen one does not speak it: en-US by default');
  assert.equal(pickVoice(voices, 'en', '', ['de-CH', 'en-GB']).name, 'Daniel', 'the browser’s region');
  assert.equal(pickVoice([v('Google Deutsch', 'de-DE', false)], 'de'), null, 'no local voice: none');
});

test('the Speaker: queues new sentences as an answer grows, stops, one answer at a time', () => {
  const spoken = [];
  let cancelled = 0;
  const synth = { getVoices: () => [{ name: 'Samantha', lang: 'en-US', localService: true, voiceURI: 'S' }], speak: (u) => spoken.push(u), cancel: () => { cancelled++; } };
  class Utterance { constructor(text) { this.text = text; } }
  let changes = 0;
  const sp = new Speaker({ synth, Utterance, settings: () => ({ rate: 1.2 }), onChange: () => changes++ });
  sp.feed('a', 'Short', false);
  assert.equal(spoken.length, 0, 'not before the language is clear');
  sp.feed('a', 'First paragraph is done. It has two sentences.\n\nSecond one is still being written by', false);
  assert.deepEqual(spoken.map((u) => u.text), ['First paragraph is done.', 'It has two sentences.']);
  assert.equal(spoken[0].voice.name, 'Samantha');
  assert.equal(spoken[0].rate, 1.2);
  assert.ok(sp.speaking('a'));
  sp.feed('a', 'First paragraph is done. It has two sentences.\n\nSecond one is still being written by now. Now done.', true);
  assert.deepEqual(spoken.slice(2).map((u) => u.text), ['Second one is still being written by now.', 'Now done.'], 'only the new ones');
  for (const u of spoken) u.onend();
  assert.ok(!sp.speaking('a'), 'all said');
  // another answer stops the first; an old utterance's end changes nothing
  sp.feed('b', 'Bee.', true);
  sp.feed('c', 'Sea.', true);
  assert.ok(cancelled >= 2);
  spoken.at(-2).onend();
  assert.ok(sp.speaking('c'));
  sp.stop();
  assert.ok(!sp.speaking('c'));
  assert.ok(changes > 0);
});
