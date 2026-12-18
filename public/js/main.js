// Application bootstrap: wires the editor, project tree, tool windows,
// LSP client, keyboard shortcuts (IntelliJ-style, Mac keymap) and status bar.

import { api, Socket } from './api.js';
import { h, $, basename, debounce, toast, contextMenu, splitter, isMac, localGet, localSet, symIcon } from './util.js';
import { registerLanguages, defineThemes } from './languages.js';
import { LspClient } from './lsp-client.js';
import { Intel, registerProviders } from './intel.js';
import { Editors } from './editors.js';
import { ProjectTree } from './tree.js';
import { BottomPanel, StructureView, EndpointsView } from './panels.js';
import { Dialogs } from './dialogs.js';
import { Git } from './git.js';
import { applyHostTheme } from './theme.js';
import { AI } from './ai.js';
import { RightBar } from './rightbar.js';
import { ToolStack, LEFT_ICONS } from './toolstack.js';
import { MergeRequests } from './mr.js';
import { Settings } from './settings.js';
import { IdeVersion } from './self-update.js';
import { Build } from './build.js';
import { Debugger } from './debug.js';
import { Runs } from './run.js';
import { MavenPanel } from './maven-panel.js';
import { GradlePanel } from './gradle-panel.js';

const monaco = window.monaco;
const KM = monaco.KeyMod, KC = monaco.KeyCode;

