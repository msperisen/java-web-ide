// The page part of the java-web-ide workspace for atf-web (README.md here).
//
// A tab per open IDE (one folder each), the IDE itself in an iframe of atf-web's own origin
// (/app/java-ide/i/<id>/, see server.mjs), and a picker for the folder: ATF's projects, the
// plans' task directories, recent folders, any folder on disk, or a clone from GitLab or GitHub.
// The IDE edits the files in place.
//
// The IDE and this page talk through window.__javaIdeHost (this page's hooks: ask the
// coordinator, open a shell) and the IDE's window.ideBridge (open a file, what is shown).

const NAME = 'java-ide';
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat().filter((x) => x != null && x !== '' && x !== false));
  return e;
};
/** replaceChildren, leaving out what is not there (null, false, '', 0 of an empty list). */
const put = (node, ...kids) => node.replaceChildren(...kids.flat().filter((x) => x != null && x !== '' && x !== false && x !== 0));
const base = (p) => String(p).replace(/\/+$/, '').split('/').pop() || p;
const within = (dir, file) => file === dir || file.startsWith(dir.endsWith('/') ? dir : dir + '/');
const short = (dir, home) => (home && within(home, dir) ? '~' + dir.slice(home.length) : dir);
const kindTag = (k) => [k?.build && el('span', { class: 'jx-tag' }, k.build), k?.git && el('span', { class: 'jx-tag' }, 'git'), k?.atf && el('span', { class: 'jx-tag jx-atf' }, 'atf')];

// what the frame asks before mount ran (openFile, search): kept until it did
let pending = [];
let api = null; // set by mount: {openDir, openFile}

function css() {
  if (document.getElementById('ws-java-ide-css')) return;
  document.head.append(Object.assign(document.createElement('link'), { id: 'ws-java-ide-css', rel: 'stylesheet', href: `/ws/${NAME}/ide.css` }));
}

/** "Open in IDE" on a file in the details (manifest: opens ["file"]). */
export async function openFile(atf, root, file, opts) {
  await atf.switchTo(NAME);
  const go = () => api.openFile(root, file, opts);
  if (api) return go();
  pending.push(go);
}

/**
 * A folder of a project in an IDE tab ("opens": ["folder"]): a task directory, a repository.
 * `dir` is relative to the project's folder (`root` is its .atf). A task directory with one
 * repository opens that repository (its git, its build), with several the directory.
 */
export async function openFolder(atf, root, dir, opts = {}) {
  await atf.switchTo(NAME);
  const base = root.replace(/\/+$/, '').replace(/\/[^/]+$/, '');
  let abs = dir ? `${base}/${dir}` : base;
  if (opts?.repos?.length === 1) abs += `/${opts.repos[0]}`;
  const go = () => api.openDir(abs);
  if (api) return go();
  pending.push(go);
}

/** atf-web's search (⌘K): classes and members of the IDEs that run. */
export async function search(atf, q) {
  if (!q || q.length < 2) return [];
  let r;
  try {
    r = await atf.fetch(`symbols?q=${encodeURIComponent(q)}`);
  } catch {
    return [];
  }
  return (r.symbols || []).map((s) => ({
    label: s.label || s.name,
    detail: `${s.container ? s.container + ' · ' : ''}${s.ide}`,
    icon: '☕',
    tip: `${s.dir}/${s.path}:${s.line ?? ''}`,
    run: async () => {
      await atf.switchTo(NAME);
      const go = () => api.openDir(s.dir, { file: s.path, line: s.line });
      if (api) return go();
      pending.push(go);
    },
  }));
}

