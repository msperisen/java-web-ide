// A Markdown file, parsed: what the preview (markdown-view.js) shows, without the page. The
// HTML it gives is as the file has it (its own HTML too): the preview cleans it before use.
//
// Every block carries the line it starts on (data-line), so the source and the preview can
// scroll together.

const newlines = (s) => (s.match(/\n/g) || []).length;

/** YAML front matter at the start (between two --- lines): {yaml, rest}, `rest` with as many lines. */
export function frontMatter(text) {
  const m = /^---[ \t]*\n([\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  // a rule at the start of a file is no front matter: that has "key:" lines
  if (!m || !/^[\w"'-][^\n]*:(\s|$)/m.test(m[1] || '')) return { yaml: null, rest: text };
  return { yaml: m[1].replace(/\n$/, ''), rest: '\n'.repeat(newlines(m[0])) + text.slice(m[0].length) };
}

/** The line each block, list item included, starts on (`token.line`, from 1). */
function number(tokens, line) {
  for (const t of tokens) {
    t.line = line;
    if (t.type === 'list') {
      let at = line;
      for (const item of t.items) { item.line = at; number(item.tokens, at); at += newlines(item.raw); }
    } else if (t.type === 'blockquote') number(t.tokens, line);
    line += newlines(t.raw);
  }
}

/** The file as HTML. `lib`: the marked module (the browser and the tests get it from different places). */
export function toHtml(lib, text) {
  const { yaml, rest } = frontMatter(String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
  const renderer = new lib.Renderer();
  for (const kind of ['heading', 'paragraph', 'code', 'list', 'listitem', 'table', 'blockquote', 'hr']) {
    const own = renderer[kind];
    renderer[kind] = function (token) {
      const html = own.call(this, token);
      return token.line ? html.replace(/^<[a-z][a-z0-9]*/, (tag) => `${tag} data-line="${token.line}"`) : html;
    };
  }
  const marked = new lib.Marked({ gfm: true, renderer });
  const tokens = marked.lexer(rest);
  number(tokens, 1);
  return { yaml, html: marked.parser(tokens) };
}

/** A heading's anchor, as GitHub makes it: "What's new?" -> whats-new; `seen` (Map): a second one gets -1. */
export function slug(text, seen = new Map()) {
  const base = text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
  const n = seen.get(base) || 0;
  seen.set(base, n + 1);
  return n ? `${base}-${n}` : base;
}

/**
 * Where a link or an image of the file `from` (its path in the project) goes:
 * {url} on the web; {anchor} in the file itself; {rel, line, anchor} a file of the project
 * (/docs/x.md: from the project's folder); null: nowhere this may go (outside, javascript:, …).
 */
export function target(href, from) {
  const s = String(href ?? '').trim();
  if (!s) return null;
  if (s.startsWith('//')) return { url: 'https:' + s };
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return /^(https?|mailto):/i.test(s) ? { url: s } : null;
  const decode = (x) => { try { return decodeURIComponent(x); } catch { return x; } };
  const [, file, hash] = /^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/s.exec(s);
  const anchor = hash ? decode(hash) : null;
  if (!file) return anchor ? { anchor } : null;
  if (from == null) return null;
  const parts = file.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const p of decode(file).split('/')) {
    if (!p || p === '.') continue;
    if (p !== '..') parts.push(p);
    else if (!parts.length) return null;
    else parts.pop();
  }
  const line = /^L(\d+)/.exec(anchor || '');
  return { rel: parts.join('/'), line: line ? Number(line[1]) : null, anchor: line ? null : anchor };
}

/**
 * Between lines and heights, for scrolling the two sides together: `marks` are [line, top],
 * in the file's order; `x` a value of column `a` (0 line, 1 top) -> the one of the other column.
 */
export function between(marks, x, a = 0) {
  const b = 1 - a;
  if (!marks.length) return 0;
  if (x <= marks[0][a]) return marks[0][b];
  for (let i = 1; i < marks.length; i++) {
    const [p, q] = [marks[i - 1], marks[i]];
    if (x < q[a]) return p[b] + (q[b] - p[b]) * ((x - p[a]) / (q[a] - p[a]));
  }
  return marks[marks.length - 1][b];
}
