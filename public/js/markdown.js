// A small Markdown renderer for AI answers: builds DOM (never HTML from the text), colours
// code blocks with Monaco, and turns references to the project's code (src/App.java:42,
// links to files, `OrderService`) into links that open it in the IDE.
//
// renderMarkdown(text, {resolve, open, codeActions}) -> element
//   resolve(target) -> {rel, line, endLine, label} | null   a reference to a project file
//   open(ref)                                               opens it
//   codeActions(code, lang) -> [{label, title, run}]        buttons on a code block
//   fence(lang, code) -> element | null                     a fenced block drawn by the page
//   finding(n) -> {title, open()} | null                    F3: a finding of an AI review

import { h } from './util.js';

const PATHISH = /(?:^|(?<=[\s(\[{"'`,;]))((?:\/|\.{1,2}\/)?(?:[\w@$.-]+\/)*[\w@$-][\w@$.-]*\.[A-Za-z][\w]{0,9}(?:(?::|#L)\d+(?:(?:-L?|:)\d+)?)?)(?=$|[\s)\]}"'`,;:.!?])/g;

export function renderMarkdown(text, opts = {}) {
  const root = h('div', { class: 'md' });
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  const para = [];
  const flush = () => { if (para.length) { root.append(h('p', {}, inline(para.join('\n'), opts))); para.length = 0; } };
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([^\s`]*)\s*(.*)$/.exec(line);
    if (fence) {
      flush();
      const close = fence[1];
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(close)) body.push(lines[i++]);
      i++;
      const own = opts.fence ? opts.fence(fence[2], body.join('\n')) : null; // a block the page draws itself (mr-actions)
      root.append(own || codeBlock(body.join('\n'), fence[2], opts));
      continue;
    }
    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) { flush(); root.append(h('h' + Math.min(6, head[1].length + 2), {}, inline(head[2], opts))); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); root.append(h('hr')); i++; continue; }
    if (/^\s*>/.test(line)) {
      flush();
      const q = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      const bq = h('blockquote');
      bq.append(renderMarkdown(q.join('\n'), opts));
      root.append(bq);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      flush();
      const row = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const t = h('table');
      t.append(h('tr', {}, row(line).map((c) => h('th', {}, inline(c, opts)))));
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) t.append(h('tr', {}, row(lines[i++]).map((c) => h('td', {}, inline(c, opts)))));
      root.append(h('div', { class: 'md-table' }, t));
      continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (li) {
      flush();
      const ordered = /\d/.test(li[2]);
      const list = h(ordered ? 'ol' : 'ul');
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (!m) {
          // a continuation line (indented) belongs to the last item
          if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && list.lastChild) { list.lastChild.append(' ', inline(lines[i].trim(), opts)); i++; continue; }
          break;
        }
        const item = h('li', {}, inline(m[3], opts));
        if (m[1].length >= 2 && list.lastChild) {
          // nested: a list inside the last item
          let sub = list.lastChild.querySelector(':scope > ul, :scope > ol');
          if (!sub) list.lastChild.append((sub = h(/\d/.test(m[2]) ? 'ol' : 'ul')));
          sub.append(item);
        } else list.append(item);
        i++;
      }
      root.append(list);
      continue;
    }
    if (!line.trim()) { flush(); i++; continue; }
    para.push(line);
    i++;
  }
  flush();
  return root;
}

function codeBlock(code, lang, opts) {
  const pre = h('pre', { class: 'md-code' });
  const codeEl = h('code', {}, code);
  pre.append(codeEl);
  const language = langId(lang);
  const monaco = window.monaco;
  if (monaco && language) monaco.editor.colorize(code, language, { tabSize: 4 }).then((html) => { codeEl.innerHTML = html; }).catch(() => {});
  // a path in the fence (```java src/App.java) or a path alone: a link
  const ref = opts.resolve && lang && /[/.]/.test(lang) ? opts.resolve(lang) : null;
  const actions = h('div', { class: 'md-code-actions' },
    ref ? fileLink(ref, opts) : h('span', { class: 'md-lang' }, lang || ''),
    h('span', { class: 'spacer' }),
    ...(opts.codeActions ? opts.codeActions(code, language) : []).map((a) => h('button', { title: a.title || a.label, onclick: (e) => { e.stopPropagation(); a.run(); } }, a.label)));
  return h('div', { class: 'md-code-wrap' }, actions, pre);
}

const LANGS = { js: 'javascript', ts: 'typescript', sh: 'shell', bash: 'shell', zsh: 'shell', yml: 'yaml', kt: 'kotlin', py: 'python', md: 'markdown', gradle: 'groovy', xml: 'xml', json: 'json', java: 'java', groovy: 'groovy', sql: 'sql', diff: 'diff', properties: 'ini' };
export function langId(lang) {
  if (!lang) return null;
  const l = lang.toLowerCase().replace(/^.*\./, '');
  const id = LANGS[l] || l;
  const known = window.monaco?.languages.getLanguages().some((x) => x.id === id);
  return known ? id : null;
}

function fileLink(ref, opts) {
  const label = ref.label || `${ref.rel}${ref.line ? ':' + ref.line + (ref.endLine && ref.endLine !== ref.line ? '-' + ref.endLine : '') : ''}`;
  return h('a', { class: 'md-file', href: '#', title: `Open ${ref.rel}${ref.line ? ' at line ' + ref.line : ''}`, onclick: (e) => { e.preventDefault(); opts.open?.(ref); } }, label);
}

/** Inline Markdown: code, links, bold, italics, URLs, and references to project files. */
export function inline(text, opts = {}) {
  const frag = document.createDocumentFragment();
  const re = /(`+)([\s\S]*?[^`])\1(?!`)|\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|(?<![\w*])\*([^*\n]+)\*(?![\w*])|(?<![\w_])_([^_\n]+)_(?![\w_])|(https?:\/\/[^\s<>)\]]+)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) frag.append(plain(text.slice(last, m.index), opts));
    if (m[1]) {
      const code = m[2].replace(/^ (.*) $/, '$1');
      const ref = opts.resolve?.(code, { code: true });
      const f = /^F\d+$/.test(code) && findingLink(code, opts);
      frag.append(f ? f : ref ? h('a', { class: 'md-file md-file-code', href: '#', title: `Open ${ref.rel}${ref.line ? ' at line ' + ref.line : ''}`, onclick: (e) => { e.preventDefault(); opts.open?.(ref); } }, h('code', {}, code)) : h('code', {}, code));
    } else if (m[3]) {
      const href = m[4];
      const ref = /^(https?|mailto):/i.test(href) ? null : opts.resolve?.(href, { link: true });
      if (ref) frag.append(fileLink({ ...ref, label: m[3] }, opts));
      else if (/^https?:\/\//i.test(href)) frag.append(h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, m[3]));
      else frag.append(m[3]);
    } else if (m[5] || m[6]) frag.append(h('strong', {}, inline(m[5] || m[6], opts)));
    else if (m[7] || m[8]) frag.append(h('em', {}, inline(m[7] || m[8], opts)));
    else if (m[9]) {
      const url = m[9].replace(/[.,;:!?]+$/, '');
      frag.append(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url));
      if (url.length < m[9].length) frag.append(m[9].slice(url.length));
    }
    last = re.lastIndex;
  }
  if (last < text.length) frag.append(plain(text.slice(last), opts));
  return frag;
}

/** Plain text with references to project files as links (src/App.java:42, App.java). */
function plain(text, opts) {
  if (!opts.resolve) return findings(text, opts);
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(PATHISH)) {
    const ref = opts.resolve(m[1]);
    if (!ref) continue;
    const at = m.index + m[0].indexOf(m[1]);
    if (at > last) frag.append(findings(text.slice(last, at), opts));
    frag.append(fileLink({ ...ref, label: m[1] }, opts));
    last = at + m[1].length;
  }
  if (last < text.length) frag.append(findings(text.slice(last), opts));
  return frag;
}

/** Plain text with the findings of an AI review it names (F3) as links. */
function findings(text, opts) {
  if (!opts.finding) return document.createTextNode(text);
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(/(?<![\w/.])F\d+(?![\w/]|\.\w)/g)) {
    const a = findingLink(m[0], opts);
    if (!a) continue;
    if (m.index > last) frag.append(text.slice(last, m.index));
    frag.append(a);
    last = m.index + m[0].length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}
function findingLink(id, opts) {
  const f = opts.finding?.(+id.slice(1));
  return f ? h('a', { class: 'md-file md-finding', href: '#', title: f.title, onclick: (e) => { e.preventDefault(); f.open(); } }, id) : null;
}
