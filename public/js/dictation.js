// Dictated words in a text field. The recognizer changes its last words while one speaks, so
// what was dictated is replaced as a whole each time, where the cursor was at the start. Did
// you change the text meanwhile (typed, corrected), it stays as you made it, and only the words
// that come after go in, at the cursor.

import { textOf } from './asr-core.js';

export class Dictation {
  /** `el`: the field ({value, selectionStart, selectionEnd}): a selection is replaced. */
  constructor(el) {
    this.words = [];
    this.anchor(el);
  }
  anchor(el) {
    this.value = el.value;
    this.from = el.selectionStart;
    this.to = this.caret = el.selectionEnd;
    this.base = this.words.length; // the words before these are yours now
    this.inserted = false;
  }
  /** All words of the dictation so far → {value, start, end} for the field; null: nothing to change. */
  update(words, el) {
    if (el.value !== this.value) this.anchor(el);
    this.words = words;
    const said = textOf(words.slice(this.base));
    if (!said && !this.inserted) return null;
    const pre = this.value.slice(0, this.from), post = this.value.slice(this.to);
    const text = said && (/[^\s([{„“"'`/]$/.test(pre) ? ' ' : '') + said;
    const gap = text && /^[^\s.,;:!?)\]}]/.test(post) ? ' ' : '';
    const value = pre + text + gap + post;
    if (value === this.value) return null;
    const follows = el.selectionStart === el.selectionEnd && el.selectionStart === this.caret;
    // a cursor put elsewhere meanwhile stays at its text
    const moved = (p) => (p <= this.from ? p : Math.max(this.from, p + value.length - this.value.length));
    this.inserted = true;
    this.value = value;
    this.to = this.from + text.length + gap.length;
    this.caret = this.from + text.length;
    return follows || !el.selectionEnd ? { value, start: this.caret, end: this.caret } : { value, start: moved(el.selectionStart), end: moved(el.selectionEnd) };
  }
}