async function boot() {
  registerLanguages();
  defineThemes();

  const project = await api.project();
  document.title = `${project.name} – Java Web IDE`;
  $('#project-name').textContent = project.name;
  $('#welcome-root').textContent = project.root;
  const recentProjects = [project.root, ...localGet('recentProjects', []).filter((p) => p !== project.root)].slice(0, 10);
  localSet('recentProjects', recentProjects);

  const ide = { project, theme: localGet('theme', 'dark'), toast };
  window.ide = ide; // handy for debugging
  // Embedded in a page of the same origin (the atf-web workspace, atf-workspace/): that page
  // offers hooks (ask a coordinator, open a shell) as window.__javaIdeHost.
  ide.host = (() => { try { return window.parent !== window ? window.parent.__javaIdeHost || null : null; } catch { return null; } })();
  if (ide.host) document.documentElement.dataset.embedded = '1';
  document.documentElement.dataset.theme = ide.theme;

  ide.socket = new Socket();
  ide.lsp = new LspClient(ide.socket);
  ide.dialogs = new Dialogs(ide);
  ide.settings = new Settings(ide);
  ide.version = new IdeVersion(ide);
  ide.editors = new Editors(ide);
  // inside atf-web: atf-web's theme (and again when it changes), not the IDE's own
  if (ide.host?.theme) {
    try {
      if (applyHostTheme(ide.host.theme())) {
        ide.themeFromHost = true;
        ide.host.onTheme?.(window, (t) => applyHostTheme(t));
      }
    } catch (e) { console.warn('atf-web theme', e); }
  }
  ide.intel = new Intel(ide);
  registerProviders(ide.intel);
  ide.bottom = new BottomPanel(ide);
  ide.git = new Git(ide);
  ide.build = new Build(ide);
  ide.debugger = new Debugger(ide);
  ide.runs = new Runs(ide);
  ide.tree = new ProjectTree(ide, $('#tree'));
  ide.structure = new StructureView(ide, $('#structure'));
  ide.endpoints = new EndpointsView(ide, $('#endpoints'), $('#endpoint-filter'));
  ide.right = new RightBar();
  ide.ai = new AI(ide);
  ide.mr = new MergeRequests(ide);
  // the Maven and Gradle windows, for the builds the folder has (Maven's also when it has neither)
  ide.updateBuildPanels = () => {
    const m = ide.maven?.projects, g = ide.gradle?.builds;
    if (!m || !g) return;
    ide.right.setAvailable('gradle', g.length > 0);
    ide.right.setAvailable('maven', m.length > 0 || !g.length);
  };
  ide.maven = new MavenPanel(ide);
  ide.gradle = new GradlePanel(ide);
  ide.right.restore();
  ide.actions = createActions(ide);

  // ------------------------------------------------------------ sidebar (toolstack.js)
  // before the stack: one view at a time (`sideView`)
  ide.side = new ToolStack({ stripe: $('#leftbar'), area: $('#sidebar'), split: $('#split-side'), key: 'sidePanes', initial: [localGet('sideView', 'project')] });
  const C1 = isMac ? '⌘' : 'Ctrl+';
  ide.side.add('project', { svg: LEFT_ICONS.project, label: 'Project', title: `Project (${C1}1)`, body: $('#view-project'), actions: () => ide.tree.actions() });
  ide.side.add('structure', { svg: LEFT_ICONS.structure, label: 'Structure', title: `Structure (${C1}7)`, body: $('#view-structure'), actions: () => ide.structure.actions(), onShow: () => ide.structure.load() });
  ide.side.add('endpoints', { svg: LEFT_ICONS.endpoints, label: 'Endpoints', title: `Spring Endpoints (${C1}8)`, body: $('#view-endpoints'), actions: () => ide.endpoints.actions(), onShow: () => { if (!ide.endpoints.list.length) ide.endpoints.load(); } });
  $('#side-bodies').remove();
  /** Shows a tool window on the left (the others stay as they are). */
  ide.showSide = (name) => ide.side.show(name);
  /** ⌘1, ⌘7, ⌘8: shows the window and goes into it; in it already: hides it (IntelliJ's way). */
  ide.toggleSide = (name, focus) => {
    if (ide.side.isShown(name) && ide.side.hasFocus(name)) { ide.side.toggle(name, false); ide.editors.editor.focus(); return; }
    ide.side.show(name);
    $(focus)?.focus();
  };
  splitter($('#split-side'), $('#sidebar'), { axis: 'x', min: 160, max: 700, key: 'sideWidth' });
  splitter($('#split-bottom'), $('#bottom'), { axis: 'y', min: 80, max: 900, invert: true, key: 'bottomHeight' });

  // ------------------------------------------------------------ toolbar
  $('#btn-project').onclick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (project.fixedRoot) { toast(project.root); return; } // fixed to its folder (embedded)
    contextMenu(r.left, r.bottom + 4, [
      { label: 'Open Folder…', run: () => ide.dialogs.openFolder() },
      '-',
      ...recentProjects.slice(1, 8).map((p) => ({ label: basename(p) + '  —  ' + p, run: async () => { await api.openProject(p); location.reload(); } })),
    ]);
  };
  $('#btn-back').onclick = () => ide.editors.goBack();
  $('#btn-forward').onclick = () => ide.editors.goForward();
  // the mouse's back / forward buttons: Navigate Back / Forward (not the browser's history,
  // which would leave the IDE)
  for (const type of ['mousedown', 'mouseup', 'auxclick']) {
    window.addEventListener(type, (e) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      e.stopPropagation();
      if (type === 'mouseup') (e.button === 3 ? ide.editors.goBack() : ide.editors.goForward());
    }, true);
  }
  $('#btn-find').onclick = () => ide.dialogs.findInFiles();
  $('#btn-search').onclick = () => ide.dialogs.searchEverywhere();
  $('#btn-help').onclick = () => ide.dialogs.shortcuts();
  $('#btn-settings').onclick = () => ide.settings.open();
  if (ide.themeFromHost) { $('#btn-theme').hidden = true; }
  $('#btn-theme').onclick = () => {
    ide.theme = ide.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = ide.theme;
    monaco.editor.setTheme(ide.theme === 'light' ? 'ide-light' : 'ide-dark');
    localSet('theme', ide.theme);
  };
  const updateNavButtons = () => { $('#btn-back').disabled = !ide.editors.back.length; $('#btn-forward').disabled = !ide.editors.fwd.length; };

  // ------------------------------------------------------------ editor events
  const saveSession = debounce(() => {
    localSet('session:' + project.root, { tabs: ide.editors.tabs.filter((t) => t.rel).map((t) => t.rel), active: ide.editors.active?.rel });
  }, 300);
  ide.editors.on('tabs', () => { saveSession(); ide.tree.markActive(); updateNavButtons(); });
  ide.editors.on('active', (tab) => {
    if (tab && tab.rel != null && ide.tree.autoscroll) ide.tree.reveal(tab.rel);
    updateStatus();
    renderBreadcrumbs();
  });
  ide.editors.on('navigate', updateNavButtons);
  ide.editors.on('cursor', () => { if ($('#btn-back').disabled === !!ide.editors.back.length) updateNavButtons(); });
  ide.editors.on('cursor', debounce(() => { updateStatus(); renderBreadcrumbs(); }, 60));
  ide.editors.on('saved', () => ide.tree.render());

  // ------------------------------------------------------------ socket events
  ide.socket.on('fs', ({ changes }) => {
    ide.dialogs.invalidateFiles();
    ide.tree.onFsChanges(changes);
    for (const c of changes) if (!c.dir) ide.editors.externalChange(c.path, c.kind);
    if (changes.some((c) => /\.(java|groovy)$/.test(c.path))) { ide.endpoints.reload(); }
  });
  ide.socket.on('projectChanged', () => location.reload());
  ide.socket.on('index', (st) => {
    const el = $('#sb-index');
    if (st.running) el.textContent = `Indexing ${st.done}/${st.total}…`;
    else if (st.stats) el.textContent = `Index: ${st.stats.types} types · ${st.stats.files} files`;
    el.title = 'Built-in Java/Groovy index (navigation, usages, completion fallback)';
    if (!st.running && ide.side.isShown('endpoints')) ide.endpoints.load();
  });
  ide.socket.on('lspMessage', (m) => toast(m.message, m.level === 1 ? 'error' : 'warn', 6000));
  ide.socket.on('close', () => setMsg('Disconnected from server – reconnecting…'));
  ide.socket.on('open', () => setMsg(''));
  ide.lsp.on('status', renderLspStatus);
  ide.lsp.on('ready', () => { ide.structure.load(); toast(`${ide.lsp.status.title || 'Language server'} ready`); });
  ide.socket.on('lspActivity', debounce(({ text }) => setMsg(text || ''), 100));
  ide.lsp.on('diagnostics', debounce(() => ide.bottom.renderProblems(), 300));
  ide.lsp.on('progress', debounce((p) => { if (p.value && p.value.kind !== 'end') setMsg(`${p.value.title || ''} ${p.value.message || ''}`.trim()); else setMsg(''); }, 100));
  ide.lsp.on('message', (m) => { if (m.type <= 2) toast(m.message, m.type === 1 ? 'error' : 'warn', 6000); });
  ide.lsp.on('applyEdit', async (edit, reply) => { try { await ide.intel.applyWorkspaceEdit(edit); reply(true); } catch { reply(false); } });

  function setMsg(t) { $('#sb-msg').textContent = t; }
  function renderLspStatus(st) {
    const el = $('#sb-lsp');
    el.className = 'sb-item ' + (st.state || '');
    const who = st.server || 'Java';
    const label = `${who}: ${{ ready: 'ready', starting: 'starting', error: 'error', unavailable: 'no LSP', stopped: 'stopped' }[st.state] || '…'}`;
    el.querySelector('.txt').textContent = label + (st.state === 'starting' && st.message ? ` – ${st.message}` : '');
    el.title = `${st.title || 'Language server'}${st.version ? ' · ' + st.version : ''}\n${st.state}: ${st.message || ''}`
      + (st.languages?.length ? `\nfiles: ${st.languages.join(', ')}` : '') + (st.why ? `\n${st.why}` : '') + (st.java ? `\nruns on Java ${st.java}` : '')
      + (st.launcher ? `\nlauncher: ${st.launcher}` : '')
      + (st.lombok ? `\nLombok ${st.lombok}` : st.lombokMissing ? '\nThe project uses Lombok, but no Lombok jar was found: build it once (mvn / gradle) or set LOMBOK_JAR' : '');
    el.classList.toggle('warn-lombok', !!st.lombokMissing);
  }
  $('#sb-lsp').onclick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const st = ide.lsp.status || {};
    contextMenu(r.left, r.top - 120, [
      { label: `Status: ${st.state || '?'} ${st.message ? '– ' + st.message.slice(0, 60) : ''}`, run: () => toast(st.message || st.state || 'unknown') },
      '-',
      { label: st.state === 'ready' || st.state === 'starting' ? 'Restart Language Server' : 'Start Language Server', run: () => api.post('/api/lsp/restart') },
      st.server === 'cafebabe'
        ? { label: 'Import the Maven Project Again', run: () => api.post('/api/lsp/clean') }
        : { label: 'Clean Workspace & Restart', run: async () => { if (await ide.dialogs.confirm('Delete the jdtls workspace cache (project import metadata) and restart?\nSources are not touched.', 'Clean & Restart')) api.post('/api/lsp/clean'); } },
      '-',
      { label: 'Language Server Settings…', run: () => ide.settings.open() },
    ]);
  };

  function updateStatus() {
    const ed = ide.editors.editor;
    const tab = ide.editors.active;
    const pos = ed.getPosition();
    $('#sb-pos').textContent = tab && pos ? `${pos.lineNumber}:${pos.column}` : '';
    $('#sb-lang').textContent = tab ? tab.model.getLanguageId() : '';
    $('#sb-ro').textContent = tab && tab.readOnly ? 'read-only' : '';
  }

  function renderBreadcrumbs() {
    const bc = $('#breadcrumbs');
    bc.innerHTML = '';
    const tab = ide.editors.active;
    if (!tab) return;
    const parts = tab.rel != null ? tab.rel.split('/') : [basename(tab.uri.path)];
    // shorten long package paths: show module + ... + file
    const n = parts.length;
    const idxs = n > 6 ? [0, 1, -1, n - 3, n - 2, n - 1] : parts.map((_, i) => i);
    idxs.forEach((pi, i) => {
      if (i) bc.append(h('span', { class: 'sep' }, '›'));
      const full = pi < 0 ? null : parts.slice(0, pi + 1).join('/');
      bc.append(h('span', { class: 'crumb', onclick: () => full && tab.rel != null && ide.tree.reveal(full, { focus: true }) }, pi < 0 ? '…' : parts[pi]));
    });
    const pos = ide.editors.editor.getPosition();
    if (!pos) return;
    const chain = [];
    const walk = (list) => { for (const s of list) if (s.range.containsPosition(pos)) { chain.push(s); walk(s.children || []); break; } };
    walk(ide.structure.syms || []);
    for (const s of chain) {
      bc.append(h('span', { class: 'sep' }, '›'));
      bc.append(h('span', { class: 'crumb', onclick: () => ide.editors.open(tab.uri, { selection: s.selection, noHistory: true }) }, symIcon(s.kind), s.name));
    }
  }

  // ------------------------------------------------------------ keyboard
  installKeys(ide);

  // ------------------------------------------------------------ start
  ide.side.restore();
  await ide.tree.init();
  renderLspStatus(project.lsp || {});
  const session = localGet('session:' + project.root, null);
  if (session && session.tabs) {
    for (const rel of session.tabs) await ide.editors.open(rel, { noHistory: true, focus: false }).catch(() => {});
    if (session.active) await ide.editors.open(session.active, { noHistory: true });
  }
  ide.editors.back = []; ide.editors.fwd = [];
  updateNavButtons();
  ide.git.load();

  // what the embedding page may call (same origin): open a file, ask what is shown
  window.ideBridge = {
    project,
    open: (rel, opts = {}) => ide.editors.open(rel, opts),
    active: () => {
      const t = ide.editors.active;
      if (!t || t.rel == null) return null;
      const s = ide.editors.editor.getSelection();
      return { rel: t.rel, line: s ? s.startLineNumber : 1, endLine: s ? s.endLineNumber : 1, selection: s && !s.isEmpty() ? t.model.getValueInRange(s) : '' };
    },
  };
  ide.host?.ready?.(window, window.ideBridge);
}

