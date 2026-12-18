// Keys as the keymap writes them: `Mod+Shift+O` – modifiers (Ctrl, Alt, Shift, Mod) and a key,
// joined by +. Mod is ⌘ on the Mac and Ctrl elsewhere, so a keymap is the same on both; Ctrl is
// the Mac's ⌃ (elsewhere the same as Mod). The key is KeyboardEvent.code without its Key /
// Digit / Arrow prefix: O, 1, F9, Up, Space, Enter, Escape, Backspace, BracketLeft, Slash, …
// From one such text come what the IDE shows (⇧⌘O, Ctrl+Shift+O), what a key press matches
// and the editor's (Monaco's) keybinding. No DOM here: the tests use it in Node.

export const MOD_ORDER = ['Ctrl', 'Alt', 'Shift', 'Mod'];
const NAMED = ['Space', 'Enter', 'Escape', 'Backspace', 'Delete', 'Tab', 'Home', 'End', 'PageUp', 'PageDown', 'Insert',
  'Up', 'Down', 'Left', 'Right', 'BracketLeft', 'BracketRight', 'Slash', 'Backslash', 'Comma', 'Period', 'Semicolon', 'Quote', 'Backquote', 'Minus', 'Equal'];
const GLYPH = { Up: '↑', Down: '↓', Left: '←', Right: '→', Enter: '⏎', Backspace: '⌫', Delete: '⌦', Escape: 'Esc', Tab: '⇥', Space: 'Space',
  BracketLeft: '[', BracketRight: ']', Slash: '/', Backslash: '\\', Comma: ',', Period: '.', Semicolon: ';', Quote: "'", Backquote: '`', Minus: '-', Equal: '=',
  PageUp: 'PgUp', PageDown: 'PgDn' };
const validKey = (k) => /^[A-Z]$/.test(k) || /^[0-9]$/.test(k) || /^F([1-9]|1[0-9])$/.test(k) || NAMED.includes(k);

/** {ctrl, alt, shift, mod, key} of a key text, or null (no key, an unknown one). */
export function parse(s) {
  if (!s || typeof s !== 'string') return null;
  const parts = s.split('+').map((p) => p.trim()).filter(Boolean);
  let key = parts.pop();
  if (/^[a-z]$/.test(key || '') || /^f([1-9]|1[0-9])$/.test(key || '')) key = key.toUpperCase();
  if (!key || !validKey(key)) return null;
  const out = { ctrl: false, alt: false, shift: false, mod: false, key };
  for (const p of parts) {
    const m = MOD_ORDER.find((x) => x.toLowerCase() === p.toLowerCase());
    if (!m) return null;
    out[m.toLowerCase()] = true;
  }
  return out;
}
/** The key text in its one spelling (modifiers in order; off the Mac Ctrl is Mod). */
export function normalize(s, mac = true) {
  const k = parse(s);
  if (!k) return '';
  if (!mac && k.ctrl) { k.ctrl = false; k.mod = true; }
  return [...MOD_ORDER.filter((m) => k[m.toLowerCase()]), k.key].join('+');
}
/** As the IDE shows it: ⌃⌥⇧⌘O on the Mac, Ctrl+Alt+Shift+O elsewhere. */
export function display(s, mac = true) {
  const k = parse(s);
  if (!k) return '';
  const name = GLYPH[k.key] || k.key;
  if (mac) return `${k.ctrl ? '⌃' : ''}${k.alt ? '⌥' : ''}${k.shift ? '⇧' : ''}${k.mod ? '⌘' : ''}${name}`;
  return [...(k.ctrl || k.mod ? ['Ctrl'] : []), ...(k.alt ? ['Alt'] : []), ...(k.shift ? ['Shift'] : []), name].join('+');
}
/** KeyboardEvent.code of a key. */
export function codeOf(key) {
  if (/^[A-Z]$/.test(key)) return 'Key' + key;
  if (/^[0-9]$/.test(key)) return 'Digit' + key;
  if (['Up', 'Down', 'Left', 'Right'].includes(key)) return 'Arrow' + key;
  return key;
}
const keyOfCode = (code) => {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
  if (/^Arrow(Up|Down|Left|Right)$/.test(code)) return code.slice(5);
  if (code === 'NumpadEnter') return 'Enter';
  return validKey(code) ? code : null;
};
/** The key text of a key press, or null (a modifier alone, a key the keymap has no name for). */
export function fromEvent(e, mac = true) {
  const key = keyOfCode(e.code);
  if (!key) return null;
  if (!mac && e.metaKey) return null; // the Windows key: the system's
  const k = { ctrl: mac && e.ctrlKey, alt: e.altKey, shift: e.shiftKey, mod: mac ? e.metaKey : e.ctrlKey, key };
  return [...MOD_ORDER.filter((m) => k[m.toLowerCase()]), key].join('+');
}
/** Does a key press match a key text? */
export const matches = (e, s, mac = true) => !!s && fromEvent(e, mac) === normalize(s, mac);
/** Monaco's keybinding (a number) of a key text; `KM`, `KC`: monaco.KeyMod, monaco.KeyCode. */
export function toMonaco(s, KM, KC, mac = true) {
  const k = parse(normalize(s, mac));
  if (!k) return 0;
  const name = /^[A-Z]$/.test(k.key) ? 'Key' + k.key : /^[0-9]$/.test(k.key) ? 'Digit' + k.key : ['Up', 'Down', 'Left', 'Right'].includes(k.key) ? k.key + 'Arrow' : k.key;
  const code = KC[name];
  if (code === undefined) return 0;
  return (k.mod ? KM.CtrlCmd : 0) | (k.ctrl ? KM.WinCtrl : 0) | (k.alt ? KM.Alt : 0) | (k.shift ? KM.Shift : 0) | code;
}
/**
 * Why a key cannot be had (the browser keeps it for itself: no page sees it), or null. A key
 * without Mod, Ctrl or Alt types a character in the editor: those only with F-keys and the like.
 */
