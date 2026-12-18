// Auto-send in the AI chat (public/js/autosend.js): which messages end with a phrase, and what is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoSendText, phrasesOf } from '../public/js/autosend.js';

test('a phrase at the end: the message without it', () => {
  assert.equal(autoSendText('Why does the test fail send it', 'send it'), 'Why does the test fail');
  assert.equal(autoSendText('Why does the test fail? Send it.', 'send it'), 'Why does the test fail?', 'dictation’s capital and full stop');
  assert.equal(autoSendText('Run the tests, send it!  \n', 'send it'), 'Run the tests', 'the comma before it goes');
  assert.equal(autoSendText('Fix it.\nSend   it', 'send it'), 'Fix it.', 'any spaces between its words');
  assert.equal(autoSendText('Prüfe die Klasse. Abschicken.', 'send it, abschicken'), 'Prüfe die Klasse.', 'one of several');
  assert.equal(autoSendText('send it', 'send it'), '', 'only the phrase: nothing to send');
});

test('no match: elsewhere, inside a word, or no phrases', () => {
  assert.equal(autoSendText('send it to the server and log', 'send it'), null, 'not at the end');
  assert.equal(autoSendText('please resend it', 'send it'), null, 'part of a word');
  assert.equal(autoSendText('we sent it', 'send it'), null);
  assert.equal(autoSendText('anything send it', ''), null);
  assert.equal(autoSendText('anything (send it', 'send (it'), 'anything', 'punctuation in a phrase is only a separator; an opening bracket before it goes');
  assert.deepEqual(phrasesOf(' send it ,\nabschicken,, '), ['send it', 'abschicken']);
});
