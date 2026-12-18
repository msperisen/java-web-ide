// The AI chat input's history (public/js/chat-history.js): ↑ / ↓ through your earlier messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputHistory, sentMessages } from '../public/js/chat-history.js';

const chats = [
  { messages: [{ role: 'user', text: 'first', ts: 1 }, { role: 'assistant', text: 'x', ts: 2 }, { role: 'user', text: 'third', ts: 5 }] },
  { messages: [{ role: 'user', text: 'second', ts: 3 }, { role: 'user', text: 'second', ts: 4 }, { role: 'user', text: '  ', ts: 6 }] },
];

test('your messages of every chat, by time; a repeat in a row once', () => {
  assert.deepEqual(sentMessages(chats), ['first', 'second', 'third']);
  assert.deepEqual(sentMessages([]), []);
});

test('↑ older, ↓ newer, past the newest the empty input again; only from an empty input', () => {
  const hi = new InputHistory(() => sentMessages(chats));
  assert.equal(hi.down(''), null, '↓ first: nothing');
  assert.equal(hi.up('typed'), null, 'not over what you typed');
  assert.equal(hi.up(''), 'third');
  assert.equal(hi.up('third'), 'second');
  assert.equal(hi.up('second'), 'first');
  assert.equal(hi.up('first'), 'first', 'the oldest stays');
  assert.equal(hi.down('first'), 'second');
  assert.equal(hi.down('second'), 'third');
  assert.equal(hi.down('third'), '', 'past the newest: empty');
  assert.equal(hi.down(''), null);
});

test('edited: the arrows move the cursor; several lines: ↑ from the first, ↓ from the last', () => {
  const hi = new InputHistory(() => ['one\ntwo', 'last']);
  assert.equal(hi.up(''), 'last');
  assert.equal(hi.up('last!'), null, 'edited: yours now');
  assert.equal(hi.down('last!'), null);
  assert.equal(hi.up(''), 'last', 'emptied: from the newest again');
  assert.equal(hi.up('last'), 'one\ntwo');
  assert.equal(hi.up('one\ntwo', false), null, 'not on its first line: the cursor moves up');
  assert.equal(hi.down('one\ntwo', false), null, 'not on its last line: the cursor moves down');
  assert.equal(hi.down('one\ntwo', true), 'last');
  hi.reset();
  assert.equal(new InputHistory(() => []).up(''), null, 'no messages yet');
});