// The selection (or the line) with where it is, and a question, to the coordinator of the
// plan the embedding page shows (atf-web: atf.askCoordinator).
async function askCoordinator(ide) {
  const t = ide.editors.active;
  if (!t || t.rel == null) { ide.toast('Open a file of the project first'); return; }
  const sel = ide.editors.editor.getSelection();
  const from = sel.startLineNumber, to = sel.isEmpty() ? from : sel.endLineNumber;
  const question = await ide.dialogs.prompt('Ask the ATF Coordinator', `Your question about ${t.rel}:${from}${to !== from ? '-' + to : ''}`);
  if (!question) return;
  const code = sel.isEmpty() ? t.model.getLineContent(from) : t.model.getValueInRange(sel);
  const lang = t.model.getLanguageId();
  const text = `${question}\n\nIn ${ide.project.root}/${t.rel}, lines ${from}-${to}:\n\`\`\`${lang}\n${code}\n\`\`\``;
  const ok = await ide.host.ask?.(window, text);
  if (!ok) ide.toast('No coordinator to ask: start one for this plan in the cockpit', 'error');
}

// ====================================================================== actions
function createActions(ide) {
  const ed = () => ide.editors.editor;
  const withEditor = (fn) => () => { const e = ed(); const m = e.getModel(); const p = e.getPosition(); if (m && p) fn(m, p, e); };
  // Monaco contributes some commands (go to definition, peek, organize imports …)
  // as global commands, which editor.trigger() cannot reach – use the command service.
  const trigger = (id) => () => {
    const e = ed();
    e.focus();
    if (e.getAction(id)) return e.getAction(id).run();
    if (e._commandService) return e._commandService.executeCommand(id);
    return e.trigger('ide', id, null);
  };
  const navigate = (title, find) => withEditor(async (m, p) => {
    const locs = await find(m, p);
    if (!locs.length) { ide.toast(`No ${title.toLowerCase()} found`); return; }
    if (locs.length === 1) { await ide.editors.open(locs[0].uri, { selection: locs[0].range }); return; }
    ide.dialogs.locationsPopup(locs.usages ? 'Usages' : title, locs);
  });
  // IntelliJ: ⌘B on a declaration shows its usages
  const declarationOrUsages = async (m, p) => {
    const locs = await ide.intel.definition(m, p);
    const self = locs.length === 1 && locs[0].uri.toString() === m.uri.toString() && locs[0].range.startLineNumber === p.lineNumber &&
      locs[0].range.startColumn <= p.column && locs[0].range.endColumn >= p.column;
    if (!self) return locs;
    const r = await ide.intel.references(m, p, { includeDeclaration: false });
    const usages = r.refs.map((x) => ({ uri: x.uri, range: x.range }));
    usages.usages = true;
    return usages;
  };
  const C = isMac ? '⌘' : 'Ctrl+';
  const A = isMac ? '⌥' : 'Alt+';
  const S = isMac ? '⇧' : 'Shift+';
  const Ct = isMac ? '⌃' : 'Ctrl+';
  const list = [
    // global
    { id: 'searchEverywhere', label: 'Search Everywhere', key: `${S}${S}`, run: () => ide.dialogs.searchEverywhere('all') },
    { id: 'gotoClass', label: 'Go to Class…', key: `${C}O`, global: { mod: true, code: 'KeyO' }, run: () => ide.dialogs.searchEverywhere('classes') },
    { id: 'gotoFile', label: 'Go to File…', key: `${S}${C}O`, global: { mod: true, shift: true, code: 'KeyO' }, run: () => ide.dialogs.searchEverywhere('files') },
    { id: 'gotoSymbol', label: 'Go to Symbol…', key: `${A}${C}O`, global: { mod: true, alt: true, code: 'KeyO' }, run: () => ide.dialogs.searchEverywhere('symbols') },
    { id: 'findAction', label: 'Find Action…', key: `${S}${C}A`, global: { mod: true, shift: true, code: 'KeyA' }, run: () => ide.dialogs.searchEverywhere('actions') },
    { id: 'recentFiles', label: 'Recent Files', key: `${C}E`, global: { mod: true, code: 'KeyE' }, run: () => ide.dialogs.recentFiles() },
    { id: 'findInFiles', label: 'Find in Files…', key: `${S}${C}F`, global: { mod: true, shift: true, code: 'KeyF' }, run: () => ide.dialogs.findInFiles() },
    { id: 'save', label: 'Save', key: `${C}S`, global: { mod: true, code: 'KeyS' }, run: () => ide.editors.save() },
    { id: 'saveAll', label: 'Save All', key: `${A}${C}S`, global: { mod: true, alt: true, code: 'KeyS' }, run: () => ide.editors.saveAll() },
    { id: 'closeTab', label: 'Close Tab', key: `${A}W`, global: { alt: true, code: 'KeyW' }, run: () => ide.editors.close(ide.editors.shown || ide.editors.active) },
    { id: 'closeOthers', label: 'Close Other Tabs', run: () => { const t = ide.editors.shown || ide.editors.active; if (t) ide.editors.closeOthers(t); } },
    { id: 'nextTab', label: 'Next Tab', key: `${A}${S}→`, global: { alt: true, shift: true, code: 'ArrowRight' }, run: () => ide.editors.nextTab(1) },
    { id: 'prevTab', label: 'Previous Tab', key: `${A}${S}←`, global: { alt: true, shift: true, code: 'ArrowLeft' }, run: () => ide.editors.nextTab(-1) },
    { id: 'back', label: 'Navigate Back', key: `${C}[`, global: { mod: true, code: 'BracketLeft' }, run: () => ide.editors.goBack() },
    { id: 'forward', label: 'Navigate Forward', key: `${C}]`, global: { mod: true, code: 'BracketRight' }, run: () => ide.editors.goForward() },
    { id: 'projectView', label: 'Project View', key: `${C}1`, global: { mod: true, code: 'Digit1' }, run: () => ide.toggleSide('project', '#tree') },
    { id: 'structureView', label: 'Structure View', key: `${C}7`, global: { mod: true, code: 'Digit7' }, run: () => ide.toggleSide('structure', '#structure') },
    { id: 'endpointsView', label: 'Spring Endpoints', key: `${C}8`, global: { mod: true, code: 'Digit8' }, run: () => ide.toggleSide('endpoints', '#endpoint-filter') },
    { id: 'hideSide', label: 'Hide All Tool Windows on the Left', run: () => ide.side.hideAll() },
    { id: 'hideRight', label: 'Hide All Tool Windows on the Right', run: () => ide.right.hideAll() },
    { id: 'findView', label: 'Find Tool Window', key: `${C}3`, global: { mod: true, code: 'Digit3' }, run: () => ide.bottom.toggle('find') },
    { id: 'problemsView', label: 'Problems', key: `${C}6`, global: { mod: true, code: 'Digit6' }, run: () => ide.bottom.toggle('problems') },
    { id: 'hideBottom', label: 'Hide Tool Window', key: `${S}Esc`, global: { shift: true, code: 'Escape' }, run: () => ide.bottom.hide() },
    { id: 'selectInProject', label: 'Select Opened File in Project View', key: `${A}F1`, global: { alt: true, code: 'F1' }, run: () => ide.editors.active?.rel != null && ide.tree.reveal(ide.editors.active.rel, { focus: true }) },
    // git (git.js)
    { id: 'gitCommit', label: 'Git: Commit…', key: `${C}K`, global: { mod: true, code: 'KeyK' }, run: () => ide.git.showCommit() },
    { id: 'gitPush', label: 'Git: Push', key: `${S}${C}K`, global: { mod: true, shift: true, code: 'KeyK' }, run: () => ide.git.push() },
    { id: 'gitPull', label: 'Git: Update Project (Pull)…', run: () => ide.git.pull() },
    // Maven (build.js)
    { id: 'mavenCompile', label: 'Build: Compile (Check Main and Test Code)', key: `${C}F9`, global: { mod: true, code: 'F9' }, run: () => ide.build.compile() },
    { id: 'mavenTestAll', label: 'Build: Run All Tests', run: () => ide.build.runAll() },
    { id: 'mavenTestAllIt', label: 'Build: Run All Tests incl. Integration Tests', run: () => ide.build.runAllWithIntegration() },
    { id: 'runTestAtCursor', label: 'Maven: Run Test at Cursor', key: `${Ct}${S}R`, editor: [KM.WinCtrl | KM.Shift | KC.KeyR], run: () => ide.build.runAtCursor() },
    { id: 'runFileTests', label: 'Maven: Run Tests in This File', run: () => ide.build.runFileTests() },
    { id: 'mavenRerun', label: 'Build: Run Again', key: `${S}${C}F9`, global: { mod: true, shift: true, code: 'F9' }, run: () => ide.build.rerun() },
    { id: 'mavenRerunFailed', label: 'Build: Run Failed Tests Again', run: () => ide.build.rerunFailed() },
    { id: 'mavenStop', label: 'Build: Stop', run: () => ide.build.stop() },
    { id: 'mavenView', label: 'Build Tool Window (Maven and Gradle Runs, Test Results)', key: `${C}4`, global: { mod: true, code: 'Digit4' }, run: () => ide.bottom.toggle('maven') },
    { id: 'mavenPanel', label: 'Maven: Projects, Lifecycle, Profiles', run: () => ide.right.toggle('maven') },
    { id: 'mavenGoal', label: 'Maven: Run Maven Goal…', run: () => ide.maven.goalDialog() },
    { id: 'gradlePanel', label: 'Gradle: Projects and Tasks', run: () => ide.right.toggle('gradle') },
    { id: 'gradleTask', label: 'Gradle: Run Gradle Task…', run: () => ide.gradle.taskDialog() },
    { id: 'mavenReload', label: 'Maven: Reload All Maven Projects', run: () => ide.maven.reload() },
    { id: 'mavenOffline', label: 'Maven: Toggle Offline Mode', run: () => ide.maven.setOpt('offline', !ide.build.opts.offline) },
    { id: 'mavenSkipTests', label: 'Maven: Toggle Skip Tests', run: () => ide.maven.setOpt('skipTests', !ide.build.opts.skipTests) },
    // run and debug (run.js, debug.js)
    { id: 'runConfig', label: 'Run: Run Configuration', run: () => ide.runs.runSelected(false) },
    { id: 'debugConfig', label: 'Debug: Debug Configuration', run: () => ide.runs.runSelected(true) },
    { id: 'runEdit', label: 'Run: Edit Configurations…', run: () => ide.runs.editConfigs() },
    { id: 'runStop', label: 'Run: Stop', run: () => ide.runs.stopCurrent() },
    { id: 'runView', label: 'Run Tool Window', run: () => ide.bottom.toggle('run') },
    { id: 'debugView', label: 'Debug Tool Window', key: `${C}5`, global: { mod: true, code: 'Digit5' }, run: () => ide.bottom.toggle('debug') },
    { id: 'toggleBreakpoint', label: 'Debug: Toggle Breakpoint', key: `${C}F8`, editor: [KM.CtrlCmd | KC.F8], run: () => ide.debugger.toggleAtCursor() },
    { id: 'debugTestAtCursor', label: 'Debug: Debug Test at Cursor', run: () => ide.build.runAtCursor(true) },
    { id: 'debugResume', label: 'Debug: Resume (F9)', run: () => ide.debugger.resume() },
    { id: 'debugStepOver', label: 'Debug: Step Over (F8)', run: () => ide.debugger.stepOver() },
    { id: 'debugStepInto', label: 'Debug: Step Into (F7)', run: () => ide.debugger.stepInto() },
    { id: 'debugStepOut', label: 'Debug: Step Out (⇧F8)', run: () => ide.debugger.stepOut() },
    { id: 'debugPause', label: 'Debug: Pause', run: () => ide.debugger.pause() },
    { id: 'debugStop', label: 'Debug: Stop', run: () => ide.debugger.stopSession() },
    { id: 'gitFetch', label: 'Git: Fetch', run: () => ide.git.fetch() },
    { id: 'gitBranches', label: 'Git: Branches…', run: () => ide.git.branchesPopup() },
    { id: 'gitNewBranch', label: 'Git: New Branch…', run: () => ide.git.newBranch() },
    { id: 'gitCompare', label: 'Git: Compare Branches, Tags or Commits…', run: () => ide.git.compareDialog() },
    { id: 'gitLocalDiff', label: 'Git: Show Local Changes as Diff', run: () => ide.git.compare('HEAD') },
    { id: 'gitFileHistory', label: 'Git: Show History for Current File', run: () => { const t = ide.editors.active; if (t?.rel != null) ide.git.historyOfFile(t.rel); } },
    { id: 'gitFileDiff', label: 'Git: Compare Current File with Branch…', run: () => { const t = ide.editors.active; if (t?.rel != null) ide.git.compareFileWith(t.rel); } },
    { id: 'gitWorktrees', label: 'Git: Worktrees…', run: () => ide.git.worktreesDialog() },
    { id: 'gitRollback', label: 'Git: Rollback…', key: `${A}${C}Z`, global: { mod: true, alt: true, code: 'KeyZ' }, run: () => {
      // the files selected in the project tree when it has the focus, else the file in the editor
      const inTree = document.activeElement && ide.tree.el.contains(document.activeElement);
      const rels = inTree ? ide.tree.selection() : ide.editors.active?.rel != null ? [ide.editors.active.rel] : [];
      const files = rels.flatMap((r) => (ide.git.canRollback(r) ? [r] : ide.git.changedUnder(r)));
      if (!files.length) return toast('Nothing to roll back here');
      ide.git.rollbackRel([...new Set(files)]);
    } },
    { id: 'gitShowDiff', label: 'Git: Show Diff of Current File', run: () => { const t = ide.editors.active; if (t?.rel != null) ide.git.diffOfRel(t.rel); } },
    { id: 'compareClipboard', label: 'Compare with Clipboard', run: () => { const t = ide.editors.active; if (t?.rel != null) ide.git.compareWithClipboard(t.rel); } },
    { id: 'compareWith', label: 'Compare Current File With…', run: () => { const t = ide.editors.active; if (t?.rel != null) ide.git.compareFileWithPicked(t.rel); } },
    // AI (ai.js): the chat on the right, a question in the code
    { id: 'aiChat', label: 'AI Chat', key: `${S}${C}I`, global: { mod: true, shift: true, code: 'KeyI' }, run: () => ide.ai.toggle() },
    { id: 'aiNewChat', label: 'AI: New Chat', run: () => { ide.ai.toggle(true); ide.ai.newChat(); } },
    { id: 'aiAsk', label: 'AI: Ask About This…', key: `${C}I`, editor: [KM.CtrlCmd | KC.KeyI], run: () => ide.ai.inlineAsk() },
    { id: 'aiAddSelection', label: 'AI: Add Selection to Chat', run: () => ide.ai.addSelection() },
    ...(ide.project.fixedRoot ? [] : [{ id: 'openFolder', label: 'Open Folder…', run: () => ide.dialogs.openFolder() }]),
    // embedded in atf-web: its coordinator and terminals
    ...(ide.host ? [
      { id: 'askCoordinator', label: 'Ask the ATF Coordinator About This…', key: `${Ct}${A}A`, editor: [KM.WinCtrl | KM.Alt | KC.KeyA], run: () => askCoordinator(ide) },
      { id: 'shellHere', label: 'Open Terminal in This File’s Folder', key: `${A}F12`, global: { alt: true, code: 'F12' }, run: () => ide.host.shell?.(window, ide.editors.active?.rel ?? '') },
    ] : []),
    { id: 'shortcuts', label: 'Keyboard Shortcuts', run: () => ide.dialogs.shortcuts() },
    { id: 'restartLsp', label: 'Restart Java Language Server', run: () => api.post('/api/lsp/restart') },
    // editor
    { id: 'gotoDeclaration', label: 'Go to Declaration or Usages', key: `${C}B`, editor: [KM.CtrlCmd | KC.KeyB], run: navigate('Declarations', declarationOrUsages) },
    { id: 'gotoImplementation', label: 'Go to Implementation(s)', key: `${A}${C}B`, editor: [KM.CtrlCmd | KM.Alt | KC.KeyB], run: navigate('Implementations', (m, p) => ide.intel.implementations(m, p)) },
    { id: 'peekDefinition', label: 'Quick Definition', key: `${A}Space`, editor: [KM.Alt | KC.Space], run: trigger('editor.action.peekDefinition') },
    { id: 'findUsages', label: 'Find Usages', key: `${A}F7`, editor: [KM.Alt | KC.F7], run: withEditor((m, p) => ide.bottom.findUsages(m, p)) },
    { id: 'showUsages', label: 'Show Usages (popup)', key: `${A}${C}F7`, editor: [KM.CtrlCmd | KM.Alt | KC.F7], run: navigate('Usages', async (m, p) => (await ide.intel.references(m, p, { includeDeclaration: false })).refs.map((x) => ({ uri: x.uri, range: x.range }))) },
    { id: 'peekUsages', label: 'Peek Usages (inline)', key: `${S}F12`, run: trigger('editor.action.referenceSearch.trigger') },
    { id: 'callHierarchy', label: 'Call Hierarchy', key: `${Ct}${A}H`, editor: [KM.WinCtrl | KM.Alt | KC.KeyH], run: withEditor((m, p) => ide.bottom.callHierarchy(m, p, 'incoming')) },
    { id: 'calleeHierarchy', label: 'Callee Hierarchy', run: withEditor((m, p) => ide.bottom.callHierarchy(m, p, 'outgoing')) },
    { id: 'typeHierarchy', label: 'Type Hierarchy', key: `${Ct}H`, editor: [KM.WinCtrl | KC.KeyH], run: withEditor((m, p) => ide.bottom.typeHierarchy(m, p)) },
    { id: 'fileStructure', label: 'File Structure', key: `${C}F12`, editor: [KM.CtrlCmd | KC.F12], run: trigger('editor.action.quickOutline') },
    { id: 'rename', label: 'Rename…', key: `${S}F6`, editor: [KM.Shift | KC.F6], run: trigger('editor.action.rename') },
    { id: 'reformat', label: 'Reformat Code', key: `${A}${C}L`, editor: [KM.CtrlCmd | KM.Alt | KC.KeyL], run: trigger('editor.action.formatDocument') },
    { id: 'optimizeImports', label: 'Optimize Imports', key: `${Ct}${A}O`, editor: [KM.WinCtrl | KM.Alt | KC.KeyO], run: trigger('editor.action.organizeImports') },
    { id: 'quickFix', label: 'Show Context Actions', key: `${A}⏎`, editor: [KM.Alt | KC.Enter], run: trigger('editor.action.quickFix') },
    { id: 'paramInfo', label: 'Parameter Info', key: `${C}P`, editor: [KM.CtrlCmd | KC.KeyP], run: trigger('editor.action.triggerParameterHints') },
    { id: 'duplicateLine', label: 'Duplicate Line', key: `${C}D`, editor: [KM.CtrlCmd | KC.KeyD], run: trigger('editor.action.copyLinesDownAction') },
    { id: 'deleteLine', label: 'Delete Line', key: `${C}⌫`, editor: [KM.CtrlCmd | KC.Backspace], run: trigger('editor.action.deleteLines') },
    { id: 'moveLineUp', label: 'Move Line Up', key: `${S}${C}↑`, editor: [KM.CtrlCmd | KM.Shift | KC.UpArrow], run: trigger('editor.action.moveLinesUpAction') },
    { id: 'moveLineDown', label: 'Move Line Down', key: `${S}${C}↓`, editor: [KM.CtrlCmd | KM.Shift | KC.DownArrow], run: trigger('editor.action.moveLinesDownAction') },
    { id: 'expandSelection', label: 'Extend Selection', key: `${A}↑`, editor: [KM.Alt | KC.UpArrow], run: trigger('editor.action.smartSelect.expand') },
    { id: 'shrinkSelection', label: 'Shrink Selection', key: `${A}↓`, editor: [KM.Alt | KC.DownArrow], run: trigger('editor.action.smartSelect.shrink') },
    { id: 'gotoLine', label: 'Go to Line…', key: `${C}L`, editor: [KM.CtrlCmd | KC.KeyL], run: trigger('editor.action.gotoLine') },
    { id: 'commentLine', label: 'Comment with Line Comment', key: `${C}/`, run: trigger('editor.action.commentLine') },
    { id: 'completion', label: 'Basic Completion', key: `${Ct}Space`, run: trigger('editor.action.triggerSuggest') },
  ];
  // editor actions (also appear in Monaco's context menu / F1 palette)
  const e = ide.editors.editor;
  const menuGroups = { gotoDeclaration: 'navigation', findUsages: 'navigation', callHierarchy: 'navigation', typeHierarchy: 'navigation', gotoImplementation: 'navigation' };
  for (const a of list) {
    if (!a.editor) continue;
    e.addAction({
      id: 'ide.' + a.id, label: a.label, keybindings: a.editor,
      contextMenuGroupId: menuGroups[a.id] ? '0_ide' : undefined,
      contextMenuOrder: Object.keys(menuGroups).indexOf(a.id),
      run: () => a.run(),
    });
  }
  // in the editor's context menu, as in IntelliJ
  e.addAction({ id: 'ide.runTestMenu', label: 'Maven: Run Test at Cursor', contextMenuGroupId: '7_run', contextMenuOrder: 0, run: () => ide.build.runAtCursor() });
  e.addAction({ id: 'ide.aiAskMenu', label: 'AI: Ask About This…', contextMenuGroupId: '8_ai', contextMenuOrder: 0, run: () => ide.ai.inlineAsk() });
  e.addAction({ id: 'ide.aiAddSelection', label: 'AI: Add Selection to Chat', contextMenuGroupId: '8_ai', contextMenuOrder: 1, run: () => ide.ai.addSelection() });
  e.addAction({ id: 'ide.compareClipboard', label: 'Compare with Clipboard', contextMenuGroupId: '9_compare', run: () => list.find((x) => x.id === 'compareClipboard').run() });
  e.addAction({ id: 'ide.gitShowDiff', label: 'Git: Show Diff', contextMenuGroupId: '9_compare', contextMenuOrder: 1, precondition: undefined, run: () => list.find((x) => x.id === 'gitShowDiff').run() });
  e.addAction({ id: 'ide.gitRollback', label: 'Git: Rollback…', contextMenuGroupId: '9_compare', contextMenuOrder: 2, run: () => list.find((x) => x.id === 'gitRollback').run() });
  return { list: () => list, byId: (id) => list.find((x) => x.id === id) };
}

function installKeys(ide) {
  const actions = ide.actions.list().filter((a) => a.global);
  let lastShift = 0;
  window.addEventListener('keydown', (e) => {
    // double shift = Search Everywhere
    if (e.key === 'Shift' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = Date.now();
      if (now - lastShift < 350) { lastShift = 0; e.preventDefault(); if (!ide.dialogs.isOpen) ide.dialogs.searchEverywhere(); return; }
      lastShift = now;
      return;
    }
    if (e.key !== 'Shift') lastShift = 0;
    if (ide.dialogs.isOpen) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    for (const a of actions) {
      const g = a.global;
      if (e.code !== g.code) continue;
      if (!!g.mod !== mod || !!g.shift !== e.shiftKey || !!g.alt !== e.altKey) continue;
      if (!isMac && e.metaKey) continue;
      e.preventDefault();
      e.stopPropagation();
      a.run();
      return;
    }
  }, true);
  window.addEventListener('keyup', (e) => { if (e.key !== 'Shift') lastShift = 0; });
}

boot().catch((e) => {
  console.error(e);
  document.body.innerHTML = `<pre style="padding:20px;color:#f66">Failed to start: ${e.message}</pre>`;
});
