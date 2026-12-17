// The Gradle tool window on the right (beside Maven, AI Chat and Merge Requests), as IntelliJ's:
// the folder's Gradle builds with their projects (settings.gradle), each project's tasks in
// Gradle's groups (read with `gradle tasks --all` when a project's Tasks open: it configures the
// build, so the server keeps them until a build file changes). Double-click a task, or select
// several and ▶; Run Gradle Task… runs anything. Offline and skip tests are the Maven panel's
// toggles (one set for both tools); what runs shows in the Build tool window at the bottom.

import { api } from './api.js';
import { h, toast, debounce, contextMenu, localGet, localSet } from './util.js';

const ICON = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2.5" width="15" height="15" rx="3"/><path d="M13.2 7.4A3.6 3.6 0 1 0 13.6 11H10.4"/></svg>';
const SVG = {
  reload: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5v3h-3"/></svg>',
  run: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M4.5 2.8v10.4L13 8z"/></svg>',
  task: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M4.5 6.5l2 1.5-2 1.5M8 10h3.5"/></svg>',
  stop: '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>',
  offline: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M2 6.2a9 9 0 0 1 12 0M4.2 8.6a6 6 0 0 1 7.6 0M6.4 11a3 3 0 0 1 3.2 0"/><path d="M2.5 2.5l11 11"/></svg>',
  skip: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M3 3.5l5 4.5-5 4.5zM9 3.5l5 4.5-5 4.5z"/></svg>',
};
/** The groups shown first, as IntelliJ orders them; the rest after, by name. */
const GROUP_ORDER = ['Application', 'Build', 'Verification', 'Documentation', 'Distribution', 'Publishing', 'Help', 'Build Setup', 'Other'];
const HIDDEN_GROUPS = new Set(['IDE']); // the IDE's own (ideClasspath)
const put = (el, ...kids) => el.replaceChildren(...kids.filter((k) => k != null && k !== false));
const btn = (svg, label, title, onclick, cls = '') => { const b = h('button', { class: 'mvp-btn ' + cls, title, onclick }); b.innerHTML = svg; if (label) b.append(h('span', {}, label)); return b; };
const dirOf = (build, p) => (p.dir === '.' ? '.' : p.dir);