export function reserved(s, mac = true) {
  const k = parse(normalize(s, mac));
  if (!k) return 'not a key';
  const n = normalize(s, mac);
  const browser = ['Mod+W', 'Mod+T', 'Mod+N', 'Mod+Q', 'Shift+Mod+T', 'Shift+Mod+N', 'Shift+Mod+W', 'Mod+Tab', 'Shift+Mod+Tab', 'Ctrl+Tab', 'Shift+Ctrl+Tab'];
  if (browser.includes(n)) return 'the browser keeps it (tabs, windows): no page gets it';
  if (mac && ['Mod+H', 'Mod+M', 'Alt+Mod+H'].includes(n)) return 'macOS keeps it (hide, minimize)';
  // without ⌘, ⌃ or ⌥: what types (or moves, selects) in the editor and in fields
  const types = /^[A-Z0-9]$/.test(k.key) || ['Space', 'Enter', 'Backspace', 'Delete', 'Tab', 'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown'].includes(k.key) || GLYPH[k.key]?.length === 1;
  if (!k.mod && !k.ctrl && !k.alt && (types || (k.key === 'Escape' && !k.shift))) return 'it types (or moves) in the editor: add ⌘, ⌃ or ⌥';
  return null;
}
/**
 * A shortcut as someone types it into a search ("⇧⌘O", "cmd+shift+o", "ctrl alt h", "F12"), as
 * a key text; null when it does not look like one.
 */
