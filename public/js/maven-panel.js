// The Maven tool window on the right (beside AI Chat and Merge Requests), as IntelliJ's: the
// folder's Maven projects with their modules, each with its lifecycle (double-click a phase, or
// select several and ▶), the profiles to build with, and a row on top: reload the projects,
// run goals, offline, skip tests, stop. The options go with every Maven run of the IDE (tests and
// Compile too); what runs shows in the Build tool window at the bottom (build.js).

import { api } from './api.js';
import { h, toast, debounce, contextMenu, localGet, localSet } from './util.js';

export const PHASES = ['clean', 'validate', 'compile', 'test', 'package', 'verify', 'install', 'site', 'deploy'];
const NO_AM = new Set(['clean', 'validate', 'site']); // phases that need nothing built first
const ICON = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2.5" width="15" height="15" rx="3"/><path d="M6 14V7.5l4 4.5 4-4.5V14"/></svg>';
const SVG = {
  reload: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5v3h-3"/></svg>',
  run: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M4.5 2.8v10.4L13 8z"/></svg>',
  goal: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M4.5 6.5l2 1.5-2 1.5M8 10h3.5"/></svg>',
  stop: '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>',
  offline: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M2 6.2a9 9 0 0 1 12 0M4.2 8.6a6 6 0 0 1 7.6 0M6.4 11a3 3 0 0 1 3.2 0"/><path d="M2.5 2.5l11 11"/></svg>',
  skip: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M3 3.5l5 4.5-5 4.5zM9 3.5l5 4.5-5 4.5z"/></svg>',
};
/** Children without the empty ones (replaceChildren would show null as text). */
const put = (el, ...kids) => el.replaceChildren(...kids.filter((k) => k != null && k !== false));
const btn = (svg, label, title, onclick, cls = '') => { const b = h('button', { class: 'mvp-btn ' + cls, title, onclick }); b.innerHTML = svg; if (label) b.append(h('span', {}, label)); return b; };

