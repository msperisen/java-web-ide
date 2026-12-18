// Reading answers aloud (public/js/speech.js): what is said, in which pieces, with which voice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speakable, sentences, chunks, stablePrefix, languageOf, localVoices, voicesFor, voiceName, pickVoice, Speaker } from '../public/js/speech.js';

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

test('chunks: a paragraph at once, long ones in pieces of whole sentences', () => {
  assert.deepEqual(chunks('One. Two.\nThree.'), ['One. Two.', 'Three.']);
  const para = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
  const parts = chunks(para, 120);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 120 && /\.$/.test(p)));
  assert.equal(parts.join(' '), para);
});

test('the Speaker: one piece at a time; an answer’s beginning is never lost to a cancel', () => {
  const spoken = [];
  const log = [];
  let speaking = false;
  const synth = {
    getVoices: () => [{ name: 'Samantha', lang: 'en-US', localService: true, voiceURI: 'S' }],
    speak: (u) => { spoken.push(u); log.push('speak ' + u.text); speaking = true; },
    cancel: () => { log.push('cancel'); speaking = false; },
    get speaking() { return speaking; },
    pending: false,
  };
  class Utterance { constructor(text) { this.text = text; } }
  const timers = { setTimeout: (f) => { timers.f = f; return 1; }, clearTimeout: () => {} };
  const end = () => { speaking = false; spoken.at(-1).onend(); };
  let changes = 0;
  const sp = new Speaker({ synth, Utterance, settings: () => ({ rate: 1.2 }), onChange: () => changes++, timers });
  sp.stop(); // as a new message does: nothing speaks, so no cancel
  sp.feed('a', 'Short', false);
  assert.equal(spoken.length, 0, 'not before the language is clear');
  sp.feed('a', 'First paragraph is done. It has two sentences.\n\nSecond one is still being written by', false);
  assert.deepEqual(log, ['speak First paragraph is done. It has two sentences.'], 'the paragraph whole, no cancel before it');
  assert.equal(spoken[0].voice.name, 'Samantha');
  assert.equal(spoken[0].rate, 1.2);
  sp.feed('a', 'First paragraph is done. It has two sentences.\n\nSecond one is still being written by now. Now done.', true);
  assert.equal(spoken.length, 1, 'the next waits for the end of the one before');
  end();
  assert.equal(spoken.at(-1).text, 'Second one is still being written by now. Now done.');
  assert.ok(sp.speaking('a'));
  end();
  assert.ok(!sp.speaking('a'), 'all said');
  // another answer while one speaks: cancel, then a pause before the new one starts
  sp.feed('b', 'Bee is the first answer here.', true);
  assert.ok(speaking);
  sp.feed('c', 'Sea is the second answer here.', true);
  assert.equal(log.at(-1), 'cancel');
  assert.equal(typeof timers.f, 'function', 'waits a moment after the cancel');
  spoken.at(-1).onend(); // the cancelled one's end: changes nothing
  assert.equal(spoken.at(-1).text, 'Bee is the first answer here.', 'not yet');
  sp.quietUntil = 0; // the pause is over
  timers.f();
  assert.equal(spoken.at(-1).text, 'Sea is the second answer here.');
  // an end that never comes: the watchdog goes on
  sp.feed('d', 'One piece here, alone.\n\nAnd another piece after it.', true);
  speaking = false;
  timers.f();
  sp.stop();
  assert.ok(!sp.speaking('d'));
  assert.ok(changes > 0);
});

test('Piper when chosen and its voice is here, else the system’s; the next piece made while one plays', () => {
  const said = [];
  const sys = { getVoices: () => [{ name: 'Anna', lang: 'de-DE', localService: true, voiceURI: 'A' }], speak: (u) => said.push(['system', u.text]), cancel: () => {}, speaking: false, pending: false };
  class Utterance { constructor(text) { this.text = text; } }
  const piper = { speaking: false, made: [], speak(u) { this.speaking = true; this.u = u; said.push(['piper', u.text, u.voice]); }, prepare(u) { this.made.push(u.text); }, cancel() { this.speaking = false; }, unlock() {} };
  const timers = { setTimeout: (f) => { timers.f = f; return 1; }, clearTimeout: () => {} };
  const settings = { engine: 'piper', rate: 1 };
  const after = () => { sp.quietUntil = 0; timers.f?.(); }; // the pause after a stop is over
  let here = true;
  const sp = new Speaker({ synth: sys, Utterance, piper, piperVoice: (lang) => (here && lang === 'de' ? 'de_DE-thorsten-medium' : null), settings: () => settings, timers });
  const de = 'Das ist der erste Absatz, und er ist lang genug für die Sprache.\n\nDas ist der zweite Absatz.\n\nUnd der dritte.';
  sp.feed('a', de, true);
  assert.deepEqual(said, [['piper', 'Das ist der erste Absatz, und er ist lang genug für die Sprache.', 'de_DE-thorsten-medium']]);
  assert.deepEqual(piper.made, ['Das ist der zweite Absatz.'], 'made while the first plays');
  piper.speaking = false; piper.u.onend();
  assert.equal(said.at(-1)[1], 'Das ist der zweite Absatz.');
  assert.equal(piper.made.at(-1), 'Und der dritte.');
  sp.stop();
  // not downloaded, or the system's chosen: the system's voice
  here = false;
  sp.feed('b', de, true);
  after();
  assert.equal(said.at(-1)[0], 'system');
  sp.stop();
  here = true; settings.engine = 'system';
  sp.feed('c', de, true);
  after();
  assert.equal(said.at(-1)[0], 'system');
});