export class GradlePanel {
  constructor(ide) {
    this.ide = ide;
    this.builds = null;
    this.problem = null;
    this.tasks = new Map(); // `${build.dir}|${project path}` -> {loading, tasks, error}
    this.sel = { key: null, tasks: [] }; // the tasks selected (in order), in one project
    this.focus = null; // {build, project} of the project row selected
    this.openState = localGet('gradlePanel.open', {});
    this.panel = h('aside', { id: 'gradlepanel', class: 'rpanel' });
    this.head = h('div', { class: 'tw-header' },
      h('span', { class: 'ai-title' }, h('span', { class: 'mvp-icon', html: ICON }), 'Gradle'),
      h('div', { class: 'tw-actions' }, h('button', { title: 'Hide', onclick: () => ide.right.toggle('gradle', false) }, '—')));
    this.bar = h('div', { class: 'mvp-bar' });
    this.body = h('div', { class: 'mvp-body tree', tabindex: '0' });
    this.foot = h('div', { class: 'mvp-foot' });
    this.panel.append(this.head, this.bar, this.body, this.foot);
    ide.right.add('gradle', { svg: ICON, label: 'Gradle', title: 'Gradle: its builds, projects and tasks; run tasks', panel: this.panel, onShow: () => this.show() });
    this.reloadSoon = debounce(() => { this.tasks.clear(); this.load(); }, 600);
    ide.socket.on('fs', ({ changes }) => { if (changes.some((c) => /(^|\/)(build|settings)\.gradle(\.kts)?$/.test(c.path))) this.reloadSoon(); });
    ide.socket.on('build', ({ ev }) => { if (ev.kind === 'start' || ev.kind === 'done') this.drawBar(); });
    this.body.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.runSelected(); } });
    this.load();
  }
  get build() { return this.ide.build; }
  show() { if (!this.builds) this.load(); this.draw(); }
  async load() {
    try { this.builds = (await api.get('/api/gradle/projects')).builds; this.problem = null; } catch (e) { this.problem = e.message; this.builds = this.builds || []; }
    this.ide.updateBuildPanels?.();
    if (this.ide.right.isOpen('gradle')) this.draw();
  }
  async reload() {
    this.loading = true;
    this.drawBar();
    try {
      const r = await api.post('/api/gradle/reload');
      this.builds = r.builds;
      this.tasks.clear();
      toast(`Gradle builds read again${r.server ? `; ${r.server}` : ''}`);
    } catch (e) { toast(e.message, 'error'); }
    this.loading = false;
    this.draw();
  }
  /** A project's tasks: read once (the server keeps them too). */
  async loadTasks(build, project, fresh = false) {
    const key = `${build.dir}|${project.path}`;
    const t = this.tasks.get(key);
    if (t && (t.loading || (t.tasks && !fresh))) return;
    this.tasks.set(key, { loading: true });
    this.drawTree();
    try {
      const r = await api.get(`/api/gradle/tasks?build=${encodeURIComponent(build.dir)}&project=${encodeURIComponent(project.path)}${fresh ? '&fresh=1' : ''}`);
      // a project's own tasks (the root lists its projects' too, as `core:build`: they have their own rows)
      this.tasks.set(key, { tasks: r.tasks.filter((x) => !x.path.includes(':') && !HIDDEN_GROUPS.has(x.group)) });
    } catch (e) { this.tasks.set(key, { error: e.message }); }
    this.drawTree();
  }

  // ------------------------------------------------------------------ the options (the Maven panel's, for both)
  get opts() { return this.build.opts; }
  setOpt(k, v) { this.build.setOptions({ ...this.opts, [k]: v }); this.draw(); this.ide.maven?.draw?.(); }
  optionsText() { return [this.opts.offline ? '--offline' : '', this.opts.skipTests ? '-x test' : ''].filter(Boolean).join(' '); }

  // ------------------------------------------------------------------ running
  /** Tasks in a project (its folder): `build` there is `:core:build`; at the root, every project's. */
  run(tasks, dir) { return this.build.runGoals(tasks, dir === '.' ? null : dir, false, 'gradle'); }
  runSelected() {
    if (this.sel.key && this.sel.tasks.length) return this.run(this.sel.tasks.join(' '), this.sel.dir);
    return this.taskDialog(this.focus ? dirOf(this.focus.build, this.focus.project) : null);
  }
  /** Every project of every build: [{dir, path, label, depth}]. */
  allProjects() {
    const out = [];
    for (const b of this.builds || []) for (const p of b.projects) out.push({ dir: dirOf(b, p), path: p.path, label: p.path === ':' ? `${b.name}${b.dir === '.' ? '' : `  (${b.dir})`}` : `  ${p.path}`, depth: p.path === ':' ? 0 : 1 });
    return out;
  }
  /** Run Gradle Task…: tasks and options (the last ones to pick), in which project. */
  taskDialog(dir = null) {
    const history = localGet('gradle.tasks', ['build']);
    const projects = this.allProjects();
    const input = h('input', { value: history[0] || '', spellcheck: 'false', list: 'gp-tasks', placeholder: 'clean build --info' });
    const where = h('select', {}, ...projects.map((p) => h('option', { value: p.dir, selected: p.dir === (dir || projects[0]?.dir) }, p.label)));
    const go = () => {
      const tasks = input.value.trim();
      if (!tasks) return;
      localSet('gradle.tasks', [tasks, ...history.filter((g) => g !== tasks)].slice(0, 20));
      this.ide.dialogs.close();
      this.run(tasks, where.value);
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    const dlg = h('div', { class: 'dialog small mvp-goal' },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Run Gradle Task')),
      h('div', { class: 'dlg-body' },
        h('label', {}, 'Tasks and options'), input, h('datalist', { id: 'gp-tasks' }, ...history.map((g) => h('option', { value: g }))),
        projects.length > 1 ? h('label', {}, 'In') : null, projects.length > 1 ? where : null,
        h('div', { class: 'st-hint' }, `A task name runs in the project chosen (build in :core is :core:build; at the root, in every project). With: ${this.optionsText() || 'no options'} (the panel’s toggles)`)),
      h('div', { class: 'dlg-foot' }, h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => this.ide.dialogs.close() }, 'Cancel'), h('button', { class: 'primary', onclick: go }, 'Run')));
    this.ide.dialogs.open(dlg);
    input.focus();
    input.select();
  }

  // ------------------------------------------------------------------ drawing
  draw() {
    this.drawBar();
    this.drawTree();
    const t = this.optionsText();
    put(this.foot, h('span', { class: 'muted' }, 'Every run: '), t ? h('code', {}, t) : h('span', { class: 'muted' }, 'no options'),
      this.opts.skipTests ? h('span', { class: 'muted' }, ' (test runs still run their tests)') : null);
  }
  drawBar() {
    const running = this.build.running;
    const o = this.opts;
    const sel = this.sel.tasks.length ? this.sel.tasks.join(' ') : null;
    put(this.bar,
      btn(SVG.reload, null, 'Reload All Gradle Projects: read settings.gradle and the tasks again; the language server imports the build again', () => this.reload(), this.loading ? 'spin' : ''),
      btn(SVG.run, null, sel ? `Run: gradle ${sel}` : 'Run the selected tasks (select one or several with ⌘/Ctrl-click; double-click runs one)', () => this.runSelected()),
      btn(SVG.task, null, 'Run Gradle Task…: any tasks and options, in a project', () => this.taskDialog(this.focus ? dirOf(this.focus.build, this.focus.project) : null)),
      h('span', { class: 'mvp-sep' }),
      btn(SVG.offline, null, `Offline mode (--offline): ${o.offline ? 'on' : 'off'}. Gradle uses only what it has cached (also -o for Maven)`, () => this.setOpt('offline', !o.offline), o.offline ? 'on' : ''),
      btn(SVG.skip, null, `Skip tests (-x test): ${o.skipTests ? 'on' : 'off'}. For tasks; test runs still run their tests (also -DskipTests for Maven)`, () => this.setOpt('skipTests', !o.skipTests), o.skipTests ? 'on' : ''),
      h('span', { class: 'mvp-sep' }),
      btn(SVG.stop, null, 'Stop the build', () => this.build.stop(), running ? 'stop' : 'off'),
      h('span', { class: 'spacer' }),
      running ? h('span', { class: 'mvp-running', title: this.build.job?.label }, '● ', this.build.job?.label || 'running') : null);
    this.bar.querySelector('.off')?.setAttribute('disabled', '');
  }
  isOpenKey(k, dflt) { return this.openState[k] ?? dflt; }
  setOpenKey(k, v) { this.openState[k] = v; localSet('gradlePanel.open', this.openState); this.drawTree(); }
  drawTree() {
    const b = this.body;
    if (!this.builds) { b.replaceChildren(h('div', { class: 'mvn-note muted' }, 'Reading the builds…')); return; }
    if (!this.builds.length) { b.replaceChildren(h('div', { class: 'mvn-note muted' }, this.problem || 'No Gradle build here: no settings.gradle or build.gradle in this folder (or 3 folders down).')); return; }
    const rows = [];
    const row = ({ depth, key, open, icon, label, hint, cls = '', title, onclick, ondblclick, oncontextmenu, extra, onopen }) => {
      rows.push(h('div', { class: `row mvp-row ${cls}`, style: { paddingLeft: `${4 + depth * 16}px` }, title, onclick, ondblclick, oncontextmenu },
        open == null ? h('span', { class: 'twisty leaf' }) : h('span', { class: 'twisty ' + (open ? 'open' : 'closed'), onclick: (e) => { e.stopPropagation(); this.setOpenKey(key, !open); if (!open) onopen?.(); } }, '▶'),
        icon, h('span', { class: 'label' }, label), hint ? h('span', { class: 'hint' }, hint) : null, extra || null));
    };
    const tasksOf = (build, p, depth) => {
      const key = `${build.dir}|${p.path}`;
      const tk = key + '#tasks';
      const open = this.isOpenKey(tk, false);
      const st = this.tasks.get(key);
      if (open && !st) queueMicrotask(() => this.loadTasks(build, p));
      row({ depth, key: tk, open, icon: h('span', { class: 'mvp-folder' }), label: 'Tasks', hint: st?.loading ? 'reading…' : st?.tasks ? String(st.tasks.length) : '', onopen: () => this.loadTasks(build, p),
        oncontextmenu: (e) => { e.preventDefault(); contextMenu(e.clientX, e.clientY, [{ label: 'Read the Tasks Again', run: () => this.loadTasks(build, p, true) }]); } });
      if (!open) return;
      if (!st || st.loading) { rows.push(h('div', { class: 'mvn-note muted', style: { paddingLeft: `${20 + (depth + 1) * 16}px` } }, 'Gradle lists the tasks (it configures the build)…')); return; }
      if (st.error) { rows.push(h('div', { class: 'mvn-note err', style: { paddingLeft: `${20 + (depth + 1) * 16}px`, whiteSpace: 'pre-wrap' } }, st.error)); return; }
      const groups = new Map();
      for (const t of st.tasks) { if (!groups.has(t.group)) groups.set(t.group, []); groups.get(t.group).push(t); }
      const order = [...groups.keys()].sort((a, b) => ((GROUP_ORDER.indexOf(a) + 1 || 99) - (GROUP_ORDER.indexOf(b) + 1 || 99)) || a.localeCompare(b));
      const dir = dirOf(build, p);
      for (const g of order) {
        const gk = `${key}#g:${g}`;
        const go = this.isOpenKey(gk, g === 'Build' || g === 'Application' || g === 'Verification');
        row({ depth: depth + 1, key: gk, open: go, icon: h('span', { class: 'mvp-folder' }), label: g.toLowerCase(), hint: String(groups.get(g).length) });
        if (!go) continue;
        for (const t of groups.get(g)) {
          const full = p.path === ':' ? t.name : `${p.path}:${t.name}`;
          const sel = this.sel.key === key && this.sel.tasks.includes(t.name);
          row({
            depth: depth + 2, icon: h('span', { class: 'mvp-gear' }, '⚙'), label: t.name, hint: t.description, cls: sel ? 'selected' : '',
            title: `gradle ${full}${t.description ? `\n${t.description}` : ''}\n(double-click; ⌘/Ctrl-click to select several, then ▶ or Enter)`,
            onclick: (e) => this.pick(key, dir, t.name, e.metaKey || e.ctrlKey || e.shiftKey),
            ondblclick: () => this.run(t.name, dir),
            extra: h('button', { class: 'mvn-rerun', title: `Run: gradle ${full}`, onclick: (e) => { e.stopPropagation(); this.run(t.name, dir); } }, '▶'),
          });
        }
      }
    };
    for (const build of this.builds) {
      const root = build.projects[0];
      const bk = `${build.dir}#build`;
      const open = this.isOpenKey(bk, true);
      const sel = this.focus?.build === build && this.focus.project === root && !this.sel.tasks.length;
      row({
        depth: 0, key: bk, open, icon: h('span', { class: 'mvp-m mvp-g' }, 'g'), label: build.name,
        hint: [build.dir !== '.' ? build.dir : null, build.wrapper ? 'gradlew' : null].filter(Boolean).join(' · '), cls: sel ? 'selected' : '',
        title: `${build.settings || root.buildFile || build.dir}`,
        onclick: () => { this.focus = { build, project: root }; this.sel = { key: null, tasks: [] }; this.draw(); },
        ondblclick: () => this.openFile(build, root),
        oncontextmenu: (e) => { e.preventDefault(); this.projectMenu(e, build, root); },
      });
      if (!open) continue;
      tasksOf(build, root, 1);
      const subs = build.projects.slice(1);
      if (!subs.length) continue;
      const pk = `${build.dir}#projects`;
      const po = this.isOpenKey(pk, true);
      row({ depth: 1, key: pk, open: po, icon: h('span', { class: 'mvp-folder' }), label: 'Projects', hint: String(subs.length) });
      if (!po) continue;
      for (const p of subs) {
        const k = `${build.dir}|${p.path}`;
        const o = this.isOpenKey(k, false);
        row({
          depth: 2, key: k, open: o, icon: h('span', { class: 'mvp-m mvp-g' }, 'g'), label: p.path, hint: [p.dir !== p.path.slice(1).replace(/:/g, '/') ? p.dir : null, p.plugins.filter((x) => /^(java|groovy|application|java-library|war|org\.springframework\.boot|org\.jetbrains\.kotlin\.jvm)$/.test(x)).map((x) => x.replace(/^org\.springframework\.boot$/, 'spring boot').replace(/^org\.jetbrains\.kotlin\.jvm$/, 'kotlin')).join(', ')].filter(Boolean).join(' · '),
          cls: this.focus?.project === p && !this.sel.tasks.length ? 'selected' : '', title: `${p.path} in ${p.dir}${p.buildFile ? `\n${p.buildFile}` : '\n(configured by the root build file)'}`,
          onclick: () => { this.focus = { build, project: p }; this.sel = { key: null, tasks: [] }; this.draw(); },
          ondblclick: () => this.openFile(build, p),
          oncontextmenu: (e) => { e.preventDefault(); this.projectMenu(e, build, p); },
        });
        if (o) tasksOf(build, p, 3);
      }
    }
    const top = b.scrollTop;
    b.replaceChildren(...rows);
    b.scrollTop = top;
  }
  pick(key, dir, task, add) {
    if (!add || this.sel.key !== key) this.sel = { key, dir, tasks: [task] };
    else if (this.sel.tasks.includes(task)) this.sel.tasks = this.sel.tasks.filter((t) => t !== task);
    else this.sel.tasks.push(task);
    this.body.focus();
    this.draw();
  }
  openFile(build, p) {
    const f = p.buildFile || (p.path === ':' ? build.settings : null);
    if (f) this.ide.editors.open(f); else toast(`${p.path} has no build file of its own: the root's configures it`);
  }
  projectMenu(e, build, p) {
    const dir = dirOf(build, p);
    const f = p.buildFile || (p.path === ':' ? build.settings : null);
    contextMenu(e.clientX, e.clientY, [
      { label: 'Run Gradle Task…', run: () => this.taskDialog(dir) },
      { label: `Run: gradle ${p.path === ':' ? 'build' : `${p.path}:build`}`, run: () => this.run('build', dir) },
      { label: 'Run Its Tests', run: () => this.build.runPath(dir === '.' ? '' : dir) },
      '-',
      f && { label: `Open ${f.split('/').pop()}`, run: () => this.ide.editors.open(f) },
      p.path === ':' && build.settings && p.buildFile && { label: `Open ${build.settings.split('/').pop()}`, run: () => this.ide.editors.open(build.settings) },
      { label: 'Select in Project', run: () => this.ide.tree.reveal?.(f || dir) },
      '-',
      { label: 'Read the Tasks Again', run: () => { this.setOpenKey(`${build.dir}|${p.path}#tasks`, true); this.loadTasks(build, p, true); } },
      { label: 'Reload All Gradle Projects', run: () => this.reload() },
    ]);
  }
}
