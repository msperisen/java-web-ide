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
 * What is spoken at once: a paragraph (a line of speakable() text), long ones in pieces of
 * whole sentences. A paragraph spoken whole sounds natural; sentence by sentence it is choppy.
 */
export function chunks(text, max = 400) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let cur = '';
    for (const s of sentences(para, max)) {
      if (cur && cur.length + 1 + s.length > max) { out.push(cur); cur = s; } else cur = cur ? `${cur} ${s}` : s;
    }
    if (cur) out.push(cur);
  }
  return out;
}

/**
 * Speaks answers, one at a time. feed(id, md, done) as an answer grows: its new complete
 * paragraphs are queued; another id stops the one before. `onChange()`: what speaks changed.
 *
 * The queue is its own: the engine gets one piece at a time (the next on the end of the one
 * before). The engines' own queue loses pieces: cancel() takes effect a moment later, and takes
 * what was queued right after it with it (an answer's beginning), and Chrome lets an utterance
 * no one holds be collected, its end never comes. So: cancel() only when something speaks, a
 * pause after it, and a watchdog for an end that does not come.
 */
export class Speaker {
  /**
   * `piper`: a PiperSynth (piper.js), `piperVoice(lang)`: the Piper voice to read `lang` with
   * (downloaded), or null: the system's voice reads it. Piper when settings().engine is 'piper'.
   */
  constructor({ synth = globalThis.speechSynthesis, Utterance = globalThis.SpeechSynthesisUtterance, piper = null, piperVoice = () => null, settings = () => ({}), onChange = () => {}, timers = globalThis } = {}) {
    this.synth = synth;
    this.piper = piper;
    this.piperVoice = piperVoice;
    this.Utterance = Utterance;
    this.settings = settings;
    this.onChange = onChange;
    this.timers = timers;
    this.id = null;
    this.queue = [];
    this.current = null; // the utterance being spoken (held, so it is not collected)
    this.queued = 0; // pieces of the answer queued so far
    this.done = false;
    this.lang = null;
    this.quietUntil = 0; // after a cancel(): nothing new before
    // voices come late in Chrome
    synth?.addEventListener?.('voiceschanged', () => this.onChange());
  }
  get supported() { return (!!this.synth && !!this.Utterance) || !!this.piper; }
  /** What reads an answer in `lang` now: { engine, voice } (a Piper voice id, or a system voice). */
  engineFor(lang) {
    const s = this.settings();
    const pv = s.engine === 'piper' && this.piper ? this.piperVoice(lang) : null;
    if (pv) return { engine: this.piper, piper: pv };
    if (!this.synth || !this.Utterance) return { engine: null };
    return { engine: this.synth, voice: pickVoice(this.synth.getVoices?.() || [], lang, s.voice || '', globalThis.navigator?.languages || []) };
  }
  voices() { return voicesFor(this.synth?.getVoices?.() || []); }
  speaking(id) { return this.id !== null && this.id === id; }
  /** Safari speaks later only if it spoke once from a click: an empty utterance, then (once). */
  unlock() {
    this.piper?.unlock?.();
    if (!this.synth || !this.Utterance || this.unlocked) return;
    this.unlocked = true;
    if (this.synth.speaking || this.synth.pending) return;
    try { this.synth.speak(new this.Utterance(' ')); } catch { /* */ }
  }
  feed(id, md, done) {
    if (!this.supported) return;
    if (this.id !== id) { this.stop(false); this.id = id; this.queued = 0; this.lang = null; }
    // the language first (its voice): from enough of the answer
    if (!this.lang && (done || md.length >= 80)) this.lang = languageOf(md);
    if (!this.lang) { this.onChange(); return; }
    const all = chunks(speakable(done ? md : stablePrefix(md), this.lang));
    this.queue.push(...all.slice(this.queued));
    this.queued = Math.max(this.queued, all.length);
    this.done = done;
    this.pump();
    this.prefetch();
    this.onChange();
  }
  /** Piper: the audio of the next piece is made while this one plays. */
  prefetch() {
    if (this.engine !== this.piper || !this.piper || !this.current || !this.queue.length || this.prepared === this.queue[0]) return;
    this.prepared = this.queue[0];
    this.piper.prepare({ text: this.queue[0], voice: this.current.voice, rate: this.current.rate });
  }
  /** The next piece, when nothing speaks. */
  pump() {
    if (this.current || this.id === null) return;
    if (!this.queue.length) { if (this.done) { this.finish(); this.onChange(); } return; }
    const wait = this.quietUntil - Date.now();
    if (wait > 0) { if (!this.waiting) this.waiting = this.timers.setTimeout(() => { this.waiting = null; this.pump(); }, wait); return; }
    const s = this.settings();
    const pick = this.engineFor(this.lang || 'en');
    if (!pick.engine) { this.finish(); this.onChange(); return; }
    const text = this.queue.shift();
    let u;
    if (pick.piper) u = { text, voice: pick.piper, rate: Number(s.rate) || 1 };
    else {
      u = new this.Utterance(text);
      if (pick.voice) { u.voice = pick.voice; u.lang = pick.voice.lang; }
      u.rate = Number(s.rate) || 1;
    }
    const engine = pick.engine;
    this.engine = engine;
    this.current = u;
    let over = false;
    const end = () => {
      if (over) return;
      over = true;
      this.timers.clearTimeout(watch);
      if (this.current !== u) return;
      this.current = null;
      this.pump();
    };
    u.onend = u.onerror = end;
    // an end that does not come: after the time the piece takes (slowly read), once nothing speaks
    const ms = (u.text.length / 8 / u.rate) * 1000 + 4000;
    const check = () => { if (engine.speaking && this.current === u) watch = this.timers.setTimeout(check, 1000); else end(); };
    let watch = this.timers.setTimeout(check, ms);
    engine.speak(u);
    this.prefetch();
  }
  finish() { this.id = null; this.queue = []; this.current = null; this.engine = null; this.queued = 0; }
  stop(notify = true) {
    if (!this.supported) return;
    const was = this.id;
    // only what an answer says (not the unlocking utterance, nor what speaks after the last end)
    const busy = was !== null && (this.current || this.synth?.speaking || this.synth?.pending || this.piper?.speaking);
    this.finish();
    if (busy) { this.synth?.cancel?.(); this.piper?.cancel(); this.quietUntil = Date.now() + 120; }
    if (notify && was !== null) this.onChange();
  }
}
