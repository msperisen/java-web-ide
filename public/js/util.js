// Small DOM / string helpers shared by the UI modules.

export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.cancel = () => clearTimeout(t);
  return d;
}

export const basename = (p) => p.split('/').pop();
export const dirname = (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };

export function fileIconClass(name) {
  const n = name.toLowerCase();
  if (n.endsWith('.java')) return 'ico-java';
  if (n.endsWith('.groovy') || n.endsWith('.gvy')) return 'ico-groovy';
  if (n.endsWith('.gradle') || n.endsWith('.gradle.kts') || n === 'gradlew') return 'ico-gradle';
  if (n.endsWith('.kt') || n.endsWith('.kts')) return 'ico-kt';
  if (n.endsWith('.xml') || n.endsWith('.xsd') || n.endsWith('.wsdl')) return 'ico-xml';
  if (n.endsWith('.yml') || n.endsWith('.yaml')) return 'ico-yaml';
  if (n.endsWith('.properties') || n.endsWith('.env') || n.endsWith('.conf')) return 'ico-props';
  if (n.endsWith('.md')) return 'ico-md';
  if (n.endsWith('.json')) return 'ico-json';
  if (n.endsWith('.sh') || n === 'mvnw' || n === 'dockerfile') return 'ico-sh';
  return 'ico-file';
}

export function symIcon(kind, modifiers = []) {
  const vis = modifiers.includes('private') ? 'mod-private' : modifiers.includes('protected') ? 'mod-protected' : modifiers.includes('public') ? 'mod-public' : '';
  return h('span', { class: `sym sym-${kind} ${vis}` });
}

// fuzzy match returning {score, indices} or null; supports camel humps & paths
export function fuzzy(query, text) {
  if (!query) return { score: 1, indices: [] };
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) {
    const indices = Array.from({ length: q.length }, (_, i) => idx + i);
    let score = 1000 - idx * 2 - text.length / 4;
    if (idx === 0 || /[\/._A-Z-]/.test(text[idx - 1]) || text[idx] !== t[idx]) score += 200;
    return { score, indices };
  }
  // subsequence with bonus for word starts / camel humps
  const indices = [];
  let score = 0, j = 0, prev = -2;
  for (let i = 0; i < t.length && j < q.length; i++) {
    if (t[i] === q[j]) {
      const start = i === 0 || /[\/._ -]/.test(text[i - 1]) || (text[i] !== t[i] && text[i - 1] === t[i - 1]);
      score += start ? 30 : (prev === i - 1 ? 12 : 1);
      indices.push(i);
      prev = i;
      j++;
    }
  }
  if (j < q.length) return null;
  return { score: score - text.length / 6, indices };
}

export function highlight(text, indices) {
  if (!indices || !indices.length) return esc(text);
  const set = new Set(indices);
  let out = '', open = false;
  for (let i = 0; i < text.length; i++) {
    const on = set.has(i);
    if (on && !open) { out += '<b>'; open = true; }
    if (!on && open) { out += '</b>'; open = false; }
    out += esc(text[i]);
  }
  if (open) out += '</b>';
  return out;
}

// highlight [col, endCol) (1-based) in a line of code, trimming long leading whitespace
export function markRange(line, col, endCol) {
  const lead = line.match(/^\s*/)[0].length;
  const cut = Math.min(lead, Math.max(0, col - 1));
  const s = line.slice(cut);
  const a = col - 1 - cut, b = endCol - 1 - cut;
  return esc(s.slice(0, a)) + '<mark>' + esc(s.slice(a, b)) + '</mark>' + esc(s.slice(b, 400));
}

let toastBox;
/** A message for a moment; `action` ({label, run}): a click on it runs that. */
export function toast(msg, level = 'info', ms = 3500, action = null) {
  toastBox = toastBox || document.getElementById('toast');
  const el = h('div', { class: 't ' + level + (action ? ' t-action' : ''), title: action?.label || '' }, msg);
  if (action) el.onclick = () => { el.remove(); action.run(); };
  toastBox.append(el);
  setTimeout(() => el.remove(), ms);
}

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

// Context menu
/**
 * Text to the clipboard, from a click: through a hidden text field first (works where the page may
 * not use the clipboard API, e.g. an embedded browser), else the API. True when it was copied.
 */
export async function copyText(text) {
  const ta = h('textarea', { style: { position: 'fixed', top: '-1000px', opacity: '0' }, readonly: '' });
  ta.value = text;
  const focus = document.activeElement;
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  focus?.focus?.();
  if (ok) return true;
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export function contextMenu(x, y, items) {
  const menu = document.getElementById('ctxmenu');
  menu.innerHTML = '';
  for (const it of items) {
    if (it === '-') { menu.append(h('div', { class: 'msep' })); continue; }
    if (!it) continue;
    menu.append(h('div', { class: 'mi', onclick: () => { hide(); it.run(); } }, h('span', {}, it.label), it.key ? h('span', { class: 'k' }, it.key) : null));
  }
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, innerWidth - r.width - 4) + 'px';
  menu.style.top = Math.min(y, innerHeight - r.height - 4) + 'px';
  const hide = () => { menu.hidden = true; document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', onKey, true); };
  const outside = (e) => { if (!menu.contains(e.target)) hide(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); hide(); } };
  setTimeout(() => { document.addEventListener('mousedown', outside, true); document.addEventListener('keydown', onKey, true); });
}

// Draggable splitters
export function splitter(el, target, { axis = 'x', min = 120, max = 2000, invert = false, key } = {}) {
  const saved = key && localGet(key);
  if (saved) target.style[axis === 'x' ? 'width' : 'height'] = saved + 'px';
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const start = axis === 'x' ? e.clientX : e.clientY;
    const startSize = axis === 'x' ? target.offsetWidth : target.offsetHeight;
    el.classList.add('drag');
    const move = (ev) => {
      const d = (axis === 'x' ? ev.clientX : ev.clientY) - start;
      const size = Math.max(min, Math.min(max, startSize + (invert ? -d : d)));
      target.style[axis === 'x' ? 'width' : 'height'] = size + 'px';
      window.dispatchEvent(new Event('ide-layout'));
    };
    const up = () => {
      el.classList.remove('drag');
      removeEventListener('mousemove', move); removeEventListener('mouseup', up);
      if (key) localSet(key, axis === 'x' ? target.offsetWidth : target.offsetHeight);
    };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  });
}

export function localGet(k, def = null) { try { const v = localStorage.getItem('ide.' + k); return v === null ? def : JSON.parse(v); } catch { return def; } }
export function localSet(k, v) { try { localStorage.setItem('ide.' + k, JSON.stringify(v)); } catch { /* ignore */ } }
