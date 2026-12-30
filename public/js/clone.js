// Clone Repository: a project from GitLab or GitHub (IntelliJ's Project from Version Control).
// Your repositories on the servers the IDE knows, or any address pasted; the folder it goes to;
// then git clone, with its progress, and the clone opened. A dialog in the IDE; atf-web's IDE tab
// shows the same form where it opens projects (atf-workspace/client.mjs), so no IDE need be open.

import { api } from './api.js';
import { h, toast, localGet, localSet, debounce, basename, dirname } from './util.js';

const isUrl = (s) => /^(https?|ssh|git):\/\/\S+$/i.test(s) || /^[\w.-]+@[\w.-]+:\S+$/.test(s);
/** The folder name git gives a clone of `url`. */
export const repoName = (url) => basename(String(url).trim().replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/^.*:(?!\/)/, '')).replace(/\.git$/, '');
/** A web page of a repository (…/-/tree/main, …/pull/5, …/blob/…) → its address. */
export function repoUrl(s) {
  const u = String(s).trim();
  if (!/^https?:/i.test(u)) return u;
  const clean = u.replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (/\/-\//.test(clean)) return clean.replace(/\/-\/.*$/, '');
  const gh = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/.+/i.exec(clean);
  return gh ? gh[1] : clean;
}

/** Whether a clone could be opened here: not in an IDE fixed to its folder, unless what embeds it opens folders. */
export const canClone = (ide) => !ide.project.fixedRoot || !!ide.host?.openFolder;

async function openClone(ide, dir) {
  if (ide.host?.openFolder) return ide.host.openFolder(window, dir);
  await api.openProject(dir);
  location.reload();
}

/** The clone form in a dialog of the IDE. */
export function cloneDialog(ide) {
  let closed = false;
  const view = cloneView({
    backend: {
      accounts: () => api.get('/api/clone/accounts'),
      projects: (host, q) => api.get(`/api/clone/projects?host=${encodeURIComponent(host)}&q=${encodeURIComponent(q)}`),
      start: (o) => api.post('/api/clone', o),
      status: (id) => api.get('/api/clone/status?id=' + id),
      cancel: (id) => api.post('/api/clone/cancel', { id }),
      browse: (dir) => api.browse(dir),
    },
    parent: dirname(ide.project.root) || ide.project.home,
    onCancel: () => ide.dialogs.close(),
    onDone: async (dir) => {
      // closed meanwhile (esc, a click beside it): it went on, and asks now
      if (closed && !(await ide.dialogs.confirm(`Cloned to ${dir}.\nOpen it?`, 'Open'))) return;
      if (!closed) ide.dialogs.close();
      try { await openClone(ide, dir); } catch (e) { toast(e.message, 'error'); }
    },
    onFailed: (error) => { if (closed) toast('Clone failed: ' + error, 'error', 10_000); },
  });
  view.el.classList.add('dialog');
  view.el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); ide.dialogs.close(); } });
  ide.dialogs.open(view.el, () => { closed = true; if (view.running()) toast('The clone goes on; the IDE asks to open it when it is done'); });
  view.focus();
}

/**
 * The form: {el, focus(), running()}. `backend`: the server's side (server/clone.js), each a
 * promise; `parent`: the folder to propose until a clone was made; `onDone(dir)`: cloned.
 */
