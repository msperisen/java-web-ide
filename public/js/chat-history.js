// The AI chat input's history, as in a shell: ↑ in the empty input shows your last message,
// ↑ again the one before, ↓ the next one; past the newest, the input is empty again (or what you
// had typed). Your messages of every chat of this folder, by time: one asked elsewhere can be
// asked again here. Edited, a message is yours: the arrows move the cursor again. In a message of
// several lines ↑ goes on from its first line only, ↓ from its last.

/** Your messages, oldest first, across `chats` (by time); the same one twice in a row once. */
export function sentMessages(chats) {
  const all = [];
  for (const c of chats || []) for (const m of c.messages || []) if (m.role === 'user' && m.text?.trim()) all.push({ text: m.text, ts: m.ts || 0 });
  all.sort((a, b) => a.ts - b.ts);
  const out = [];
  for (const x of all) if (out.at(-1) !== x.text) out.push(x.text);
  return out;
}

export class InputHistory {
  /** `list()`: the messages, oldest first (sentMessages). */
  constructor(list) {
    this.list = list;
    this.reset();
  }
  reset() { this.i = null; this.draft = ''; this.items = null; }
  /** ↑ with the input's text: the text to show instead; null: not ours (the cursor moves). */
  up(value, onFirstLine = true) {
    if (this.i === null) {
      if (value.trim()) return null;
      this.items = this.list();
      if (!this.items.length) return null;
      this.draft = value;
      this.i = this.items.length - 1;
      return this.items[this.i];
    }
    if (value !== this.items[this.i]) { this.reset(); return this.up(value, onFirstLine); } // edited
    if (!onFirstLine) return null;
    if (this.i > 0) this.i--;
    return this.items[this.i];
  }
  /** ↓: the next one; past the newest what was there before ↑. null: not ours. */
  down(value, onLastLine = true) {
    if (this.i === null) return null;
    if (value !== this.items[this.i]) { this.reset(); return null; } // edited
    if (!onLastLine) return null;
    if (this.i >= this.items.length - 1) { const d = this.draft; this.reset(); return d; }
    this.i++;
    return this.items[this.i];
  }
}
