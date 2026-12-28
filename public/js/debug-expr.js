// What the debugger shows on hover: the name under the mouse, with the `a.b.` that leads to it
// (no DOM, no Monaco: also tested in node).

/** The name under the mouse in a line (column from 1), with `a.b.` before it: {text, start, end} or null. */
export function exprAt(line, col) {
  const i = col - 1;
  const isId = (c) => /[\w$]/.test(c || '');
  if (!isId(line[i])) return null;
  let s = i, e = i;
  while (isId(line[s - 1])) s--;
  while (isId(line[e + 1])) e++;
  if (/^\d/.test(line[s])) return null;
  // what comes before: `a.b.` (not a call: `a().b`)
  let start = s;
  while (line[start - 1] === '.' && isId(line[start - 2])) { let k = start - 2; while (isId(line[k - 1])) k--; if (/^\d/.test(line[k])) break; start = k; }
  const KEYWORDS = /^(if|for|while|return|new|class|public|private|protected|static|final|void|int|long|boolean|double|float|char|byte|short|def|import|package|true|false|null|else|try|catch|throw|throws|extends|implements|switch|case|default|break|continue|do|instanceof|var|val|String)$/;
  const text = line.slice(start, e + 1);
  if (KEYWORDS.test(text)) return null;
  // a call: no value to show
  if (/^\s*\(/.test(line.slice(e + 1))) return null;
  return { text, start: start + 1, end: e + 2 };
}

/** A text as a Java string literal (the debugger's setValue reads it back). */
export function quote(text) {
  return '"' + String(text).replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t') + '"';
}
/**
 * What Copy Value copies of a value as the variables show it: a string or a character without its
 * quotes, the rest as it is; null when that is not all of it (an object: its toString()).
 */
export function plainValue(v) {
  if (v.long || v.ref) return null;
  const m = /^(["'])([^]*)\1$/.exec(v.value);
  if (!m || v.value.length < 2) return v.value;
  if (m[1] === "'") return m[2]; // a character shows as it is
  return m[2].replace(/\\(.)/g, (_, c) => ({ n: '\n', r: '\r', t: '\t' }[c] ?? c));
}