export function looseParse(q, mac = true) {
  let s = String(q || '').trim();
  if (!s) return null;
  const mods = { ctrl: false, alt: false, shift: false, mod: false };
  const glyphs = { '⌘': 'mod', '⌃': 'ctrl', '⌥': 'alt', '⇧': 'shift' };
  let found = false;
  s = s.replace(/[⌘⌃⌥⇧]/g, (g) => { mods[glyphs[g]] = true; found = true; return ' '; });
  const words = { cmd: 'mod', command: 'mod', meta: 'mod', mod: 'mod', ctrl: mac ? 'ctrl' : 'mod', control: mac ? 'ctrl' : 'mod', alt: 'alt', option: 'alt', opt: 'alt', shift: 'shift' };
  const parts = s.split(/[\s+]+/).filter(Boolean);
  const rest = [];
  for (const p of parts) { const w = words[p.toLowerCase()]; if (w) { mods[w] = true; found = true; } else rest.push(p); }
  if (rest.length !== 1) return null;
  let key = rest[0];
  const back = Object.fromEntries(Object.entries(GLYPH).map(([k, v]) => [v.toLowerCase(), k]));
  const named = { esc: 'Escape', escape: 'Escape', enter: 'Enter', return: 'Enter', space: 'Space', tab: 'Tab', backspace: 'Backspace', del: 'Delete', delete: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right' };
  if (/^[a-z0-9]$/i.test(key)) key = key.toUpperCase();
  else if (/^f([1-9]|1[0-9])$/i.test(key)) { key = key.toUpperCase(); found = true; } else key = named[key.toLowerCase()] || back[key.toLowerCase()] || key;
  if (!found || !validKey(key)) return null;
  return normalize([...MOD_ORDER.filter((m) => mods[m.toLowerCase()]), key].join('+'), mac);
}

// ------------------------------------------------------------------ the keymap
/**
 * Presets: keys that differ from the IDE's own (IntelliJ's Mac keymap). A value is a key text,
 * '' (no key) or {mac, other} where the two differ. Actions the preset leaves out keep theirs.
 */
export const PRESETS = {
  intellij: { label: 'IntelliJ IDEA (default)', keys: {} },
  vscode: {
    label: 'VS Code',
    keys: {
      gotoFile: 'Mod+P', findAction: 'Shift+Mod+P', paramInfo: 'Shift+Mod+Space', fileStructure: 'Shift+Mod+O',
      gotoDeclaration: 'F12', gotoImplementation: 'Mod+F12', peekDefinition: 'Alt+F12', findUsages: 'Alt+Shift+F12',
      rename: 'F2', reformat: 'Alt+Shift+F', optimizeImports: 'Alt+Shift+O', quickFix: 'Mod+Period', callHierarchy: 'Alt+Shift+H',
      gotoLine: 'Ctrl+G', duplicateLine: 'Alt+Shift+Down', deleteLine: 'Shift+Mod+K', gitPush: '',
      moveLineUp: 'Alt+Up', moveLineDown: 'Alt+Down',
      expandSelection: { mac: 'Ctrl+Shift+Mod+Right', other: 'Alt+Shift+Right' }, shrinkSelection: { mac: 'Ctrl+Shift+Mod+Left', other: 'Alt+Shift+Left' },
      back: { mac: 'Ctrl+Minus', other: 'Alt+Left' }, forward: { mac: 'Ctrl+Shift+Minus', other: 'Alt+Right' },
      nextTab: { mac: 'Alt+Mod+Right', other: 'Mod+PageDown' }, prevTab: { mac: 'Alt+Mod+Left', other: 'Mod+PageUp' },
      projectView: 'Shift+Mod+E', problemsView: 'Shift+Mod+M', gitCommit: 'Ctrl+Shift+G', mavenCompile: 'Shift+Mod+B',
      shellHere: 'Ctrl+Backquote', toggleBreakpoint: 'F9', debugResume: 'F5', debugStepOver: 'F10', debugStepInto: 'F11', debugStepOut: 'Shift+F11',
    },
  },
};
const pick = (v, mac) => (v && typeof v === 'object' ? (mac ? v.mac : v.other) : v);
/**
 * The keys in effect: {id: key text ('' none)} from the actions' own (`defaults`: {id: key}),
 * the preset's, and the person's own changes (`own`: {id: key | ''}).
 */
export function resolve(defaults, { preset = 'intellij', keys: own = {} } = {}, mac = true) {
  const p = PRESETS[preset]?.keys || {};
  const out = {};
  for (const [id, d] of Object.entries(defaults)) {
    const v = id in own ? own[id] : id in p ? pick(p[id], mac) : d;
    out[id] = normalize(v || '', mac);
  }
  return out;
}
/** The keys of the preset alone (what Reset goes back to). */
export const presetKeys = (defaults, preset, mac = true) => resolve(defaults, { preset, keys: {} }, mac);
/** Actions that share a key: [[key, [ids]]] for each key two or more have. */
export function conflicts(keys) {
  const by = new Map();
  for (const [id, k] of Object.entries(keys)) if (k) by.set(k, [...(by.get(k) || []), id]);
  return [...by].filter(([, ids]) => ids.length > 1);
}
