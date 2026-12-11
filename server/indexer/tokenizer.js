// A small, forgiving tokenizer for Java and Groovy source.
// It is not a full lexer: it only needs to be good enough to find
// declarations, identifiers and brace structure while skipping comments
// and string literals correctly.
//
// Token: { k: 'id'|'num'|'str'|'op', v, s, e, l, c, nl, doc? }
//   s/e  = start/end offsets (e exclusive)
//   l/c  = 0-based line / column of the token start
//   nl   = token is the first token on its line
//   doc  = text of a /** javadoc */ comment directly preceding the token

const OPS2 = new Set([
  '->', '::', '?.', '*.', '?:', '==', '!=', '<=', '&&', '||', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '..', '.@', '=~', '**', '.&',
]);

const ID_START = /[\p{L}_$]/u;
const ID_PART = /[\p{L}\p{N}_$]/u;

export function tokenize(text, lang = 'java') {
  const groovy = lang === 'groovy';
  const toks = [];
  const n = text.length;
  let i = 0;
  let line = 0;
  let lineStart = 0;
  let lastTokLine = -1;
  let pendingDoc = null;

  const newline = (pos) => { line++; lineStart = pos + 1; };
  const push = (k, s, e, l, c) => {
    const t = { k, v: text.slice(s, e), s, e, l, c, nl: l !== lastTokLine };
    if (pendingDoc) { t.doc = pendingDoc; pendingDoc = null; }
    lastTokLine = l;
    toks.push(t);
    return t;
  };
  // Scan to the end of a quoted string; handles escapes and Groovy ${...}.
  const scanQuoted = (start, quote, triple, gstring) => {
    let j = start;
    while (j < n) {
      const ch = text[j];
      if (ch === '\\') { if (text[j + 1] === '\n') newline(j + 1); j += 2; continue; }
      if (ch === '\n') {
        newline(j);
        if (!triple) return j; // unterminated single-line string: stop at EOL
      }
      if (gstring && ch === '$' && text[j + 1] === '{') {
        let depth = 1; j += 2;
        while (j < n && depth > 0) {
          if (text[j] === '{') depth++;
          else if (text[j] === '}') depth--;
          else if (text[j] === '\n') newline(j);
          j++;
        }
        continue;
      }
      if (ch === quote) {
        if (!triple) return j + 1;
        if (text[j + 1] === quote && text[j + 2] === quote) return j + 3;
      }
      j++;
    }
    return n;
  };

  while (i < n) {
    const ch = text[i];
    if (ch === '\n') { newline(i); i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') { i++; continue; }

    // comments
    if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const s = i;
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { if (text[i] === '\n') newline(i); i++; }
      i = Math.min(n, i + 2);
      if (text[s + 2] === '*' && text[s + 3] !== '/') pendingDoc = text.slice(s, i);
      continue;
    }
    // shebang in groovy scripts
    if (groovy && i === 0 && ch === '#' && text[1] === '!') { while (i < n && text[i] !== '\n') i++; continue; }

    const l = line, c = i - lineStart;

    // identifiers / keywords
    if (ID_START.test(ch)) {
      // groovy dollar-slashy string  $/ ... /$
      if (groovy && ch === '$' && text[i + 1] === '/') {
        const s = i; i += 2;
        while (i < n && !(text[i] === '/' && text[i + 1] === '$')) { if (text[i] === '\n') newline(i); i++; }
        i = Math.min(n, i + 2);
        push('str', s, i, l, c);
        continue;
      }
      const s = i; i++;
      while (i < n && ID_PART.test(text[i])) i++;
      push('id', s, i, l, c);
      continue;
    }
    // numbers
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      const s = i; i++;
      while (i < n) {
        const d = text[i];
        if (d === '.' && text[i + 1] === '.') break; // groovy range 1..10
        if (/[0-9a-zA-Z_.]/.test(d)) { i++; continue; }
        if ((d === '+' || d === '-') && /[eEpP]/.test(text[i - 1])) { i++; continue; }
        break;
      }
      push('num', s, i, l, c);
      continue;
    }
    // strings & chars
    if (ch === '"' || ch === "'") {
      const s = i;
      const triple = text[i + 1] === ch && text[i + 2] === ch;
      const gstring = groovy && ch === '"';
      i = scanQuoted(i + (triple ? 3 : 1), ch, triple, gstring);
      push('str', s, i, l, c);
      continue;
    }
    // operators
    const two = text.substr(i, 2);
    if (OPS2.has(two)) { push('op', i, i + 2, l, c); i += 2; continue; }
    push('op', i, i + 1, l, c);
    i++;
  }
  return toks;
}

export const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float',
  'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native',
  'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp',
  'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void',
  'volatile', 'while', 'true', 'false', 'null', 'var', 'record', 'yield', 'sealed', 'permits',
  'non', 'module',
]);

export const GROOVY_KEYWORDS = new Set([
  ...JAVA_KEYWORDS, 'def', 'as', 'in', 'trait', 'it',
]);

// keywords that can never start a type expression
export const NON_TYPE_KEYWORDS = new Set([
  'abstract', 'assert', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'do',
  'else', 'enum', 'extends', 'final', 'finally', 'for', 'goto', 'if', 'implements', 'import',
  'instanceof', 'interface', 'native', 'new', 'package', 'private', 'protected', 'public',
  'return', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws',
  'transient', 'try', 'volatile', 'while', 'true', 'false', 'null', 'yield', 'as', 'in',
  'trait', 'record', 'sealed', 'permits',
]);

export const PRIMITIVES = new Set(['boolean', 'byte', 'char', 'short', 'int', 'long', 'float', 'double', 'void']);

export const MODIFIERS = new Set([
  'public', 'private', 'protected', 'static', 'final', 'abstract', 'synchronized', 'native',
  'transient', 'volatile', 'strictfp', 'default', 'sealed',
]);