export function cloneView({ backend, parent: proposed, onCancel, onDone, onFailed = () => {} }) {
  let accounts = [];
  let host = null;
  let pick = null; // the repository chosen in the list
  let items = [];
  let ssh = localGet('clone.ssh', null);
  let parent = localGet('clone.parent', null) || proposed;
  let destEdited = false;
  let job = null;
  let asked = 0;

  const tabs = h('div', { class: 'dtabs' });
  const input = h('input', { spellcheck: 'false', autocomplete: 'off', placeholder: 'Search your repositories, or paste an address' });
  const list = h('div', { class: 'dlg-list clone-list' });
  const dest = h('input', { spellcheck: 'false', autocomplete: 'off' });
  const folders = h('div', { class: 'dlg-list clone-folders', hidden: true });
  const proto = h('div', { class: 'dtabs clone-proto' });
  const note = h('div', { class: 'clone-note', hidden: true });
  const foot = h('span', { class: 'clone-status' });
  const btnClone = h('button', { class: 'primary', disabled: true, onclick: () => go() }, 'Clone');
  const btnCancel = h('button', { class: 'secondary', onclick: () => cancel() }, 'Cancel');

  const typed = () => (isUrl(input.value.trim()) ? repoUrl(input.value) : null);
  const url = () => typed() || (pick ? (ssh ? pick.ssh : pick.https) || pick.https || pick.ssh : null);
  const say = (msg, error = false) => { note.textContent = msg || ''; note.hidden = !msg; note.classList.toggle('error', error); };
  const update = () => {
    const u = url();
    if (!destEdited) dest.value = parent.replace(/\/+$/, '') + '/' + (u ? repoName(u) : '');
    if (!destEdited) dest.scrollLeft = dest.scrollWidth; // a long path: its end, where the clone goes
    btnClone.disabled = !u || !!job || !dest.value.trim() || dest.value.trim().endsWith('/');
    proto.hidden = !!typed();
  };
  const drawProto = () => proto.replaceChildren(...[['HTTPS', false], ['SSH', true]].map(([label, v]) =>
    h('button', { class: ssh === v ? 'active' : '', title: v ? 'git@…: with your SSH key' : 'https://…: with git’s, gh’s or $GITLAB_TOKEN’s login', onclick: () => { ssh = v; localSet('clone.ssh', v); drawProto(); update(); } }, label)));
  const drawTabs = () => tabs.replaceChildren(...accounts.map((a) => h('button', { class: a.host === host ? 'active' : '', onclick: () => { host = a.host; pick = null; drawTabs(); load(); input.focus(); } }, a.host)));
  const message = (text, cls = '') => list.replaceChildren(h('div', { class: 'clone-empty ' + cls }, text));
  const drawList = () => {
    if (!items.length) return message(input.value.trim() ? 'None of your repositories has this in its name. Paste its address to clone another one.' : 'You have no repositories here.');
    list.replaceChildren(...items.map((r) => h('div', { class: 'row' + (r === pick ? ' selected' : ''), title: r.description || r.path, onclick: () => { choose(r); }, ondblclick: () => { choose(r); dest.focus(); } },
      h('span', { class: 'label' }, r.path), r.archived ? h('span', { class: 'mr-badge' }, 'archived') : null, h('span', { class: 'hint' }, r.description.slice(0, 70)))));
    list.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  };
  const choose = (r) => { pick = r; say(''); drawList(); update(); };
  const load = async () => {
    const n = ++asked;
    if (typed()) { pick = null; message('Cloning the address above.'); return update(); }
    if (!host) return;
    message('Loading…');
    try {
      const r = await backend.projects(host, input.value.trim());
      if (n !== asked) return;
      items = r.items;
      pick = items.find((x) => x.path === pick?.path) || (input.value.trim() ? items[0] : null) || null;
      drawList();
    } catch (e) { if (n !== asked) return; pick = null; message(e.message, 'error'); }
    update();
  };
  const loadSoon = debounce(load, 250);
  input.addEventListener('input', () => { pick = null; say(''); update(); if (typed()) load(); else loadSoon(); });
  input.addEventListener('keydown', (e) => {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length && !typed()) {
      e.preventDefault();
      choose(items[Math.max(0, Math.min(items.length - 1, items.indexOf(pick) + (e.key === 'ArrowDown' ? 1 : -1)))]);
    }
    if (e.key === 'Enter' && url()) { e.preventDefault(); dest.focus(); }
  });
  dest.addEventListener('input', () => { destEdited = !!dest.value.trim(); say(''); update(); });
  dest.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });

  // Browse: the folder the clone's folder goes into
  const browse = async (dir) => {
    let r;
    try { r = await backend.browse(dir); } catch (e) { return say(e.message, true); }
    say('');
    parent = r.dir;
    destEdited = false;
    update();
    if (!url()) dest.value = parent;
    folders.hidden = false;
    const row = (label, to, module = null) => h('div', { class: 'row', onclick: () => browse(to) }, h('span', { class: 'ico ico-folder' }), h('span', { class: 'label' }, label), module ? h('span', { class: 'hint' }, module) : null);
    folders.replaceChildren(h('div', { class: 'group' }, 'Into ' + r.dir), row('..', r.parent), ...r.dirs.map((d) => row(d.name, d.path, d.module)));
  };

  const cancel = async () => {
    if (!job) return onCancel();
    btnCancel.disabled = true;
    try { await backend.cancel(job.id); } catch { /* it has ended */ }
  };
  const busy = (on) => {
    for (const el of [input, dest, btnBrowse]) el.disabled = on;
    for (const el of [tabs, list, folders, proto]) el.classList.toggle('clone-off', on);
    btnCancel.textContent = on ? 'Stop' : 'Cancel';
    btnCancel.disabled = false;
    if (!on) foot.textContent = '';
    update();
  };
  const go = async () => {
    const u = url();
    const dir = dest.value.trim();
    if (!u || job || btnClone.disabled) return;
    say('');
    try { job = await backend.start({ url: u, dir }); } catch (e) { return say(e.message, true); }
    busy(true);
    let misses = 0;
    while (job.state === 'running') {
      foot.textContent = job.text;
      await new Promise((r) => setTimeout(r, 400));
      try { job = await backend.status(job.id); misses = 0; } catch (e) { if (e.status === 404 || ++misses > 10) job = { ...job, state: 'failed', error: e.message }; }
    }
    const { state, error } = job;
    const to = job.dir;
    job = null;
    if (state === 'done') {
      localSet('clone.parent', dirname(to));
      foot.textContent = 'Done';
      return onDone(to);
    }
    if (state === 'failed') onFailed(error);
    busy(false);
    say(state === 'cancelled' ? 'Stopped.' : error, state === 'failed');
  };

  const btnBrowse = h('button', { class: 'secondary', onclick: () => { if (folders.hidden) browse(parent); else folders.hidden = true; } }, 'Browse…');
  const el = h('div', { class: 'clone-dlg' },
    h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Clone Repository'), tabs, h('span', { class: 'spacer' }), proto),
    h('div', { class: 'dlg-input' }, input),
    list,
    h('div', { class: 'dlg-body' }, h('label', {}, 'Folder'), h('div', { class: 'clone-dest' }, dest, btnBrowse), folders, note),
    h('div', { class: 'dlg-foot' }, foot, h('span', { class: 'spacer' }), btnCancel, btnClone));
  drawProto();
  update();
  message('Loading…');
  backend.accounts().then((r) => {
    accounts = r.accounts;
    host = accounts[0]?.host || null;
    if (ssh === null) ssh = r.ssh; // as the open project's own
    drawProto();
    drawTabs();
    load();
  }).catch((e) => message(e.message, 'error'));
  return { el, focus: () => input.focus(), running: () => !!job };
}
