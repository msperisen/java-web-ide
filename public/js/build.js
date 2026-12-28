// Maven in the IDE (server/maven.js): Compile, and test runs – all tests, a folder, a class, one
// test, the failed ones again. The Maven tool window (bottom) shows the last run: its tests as a
// tree (green, red, skipped; Spock's iterations under their feature), the output, failure and
// logs of the one you click, ▶ to run any of them again; and the whole Maven output. Compile
// errors go to Problems and the editor (markers), linked to their lines; stack traces and file
// names in any output link to the code. In test files, ▶ Run above the class and each test.

import { api } from './api.js';
import { h, toast, debounce, basename, splitter, localGet, localSet, copyText, esc } from './util.js';
import { fromCafebabe, allClasses, testAt } from './test-finder.js';
import { logFind } from './log-find.js';

const ICON = { passed: '✓', failed: '✗', error: '✗', skipped: '⊘', running: '●', pending: '○', stopped: '■' };
const featureOf = (name) => String(name).replace(/ \[[^\]]*#\d+\]$/, '');
const simple = (c) => String(c).split('.').pop();
const secs = (t) => (t >= 10 ? `${Math.round(t)} s` : t >= 1 ? `${t.toFixed(1)} s` : `${Math.round(t * 1000)} ms`);

export class Build {
  constructor(ide) {
    this.ide = ide;
    this.job = null;
    this.lines = [];
    this.firstLine = 0;
    this.problems = [];
    this.results = new Map(); // module:className -> {className, module, tests, log, time}
    this.planned = [];
    this.runningClass = null;
    this.sel = { kind: 'job' }; // what the detail shows: the job's output, a class, a test
    this.onlyFailed = false;
    this.open = new Set(); // classes unfolded in the tree
    this.where = new Map(); // fqcn -> {path, line} | null
    this.lensChanged = new monaco.Emitter();
    this.testsCache = new WeakMap(); // model -> {version, at, promise}: its tests (testsOf)
    // what is a test may change when cafebabe has imported the project or the index is built
    const fresh = () => { this.testsCache = new WeakMap(); this.lensChanged.fire(); };
    ide.lsp?.on('ready', fresh);
    ide.lsp?.on('reset', fresh);
    ide.socket?.on('index', (m) => { if (m.stats) fresh(); });
    this.view = document.getElementById('bview-maven');
    this.redraw = debounce(() => this.draw(), 120);
    this.redrawOut = debounce(() => this.drawOutput(), 150);
    ide.socket.on('build', ({ ev }) => this.onEvent(ev));
    ide.socket.on('open', () => this.load());
    this.registerEditor();
    this.draw();
  }

  // ------------------------------------------------------------------ state
  async load() {
    try {
      const s = await api.get('/api/build');
      if (!s.job) return;
      this.job = s.job;
      this.lines = s.lines || [];
      this.firstLine = s.firstLine || 0;
      this.problems = s.problems || [];
      this.planned = s.planned || [];
      this.results = new Map((s.results || []).map((r) => [`${r.module}:${r.className}`, r]));
      this.runningClass = s.running?.className || null;
      this.afterResults();
      this.applyMarkers();
      this.draw();
    } catch { /* an older server: no builds */ }
  }
  onEvent(ev) {
    switch (ev.kind) {
      case 'start':
        this.job = ev.job;
        this.lines = [];
        this.firstLine = 0;
        this.problems = [];
        this.results.clear();
        this.planned = ev.planned || [];
        this.runningClass = null;
        this.sel = { kind: 'job' };
        this.applyMarkers();
        this.ide.bottom.renderProblems();
        this.ide.bottom.show('maven');
        this.lensChanged.fire();
        this.draw();
        break;
      case 'out':
        if (this.job?.id !== ev.id) return;
        this.lines.push(...ev.lines);
        if (this.lines.length > 20000) { this.firstLine += this.lines.length - 20000; this.lines.splice(0, this.lines.length - 20000); }
        if (this.sel.kind === 'job') this.redrawOut();
        break;
      case 'running':
        this.runningClass = ev.className;
        this.redraw();
        this.lensChanged.fire();
        break;
      case 'problems':
        this.problems = ev.problems;
        this.applyMarkers();
        this.ide.bottom.renderProblems();
        this.redraw();
        break;
      case 'results':
        for (const r of ev.results) this.results.set(`${r.module}:${r.className}`, r);
        this.afterResults();
        this.redraw();
        this.lensChanged.fire();
        break;
      case 'done': {
        this.job = ev.job;
        this.runningClass = null;
        for (const r of ev.results || []) this.results.set(`${r.module}:${r.className}`, r);
        this.problems = ev.problems || this.problems;
        this.afterResults();
        this.applyMarkers();
        this.ide.bottom.renderProblems();
        this.draw();
        this.lensChanged.fire();
        const s = ev.job.summary || {};
        const what = ev.job.kind === 'compile' ? 'Compile' : ev.job.label;
        if (ev.job.kind === 'goals') {
          const t = s.tests ? ` · ${s.failed ? `${s.failed} failed, ` : ''}${s.passed} passed` : '';
          if (ev.job.status === 'stopped') toast(`${what}: stopped`);
          else if (ev.job.status === 'passed') toast(`${what}: BUILD SUCCESS${t}`);
          else toast(`${what}: BUILD FAILURE${t}${s.errors ? ` · ${s.errors} compile error${s.errors === 1 ? '' : 's'} (Problems)` : ''}`, 'error', 7000);
          break;
        }
        if (ev.job.status === 'stopped') toast(`${what}: stopped`);
        else if (s.errors) toast(`${what}: ${s.errors} compile error${s.errors === 1 ? '' : 's'} (Problems)`, 'error', 6000);
        else if (ev.job.status === 'error') toast(`${what}: ${toolName(ev.job)} failed (see its output)`, 'error', 6000);
        else if (ev.job.kind === 'compile') toast('Compile: no errors');
        else toast(`${what}: ${s.failed ? `${s.failed} failed, ` : ''}${s.passed} passed${s.skipped ? `, ${s.skipped} skipped` : ''}`, s.failed ? 'error' : 'info', 5000);
        break;
      }
    }
  }
  get running() { return this.job?.status === 'running'; }
  /** The classes of the results: where their code is (for ▶, double-click, links). */
  afterResults() {
    const want = [...this.results.values()].map((r) => r.className).filter((c) => !this.where.has(c));
    if (want.length) this.resolve(want).then(() => this.redraw());
  }
  async resolve(classes) {
    const need = [...new Set(classes)].filter((c) => !this.where.has(c));
    if (!need.length) return;
    for (const c of need) this.where.set(c, null);
    try {
      const r = await api.get(`/api/build/where?classes=${encodeURIComponent(need.join(','))}`);
      for (const [c, w] of Object.entries(r)) this.where.set(c, w);
    } catch { /* unknown */ }
  }

  // ------------------------------------------------------------------ the options (the Maven panel's)
  /** Offline, skip tests, profiles ({id: true | false}; not there: as the pom has it); per folder. */
  get opts() { return (this._opts ||= localGet(`maven.opts:${this.ide.project.root}`, { offline: false, skipTests: false, profiles: {} })); }
  setOptions(o) { this._opts = o; localSet(`maven.opts:${this.ide.project.root}`, o); }
  /** For the server: {offline, skipTests, profiles: ['dev', '!slow']}. */
  runOptions() {
    const o = this.opts;
    const known = this.ide.maven?.profileIds(); // the poms' profiles (null: not read yet)
    return { offline: !!o.offline, skipTests: !!o.skipTests, profiles: Object.entries(o.profiles || {}).filter(([id]) => !known || known.has(id)).map(([id, on]) => (on ? id : `!${id}`)) };
  }

  // ------------------------------------------------------------------ running
  async run(body) {
    body = { ...body, options: this.runOptions() };
    try {
      await api.post('/api/build/run', body);
    } catch (e) {
      if (e.status === 409 || /a build is running/.test(e.message)) {
        if (await this.ide.dialogs.confirm(`Maven is running: ${this.job?.label || 'a build'}.\nStop it and start this one?`, 'Stop and run')) {
          try { await api.post('/api/build/run', { ...body, replace: true }); } catch (e2) { toast(e2.message, 'error', 8000); }
        }
      } else toast(e.message, 'error', 8000);
    }
  }
  compile() { return this.run({ kind: 'compile' }); }
  /** Goals (`clean install`), in a module (its folder; null: the project), -am. */
  runGoals(goals, module = null, alsoMake = false, tool = 'maven') { return this.run({ kind: 'goals', tool, goals, module, alsoMake }); }
  runAll() { return this.run({ kind: 'test', scope: 'all' }); }
  /** Every test, the integration tests too (mvn verify; Gradle: test and integrationTest). */
  runAllWithIntegration() { return this.run({ kind: 'test', scope: 'all-it' }); }
  /** A folder's or a file's tests; with `method`, one test of the file. */
  runPath(rel, method = null, debug = false) { return this.run({ kind: 'test', path: rel, method, debug }); }
  runTests(tests, debug = false) { return this.run({ kind: 'test', tests, debug }); }
  rerun() { if (this.job) return this.run({ ...this.job.request, debug: !!this.job.debug }); }
  rerunFailed() {
    const failed = [];
    for (const r of this.results.values()) for (const t of r.tests) if (t.status === 'failed' || t.status === 'error') failed.push({ className: r.className, method: featureOf(t.name), module: r.module });
    if (!failed.length) return toast('No failed tests to run again');
    return this.runTests(failed);
  }
  stop() { return api.post('/api/build/stop').catch((e) => toast(e.message, 'error')); }
  // ------------------------------------------------------------------ which classes are tests
  /** Is cafebabe the language server, with the project imported, and has it this file? */
  cafebabeHas(model) {
    const lsp = this.ide.lsp;
    return !!lsp?.ready && lsp.status?.server === 'cafebabe' && lsp.isSynced(model);
  }
  /**
   * The tests of an editor's file (test-finder.js has their shape): cafebabe's (cafebabe/tests)
   * when it can say, else the server's (by the class hierarchy in its index). Kept per version
   * of the text, for a few seconds (other files change what is a test too).
   */
  testsOf(model) {
    const rel = this.ide.editors.relOf(model.uri);
    if (!rel || !/\.(java|groovy)$/.test(rel)) return Promise.resolve([]);
    const v = model.getVersionId();
    const hit = this.testsCache.get(model);
    if (hit && hit.version === v && Date.now() - hit.at < 10000) return hit.promise;
    const promise = (async () => {
      if (this.cafebabeHas(model)) {
        try { return fromCafebabe(await this.ide.lsp.request('cafebabe/tests', { uri: model.uri.toString() })); } catch { /* the server's then */ }
      }
      return (await api.post('/api/tests/file', { path: rel, text: model.getValue() })).classes || [];
    })().catch(() => []);
    this.testsCache.set(model, { version: v, at: Date.now(), promise });
    return promise;
  }
  /**
   * Runs (or debugs) the tests of an abstract test class (`cls`, its `method`: one of them) in
   * the classes that extend it: the only one, else the user picks (or all of them).
   */
  async runAbstract(model, cls, method = null, debug = false) {
    let runners = [];
    try {
      runners = this.cafebabeHas(model)
        ? (await this.ide.lsp.request('cafebabe/testClasses', { uri: model.uri.toString(), type: cls.className })).map((r) => ({ name: r.name, className: r.class, file: r.file }))
        : (await api.post('/api/tests/runners', { className: cls.className })).runners.map((r) => ({ name: r.name, className: r.className, file: r.path }));
    } catch (e) { return toast(e.message, 'error'); }
    if (!runners.length) return toast(`${cls.name} is abstract, and no test class extends it`);
    const go = (list) => this.runTests(list.map((r) => ({ className: r.className, method, file: r.file })), debug);
    if (runners.length === 1) return go(runners);
    const what = method ? `${cls.name}.${method}` : cls.name;
    const items = [
      { label: esc(`All ${runners.length} classes`), hint: esc(`${debug ? 'Debug' : 'Run'} ${what} in each`), text: 'all', run: () => go(runners) },
      ...runners.map((r) => ({ label: esc(r.name), hint: esc(r.className), text: r.className, run: () => go([r]) })),
    ];
    this.ide.dialogs.listPopup({
      placeholder: `${debug ? 'Debug' : 'Run'} ${what} in…`,
      tabs: [{ id: 'runners', title: `${cls.name} is abstract: run it in`, search: async (q) => items.filter((it) => !q || it.text.toLowerCase().includes(q.toLowerCase())) }],
    });
  }
  /** Runs a class of testsOf() (or one of its methods); a nested class runs with its outer one, an abstract one in its subclasses. */
  runClass(model, cls, method = null, debug = false) {
    const top = cls.top || null;
    if (top) return this.runTests([{ className: top.className, file: this.ide.editors.relOf(model.uri) }], debug);
    if (cls.abstract) return this.runAbstract(model, cls, method, debug);
    return this.runTests([{ className: cls.className, method, file: this.ide.editors.relOf(model.uri) }], debug);
  }
  /** The test at the editor's cursor (or its class), or the file's tests. */
  async runAtCursor(debug = false) {
    const ed = this.ide.editors;
    const model = ed.editor.getModel();
    const rel = model && ed.relOf(model.uri);
    if (!rel) return toast('Not a file of this project');
    const classes = await this.testsOf(model);
    if (!classes.length) return toast('No tests in this file (JUnit, TestNG or Spock tests under src/test)');
    const at = testAt(classes, ed.editor.getPosition().lineNumber);
    if (!at) return this.runPath(rel, null, debug);
    return this.runClass(model, at.cls, at.method?.name || null, debug);
  }
  runFileTests() {
    const ed = this.ide.editors;
    const model = ed.editor.getModel();
    const rel = model && ed.relOf(model.uri);
    if (rel) return this.runPath(rel);
  }

  // ------------------------------------------------------------------ problems: markers and the Problems view
  /** Compile errors for the Problems view: [{path, line, col, severity, message, source}]. */
  problemItems() {
    return this.problems.filter((p) => p.path).map((p) => ({ path: p.path, uri: this.ide.editors.uriFor(p.path), line: p.line, col: p.col, severity: p.severity, message: p.message, source: 'maven' }));
  }
  applyMarkers() {
    const by = new Map();
    for (const p of this.problemItems()) {
      const k = p.uri.toString();
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(p);
    }
    for (const m of monaco.editor.getModels()) this.markersFor(m, by.get(m.uri.toString()) || []);
    this.byUri = by;
  }
  markersFor(model, list) {
    monaco.editor.setModelMarkers(model, 'maven', list.map((p) => ({
      startLineNumber: p.line, startColumn: p.col, endLineNumber: p.line, endColumn: model.getLineMaxColumn(Math.min(p.line, model.getLineCount())),
      message: p.message, source: 'maven', severity: p.severity === 1 ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
    })));
  }

  // ------------------------------------------------------------------ the editor: ▶ Run, markers on new models
  registerEditor() {
    monaco.editor.onDidCreateModel((m) => { const l = this.byUri?.get(m.uri.toString()); if (l) this.markersFor(m, l); });
    // ▶ Run / Debug on a class or a test (a class of testsOf(), the model it is in)
    monaco.editor.registerCommand('ide.runTest', (_a, model, cls, method, debug) => this.runClass(model, cls, method || null, !!debug));
    const provider = {
      onDidChange: this.lensChanged.event,
      provideCodeLenses: async (model) => {
        const classes = await this.testsOf(model);
        const title = (s, label) => (s === 'running' ? '$(sync~spin) Running…' : s === 'passed' ? `$(pass) ${label}` : s === 'failed' || s === 'error' ? `$(error) ${label}` : `$(play) ${label}`);
        const at = (line) => ({ startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 });
        const lenses = [];
        for (const c of allClasses(classes)) {
          const nested = !!c.top;
          const runs = c.top || c; // a nested class runs with its outer one
          const res = [...this.results.values()].find((r) => r.className === runs.className);
          const st = (name) => {
            if (this.running && this.runningClass === runs.className) return 'running';
            if (!res) return null;
            if (!name) return classStatus(res.tests);
            const ts = res.tests.filter((t) => featureOf(t.name) === name || t.name === name);
            return ts.length ? classStatus(ts) : null;
          };
          const label = c.abstract ? `Run ${c.name} in…` : nested ? `Run ${runs.name}` : `Run ${c.name}`;
          lenses.push({ range: at(c.line), command: { id: 'ide.runTest', title: title(c.abstract ? null : st(null), label), tooltip: c.abstract ? 'Abstract: its tests run in the classes that extend it' : undefined, arguments: [model, c, null] } });
          lenses.push({ range: at(c.line), command: { id: 'ide.runTest', title: '$(debug-alt) Debug', arguments: [model, c, null, true] } });
          if (nested) continue;
          for (const m of c.methods) {
            lenses.push({ range: at(m.line), command: { id: 'ide.runTest', title: title(c.abstract ? null : st(m.name), c.abstract ? 'Run in…' : 'Run'), arguments: [model, c, m.name] } });
            lenses.push({ range: at(m.line), command: { id: 'ide.runTest', title: '$(debug-alt) Debug', arguments: [model, c, m.name, true] } });
          }
        }
        return { lenses, dispose() {} };
      },
      resolveCodeLens: (_m, l) => l,
    };
    for (const lang of ['java', 'groovy']) monaco.languages.registerCodeLensProvider(lang, provider);
  }

  // ------------------------------------------------------------------ the tool window
  /** The test classes to show: the planned ones (not run yet), then the results. */
  classes() {
    const by = new Map();
    for (const p of this.planned) {
      const k = p.className;
      if (!by.has(k)) by.set(k, { className: p.className, module: p.module, tests: [], pending: true, methods: new Set() });
      if (p.method) by.get(k).methods.add(p.method);
    }
    for (const r of this.results.values()) by.set(r.className, { ...r, pending: false });
    const list = [...by.values()];
    for (const c of list) {
      c.status = c.pending ? (this.running && this.runningClass === c.className ? 'running' : this.running ? 'pending' : 'stopped') : classStatus(c.tests);
      if (c.pending && c.methods?.size) c.tests = [...c.methods].map((name) => ({ name, status: c.status === 'running' ? 'running' : c.status }));
    }
    // a class that runs before Maven said which (a run of everything): it shows once it runs
    if (this.running && this.runningClass && !by.has(this.runningClass)) list.push({ className: this.runningClass, tests: [], status: 'running', pending: true });
    const order = { failed: 0, error: 0, running: 1, pending: 2, passed: 3, skipped: 4, stopped: 5 };
    return list.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.className.localeCompare(b.className));
  }
  draw() {
    const v = this.view;
    if (!v) return;
    const j = this.job;
    if (!j) {
      v.replaceChildren(h('div', { class: 'mvn-empty' },
        h('div', {}, 'Maven or Gradle: compile the project or run its tests. Test files have ▶ Run above the class and each test; the project tree’s menu runs a folder’s tests.'),
        h('div', { class: 'mvn-empty-btns' }, h('button', { class: 'btn-primary', onclick: () => this.compile() }, 'Compile'), h('button', { onclick: () => this.runAll() }, 'Run All Tests'),
          h('button', { title: 'mvn verify (Failsafe’s integration tests too); Gradle: test and integrationTest', onclick: () => this.runAllWithIntegration() }, 'All Tests incl. Integration'))));
      return;
    }
    const s = j.summary || {};
    const classes = j.kind === 'test' || this.results.size || this.planned.length ? this.classes() : [];
    const tests = j.kind === 'test' || classes.length > 0;
    const all = classes.flatMap((c) => c.tests);
    const failed = all.filter((t) => t.status === 'failed' || t.status === 'error').length;
    const passed = all.filter((t) => t.status === 'passed').length;
    const skipped = all.filter((t) => t.status === 'skipped').length;
    const jobStatus = j.status === 'running' ? 'running' : j.status === 'passed' ? 'passed' : j.status === 'stopped' ? 'stopped' : 'failed';
    const head = [
      h('span', { class: `mvn-ico st-${jobStatus}` }, ICON[jobStatus]),
      h('b', {}, j.kind === 'compile' ? 'Compile' : (j.debug ? '🐞 ' : '') + j.label),
      h('span', { class: 'muted' }, j.kind === 'goals' && !tests
        ? (j.status === 'running' ? ' running…' : j.status === 'passed' ? ' BUILD SUCCESS' : j.status === 'stopped' ? ' stopped' : ` BUILD FAILURE${s.errors ? ` · ${s.errors} compile error${s.errors === 1 ? '' : 's'}` : ''}`) + (j.ended ? ` · ${secs((j.ended - j.started) / 1000)}` : '')
        : j.kind === 'compile'
        ? (j.status === 'running' ? ' compiling…' : s.errors ? ` ${s.errors} error${s.errors === 1 ? '' : 's'}` : j.status === 'error' ? ` ${toolName(j)} failed` : j.status === 'stopped' ? ' stopped' : ' no errors')
        : ` ${all.length} test${all.length === 1 ? '' : 's'}${failed ? ` · ${failed} failed` : ''}${passed ? ` · ${passed} passed` : ''}${skipped ? ` · ${skipped} skipped` : ''}${s.errors ? ` · ${s.errors} compile error${s.errors === 1 ? '' : 's'}` : ''}${j.ended ? ` · ${secs((j.ended - j.started) / 1000)}` : ' · running…'}`),
      h('span', { class: 'spacer' }),
      this.running ? h('button', { class: 'mvn-btn', title: `Stop ${toolName(j)}`, onclick: () => this.stop() }, '■ Stop') : null,
      h('button', { class: 'mvn-btn', title: 'Run this again', disabled: this.running, onclick: () => this.rerun() }, '▶ Rerun'),
      tests ? h('button', { class: 'mvn-btn', title: 'Run the failed tests again', disabled: this.running || !failed, onclick: () => this.rerunFailed() }, '▶ Rerun Failed') : null,
      tests ? h('label', { class: 'mvn-chk', title: 'Show only the failed tests' }, h('input', { type: 'checkbox', checked: this.onlyFailed, onchange: (e) => { this.onlyFailed = e.target.checked; this.draw(); } }), 'Failed only') : null,
      h('button', { class: 'mvn-btn', title: j.tool === 'gradle' ? 'gradle classes testClasses: compile errors in Problems' : 'mvn test-compile: compile errors in Problems', disabled: this.running, onclick: () => this.compile() }, 'Compile'),
      h('button', { class: 'mvn-btn', title: j.tool === 'gradle' ? 'gradle test: every test of the build' : 'mvn test: every test of the project', disabled: this.running, onclick: () => this.runAll() }, 'All Tests'),
      h('button', { class: 'mvn-btn', title: j.tool === 'gradle' ? 'gradle test integrationTest: the integration tests too' : 'mvn verify: the integration tests too (Failsafe)', disabled: this.running, onclick: () => this.runAllWithIntegration() }, '+ Integration')];
    // the frame stays, only its parts are drawn again: a selection in the details, the tree's
    // focus and scroll survive the output and results that come in
    const k = (this.skel ||= this.skeleton());
    if (!v.contains(k.root)) v.replaceChildren(k.root);
    put(k.head, ...head);
    k.body.classList.toggle('only-out', !tests);
    this.detailEl = k.detail;
    const tree = document.createDocumentFragment();
    // the tree: the run, its classes, their tests (Spock iterations under their feature)
    tree.append(this.row({ depth: 0, status: jobStatus, label: j.kind === 'compile' ? `${toolName(j)} output` : `${j.label} — ${toolName(j)} output`, hint: j.cmd ? shortArgs(j.cmd.slice(1)).join(' ') : '', sel: this.sel.kind === 'job', onclick: () => this.select({ kind: 'job' }), ctx: j.line ? ['job', j] : null, oncontextmenu: (e) => (j.line ? this.ide.openMenu(e, 'job', j) : e.preventDefault()) }));
    for (const c of classes) {
      const tests = groupTests(c.tests).filter((t) => !this.onlyFailed || bad(t.status) || t.children?.some((x) => bad(x.status)));
      if (this.onlyFailed && !bad(c.status)) continue;
      const isOpen = this.open.has(c.className) || (bad(c.status) && !this.open.has('!' + c.className));
      tree.append(this.row({
        depth: 1, status: c.status, label: simple(c.className), hint: `${c.className.split('.').slice(0, -1).join('.')}${c.module && c.module !== '.' && !String(c.module).startsWith('/') ? ' · ' + c.module : ''}${c.time ? ' · ' + secs(c.time) : ''}`,
        twisty: tests.length ? (isOpen ? 'open' : 'closed') : null,
        onTwisty: () => { if (isOpen) { this.open.delete(c.className); this.open.add('!' + c.className); } else { this.open.add(c.className); this.open.delete('!' + c.className); } this.draw(); },
        sel: this.sel.kind === 'class' && this.sel.className === c.className,
        onclick: () => this.select({ kind: 'class', className: c.className }),
        ondblclick: () => this.openClass(c.className),
        tests: ([{ className: c.className, module: c.module }]),
      }));
      if (!isOpen) continue;
      for (const t of tests) {
        tree.append(this.row({ depth: 2, status: t.status, label: t.name, hint: t.time ? secs(t.time) : '', sel: this.sel.kind === 'test' && this.sel.className === c.className && this.sel.name === t.name,
          onclick: () => this.select({ kind: 'test', className: c.className, name: t.name }), ondblclick: () => this.openTest(c.className, t),
          tests: ([{ className: c.className, method: featureOf(t.name), module: c.module }]) }));
        for (const x of t.children || []) {
          if (this.onlyFailed && !bad(x.status)) continue;
          tree.append(this.row({ depth: 3, status: x.status, label: x.name.slice(t.name.length).trim() || x.name, hint: x.time ? secs(x.time) : '', sel: this.sel.kind === 'test' && this.sel.className === c.className && this.sel.name === x.name,
            onclick: () => this.select({ kind: 'test', className: c.className, name: x.name }), ondblclick: () => this.openTest(c.className, x),
            tests: ([{ className: c.className, method: featureOf(t.name), module: c.module }]) }));
        }
      }
    }
    if (j.kind === 'test' && !classes.length) tree.append(h('div', { class: 'mvn-note muted' }, this.running ? 'Building… the tests show as they run.' : j.status === 'error' ? 'No tests ran: see the Maven output (compile errors are in Problems).' : 'No tests ran.'));
    k.tree.replaceChildren(tree);
    this.drawDetail();
  }
  /** The window's frame: the header, the tree, the details; made once. */
  skeleton() {
    const head = h('div', { class: 'mvn-head' });
    const tree = h('div', { class: 'mvn-tree tree', tabindex: '0' });
    const split = h('div', { class: 'mvn-split' });
    const detail = h('div', { class: 'mvn-detail' });
    const body = h('div', { class: 'mvn-body' }, tree, split, detail);
    splitter(split, tree, { axis: 'x', min: 160, max: 1200, key: 'mvnTreeWidth' });
    logFind(detail, body); // ⌘F in the output and a test's failure and logs
    return { root: h('div', { class: 'mvn' }, head, body), head, tree, body, detail };
  }
  row({ depth, status, label, hint, twisty = null, onTwisty, sel, onclick, ondblclick, tests = null, ctx = null, oncontextmenu }) {
    // a class or a test: ▶ runs it again, its menu copies the Maven command for it
    const rerun = tests && (() => this.runTests(tests));
    if (tests && sel) this.selTests = tests;
    if (tests) { ctx = ['test', { tests, open: ondblclick }]; oncontextmenu = (e) => this.testMenu(e, ctx[1], onclick); }
    const el = h('div', { class: 'row mvn-row' + (sel ? ' selected' : ''), style: { paddingLeft: `${6 + depth * 16}px` }, onclick, ondblclick, oncontextmenu },
      twisty ? h('span', { class: 'twisty ' + twisty, onclick: (e) => { e.stopPropagation(); onTwisty(); } }, '▶') : h('span', { class: 'twisty' }),
      h('span', { class: `mvn-ico st-${status}` }, ICON[status] || '·'),
      h('span', { class: 'label' }, label),
      hint ? h('span', { class: 'hint' }, hint) : null,
      rerun && !this.running ? h('button', { class: 'mvn-rerun', title: 'Run again', onclick: (e) => { e.stopPropagation(); rerun(); } }, '▶') : null);
    return ctx ? this.ide.ctx.bind(el, ...ctx) : el;
  }
  select(sel) { this.sel = sel; this.selTests = null; this.draw(); this.skel?.tree.focus({ preventScroll: true }); }

  // ------------------------------------------------------------------ the menus: run again, copy the command
  async testMenu(e, target, select) {
    e.preventDefault();
    const { clientX, clientY } = e;
    select?.();
    // the command first: a browser copies only in the click itself, not after waiting for the server
    const command = await this.testCommand(target.tests);
    this.ide.openMenu({ clientX, clientY, preventDefault() {}, stopPropagation() {} }, 'test', { ...target, command });
  }
  async testCommand(tests) {
    try { return await api.post('/api/build/command', { kind: 'test', tests, options: this.runOptions() }); } catch (err) { return { error: err.message }; }
  }
  /** The command that runs just these tests; from a key it is asked for first. */
  async copyTestCommand(t, cd) {
    const c = t.command || await this.testCommand(t.tests);
    return c.error ? toast(c.error, 'error') : this.copyLine(c, cd);
  }
  copyLine(c, cd) { return this.copy(cd ? `cd ${shq(c.cwd)} && ${c.line}` : c.line); }
  toolOf(c) { return toolName(c || this.job || {}); }
  /** The selected class or test, while the tree has the focus and no row was clicked (F4 after a run). */
  keyTarget() {
    if (this.ide.ctx.cur?.id === 'test' || !this.skel?.tree.contains(document.activeElement) || !['class', 'test'].includes(this.sel.kind)) return null;
    return { tests: this.selTests, open: () => this.jumpToSource() };
  }
  /** F4 in the tree: the selected class or test in the editor (a failed test where it failed). */
  jumpToSource() {
    const s = this.sel;
    if (s.kind === 'class') return this.openClass(s.className);
    if (s.kind === 'test') {
      const c = this.classes().find((x) => x.className === s.className);
      const t = c?.tests.find((x) => x.name === s.name) || { name: s.name };
      return this.openTest(s.className, t);
    }
  }
  async copy(text) {
    if (await copyText(text)) toast('Copied: ' + (text.length > 120 ? text.slice(0, 117) + '…' : text));
    else toast('The browser did not allow copying', 'error');
  }

  // ------------------------------------------------------------------ the detail: output, a class, a test
  drawDetail() {
    const d = this.detailEl;
    if (!d) return;
    const s = this.sel;
    if (s.kind === 'job') return this.drawOutput();
    const c = this.classes().find((x) => x.className === s.className);
    if (!c) { this.sel = { kind: 'job' }; return this.drawOutput(); }
    const where = this.where.get(c.className);
    // drawn again only when what it shows changed (a selection in it stays)
    const tk = s.kind === 'test' ? c.tests.find((x) => x.name === s.name) : null;
    const key = JSON.stringify([s, c.status, c.time, c.pending, c.log?.length, c.tests.map((x) => x.status), tk && [tk.status, tk.time, tk.message, tk.trace?.length, tk.out?.length, tk.err?.length], !!where]);
    for (const b of d.querySelectorAll('.mvn-again')) b.disabled = this.running;
    if (key === this.detailKey && d.firstChild) return;
    this.detailKey = key;
    if (s.kind === 'class') {
      const failedTests = c.tests.filter((t) => bad(t.status));
      put(d, 
        h('div', { class: 'mvn-dhead' }, h('span', { class: `mvn-ico st-${c.status}` }, ICON[c.status]), h('b', {}, c.className),
          c.time ? h('span', { class: 'muted' }, ' ' + secs(c.time)) : null, h('span', { class: 'spacer' }),
          where ? h('button', { class: 'mvn-btn', onclick: () => this.openClass(c.className) }, 'Open') : null,
          h('button', { class: 'mvn-btn mvn-again', disabled: this.running, onclick: () => this.runTests([{ className: c.className, module: c.module }]) }, '▶ Run Again')),
        c.pending ? h('div', { class: 'mvn-note muted' }, c.status === 'running' ? 'Running…' : c.status === 'pending' ? 'Not run yet.' : 'Did not run.') : null,
        failedTests.length ? h('div', { class: 'mvn-sec' }, `${failedTests.length} failed`) : null,
        ...failedTests.map((t) => h('div', { class: 'mvn-fail' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); this.select({ kind: 'test', className: c.className, name: t.name }); } }, t.name), h('div', { class: 'mvn-msg' }, (t.message || '').split('\n')[0]))),
        c.log ? h('div', { class: 'mvn-sec' }, 'Log') : null,
        c.log ? this.pre(c.log) : null,
        !c.log && !c.pending ? h('div', { class: 'mvn-note muted' }, 'Its output is under each test.') : null);
      return;
    }
    const t = c.tests.find((x) => x.name === s.name) || { name: s.name, status: c.status };
    const parts = [];
    if (t.message || t.trace) parts.push(h('div', { class: 'mvn-sec' }, t.status === 'error' ? 'Error' : t.status === 'skipped' ? 'Skipped' : 'Failure'), this.pre(t.trace || t.message));
    if (t.out) parts.push(h('div', { class: 'mvn-sec' }, 'Output'), this.pre(t.out));
    if (t.err) parts.push(h('div', { class: 'mvn-sec' }, 'Error output'), this.pre(t.err));
    if (!parts.length) parts.push(h('div', { class: 'mvn-note muted' }, t.status === 'passed' ? `Passed${t.time ? ' in ' + secs(t.time) : ''}. No output.` : t.status === 'running' ? 'Running…' : t.status === 'pending' ? 'Not run yet.' : 'Nothing recorded.'));
    put(d, 
      h('div', { class: 'mvn-dhead' }, h('span', { class: `mvn-ico st-${t.status}` }, ICON[t.status] || '·'), h('b', {}, t.name),
        h('span', { class: 'muted' }, ` ${simple(c.className)}${t.time ? ' · ' + secs(t.time) : ''}`), h('span', { class: 'spacer' }),
        where ? h('button', { class: 'mvn-btn', onclick: () => this.openTest(c.className, t) }, 'Open') : null,
        h('button', { class: 'mvn-btn mvn-again', disabled: this.running, onclick: () => this.runTests([{ className: c.className, method: featureOf(t.name), module: c.module }]) }, '▶ Run Again')),
      ...parts);
  }
  /** Maven's output: new lines are appended to what is shown (a selection in it stays). */
  drawOutput() {
    const d = this.detailEl;
    if (!d || this.sel.kind !== 'job') return;
    const j = this.job;
    this.detailKey = 'job';
    let pre = d.querySelector('pre.mvn-out');
    const stick = !pre || pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    const end = this.firstLine + this.lines.length;
    const probs = j?.kind !== 'test' ? this.problems.length : 0;
    const o = this.out;
    if (!pre || !o || o.job !== j?.id || o.first !== this.firstLine || o.probs !== probs || o.end > end) {
      pre = this.pre(this.lines.join('\n'), 'mvn-out');
      put(d,
        probs ? h('div', { class: 'mvn-probs' }, ...this.problems.slice(0, 200).map((p) => h('div', { class: 'mvn-prob' },
          h('span', { class: 'sev sev-' + p.severity }),
          p.path ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); this.ide.editors.open(p.path, { line: p.line, col: p.col }); } }, `${basename(p.path)}:${p.line}`) : h('span', {}, `${basename(p.file)}:${p.line}`),
          h('span', { class: 'mvn-msg' }, ' ' + p.message.split('\n')[0])))) : null,
        pre);
    } else if (o.end < end) {
      this.fill(pre, (o.end > this.firstLine ? '\n' : '') + this.lines.slice(o.end - this.firstLine).join('\n'));
    }
    this.out = { job: j?.id, first: this.firstLine, end, probs };
    if (stick) pre.scrollTop = pre.scrollHeight;
  }
  /** Text with its file names and stack frames linked to the code. */
  pre(text, cls = '') {
    const el = h('pre', { class: 'mvn-pre ' + cls });
    this.fill(el, text);
    return el;
  }
  /** Appends text to an element, its file names and stack frames as links. */
  fill(el, text) {
    const root = this.ide.project.root;
    const frames = [];
    const re = /(\/[^\s:[\]()'"]+\.(?:java|groovy|kt))(?::\[(\d+),(\d+)\]|: (\d+):|:(\d+))?|\bat ([\w$.]+)\.([^(\s][^(\n]*)\(([\w$]+\.(?:java|groovy|kt)):(\d+)\)/g;
    let last = 0;
    const s = String(text || '');
    for (const m of s.matchAll(re)) {
      el.append(s.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[1]) {
        const rel = m[1].startsWith(root + '/') ? m[1].slice(root.length + 1) : null;
        const line = Number(m[2] || m[4] || m[5]) || 1;
        const col = Number(m[3]) || 1;
        el.append(rel ? h('a', { href: '#', class: 'mvn-link', onclick: (e) => { e.preventDefault(); this.ide.editors.open(rel, { line, col }); } }, m[0]) : m[0]);
      } else {
        const cls2 = m[6];
        const line = Number(m[9]);
        const a = h('a', { href: '#', class: 'mvn-frame', onclick: async (e) => { e.preventDefault(); await this.resolve([cls2]); const w = this.where.get(cls2); if (w) this.ide.editors.open(w.path, { line }); else toast(`${cls2} is not in this project`); } }, m[0]);
        frames.push([cls2, a]);
        el.append(a);
      }
    }
    el.append(s.slice(last));
    // the project's own frames stand out; library frames stay quiet
    if (frames.length) this.resolve(frames.map((f) => f[0])).then(() => { for (const [c, a] of frames) a.classList.toggle('mine', !!this.where.get(c)); });
    return el;
  }

  // ------------------------------------------------------------------ to the code
  async openClass(className) {
    await this.resolve([className]);
    const w = this.where.get(className);
    if (!w) return toast(`${className}: its file is not in the project index`);
    this.ide.editors.open(w.path, { line: w.line || 1 });
  }
  /** A test's line: where it failed (its own frame in the trace), else its declaration. */
  async openTest(className, t) {
    await this.resolve([className]);
    const w = this.where.get(className);
    if (!w) return toast(`${className}: its file is not in the project index`);
    const frame = t.trace && new RegExp(`at ${className.replace(/[.$]/g, '\\$&')}\\.[^(\\n]*\\([\\w$]+\\.\\w+:(\\d+)\\)`).exec(t.trace);
    if (frame) return this.ide.editors.open(w.path, { line: Number(frame[1]) });
    try {
      const { classes } = await api.post('/api/tests/file', { path: w.path });
      const found = allClasses(classes).find((c) => c.className === className) || allClasses(classes)[0];
      const name = featureOf(t.name);
      const m = found?.methods.find((x) => x.name === name) || found?.methods.find((x) => x.name.includes('#') && unrolled(x.name).test(name));
      this.ide.editors.open(w.path, { line: m?.line || w.line || 1 });
    } catch { this.ide.editors.open(w.path, { line: w.line || 1 }); }
  }
}

const bad = (s) => s === 'failed' || s === 'error';
/** Which tool ran (or runs) a job: Maven or Gradle. */
const toolName = (j) => (j?.tool === 'gradle' ? 'Gradle' : 'Maven');
/** A command's arguments without the IDE's own (the init script, batch mode, test flags): what the user asked for. */
function shortArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-I' && /ide-init\.gradle$/.test(args[i + 1] || '')) { i++; continue; }
    if (a === '-B' || a === '-ntp' || a === '--console=plain' || a === '--continue' || /^-D(maven\.test\.failure|surefire\.failIfNo|failsafe\.failIfNo|failIfNoTests|trimStackTrace)/.test(a) || a === '-Dtest=NoSuchTest' || /^-PideDebugPort=/.test(a)) continue;
    out.push(a);
  }
  return out;
}
/** One word for a POSIX shell (as server/maven.js quotes the command). */
const shq = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`);
/** A Spock name with #placeholders ("describes #item.name") as a pattern for its unrolled names. */
const unrolled = (name) => new RegExp('^' + String(name).split(/#[\w.]+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+?') + '$');
/** Children without the empty ones (replaceChildren would show null as text). */
const put = (el, ...kids) => el.replaceChildren(...kids.filter((k) => k !== null && k !== undefined && k !== false));
function classStatus(tests) {
  if (!tests.length) return 'passed';
  if (tests.some((t) => bad(t.status))) return 'failed';
  if (tests.every((t) => t.status === 'skipped')) return 'skipped';
  if (tests.some((t) => t.status === 'running')) return 'running';
  if (tests.some((t) => t.status === 'pending')) return 'pending';
  return 'passed';
}
/**
 * Spock's iterations under their feature: "feature [a: 1, #0]" under "feature", and an unrolled
 * name ("describes tea") under its pattern ("describes #item.name").
 */
export function groupTests(tests) {
  const top = [];
  const byName = new Map();
  const patterns = [];
  for (const t of tests) {
    if (/ \[[^\]]*#\d+\]$/.test(t.name)) continue;
    const node = { ...t, children: [] };
    if (byName.has(t.name)) continue;
    byName.set(t.name, node);
    if (t.name.includes('#')) patterns.push([unrolled(t.name), node]);
  }
  for (const t of tests) {
    const f = featureOf(t.name);
    if (f !== t.name && byName.has(f)) { byName.get(f).children.push(t); continue; }
    const p = !byName.has(t.name) || !t.name.includes('#') ? patterns.find(([re, n]) => n.name !== t.name && re.test(t.name)) : null;
    if (p) { p[1].children.push(t); byName.delete(t.name); continue; }
  }
  for (const t of tests) { const n = byName.get(t.name); if (n && !top.includes(n)) top.push(n); }
  // a feature's status covers its iterations
  for (const n of top) if (n.children.length && n.children.some((x) => bad(x.status))) n.status = n.status === 'passed' ? 'failed' : n.status;
  return top;
}
