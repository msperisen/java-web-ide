// Find in a log (the Build and Run windows' output, a test's failure and output): ⌘F / Ctrl+F
// while the mouse was last in it opens a bar; the matches are highlighted in place (CSS Custom
// Highlights: the text is not rebuilt, so a selection and the output still coming in are not
// disturbed), Enter / ⇧Enter or ↓ / ↑ go to the next / previous one, Esc closes. New output is
// searched as it comes.

import { h, debounce } from './util.js';

const supported = typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined';

/**
 * Find for the `pre`s inside `scope` (they may be replaced at any time). The bar goes into
 * `host` (positioned: it stays at its top right while the log scrolls).
 */
export function logFind(scope, host) {
  let bar = null, input, count, caseBtn, regexBtn;
  let matches = [];
  let cur = -1;
  let active = false; // the mouse was last in the log (or the bar)
  const opts = { caseSensitive: false, regex: false };

  scope.addEventListener('mousedown', () => { active = true; }, true);
  document.addEventListener('mousedown', (e) => { if (!scope.contains(e.target) && !bar?.contains(e.target)) active = false; }, true);
  window.addEventListener('keydown', (e) => {
    const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? e.metaKey : e.ctrlKey;
    if (!mod || e.shiftKey || e.altKey || e.code !== 'KeyF') return;
    if (!active || !scope.isConnected || !scope.offsetParent) return;
    e.preventDefault();
    e.stopPropagation();
    open();
  }, true);

  const observer = new MutationObserver(debounce(() => { if (bar) search({ keep: true }); }, 200));

  function open() {
    if (!bar) {
      input = h('input', { class: 'lf-input', placeholder: 'Find in the log', spellcheck: 'false',
        oninput: () => search(),
        onkeydown: (e) => {
          if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
          else if (e.key === 'Escape') { e.preventDefault(); close(); }
          else if (e.key === 'ArrowDown') { e.preventDefault(); go(1); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); go(-1); }
        } });
      count = h('span', { class: 'lf-count muted' });
      const toggle = (key, label, title) => { const b = h('button', { class: 'lf-btn', title, onclick: () => { opts[key] = !opts[key]; b.classList.toggle('on', opts[key]); search(); input.focus(); } }, label); return b; };
      caseBtn = toggle('caseSensitive', 'Aa', 'Match case');
      regexBtn = toggle('regex', '.*', 'Regular expression');
      bar = h('div', { class: 'lf-bar' }, input, caseBtn, regexBtn, count,
        h('button', { class: 'lf-btn', title: 'Previous (⇧Enter)', onclick: () => go(-1) }, '↑'),
        h('button', { class: 'lf-btn', title: 'Next (Enter)', onclick: () => go(1) }, '↓'),
        h('button', { class: 'lf-btn', title: 'Close (Esc)', onclick: close }, '✕'));
      bar.addEventListener('mousedown', () => { active = true; });
      observer.observe(scope, { childList: true, subtree: true, characterData: true });
    }
    if (!bar.isConnected) host.append(bar);
    // the selected text, when it is one line: what to look for
    const sel = String(getSelection() || '');
    if (sel && !sel.includes('\n') && scope.contains(getSelection().anchorNode)) input.value = sel;
    input.focus();
    input.select();
    search();
  }
  function close() {
    bar?.remove();
    bar = null;
    observer.disconnect();
    matches = [];
    cur = -1;
    if (supported) { CSS.highlights.delete('log-find'); CSS.highlights.delete('log-find-current'); }
  }
  /** Every match in the scope's text, as Ranges over its text nodes. */
  function search({ keep = false } = {}) {
    const q = input.value;
    const prev = matches[cur];
    matches = [];
    input.classList.remove('bad');
    let re = null;
    if (q) {
      try { re = new RegExp(opts.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), opts.caseSensitive ? 'g' : 'gi'); } catch { input.classList.add('bad'); }
    }
    if (re) {
      for (const pre of scope.querySelectorAll('pre')) {
        // the pre's text with where each text node starts in it
        const nodes = [];
        let text = '';
        const walk = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) { nodes.push([n, text.length]); text += n.data; }
        let k = 0;
        for (const m of text.matchAll(re)) {
          if (!m[0].length) continue;
          if (matches.length >= 10000) break;
          // the text node a position is in (an end may sit at a node's very end); in order, so k only grows
          const at = (pos, end) => {
            while (k < nodes.length - 1 && (end ? nodes[k][1] + nodes[k][0].data.length < pos : nodes[k][1] + nodes[k][0].data.length <= pos)) k++;
            return [nodes[k][0], pos - nodes[k][1]];
          };
          const r = document.createRange();
          const [sn, so] = at(m.index, false);
          const [en, eo] = at(m.index + m[0].length, true);
          r.setStart(sn, so);
          r.setEnd(en, eo);
          matches.push(r);
        }
      }
    }
    // on new output the current match stays; otherwise the first one in view or after it
    cur = keep && prev ? matches.findIndex((r) => r.startContainer === prev.startContainer && r.startOffset === prev.startOffset) : -1;
    if (cur < 0 && matches.length) {
      const top = scope.getBoundingClientRect().top;
      cur = Math.max(0, matches.findIndex((r) => r.getBoundingClientRect().top >= top));
      if (!keep) reveal();
    }
    paint();
  }
  function go(d) {
    if (!matches.length) return;
    cur = (cur + d + matches.length) % matches.length;
    reveal();
    paint();
  }
  function reveal() {
    const r = matches[cur];
    if (!r) return;
    const el = r.startContainer.parentElement;
    const pre = el?.closest('pre');
    if (!pre) return;
    const box = r.getBoundingClientRect();
    // scroll the pre (and the pane around it) so the match is in the middle
    for (const c of [pre, scope]) {
      const cb = c.getBoundingClientRect();
      if (c.scrollHeight > c.clientHeight && (box.top < cb.top + 20 || box.bottom > cb.bottom - 20)) c.scrollTop += box.top - cb.top - c.clientHeight / 2;
      if (c.scrollWidth > c.clientWidth && (box.left < cb.left || box.right > cb.right)) c.scrollLeft += box.left - cb.left - 40;
    }
  }
  function paint() {
    count.textContent = !input.value ? '' : matches.length ? `${cur + 1} / ${matches.length}${matches.length >= 10000 ? '+' : ''}` : 'no matches';
    if (!supported) return;
    CSS.highlights.set('log-find', new Highlight(...matches.filter((_, i) => i !== cur)));
    if (matches[cur]) CSS.highlights.set('log-find-current', new Highlight(matches[cur])); else CSS.highlights.delete('log-find-current');
  }
  return { open, close };
}
