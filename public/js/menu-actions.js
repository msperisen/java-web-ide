// The context menus' actions (contexts.js): what each menu of the IDE offers, as actions with an
// id, so that Find Action finds them, the Keymap gives them keys, and the menus show those keys.
// A new item of a menu goes here (and into its context's `menu`), not into the panel's code.
//
// Lists to pick from (chats, models, recent projects, branches) are no actions: they stay
// contextMenu() calls where they are.

import { api } from './api.js';
import { toast, basename, dirname, copyText } from './util.js';
import { packageFor } from './tree.js';

const TEST_FILE = /(^|\/)src\/(test|integrationTest)\/.*\.(java|groovy)$/;
const copy = async (text) => { if (!(await copyText(text))) toast('The browser did not allow copying', 'error'); };
const el = (id) => () => document.getElementById(id);
const inFolder = (dir) => (dir === '.' ? '' : dir);
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Defines the contexts (ide.ctx) and returns their actions. */
export function menuActions(ide) {
  const { ctx, git, build, tree, editors } = ide;
  const dbg = ide.debugger;

  // ------------------------------------------------------------------ files: the tree's, a tab's, the editor's
  const tabTarget = (t = editors.shown || editors.active) => (t ? { from: 'tab', tab: t, rel: t.rel, rels: t.rel != null ? [t.rel] : [], dir: false } : null);
  const file = (t) => t.rel != null && !t.dir;
  const rollbackable = (t) => (t.dir ? git.changedUnder(t.rel) : t.rels.filter((r) => git.canRollback(r)));
  const diffable = (t) => file(t) && !!git.statusByRel.get(t.rel) && git.statusByRel.get(t.rel) !== 'untracked';
  ctx.define('tree', {
    label: 'a file or folder in the Project view', root: el('view-project'), target: () => tree.target(), describe: (t) => basename(t.rel) || ide.project.name,
    menu: ['treeRunTests', { id: 'mavenTestAllIt', if: (t) => t.rel === '' }, { id: 'mavenCompile', if: (t) => t.dir, text: () => 'Maven: Compile' }, '-',
      'gitShowDiff', 'gitRollback', 'gitFileHistory', '-', 'treeCompare', 'compareClipboard', '-',
      'newJavaClass', 'newGroovyClass', 'newFile', 'newDirectory', '-', 'treeRename', 'treeDelete', '-',
      'findInDirectory', 'copyPath', 'copyRelativePath', 'treeCollapse'],
  });
  ctx.define('tab', {
    label: 'an editor tab', always: true, target: () => tabTarget(), describe: (t) => t.tab.title,
    menu: ['closeTab', 'closeOthers', 'closeAllTabs', 'keepDiff', '-', 'selectInProject', 'copyPath', 'copyRelativePath'],
  });
  ctx.define('file', { label: 'a file', always: true, target: () => { const t = tree.target() || tabTarget(); return t?.rel != null ? t : null; }, describe: (t) => basename(t.rel) || ide.project.name, menu: [] });
  ide.tabMenu = (e, t) => ide.openMenu(e, 'tab', tabTarget(t));

  // ------------------------------------------------------------------ the debugger
  ctx.define('debugVar', {
    label: 'a variable (in the Debug window, or the cursor on a name in the code, while the program is stopped)', root: el('bview-debug'),
    target: () => (ctx.cur?.id === 'debugVar' ? null : dbg.codeTarget({ focused: true })), resolve: (t) => dbg.live(t), describe: (t) => t.expr || t.node?.name,
    menu: ['debugSetValue', '-', 'debugCopyValue', 'debugCopyName', 'debugCopyPath', '-', 'debugAddWatch', 'debugRemoveWatch'],
  });

  // ------------------------------------------------------------------ test results, runs, build projects, git
  ctx.define('test', {
    label: 'a test in the Build window', root: el('bview-maven'), target: () => build.keyTarget(), describe: (t) => (t.tests ? t.tests[0].method || t.tests[0].className : ''),
    menu: ['testJump', '-', 'testRerun', 'testDebug', 'testCopyCommand', 'testCopyCommandCd'],
  });
  ctx.define('job', { label: 'the run in the Build window', root: el('bview-maven'), describe: (t) => t.label, menu: ['jobCopyCommand', 'jobCopyCommandCd', '-', { id: 'mavenRerun', if: () => !build.running, text: () => '▶ Run Again' }] });
  ctx.define('run', { label: 'a run in the Run window', root: el('bview-run'), resolve: (r) => ide.runs.runs.get(r.id), describe: (r) => r.name, menu: ['runRowStop', 'runRowRestart', 'runRowRemove'] });
  ctx.define('mavenProject', {
    label: 'a project in the Maven window', root: el('rightpanel'), describe: (p) => p.artifactId,
    menu: ['mavenGoalHere', 'mavenInstallHere', 'mavenTestsHere', '-', 'mavenOpenPom', 'mavenSelectPom', '-', 'mavenReload'],
  });
  ctx.define('gradleProject', {
    label: 'a project in the Gradle window', root: el('rightpanel'), describe: (t) => (t.project.path === ':' ? t.build.name : t.project.path),
    menu: ['gradleTaskHere', 'gradleBuildHere', 'gradleTestsHere', '-', 'gradleOpenFile', 'gradleOpenSettings', 'gradleSelectFile', '-', 'gradleReadTasks', 'gradleReload'],
  });
  // {path, rel (in the IDE's folder, or null), kind, diff(), history()?, rollback()?, root? (its
  // window, if not the bottom one), line?, here()? (whether it is in the checkout; says so if not)}
  ctx.define('change', {
    label: 'a changed file (in the Commit or Compare window, a merge request, or the diff)', root: (t) => t.root || el('bottom')(), target: () => git.diff.fileTarget(), describe: (t) => basename(t.path),
    menu: ['changeDiff', 'changeOpen', 'changeSelect', '-', 'changeHistory', 'changeRollback', '-', 'changeCopyPath', 'changeCopyRelativePath'],
  });
  const inTree = (t) => t.rel != null && t.kind !== 'deleted';
  const isHere = async (t) => !t.here || t.here();
  ctx.define('commit', {
    label: 'a commit in a history', root: el('bview-compare'), describe: (t) => t.commit.short,
    menu: ['commitChanges', 'commitCompareTree', 'commitCompareBranch', 'commitCheckout', 'commitBranch', 'commitWorktree', 'commitCopyHash'],
  });
  ctx.define('diffLine', { label: 'a line of a merge request’s diff', target: () => { const side = git.diff.commentSide(); return side && { side }; }, describe: () => 'this line', menu: ['diffComment'] });
  ctx.define('finding', {
    label: 'a finding of an AI review (in the Merge Requests window)', root: el('mrpanel'), describe: (t) => `F${t.n}`,
    menu: ['findingCopySelection', '-', 'findingCopy', 'findingCopyReference', '-', 'findingAsk'],
  });
  const pom = (p) => `${p.dir === '.' ? '' : p.dir + '/'}pom.xml`;
  const gdir = (t) => ide.gradle.dirOf(t.build, t.project);
  const gfile = (t) => t.project.buildFile || (t.project.path === ':' ? t.build.settings : null);

  return [
    // ---- files
    { id: 'gitShowDiff', label: 'Git: Show Diff', context: 'file', scope: 'global', enabled: diffable, run: (t) => git.diffOfRel(t.rel) },
    { id: 'gitRollback', label: 'Git: Rollback…', keys: 'Alt+Mod+Z', scope: 'global', context: 'file', enabled: (t) => rollbackable(t).length > 0,
      text: (t) => { const n = rollbackable(t).length; return t.dir ? `Git: Rollback ${plural(n, 'Changed File')}…` : n > 1 ? `Git: Rollback ${n} Files…` : 'Git: Rollback…'; },
      run: (t) => git.rollbackRel(rollbackable(t)) },
    { id: 'gitFileHistory', label: 'Git: Show History', context: 'file', scope: 'global', enabled: (t) => file(t) && !!git.repoOfRel(t.rel), run: (t) => git.historyOfFile(t.rel) },
    { id: 'gitFileDiff', label: 'Git: Compare File with Branch…', context: 'file', scope: 'global', enabled: file, run: (t) => git.compareFileWith(t.rel) },
    { id: 'compareWith', label: 'Compare File With…', context: 'file', scope: 'global', enabled: file, run: (t) => git.compareFileWithPicked(t.rel) },
    { id: 'compareClipboard', label: 'Compare with Clipboard', context: 'file', scope: 'global', enabled: file, run: (t) => git.compareWithClipboard(t.rel) },
    { id: 'copyPath', label: 'Copy Path', context: 'file', enabled: (t) => t.rel != null, run: (t) => copy(ide.project.root + (t.rel ? '/' + t.rel : '')) },
    { id: 'copyRelativePath', label: 'Copy Relative Path', context: 'file', enabled: (t) => t.rel != null, run: (t) => copy(t.rel) },
    { id: 'selectInProject', label: 'Select Opened File in Project View', text: () => 'Select in Project View', keys: 'Alt+F1', scope: 'global', context: 'tab', enabled: (t) => t.rel != null, run: (t) => tree.reveal(t.rel, { focus: true }) },
    // ---- tabs
    { id: 'closeTab', label: 'Close Tab', text: () => 'Close', keys: 'Alt+W', scope: 'global', context: 'tab', run: (t) => editors.close(t.tab) },
    { id: 'closeOthers', label: 'Close Other Tabs', scope: 'global', context: 'tab', run: (t) => editors.closeOthers(t.tab) },
    { id: 'closeAllTabs', label: 'Close All Tabs', scope: 'global', context: 'tab', run: () => editors.closeAll() },
    { id: 'keepDiff', label: 'Keep This Diff (the next one opens in a new tab)', context: 'tab', enabled: (t) => t.tab.kind === 'diff' && !!t.tab.reuse,
      run: ({ tab }) => { tab.reuse = false; tab.tooltip = (tab.tooltip || tab.title) + ' (kept)'; editors.renderTabs(); } },
    // ---- the project tree
    { id: 'treeRunTests', label: 'Project: Run Tests in Folder or File', context: 'tree', enabled: (t) => t.dir || TEST_FILE.test(t.rel),
      text: (t) => (t.rel === '' ? 'Maven: Run All Tests' : t.dir ? `Maven: Run Tests in '${basename(t.rel)}'` : `Maven: Run '${basename(t.rel).replace(/\.\w+$/, '')}'`),
      run: (t) => (t.rel === '' ? build.runAll() : build.runPath(t.rel)) },
    { id: 'treeCompare', label: 'Project: Compare Selected Files', keys: 'Mod+D', context: 'tree', enabled: (t) => t.files.length > 0 && !t.dir,
      text: ({ files: f }) => (f.length === 2 ? `Compare Files: ${basename(f[0])} ↔ ${basename(f[1])}` : f.length > 2 ? `${f.length} files selected: compare works on two` : 'Compare With…'), run: () => tree.compareSelected() },
    { id: 'newJavaClass', label: 'Project: New Java Class…', text: () => 'New Java Class…', context: 'tree', enabled: (t) => packageFor(tree.dirOf(t.node)) !== null, run: (t) => { const d = tree.dirOf(t.node); return tree.newClass(d, packageFor(d), 'java'); } },
    { id: 'newGroovyClass', label: 'Project: New Groovy Class…', text: () => 'New Groovy Class…', context: 'tree', enabled: (t) => packageFor(tree.dirOf(t.node)) !== null, run: (t) => { const d = tree.dirOf(t.node); return tree.newClass(d, packageFor(d), 'groovy'); } },
    { id: 'newFile', label: 'Project: New File…', text: () => 'New File…', context: 'tree', run: (t) => tree.newFile(tree.dirOf(t.node), false) },
    { id: 'newDirectory', label: 'Project: New Directory…', text: () => 'New Directory…', context: 'tree', run: (t) => tree.newFile(tree.dirOf(t.node), true) },
    { id: 'treeRename', label: 'Project: Rename File or Folder…', text: () => 'Rename…', keys: 'Shift+F6', context: 'tree', enabled: (t) => t.rel !== '', run: (t) => tree.renameNode(t.node) },
    { id: 'treeDelete', label: 'Project: Delete File or Folder…', text: () => 'Delete…', keys: 'Delete', context: 'tree', enabled: (t) => t.rel !== '', run: (t) => tree.deleteNode(t.node) },
    { id: 'findInDirectory', label: 'Project: Find in Directory…', text: () => 'Find in Directory…', context: 'tree', run: (t) => { const d = tree.dirOf(t.node); ide.dialogs.findInFiles({ include: d ? d + '/**' : '' }); } },
    { id: 'treeCollapse', label: 'Project: Collapse Folder', text: () => 'Collapse', context: 'tree', enabled: (t) => t.dir, run: (t) => tree.collapse(t.node) },
    // ---- the debugger's variables, also those in the code
    { id: 'debugSetValue', label: 'Debug: Set Value…', text: () => 'Set Value…', keys: 'F2', context: 'debugVar', enabled: (t) => t.from === 'code' || !!t.node?.place, run: (t) => dbg.startSet(t) },
    { id: 'debugCopyValue', label: 'Debug: Copy Value', text: () => 'Copy Value', context: 'debugVar', enabled: (t) => t.from === 'code' || !!t.node, run: (t) => dbg.copyValue(t) },
    { id: 'debugCopyName', label: 'Debug: Copy Variable Name', text: () => 'Copy Name', context: 'debugVar', enabled: (t) => !!(t.node?.name || t.expr), run: (t) => copy(t.watch || t.from === 'code' ? t.expr : t.node.name) },
    { id: 'debugCopyPath', label: 'Debug: Copy Variable Path', text: (t) => `Copy Path: ${t.expr.length > 50 ? t.expr.slice(0, 49) + '…' : t.expr}`, context: 'debugVar', enabled: (t) => t.from === 'window' && !!t.expr && t.expr !== t.node?.name, run: (t) => copy(t.expr) },
    { id: 'debugAddWatch', label: 'Debug: Add to Watches', text: () => 'Add to Watches', context: 'debugVar', enabled: (t) => !!t.expr && !t.watch && !dbg.watches.includes(t.expr), run: (t) => dbg.addWatch(t.expr) },
    { id: 'debugRemoveWatch', label: 'Debug: Remove Watch', text: () => 'Remove Watch', context: 'debugVar', enabled: (t) => !!t.watch, run: (t) => dbg.removeWatch(t.watch) },
    // ---- test results
    { id: 'testJump', label: 'Test Results: Jump to Source', text: () => 'Jump to Source', keys: 'F4', context: 'test', enabled: (t) => !!t.open, run: (t) => t.open() },
    { id: 'testRerun', label: 'Test Results: Run Again', text: (t) => `▶ Run ${what(t)} Again`, context: 'test', enabled: (t) => !!t.tests && !build.running, run: (t) => build.runTests(t.tests) },
    { id: 'testDebug', label: 'Test Results: Debug', text: (t) => `🐞 Debug ${what(t)}`, context: 'test', enabled: (t) => !!t.tests && !build.running, run: (t) => build.runTests(t.tests, true) },
    { id: 'testCopyCommand', label: 'Test Results: Copy Command', text: (t) => `Copy ${build.toolOf(t.command)} Command`, context: 'test', enabled: (t) => !!t.tests, run: (t) => build.copyTestCommand(t, false) },
    { id: 'testCopyCommandCd', label: 'Test Results: Copy Command with cd', text: (t) => `Copy ${build.toolOf(t.command)} Command with cd`, context: 'test', enabled: (t) => !!t.tests, run: (t) => build.copyTestCommand(t, true) },
    { id: 'jobCopyCommand', label: 'Build Run: Copy Command', text: (j) => `Copy ${build.toolOf(j)} Command`, context: 'job', run: (j) => build.copyLine(j, false) },
    { id: 'jobCopyCommandCd', label: 'Build Run: Copy Command with cd', text: (j) => `Copy ${build.toolOf(j)} Command with cd`, context: 'job', run: (j) => build.copyLine(j, true) },
    // ---- runs
    { id: 'runRowStop', label: 'Run Window: Stop', text: () => '■ Stop', context: 'run', enabled: (r) => r.status === 'running', run: (r) => ide.runs.stop(r.id) },
    { id: 'runRowRestart', label: 'Run Window: Run Again / Restart', text: (r) => (r.status === 'running' ? '↻ Restart' : '▶ Run Again'), context: 'run', run: (r) => ide.runs.restart(r) },
    { id: 'runRowRemove', label: 'Run Window: Remove', text: () => 'Remove', context: 'run', enabled: (r) => r.status !== 'running', run: (r) => api.post('/api/run/remove', { id: r.id }).catch((e) => toast(e.message, 'error')) },
    // ---- Maven's and Gradle's projects
    { id: 'mavenGoalHere', label: 'Maven Project: Run Maven Goal…', text: () => 'Run Maven Goal…', context: 'mavenProject', run: (p) => ide.maven.goalDialog(p.dir) },
    { id: 'mavenInstallHere', label: 'Maven Project: Run clean install', text: (p) => `Run: mvn clean install${p.dir === '.' ? '' : ' (-am)'}`, context: 'mavenProject', run: (p) => ide.maven.runPhases(p.dir, ['clean', 'install']) },
    { id: 'mavenTestsHere', label: 'Maven Project: Run Its Tests', text: () => 'Run Its Tests', context: 'mavenProject', run: (p) => build.runPath(inFolder(p.dir)) },
    { id: 'mavenOpenPom', label: 'Maven Project: Open pom.xml', text: () => 'Open pom.xml', context: 'mavenProject', run: (p) => editors.open(pom(p)) },
    { id: 'mavenSelectPom', label: 'Maven Project: Select in Project', text: () => 'Select in Project', context: 'mavenProject', run: (p) => tree.reveal(pom(p)) },
    { id: 'gradleTaskHere', label: 'Gradle Project: Run Gradle Task…', text: () => 'Run Gradle Task…', context: 'gradleProject', run: (t) => ide.gradle.taskDialog(gdir(t)) },
    { id: 'gradleBuildHere', label: 'Gradle Project: Run build', text: (t) => `Run: gradle ${t.project.path === ':' ? 'build' : `${t.project.path}:build`}`, context: 'gradleProject', run: (t) => ide.gradle.run('build', gdir(t)) },
    { id: 'gradleTestsHere', label: 'Gradle Project: Run Its Tests', text: () => 'Run Its Tests', context: 'gradleProject', run: (t) => build.runPath(inFolder(gdir(t))) },
    { id: 'gradleOpenFile', label: 'Gradle Project: Open Build File', text: (t) => `Open ${basename(gfile(t))}`, context: 'gradleProject', enabled: (t) => !!gfile(t), run: (t) => editors.open(gfile(t)) },
    { id: 'gradleOpenSettings', label: 'Gradle Project: Open Settings File', text: (t) => `Open ${basename(t.build.settings)}`, context: 'gradleProject', enabled: (t) => t.project.path === ':' && !!t.build.settings && !!t.project.buildFile, run: (t) => editors.open(t.build.settings) },
    { id: 'gradleSelectFile', label: 'Gradle Project: Select in Project', text: () => 'Select in Project', context: 'gradleProject', run: (t) => tree.reveal(gfile(t) || gdir(t)) },
    { id: 'gradleReadTasks', label: 'Gradle Project: Read the Tasks Again', text: () => 'Read the Tasks Again', context: 'gradleProject', run: (t) => ide.gradle.readTasks(t.build, t.project) },
    { id: 'gradleReload', label: 'Gradle: Reload All Gradle Projects', scope: 'global', run: () => ide.gradle.reload() },
    // ---- git: changed files, commits, a merge request's diff
    { id: 'diffComment', label: 'Merge Request: Comment on This Line…', keys: 'Alt+Mod+C', context: 'diffLine', run: (t) => git.diff.commentAt(t.side) },
    // ---- an AI review's finding
    { id: 'findingCopySelection', label: 'Finding: Copy Selected Text', text: () => 'Copy Selected Text', context: 'finding', enabled: (t) => !!(t.selection ?? String(getSelection())), run: (t) => copy(t.selection ?? String(getSelection())) },
    { id: 'findingCopy', label: 'Finding: Copy', text: (t) => `Copy F${t.n}`, context: 'finding', enabled: (t) => !!ide.mr.finding(t), run: (t) => ide.mr.copyFinding(ide.mr.finding(t)) },
    { id: 'findingCopyReference', label: 'Finding: Copy Reference', text: () => 'Copy Reference', context: 'finding', enabled: (t) => !!ide.mr.finding(t), run: (t) => ide.mr.copyFindingReference(ide.mr.finding(t)) },
    { id: 'findingAsk', label: 'Finding: Ask in AI Chat', text: () => 'Ask in AI Chat', context: 'finding', enabled: (t) => !!ide.mr.finding(t), run: (t) => ide.mr.askFinding(t) },
    { id: 'changeDiff', label: 'Changed File: Show Diff', text: () => 'Show Diff', keys: 'Mod+D', context: 'change', run: (t) => t.diff() },
    { id: 'changeOpen', label: 'Changed File: Open File', text: () => 'Open File', keys: 'F4', context: 'change', enabled: inTree, run: async (t) => { if (await isHere(t)) editors.open(t.rel, t.line ? { line: t.line } : {}); } },
    { id: 'changeSelect', label: 'Changed File: Select in Project View', text: () => 'Select in Project View', context: 'change', enabled: inTree, run: async (t) => { if (await isHere(t)) tree.reveal(t.rel, { focus: true }); } },
    { id: 'changeCopyPath', label: 'Changed File: Copy Path', text: () => 'Copy Path', context: 'change', enabled: (t) => t.rel != null, run: (t) => copy(`${ide.project.root}/${t.rel}`) },
    { id: 'changeCopyRelativePath', label: 'Changed File: Copy Relative Path', text: () => 'Copy Relative Path', context: 'change', run: (t) => copy(t.rel ?? t.path) },
    { id: 'changeHistory', label: 'Changed File: Show History', text: () => 'Show History', context: 'change', enabled: (t) => !!t.history, run: (t) => t.history() },
    { id: 'changeRollback', label: 'Changed File: Rollback…', text: () => 'Rollback…', keys: 'Alt+Mod+Z', context: 'change', enabled: (t) => !!t.rollback, run: (t) => t.rollback() },
    { id: 'commitChanges', label: 'Commit: Show Its Changes', text: () => 'Show Changes of This Commit', context: 'commit', run: (t) => git.showCommitChanges(t.repo, t.commit, t.file) },
    { id: 'commitCompareTree', label: 'Commit: Compare with Working Tree', text: () => 'Compare with Working Tree', context: 'commit', run: (t) => git.compareWithTree(t.commit.short) },
    { id: 'commitCompareBranch', label: 'Commit: Compare with Current Branch', text: () => `Compare with '${git.status?.branch || 'HEAD'}'`, context: 'commit', run: (t) => git.compare(t.commit.short, git.status?.branch || 'HEAD') },
    { id: 'commitCheckout', label: 'Commit: Checkout (detached)', text: () => 'Checkout (detached)', context: 'commit', run: (t) => git.checkout(t.commit.hash) },
    { id: 'commitBranch', label: 'Commit: New Branch from Here…', text: () => 'New Branch from Here…', context: 'commit', run: (t) => git.newBranch(t.commit.hash) },
    { id: 'commitWorktree', label: 'Commit: New Worktree from Here…', text: () => 'New Worktree from Here…', context: 'commit', run: (t) => git.worktreesDialog({ base: t.commit.short }) },
    { id: 'commitCopyHash', label: 'Commit: Copy Hash', text: () => 'Copy Hash', context: 'commit', run: (t) => copy(t.commit.hash) },
  ];
}
const what = (t) => (t.tests.length === 1 && t.tests[0].method ? 'This Test' : 'This Class');