export class MavenPanel {
  constructor(ide) {
    this.ide = ide;
    this.projects = null;
    this.problem = null;
    this.sel = { dir: null, phases: new Set() }; // the phases selected, in one project
    this.focusDir = null; // the project (or module) row selected
    this.openState = localGet('mavenPanel.open', {}); // key -> open
    this.panel = h('aside', { id: 'mvnpanel', class: 'rpanel' });
    this.head = h('div', { class: 'tw-header' },
      h('span', { class: 'ai-title' }, h('span', { class: 'mvp-icon', html: ICON }), 'Maven'),
      h('div', { class: 'tw-actions' }, h('button', { title: 'Hide', onclick: () => ide.right.toggle('maven', false) }, '—')));
    this.bar = h('div', { class: 'mvp-bar' });
    this.body = h('div', { class: 'mvp-body tree', tabindex: '0' });
    this.foot = h('div', { class: 'mvp-foot' });
    this.panel.append(this.head, this.bar, this.body, this.foot);
    ide.right.add('maven', { svg: ICON, label: 'Maven', title: 'Maven: its projects, modules, lifecycle and profiles; run goals', panel: this.panel, onShow: () => this.show() });
    this.reloadSoon = debounce(() => this.load(), 600);
    ide.socket.on('fs', ({ changes }) => { if (this.projects && changes.some((c) => /(^|\/)pom\.xml$/.test(c.path))) this.reloadSoon(); });
    ide.socket.on('build', ({ ev }) => { if (ev.kind === 'start' || ev.kind === 'done') this.drawBar(); });
    this.body.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.runSelected(); } });
    this.load(); // the profiles count for every run, also with the panel closed
  }
  get build() { return this.ide.build; }
  isOpen() { return this.ide.right.isOpen('maven'); }
  show() {
    if (!this.projects) this.load();
    this.draw();
  }
  async load() {
    try { this.projects = (await api.get('/api/maven/projects')).projects; this.problem = null; } catch (e) { this.problem = e.message; this.projects = this.projects || []; }
    this.ide.updateBuildPanels?.();
    this.draw();
  }
  async reload() {
    this.loading = true;
    this.drawBar();
    try {
      const r = await api.post('/api/maven/reload');
      this.projects = r.projects;
      toast(`Maven projects read again${r.server ? `; ${r.server}` : ''}`);
    } catch (e) { toast(e.message, 'error'); }
    this.loading = false;
    this.draw();
  }

  // ------------------------------------------------------------------ the options (build.js sends them)
  get opts() { return this.build.opts; }
  setOpt(k, v) { this.build.setOptions({ ...this.opts, [k]: v }); this.draw(); }
  /** A profile: on, off, or as the pom has it (activeByDefault). */
  profileOn(p) { return this.opts.profiles?.[p.id] ?? p.activeByDefault; }
  toggleProfile(p) {
    const profiles = { ...(this.opts.profiles || {}) };
    const on = !this.profileOn(p);
    if (on === p.activeByDefault) delete profiles[p.id]; else profiles[p.id] = on;
    this.setOpt('profiles', profiles);
  }

  /** The ids of the poms' profiles; null before they are read. */
  profileIds() { return this.projects ? new Set(this.projects.flatMap((p) => reactorProfiles(p).map((x) => x.id))) : null; }

  // ------------------------------------------------------------------ running
  run(goals, dir, alsoMake) { return this.build.runGoals(goals, dir === '.' ? null : dir, alsoMake); }
  runPhases(dir, phases) {
    const list = PHASES.filter((p) => phases.includes(p));
    if (!list.length) return;
    return this.run(list.join(' '), dir, list.some((p) => !NO_AM.has(p)));
  }
  runSelected() {
    if (this.sel.dir && this.sel.phases.size) return this.runPhases(this.sel.dir, [...this.sel.phases]);
    return this.goalDialog(this.focusDir);
  }
  /** Run Maven Goal: what to run (with the last ones to pick), where, -am. */
  goalDialog(dir = this.focusDir) {
    const history = localGet('maven.goals', ['clean install']);
    const mods = this.allProjects();
    const input = h('input', { value: history[0] || '', spellcheck: 'false', list: 'mvp-goals', placeholder: 'clean install -DskipTests' });
    const where = h('select', {}, ...mods.map((m) => h('option', { value: m.dir, selected: m.dir === (dir || mods[0]?.dir) }, `${' '.repeat(m.depth)}${m.artifactId}${m.dir === '.' ? '' : `  (${m.dir})`}`)));
    const am = h('input', { type: 'checkbox', checked: true });
    const go = () => {
      const goals = input.value.trim();
      if (!goals) return;
      localSet('maven.goals', [goals, ...history.filter((g) => g !== goals)].slice(0, 20));
      this.ide.dialogs.close();
      const m = mods.find((x) => x.dir === where.value);
      this.run(goals, where.value, am.checked && m?.depth > 0);
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    const dlg = h('div', { class: 'dialog small mvp-goal' },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Run Maven Goal')),
      h('div', { class: 'dlg-body' },
        h('label', {}, 'Goals and options'), input, h('datalist', { id: 'mvp-goals' }, ...history.map((g) => h('option', { value: g }))),
        mods.length > 1 ? h('label', {}, 'In') : null, mods.length > 1 ? where : null,
        mods.length > 1 ? h('label', { class: 'st-check' }, am, ' and the modules it needs, built first (-am; a module only)') : null,
        h('div', { class: 'st-hint' }, `With: ${this.optionsText() || 'no options'} (the panel’s toggles and profiles)`)),
      h('div', { class: 'dlg-foot' }, h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => this.ide.dialogs.close() }, 'Cancel'), h('button', { class: 'primary', onclick: go }, 'Run')));
    this.ide.dialogs.open(dlg);
    input.focus();
    input.select();
  }
  /** Every project and module, depth first: [{dir, artifactId, depth}]. */
  allProjects() {
    const out = [];
    const walk = (p, depth) => { out.push({ dir: p.dir, artifactId: p.artifactId, depth }); p.modules.forEach((m) => walk(m, depth + 1)); };
    (this.projects || []).forEach((p) => walk(p, 0));
    return out;
  }
  optionsText() {
    const o = this.build.runOptions();
    return [o.offline ? '-o' : '', o.profiles.length ? `-P ${o.profiles.join(',')}` : '', o.skipTests ? '-DskipTests' : ''].filter(Boolean).join(' ');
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
    const sel = this.sel.phases.size ? PHASES.filter((p) => this.sel.phases.has(p)).join(' ') : null;
    put(this.bar, 
      btn(SVG.reload, null, 'Reload All Maven Projects: read the poms again; the language server imports them again', () => this.reload(), this.loading ? 'spin' : ''),
      btn(SVG.run, null, sel ? `Run: mvn ${sel}` : 'Run the selected phases (select one or several with ⌘/Ctrl-click; double-click runs one)', () => this.runSelected()),
      btn(SVG.goal, null, 'Run Maven Goal…: any goals and options, in a module', () => this.goalDialog()),
      h('span', { class: 'mvp-sep' }),
      btn(SVG.offline, null, `Offline mode (-o): ${o.offline ? 'on' : 'off'}. Maven uses only what is in ~/.m2`, () => this.setOpt('offline', !o.offline), o.offline ? 'on' : ''),
      btn(SVG.skip, null, `Skip tests (-DskipTests): ${o.skipTests ? 'on' : 'off'}. For goals and phases; test runs still run their tests`, () => this.setOpt('skipTests', !o.skipTests), o.skipTests ? 'on' : ''),
      h('span', { class: 'mvp-sep' }),
      btn(SVG.stop, null, 'Stop Maven', () => this.build.stop(), running ? 'stop' : 'off'),
      h('span', { class: 'spacer' }),
      running ? h('span', { class: 'mvp-running', title: this.build.job?.label }, '● ', this.build.job?.label || 'running') : null);
    this.bar.querySelector('.off')?.setAttribute('disabled', '');
  }
  isOpenKey(k, dflt) { return this.openState[k] ?? dflt; }
  setOpenKey(k, v) { this.openState[k] = v; localSet('mavenPanel.open', this.openState); this.drawTree(); }
  drawTree() {
    const b = this.body;
    if (!this.projects) { b.replaceChildren(h('div', { class: 'mvn-note muted' }, 'Reading the poms…')); return; }
    if (!this.projects.length) { b.replaceChildren(h('div', { class: 'mvn-note muted' }, this.problem || 'No Maven project here: no pom.xml in this folder (or 3 folders down).')); return; }
    const rows = [];
    const row = ({ depth, key, open, icon, label, hint, cls = '', title, onclick, ondblclick, oncontextmenu, extra }) => {
      rows.push(h('div', { class: `row mvp-row ${cls}`, style: { paddingLeft: `${4 + depth * 16}px` }, title, onclick, ondblclick, oncontextmenu },
        open == null ? h('span', { class: 'twisty leaf' }) : h('span', { class: 'twisty ' + (open ? 'open' : 'closed'), onclick: (e) => { e.stopPropagation(); this.setOpenKey(key, !open); } }, '▶'),
        icon, h('span', { class: 'label' }, label), hint ? h('span', { class: 'hint' }, hint) : null, extra || null));
    };
    const project = (p, depth, top) => {
      const open = this.isOpenKey(p.dir, top);
      row({
        depth, key: p.dir, open, icon: h('span', { class: 'mvp-m' }, 'm'), label: p.artifactId,
        hint: [p.version, p.profile ? `profile ${p.profile}` : null, p.packaging === 'pom' ? 'pom' : null, top && p.dir !== '.' ? p.dir : null].filter(Boolean).join(' · '),
        cls: this.focusDir === p.dir && !this.sel.phases.size ? 'selected' : '', title: `${p.groupId || ''}:${p.artifactId}${p.name ? ` – ${p.name}` : ''}\n${p.dir === '.' ? '' : p.dir + '/'}pom.xml`,
        onclick: () => { this.focusDir = p.dir; this.sel = { dir: null, phases: new Set() }; this.draw(); },
        ondblclick: () => this.ide.editors.open(`${p.dir === '.' ? '' : p.dir + '/'}pom.xml`),
        oncontextmenu: (e) => { e.preventDefault(); this.projectMenu(e, p); },
      });
      if (!open) return;
      if (top) {
        const profiles = reactorProfiles(p);
        if (profiles.length) {
          const k = p.dir + '#profiles';
          const po = this.isOpenKey(k, true);
          row({ depth: depth + 1, key: k, open: po, icon: h('span', { class: 'mvp-folder' }), label: 'Profiles', hint: `${profiles.filter((x) => this.profileOn(x)).length} on` });
          if (po) for (const pr of profiles) {
            const on = this.profileOn(pr);
            const changed = this.opts.profiles?.[pr.id] !== undefined;
            row({ depth: depth + 2, icon: h('input', { type: 'checkbox', class: 'mvp-chk', checked: on, onclick: (e) => { e.stopPropagation(); this.toggleProfile(pr); } }),
              label: pr.id, hint: [pr.activeByDefault ? 'on by default' : null, changed ? (on ? '-P ' + pr.id : `-P !${pr.id}`) : null].filter(Boolean).join(' · '),
              onclick: () => this.toggleProfile(pr) });
          }
        }
      }
      const lk = p.dir + '#lifecycle';
      const lo = this.isOpenKey(lk, top);
      row({ depth: depth + 1, key: lk, open: lo, icon: h('span', { class: 'mvp-folder' }), label: 'Lifecycle' });
      if (lo) for (const ph of PHASES) {
        const sel = this.sel.dir === p.dir && this.sel.phases.has(ph);
        row({
          depth: depth + 2, icon: h('span', { class: 'mvp-gear' }, '⚙'), label: ph, cls: sel ? 'selected' : '', title: `mvn ${ph}${p.dir === '.' ? '' : ` -pl ${p.dir}${NO_AM.has(ph) ? '' : ' -am'}`} (double-click; ⌘/Ctrl-click to select several, then ▶ or Enter)`,
          onclick: (e) => this.pick(p.dir, ph, e.metaKey || e.ctrlKey || e.shiftKey),
          ondblclick: () => this.runPhases(p.dir, [ph]),
          extra: h('button', { class: 'mvn-rerun', title: `Run: mvn ${ph}`, onclick: (e) => { e.stopPropagation(); this.runPhases(p.dir, [ph]); } }, '▶'),
        });
      }
      if (p.modules.length) {
        const mk = p.dir + '#modules';
        const mo = this.isOpenKey(mk, true);
        row({ depth: depth + 1, key: mk, open: mo, icon: h('span', { class: 'mvp-folder' }), label: 'Modules', hint: String(p.modules.length) });
        if (mo) for (const m of p.modules) project(m, depth + 2, false);
      }
    };
    for (const p of this.projects) project(p, 0, true);
    const top = b.scrollTop;
    b.replaceChildren(...rows);
    b.scrollTop = top;
  }
  pick(dir, phase, add) {
    if (!add || this.sel.dir !== dir) this.sel = { dir, phases: new Set([phase]) };
    else if (this.sel.phases.has(phase)) this.sel.phases.delete(phase); else this.sel.phases.add(phase);
    this.focusDir = dir;
    this.body.focus();
    this.draw();
  }
  projectMenu(e, p) {
    const pom = `${p.dir === '.' ? '' : p.dir + '/'}pom.xml`;
    contextMenu(e.clientX, e.clientY, [
      { label: 'Run Maven Goal…', run: () => this.goalDialog(p.dir) },
      { label: `Run: mvn clean install${p.dir === '.' ? '' : ' (-am)'}`, run: () => this.runPhases(p.dir, ['clean', 'install']) },
      { label: 'Run Its Tests', run: () => this.build.runPath(p.dir === '.' ? '' : p.dir) },
      '-',
      { label: 'Open pom.xml', run: () => this.ide.editors.open(pom) },
      { label: 'Select in Project', run: () => this.ide.tree.reveal?.(pom) },
      '-',
      { label: 'Reload All Maven Projects', run: () => this.reload() },
    ]);
  }
}

/** The profiles of a project and its modules, each once (on by default when one pom says so). */
function reactorProfiles(p) {
  const by = new Map();
  const walk = (x) => { for (const pr of x.profiles) by.set(pr.id, { id: pr.id, activeByDefault: (by.get(pr.id)?.activeByDefault || pr.activeByDefault) }); x.modules.forEach(walk); };
  walk(p);
  return [...by.values()];
}
