// Auto-send in the AI chat: a message that ends with one of your phrases ("send it") is sent
// once nothing more was typed for a while (5 s): handy when dictating. The phrase itself is not
// sent. Matching ignores case, the punctuation and spaces around it (dictation adds a full
// stop: "…the tests. Send it."), and needs the phrase as whole words ("resend it" is no match).

/** The phrases of the setting: separated by commas or new lines. */
export const phrasesOf = (setting) => String(setting || '').split(/[,\n]/).map((p) => p.trim()).filter(Boolean);

const norm = (s) => s.toLowerCase().replace(/[\s\p{P}]+/gu, ' ').trim();

/**
 * The message to send when `text` ends with one of `phrases`: the text before it (trailing
 * punctuation and spaces dropped); null: it does not end with one ('' when only the phrase
 * was typed).
 */
export function autoSendText(text, phrases) {
  const t = String(text);
  for (const phrase of phrasesOf(phrases)) {
    const words = norm(phrase).split(' ').filter(Boolean);
    if (!words.length) continue;
    // the phrase's words, with anything but letters and digits between them and after them
    const sep = '[^\\p{L}\\p{N}]+';
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(sep)}[^\\p{L}\\p{N}]*$`, 'iu');
    const m = re.exec(t);
    if (m) return t.slice(0, m.index + m[1].length).replace(/[\s,;:–—(\[{"'„“‚‘-]+$/u, '').trimEnd();
  }
  return null;
}
