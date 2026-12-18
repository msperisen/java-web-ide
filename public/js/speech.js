// Reading the AI chat's answers aloud, with the voices of the computer the page runs on (the
// browser's speechSynthesis: macOS's, Windows's voices; never the IDE's server, which may be a
// devpod). Only voices that run locally (localService) are used: Chrome's "Google …" and Edge's
// "… Online (Natural)" voices go over the network and are left out.
//
// An answer is Markdown: it is read as text (no markup; a code block becomes "code block, Java,
// 12 lines"; a path its file name), sentence by sentence – an answer that still streams is read
// as its paragraphs are complete, and Chrome cuts off long utterances. The voice follows the
// answer's language (German or English) unless the chosen one has it.
//
// The pure parts (speakable, sentences, stablePrefix, languageOf, pickVoice) are exported for
// the tests; Speaker drives a speechSynthesis (the page's, or a stand-in).

const WORDS = {
  en: { code: 'code block', lines: (n) => `${n} line${n === 1 ? '' : 's'}`, line: 'line', link: 'link', table: 'a table' },
  de: { code: 'Codeblock', lines: (n) => `${n} Zeile${n === 1 ? '' : 'n'}`, line: 'Zeile', link: 'Link', table: 'eine Tabelle' },
};

/** The answer's language: 'de' or 'en', by its common words. */
export function languageOf(text) {
  const words = String(text).toLowerCase().replace(/```[\s\S]*?```/g, ' ').match(/[a-zäöüß]+/g) || [];
  if (!words.length) return 'en';
  const de = new Set(['der', 'die', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'mit', 'für', 'auf', 'den', 'dem', 'des', 'sich', 'auch', 'wird', 'werden', 'sind', 'oder', 'wenn', 'kann', 'noch', 'nur', 'aber', 'ich', 'du', 'sie', 'wir', 'zu', 'im', 'von', 'bei', 'diese', 'dieser', 'hier', 'dann', 'weil']);
  const en = new Set(['the', 'and', 'is', 'not', 'a', 'an', 'with', 'for', 'on', 'of', 'to', 'in', 'it', 'this', 'that', 'are', 'or', 'if', 'can', 'be', 'you', 'we', 'they', 'from', 'at', 'by', 'as', 'but', 'which', 'when', 'then', 'so', 'there', 'here']);
  let d = 0, e = 0;
  for (const w of words) { if (de.has(w)) d++; else if (en.has(w)) e++; if (/[äöüß]/.test(w)) d += 0.5; }
  return d > e ? 'de' : 'en';
}

/** A path as it is said: its file name (src/main/java/shop/Item.java:42 → Item.java line 42). */
const sayPath = (p, w) => {
  const m = /^(?:[\w.@~-]*\/)+([\w.@-]+\.\w+)(?::(\d+))?(?::\d+)?$/.exec(p) || /^([\w.@-]+\.(?:java|groovy|kt|js|ts|xml|yml|yaml|json|md|gradle|properties))(?::(\d+))(?::\d+)?$/.exec(p);
  return m ? `${m[1]}${m[2] ? ` ${w.line} ${m[2]}` : ''}` : null;
};