export default function mount(host, atf) {
  css();
  const state = {
    instances: [], // from the server: {id, dir, name, state, url, error}
    active: localStorage.getItem('ws.java-ide.active') || null, // an instance id, or null: the picker
    places: null,
    browse: null, // the folder browsed in the picker
    clone: null, // the clone form, shown in place of the picker's lists
    cloned: [], // folders cloned while something else was shown
    home: '',
  };
  const frames = new Map(); // id → iframe
  const bridges = new Map(); // id → the IDE's window.ideBridge, once it loaded
  const waiters = new Map(); // id → [resolve] waiting for the bridge

  const bar = el('div', { class: 'jx-bar' });
  const body = el('div', { class: 'jx-body' });
  const picker = el('div', { class: 'jx-picker', tabindex: '0' });
  body.append(picker);
  host.append(el('div', { class: 'jx-root' }, bar, body));

  // ---- the hooks the IDE calls (same origin: it finds them as window.parent.__javaIdeHost)
  const idOfWindow = (win) => [...frames].find(([, f]) => f.contentWindow === win)?.[0] ?? null;
  // atf-web's theme for the IDEs: its colours (the page's CSS variables) and a call when it changes
  const THEME_VARS = ['base', 'mantle', 'crust', 'surface0', 'surface1', 'surface2', 'overlay0', 'overlay1', 'overlay2', 'subtext0', 'subtext1', 'text',
    'rosewater', 'flamingo', 'pink', 'mauve', 'red', 'maroon', 'peach', 'yellow', 'green', 'teal', 'sky', 'sapphire', 'blue', 'lavender', 'accent'];
  const themeOf = () => {
    const cs = getComputedStyle(document.documentElement);
    const vars = {};
    for (const k of THEME_VARS) { const v = cs.getPropertyValue(`--${k}`).trim(); if (v) vars[k] = v; }
    return { ...(atf.theme?.() || { id: null, dark: true }), vars };
  };
  const themeFns = new Set(); // one per IDE frame
  atf.on('theme', () => { const t = themeOf(); for (const fn of [...themeFns]) try { fn(t); } catch { themeFns.delete(fn); } });
  window.__javaIdeHost = {
    /** atf-web's theme: {id, dark, vars: {base, text, red, …}}. */
    theme: () => themeOf(),
    /** fn(theme) when atf-web's theme changes; returns how to stop. */
    onTheme(win, fn) {
      themeFns.add(fn);
      win.addEventListener('unload', () => themeFns.delete(fn));
      return () => themeFns.delete(fn);
    },
    ready(win, bridge) {
      const id = idOfWindow(win);
      if (!id) return;
      bridges.set(id, bridge);
      for (const r of waiters.get(id) || []) r(bridge);
      waiters.delete(id);
    },
    async ask(win, text) {
      const x = state.instances.find((i) => i.id === idOfWindow(win));
      const plan = x && planFor(x.dir);
      return atf.askCoordinator(text, plan ? { plan } : undefined);
    },
    /** The AI chat's plan (an ATF plan id) as atf-web sees it: its coordinator if one runs, else why not. */
    coordinatorOf(win, planId) {
      const p = planOfWindow(win, planId);
      return p ? { key: p.key, title: p.title, coordinator: p.coordinator || null, tip: p.tip || null } : null;
    },
    /** That coordinator's terminal (or where to start one). */
    showCoordinator(win, planId) {
      const p = planOfWindow(win, planId);
      return p ? atf.goCoordinator(p.key) : atf.toast(`no plan ${planId} open in atf-web`, true);
    },
    /** A folder (a new worktree) in an IDE tab of its own. */
    openFolder(_win, dir) {
      return openDir(dir);
    },
    /** ATF around a repository: its project's open plans and tasks (none: why not). */
    atfContext(_win, dir) {
      return atf.fetch(`atf-context?dir=${encodeURIComponent(dir)}`);
    },
    /** A task directory for an existing or a new task (atf add, atf workspace). */
    async atfWorktree(_win, opts) {
      const r = await atf.fetch('atf-worktree', opts);
      state.places = null; // the picker lists task directories
      return r;
    },
    async shell(win, rel) {
      const x = state.instances.find((i) => i.id === idOfWindow(win));
      if (!x) return;
      const dir = rel && rel.includes('/') ? `${x.dir}/${rel.slice(0, rel.lastIndexOf('/'))}` : x.dir;
      return atf.newShell('', dir, { show: true });
    },
  };
  const bridgeOf = (id) => (bridges.has(id) ? Promise.resolve(bridges.get(id)) : new Promise((r) => waiters.set(id, [...(waiters.get(id) || []), r])));

  /** A plan by its ATF id, of the project the window's folder is in. */
  function planOfWindow(win, planId) {
    const x = state.instances.find((i) => i.id === idOfWindow(win));
    const list = atf.plans().filter((p) => p.id === planId);
    return (x && list.find((p) => p.project?.dir && (within(p.project.dir, x.dir) || within(x.dir, p.project.dir)))) || list[0] || null;
  }
  // ---- which plan a folder belongs to: its project, or a task directory of one
  function planFor(dir) {
    let best = null;
    for (const p of atf.plans()) {
      const pdir = p.project?.dir;
      if (!pdir) continue;
      for (const t of Object.values(p.st?.tasks || {})) {
        const w = t.workspace?.name && `${pdir}/${t.workspace.name}`;
        if (w && (within(w, dir) || within(dir, w)) && (!best || best.len < w.length)) best = { key: p.key, len: w.length + 1 };
      }
      if ((within(pdir, dir) || within(dir, pdir)) && (!best || best.len < pdir.length)) best = { key: p.key, len: pdir.length };
    }
    return best?.key ?? null;
  }
  /** A tab's name: the folder's, with the task in front for a task directory ("T1 · repo"). */
  function labelOf(x) {
    for (const p of atf.plans()) {
      const pdir = p.project?.dir;
      for (const [id, t] of Object.entries(p.st?.tasks || {})) {
        const w = pdir && t.workspace?.name && `${pdir}/${t.workspace.name}`;
        if (w && within(w, x.dir)) return `${id} · ${x.dir === w ? t.title : base(x.dir)}`;
      }
    }
    return x.name;
  }
  const activeInstance = () => state.instances.find((i) => i.id === state.active) || null;
  atf.context(() => {
    const x = activeInstance();
    const plan = x && planFor(x.dir);
    return plan ? { plan } : {};
  });

  // ---- drawing
  function drawBar() {
    put(
      bar,
      ...state.instances.map((x) =>
        el(
          'div',
          { class: `jx-tab${x.id === state.active ? ' on' : ''} jx-${x.state}`, title: `${x.dir}\n${x.state}${x.error ? ': ' + x.error : ''}`, onclick: () => show(x.id) },
          el('span', { class: 'jx-dot' }),
          el('span', { class: 'jx-name' }, labelOf(x)),
          el('button', { class: 'jx-x', title: 'Close (stops this IDE)', onclick: (e) => (e.stopPropagation(), close(x.id)) }, '×'),
        ),
      ),
      el('button', { class: `jx-tab jx-add${state.active ? '' : ' on'}`, title: 'Open a project in the IDE: a folder, or from GitLab or GitHub', onclick: () => show(null) }, '+ Open'),
      el('span', { class: 'jx-spacer' }),
      activeInstance() && el('span', { class: 'meta jx-path', title: activeInstance().dir }, short(activeInstance().dir, state.home)),
      activeInstance() && el('button', { class: 'btn jx-small', title: 'A shell in this folder (terminal panel)', onclick: () => atf.newShell('', activeInstance().dir, { show: true }) }, '>_ Shell'),
    );
  }

  function show(id) {
    state.active = id;
    if (id) localStorage.setItem('ws.java-ide.active', id);
    else localStorage.removeItem('ws.java-ide.active');
    const x = activeInstance();
    if (x && !frames.has(x.id)) {
      const f = el('iframe', { class: 'jx-frame', src: x.url, title: `IDE: ${x.dir}` });
      frames.set(x.id, f);
      body.append(f);
    }
    for (const [fid, f] of frames) f.hidden = fid !== id;
    picker.hidden = !!x;
    if (!x) drawPicker();
    drawBar();
    if (x) frames.get(x.id).focus();
  }

  async function refresh() {
    try {
      const r = await atf.fetch('instances');
      state.instances = r.instances;
    } catch (e) {
      atf.toast(`IDE: ${e.message}`, true);
    }
    if (state.active && !activeInstance()) state.active = null;
    drawBar();
  }

  /** Opens (starts) the IDE of a folder and shows it; with a file, opens it there. */
  async function openDir(dir, { file, line } = {}) {
    state.cloned = state.cloned.filter((d) => d !== dir);
    let x = state.instances.find((i) => i.dir === dir);
    if (!x || x.state !== 'running') {
      atf.toast(`Starting the IDE for ${base(dir)}…`);
      try {
        x = await atf.fetch('open', { dir });
      } catch (e) {
        atf.toast(`IDE: ${e.message}`, true);
        return null;
      }
      state.instances = [...state.instances.filter((i) => i.id !== x.id), x];
      // an iframe of an IDE that was stopped: load it again
      if (frames.has(x.id)) {
        bridges.delete(x.id);
        frames.get(x.id).src = x.url;
      }
    }
    show(x.id);
    if (file) {
      const b = await bridgeOf(x.id);
      await b.open(file, line ? { line: Number(line) } : {});
    }
    return x;
  }

  /** A file of an ATF project (root: its .atf folder; file relative to the project folder). */
  async function openFileOf(root, file) {
    const p = atf.projects().find((q) => q.root === root);
    if (!p) return atf.toast('IDE: unknown project', true);
    const abs = file.startsWith('/') ? file : `${p.dir}/${file}`;
    // the git repository holding it (a task's worktree, one repository of the project), or an
    // IDE already open on a folder inside that; else the project folder
    let home = { dir: p.dir };
    try {
      home = await atf.fetch(`home?root=${encodeURIComponent(root)}&file=${encodeURIComponent(abs)}`);
    } catch {}
    const open = state.instances.filter((i) => within(i.dir, abs) && within(home.dir, i.dir)).sort((a, b) => b.dir.length - a.dir.length)[0];
    const dir = open ? open.dir : home.dir;
    return openDir(dir, { file: abs.slice(dir.length + 1) });
  }

  async function close(id) {
    await atf.fetch('stop', { id, forget: true }).catch(() => {});
    frames.get(id)?.remove();
    frames.delete(id);
    bridges.delete(id);
    state.instances = state.instances.filter((i) => i.id !== id);
    if (state.active === id) state.active = state.instances.at(-1)?.id ?? null;
    show(state.active);
  }

  // ---- a project from GitLab or GitHub: the IDE's own form (public/js/clone.js)
  async function showClone() {
    let ui;
    try {
      ui = await import(`/app/${NAME}/ui/clone.js`);
    } catch (e) {
      return atf.toast(`IDE: the clone form did not load (${e.message}); after an update: atf-web restart --web-only`, true);
    }
    const recent = state.places?.recent?.[0]?.dir;
    const view = ui.cloneView({
      backend: {
        accounts: () => atf.fetch('clone-accounts'),
        projects: (h, q) => atf.fetch(`clone-projects?host=${encodeURIComponent(h)}&q=${encodeURIComponent(q)}`),
        start: (o) => atf.fetch('clone', o),
        status: (id) => atf.fetch(`clone-status?id=${id}`),
        cancel: (id) => atf.fetch('clone-cancel', { id }),
        browse: async (dir) => {
          const r = await atf.fetch(`folders?path=${encodeURIComponent(dir)}`);
          return { dir: r.dir, parent: r.parent, dirs: r.dirs.map((d) => ({ name: d.name, path: d.dir, module: d.build })) };
        },
      },
      parent: recent ? recent.replace(/\/[^/]+$/, '') || '/' : state.home || '~',
      onCancel: () => leaveClone(),
      onDone: (dir) => {
        const shown = !state.active && view.el.offsetParent; // the form is in view: open it
        state.places = null;
        leaveClone();
        if (shown) return openDir(dir);
        state.cloned.unshift(dir);
        atf.toast(`Cloned to ${short(dir, state.home)}: open it with + Open`);
        if (!state.active) drawPicker();
      },
      onFailed: (error) => { if (state.active || !view.el.offsetParent) atf.toast(`Clone failed: ${error}`, true); },
    });
    view.el.classList.add('jx-clone');
    view.el.addEventListener('keydown', (e) => {
      e.stopPropagation(); // not atf-web's keys
      if (e.key === 'Escape' && !view.running()) leaveClone();
    });
    state.clone = view;
    drawPicker();
    view.focus();
  }
  function leaveClone() {
    state.clone = null;
    if (!state.active) drawPicker();
  }

  // ---- the picker
  async function drawPicker() {
    if (state.clone) return picker.firstChild === state.clone.el ? undefined : picker.replaceChildren(state.clone.el);
    if (!state.places) {
      picker.replaceChildren(el('p', { class: 'meta' }, 'Loading…'));
      try {
        state.places = await atf.fetch('places');
        state.home = state.places.home;
        if (state.clone) return; // asked for meanwhile
      } catch (e) {
        picker.replaceChildren(el('p', { class: 'meta err' }, e.message));
        return;
      }
    }
    const P = state.places;
    const row = (d, label, detail, extra = []) =>
      el(
        'div',
        { class: 'jx-row', title: d.dir, onclick: () => openDir(d.dir) },
        el('span', { class: 'jx-label' }, label),
        el('span', { class: 'meta' }, detail),
        ...kindTag(d),
        ...extra,
      );
    const input = el('input', { class: 'jx-input', placeholder: 'A folder: /path/to/project or ~/dev/service', spellcheck: 'false', 'data-vi': 'off' });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && input.value.trim()) openDir(input.value.trim());
    });
    const section = (title, items) => items.length > 0 && el('section', {}, el('h3', {}, title), ...items);
    const browser = el('div', { class: 'jx-browser' });
    put(
      picker,
      el('h2', {}, 'Open a project in the IDE'),
      el('p', { class: 'meta' }, 'Any folder works: an ATF project, a task directory, or any project on disk. Files are edited in place. Not on this machine yet? Clone it from GitLab or GitHub.'),
      el('div', { class: 'jx-open' }, input, el('button', { class: 'btn', onclick: () => input.value.trim() && openDir(input.value.trim()) }, 'Open'), el('button', { class: 'btn primary', title: 'Clone one of your repositories, or any address, and open it', onclick: showClone }, 'Clone from GitLab or GitHub…')),
      section('Just cloned', state.cloned.map((dir) => row({ dir }, base(dir), short(dir, P.home)))),
      section(
        'Task directories (open plans)',
        P.tasks.flatMap((t) => [
          row(t, `${t.task} · ${t.title}`, `${t.plan}${t.branch ? ' · ' + t.branch : ''} · ${t.status}`),
          ...t.repos.map((r) => row(r, `  ↳ ${r.name}`, short(r.dir, P.home))),
        ]),
      ),
      section(
        'ATF projects',
        P.projects.flatMap((p) => [row(p, p.name, short(p.dir, P.home)), ...p.repos.map((r) => row(r, `  ↳ ${r.name}`, short(r.dir, P.home)))]),
      ),
      section('Recent', P.recent.map((r) => row(r, r.name, short(r.dir, P.home)))),
      el('section', {}, el('h3', {}, 'Browse'), browser),
    );
    browse(browser, state.browse || P.home);
  }
  async function browse(box, dir) {
    let r;
    try {
      r = await atf.fetch(`folders?path=${encodeURIComponent(dir)}`);
    } catch (e) {
      box.replaceChildren(el('p', { class: 'meta err' }, e.message));
      return;
    }
    state.browse = r.dir;
    box.replaceChildren(
      el(
        'div',
        { class: 'jx-crumb' },
        el('button', { class: 'btn jx-small', onclick: () => browse(box, r.parent), disabled: r.parent === r.dir }, '↑'),
        el('span', { class: 'mono' }, short(r.dir, state.home)),
        ...kindTag(r),
        el('button', { class: 'btn jx-small', onclick: () => openDir(r.dir) }, 'Open this folder'),
      ),
      el(
        'div',
        { class: 'jx-dirs' },
        ...r.dirs.map((d) =>
          el(
            'div',
            { class: 'jx-row', title: d.dir, onclick: () => browse(box, d.dir) },
            el('span', { class: 'jx-label' }, '▸ ' + d.name),
            ...kindTag(d),
            (d.git || d.build) && el('button', { class: 'btn jx-small', onclick: (e) => (e.stopPropagation(), openDir(d.dir)) }, 'Open'),
          ),
        ),
      ),
    );
  }

  // ---- the frame
  atf.command({ label: 'IDE: open a project…', words: 'java groovy editor project', run: () => (atf.switchTo(NAME), show(null)) });
  atf.command({ label: 'IDE: clone from GitLab or GitHub…', words: 'open project repository git checkout', run: async () => { await atf.switchTo(NAME); show(null); if (!state.clone) showClone(); } });
  atf.command({
    label: 'IDE: open the project of the plan in view',
    words: 'java groovy editor',
    run: async () => {
      const cur = atf.currentPlan();
      const p = cur && atf.plan(cur.key);
      if (!p?.project?.dir) return atf.toast('No plan in view', true);
      await atf.switchTo(NAME);
      openDir(p.project.dir);
    },
  });
  atf.on('change', drawBar); // plans changed: task names in the tabs
  atf.on('shown', () => {
    refresh();
    if (!state.active) {
      state.places = null; // plans and task directories change
      drawPicker();
    }
  });
  api = { openDir, openFile: (root, file) => openFileOf(root, file) };

  refresh().then(() => {
    show(state.active && state.instances.some((i) => i.id === state.active) ? state.active : null);
    for (const go of pending.splice(0)) go();
  });
  return {
    unmount() {
      api = null;
      delete window.__javaIdeHost;
    },
  };
}