/** Markdown as it is read: plain sentences, one paragraph a line. `lang`: the words it adds. */
export function speakable(md, lang = 'en') {
  const w = WORDS[lang] || WORDS.en;
  const out = [];
  const lines = String(md).replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i];
    // a code block: what it is, not what it says
    const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(l);
    if (fence) {
      let n = 0;
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) n++;
      const lang2 = fence[2] ? fence[2][0].toUpperCase() + fence[2].slice(1) : '';
      out.push(`${w.code}${lang2 ? `, ${lang2}` : ''}, ${w.lines(n)}.`);
      continue;
    }
    // a table: its rows as lists (the separator row goes)
    if (/^\s*\|.*\|\s*$/.test(l)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(l)) continue;
      l = l.trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim()).filter(Boolean).join(', ');
    }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(l)) continue; // a rule
    l = l
      .replace(/<[^>]+>/g, ' ') // HTML
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links: their text
      .replace(/^\s{0,3}#{1,6}\s+/, '') // headings
      .replace(/^\s*>\s?/, '') // quotes
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, ''); // list items
    l = l.replace(/`([^`]+)`/g, (_m, c) => sayPath(c.trim(), w) || c); // inline code: its words
    l = l.replace(/(^|\s)((?:[\w.@~-]+\/)+[\w.@-]+\.\w+(?::\d+){0,2})(?=[\s.,;:!?)]|$)/g, (_m, pre, p) => pre + (sayPath(p, w) || p));
    l = l.replace(/\bhttps?:\/\/\S+/g, w.link);
    l = l.replace(/(\*\*|__|~~)(.+?)\1/g, '$2').replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s.,;:!?)]|$)/g, '$1$2');
    l = l.replace(/[*_#>|]+/g, (x) => (x.length > 1 || /[#|>]/.test(x) ? ' ' : x)).replace(/\s+/g, ' ').trim();
    if (!l) { if (out.length && out[out.length - 1] !== '') out.push(''); continue; }
    // a line that ends without a stop (a heading, a list item): a pause after it
    if (!/[.!?…:;,]$/.test(l)) l += '.';
    out.push(l);
  }
  return out.join('\n').replace(/\n{2,}/g, '\n').trim();
}

/** The sentences of speakable() text; long ones split at a comma or a semicolon. */
export function sentences(text, max = 220) {
  const out = [];
  for (const para of String(text).split('\n')) {
    const parts = para.split(/(?<=[.!?…])\s+(?=[\p{Lu}\d"'(„“[])/u);
    for (let s of parts) {
      s = s.trim();
      while (s.length > max) {
        const cut = Math.max(s.lastIndexOf(', ', max), s.lastIndexOf('; ', max));
        if (cut < max / 3) break;
        out.push(s.slice(0, cut + 1));
        s = s.slice(cut + 2).trim();
      }
      if (s) out.push(s);
    }
  }
  return out;
}

/**
 * The part of an answer that streams in that is complete: up to its last finished paragraph
 * (a blank line), not inside a code block that is still open.
 */
export function stablePrefix(md) {
  const s = String(md);
  let cut = s.lastIndexOf('\n\n');
  if (cut < 0) return '';
  const fences = (s.slice(0, cut).match(/^\s*(```|~~~)/gm) || []).length;
  if (fences % 2) cut = s.slice(0, cut).search(/^\s*(```|~~~)(?![\s\S]*^\s*(```|~~~))/m);
  return cut > 0 ? s.slice(0, cut) : '';
}

// macOS's novelty voices (in English and German): not for reading answers
const NOVELTY = new Set(['albert', 'bad news', 'schlechte neuigkeiten', 'bahh', 'bells', 'glocken', 'boing', 'bubbles', 'seifenblasen', 'cellos',
  'good news', 'gute neuigkeiten', 'jester', 'spaßvogel', 'organ', 'orgel', 'pipe organ', 'superstar', 'trinoids', 'whisper', 'flüstern', 'wobble',
  'zarvox', 'deranged', 'hysterical', 'monster']);
/** How good a voice is likely to be: Premium, Enhanced (and Neural, Natural), the system's default, a plain one, Eloquence's ("Eddy (Deutsch …)"). */
// the standard voices that read well (macOS, Windows); the other plain ones are older (Fred, Ralph, Junior)
const GOOD = /^(?:microsoft )?(samantha|alex|ava|allison|tom|susan|daniel|kate|serena|oliver|karen|lee|moira|tessa|veena|rishi|anna|helena|markus|petra|yannick|zira|david|mark|hazel|george|hedda|katja|stefan)\b/i;
const rank = (v) => (/premium/i.test(v.name) ? 0 : /enhanced|neural|natural|verbessert/i.test(v.name) ? 1 : v.default ? 2 : GOOD.test(v.name) && !/\(/.test(v.name) ? 3 : /\(/.test(v.name) ? 5 : 4);
/** The voices to offer: the local ones (no novelty voices), the better ones first. */
export function localVoices(all) {
  return (all || []).filter((v) => v.localService && !NOVELTY.has(v.name.toLowerCase()))
    .sort((a, b) => a.lang.localeCompare(b.lang) || rank(a) - rank(b) || a.name.localeCompare(b.name));
}
/** The voices answers can be read with (German, English), the better first in each region. */
export function voicesFor(all) {
  return localVoices(all).filter((v) => /^(de|en)\b/i.test(v.lang));
}
/** A voice's name as offered: Eloquence's without its language ("Eddy (Deutsch (Deutschland))" → "Eddy"). */
export const voiceName = (v) => v.name.replace(/\s*\(.*\)\s*$/, '') + (/premium|enhanced|verbessert/i.test(v.name) ? ` (${/premium/i.test(v.name) ? 'Premium' : 'Enhanced'})` : '');

/**
 * The voice for an answer in `lang`: the chosen one (`voiceURI`) when it speaks that language,
 * else the best local one for it, in the region the browser prefers (`prefer`: its languages)
 * when there is one; null: none.
 */
export function pickVoice(voices, lang, voiceURI = '', prefer = []) {
  const local = localVoices(voices);
  const of = (v) => v.lang.toLowerCase().startsWith(lang);
  const chosen = local.find((v) => v.voiceURI === voiceURI);
  if (chosen && of(chosen)) return chosen;
  const region = (v) => { const i = prefer.findIndex((p) => p.toLowerCase() === v.lang.toLowerCase()); return i < 0 ? (/^en-us$/i.test(v.lang) ? 50 : 99) : i; };
  const fits = local.filter(of).sort((a, b) => rank(a) - rank(b) || region(a) - region(b));
  return fits[0] || chosen || null;
}

/**
 * Speaks answers, one at a time. feed(id, md, done) as an answer grows: its new complete
 * sentences are queued; another id stops the one before. `onChange()`: what speaks changed.
 */
export class Speaker {
  constructor({ synth = globalThis.speechSynthesis, Utterance = globalThis.SpeechSynthesisUtterance, settings = () => ({}), onChange = () => {} } = {}) {
    this.synth = synth;
    this.Utterance = Utterance;
    this.settings = settings;
    this.onChange = onChange;
    this.id = null;
    this.gen = 0;
    this.queued = 0;
    this.pending = 0;
    this.done = false;
    this.lang = null;
    // voices come late in Chrome
    synth?.addEventListener?.('voiceschanged', () => this.onChange());
  }
  get supported() { return !!this.synth && !!this.Utterance; }
  /** The voices to choose from: the local German and English ones. */
  voices() { return voicesFor(this.synth?.getVoices?.() || []); }
  speaking(id) { return this.id !== null && this.id === id; }
  /** Safari speaks later only if it spoke once from a click: an empty utterance, then. */
  unlock() { if (this.supported && !this.unlocked) { this.unlocked = true; try { this.synth.speak(new this.Utterance('')); } catch { /* */ } } }
  feed(id, md, done) {
    if (!this.supported) return;
    if (this.id !== id) { this.stop(false); this.id = id; this.queued = 0; this.lang = null; }
    // the language first (its voice): from enough of the answer
    if (!this.lang && (done || md.length >= 80)) this.lang = languageOf(md);
    if (!this.lang) { this.onChange(); return; }
    const text = done ? md : stablePrefix(md);
    const all = sentences(speakable(text, this.lang || 'en'));
    const fresh = all.slice(this.queued);
    this.queued = all.length;
    this.done = done;
    for (const s of fresh) this.utter(s);
    if (done && !this.pending) this.finish();
    this.onChange();
  }
  utter(text) {
    const s = this.settings();
    const u = new this.Utterance(text);
    const v = pickVoice(this.synth.getVoices?.() || [], this.lang || 'en', s.voice || '', globalThis.navigator?.languages || []);
    if (v) { u.voice = v; u.lang = v.lang; }
    u.rate = Number(s.rate) || 1;
    const gen = this.gen;
    u.onend = u.onerror = () => {
      if (gen !== this.gen) return;
      this.pending = Math.max(0, this.pending - 1);
      if (!this.pending && this.done) { this.finish(); this.onChange(); }
    };
    this.pending++;
    this.synth.speak(u);
  }
  finish() { this.id = null; this.pending = 0; this.queued = 0; }
  stop(notify = true) {
    if (!this.supported) return;
    this.gen++;
    const was = this.id;
    this.finish();
    this.synth.cancel();
    if (notify && was !== null) this.onChange();
  }
}
