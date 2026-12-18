// Gradle for the IDE, beside Maven (server/maven.js runs the jobs of both): which Gradle, a
// build's projects (settings.gradle), what a run runs (tasks, compile, tests), Gradle's tasks.
//
// Which Gradle: the Build setting, else the build's ./gradlew, else `gradle` on the PATH, else the
// newest Gradle the wrapper downloaded into ~/.gradle/wrapper/dists. Every run gets the IDE's
// init script (ide-init.gradle): test classes are announced as they run, tests always run, Debug
// makes the test JVM wait for the debugger, and `ideClasspath` gives Run its classpath.
// Test results are Gradle's JUnit XML reports (build/test-results/<task>/TEST-*.xml), the same
// format as Surefire's. Test classes under src/integrationTest run with the project's
// `integrationTest` task (a source set or JVM test suite of that name), the others with `test`.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const INIT_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ide-init.gradle');
const SETTINGS = ['settings.gradle', 'settings.gradle.kts'];
const BUILDS = ['build.gradle', 'build.gradle.kts'];
const has = (d, names) => names.some((n) => fs.existsSync(path.join(d, n)));
export const isGradleDir = (d) => has(d, SETTINGS) || has(d, BUILDS);

const isExe = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
function onPath(name) {
  for (const d of String(process.env.PATH || '').split(path.delimiter)) { const f = path.join(d, name); if (d && isExe(f)) return f; }
  return null;
}
/** The newest Gradle the wrapper downloaded (~/.gradle/wrapper/dists/gradle-X-bin/<hash>/gradle-X). */
function wrapperDist() {
  const base = path.join(os.homedir(), '.gradle', 'wrapper', 'dists');
  const found = [];
  let dists; try { dists = fs.readdirSync(base); } catch { return null; }
  for (const d of dists) {
    let hashes; try { hashes = fs.readdirSync(path.join(base, d)); } catch { continue; }
    for (const hsh of hashes) {
      let inner; try { inner = fs.readdirSync(path.join(base, d, hsh)); } catch { continue; }
      for (const g of inner) { const bin = path.join(base, d, hsh, g, 'bin', 'gradle'); if (/^gradle-[\d.]+/.test(g) && isExe(bin)) found.push({ v: g.slice(7), bin }); }
    }
  }
  const num = (v) => v.split(/[.-]/).map((x) => Number(x) || 0);
  found.sort((a, b) => { const x = num(a.v), y = num(b.v); for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0); return 0; });
  return found[0]?.bin || null;
}
export function findGradle(buildRoot, setting = '') {
  if (setting) {
    const p = setting.replace(/^~(?=\/|$)/, os.homedir());
    const bin = fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.join(p, 'bin', 'gradle') : p;
    if (isExe(bin)) return { cmd: [bin], via: 'the setting', path: bin };
    return { problem: `Gradle not found at ${setting} (the Build setting)` };
  }
  // the build's wrapper, or one a few folders up (a top-level build's, for the builds it includes)
  for (let d = buildRoot, i = 0; d && i < 4; d = path.dirname(d), i++) {
    const w = path.join(d, 'gradlew');
    if (fs.existsSync(w)) return { cmd: isExe(w) ? [w] : ['sh', w], via: d === buildRoot ? 'the build’s wrapper (gradlew)' : `the wrapper in ${path.basename(d)}`, path: w };
    if (d === path.dirname(d)) break;
  }
  const g = onPath('gradle');
  if (g) return { cmd: [g], via: 'gradle on the PATH', path: g };
  const d = wrapperDist();
  if (d) return { cmd: [d], via: 'a Gradle the wrapper downloaded (~/.gradle/wrapper)', path: d };
  return { problem: 'no Gradle: the build has no gradlew, there is no gradle on the PATH, and none in ~/.gradle/wrapper; set one in Settings › Build' };
}

const dirOf = (p) => { const d = path.resolve(p); try { return fs.statSync(d).isDirectory() ? d : path.dirname(d); } catch { return path.dirname(d); } };
const within = (d, p) => p === d || p.startsWith(d + path.sep);
/**
 * What a settings.gradle defines: its projects [{path, dir}] (`include`, with `project(':x')
 * .projectDir = file('…')` read), and the builds it includes (`includeBuild '…'`: builds of
 * their own).
 */
export function settingsOf(dir) {
  const text = stripComments(readFirst(dir, SETTINGS)?.text);
  const projects = includes(text).map((inc) => ({ path: ':' + inc, dir: path.join(dir, ...inc.split(':')) }));
  for (const m of text.matchAll(/project\s*\(\s*['"]:?([\w:.-]+)['"]\s*\)\s*\.projectDir\s*=\s*(?:file\s*\(\s*|new\s+File\s*\(\s*(?:rootDir|settingsDir|rootProject\.projectDir)\s*,\s*)['"]([^'"]+)['"]/g)) {
    const p = projects.find((x) => x.path === ':' + m[1]);
    if (p) p.dir = path.resolve(dir, m[2]);
  }
  const builds = [...text.matchAll(/\bincludeBuild\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => path.resolve(dir, m[1]));
  return { projects, builds };
}
/** The project folder of a file: the nearest folder with a build file (or a settings file), up to `top`. */
function ownProjectDir(abs, top) {
  for (let d = dirOf(abs); within(top, d); d = path.dirname(d)) { if (has(d, BUILDS) || has(d, SETTINGS)) return d; if (d === top) break; }
  return null;
}
/**
 * The Gradle build a folder or file belongs to, as Gradle decides it: the nearest folder with a
 * settings.gradle whose build has the file's project (the folder itself, or one it includes);
 * a build it does not include (an `includeBuild`, a build of its own) is its own. Without any
 * settings.gradle: the nearest build.gradle. null outside any build.
 */
export function gradleRootOf(root, p = root) {
  const abs = path.resolve(p);
  if (!within(root, abs)) return null;
  const own = ownProjectDir(abs, root); // the project's folder (its build file), if it has one
  for (let d = dirOf(abs); within(root, d); d = path.dirname(d)) {
    if (has(d, SETTINGS)) {
      if (!own || d === own || !within(d, own)) return d;
      const s = settingsOf(d);
      // a project of this build (also one that is not in a folder of its own name)
      if (s.projects.some((x) => x.dir === own || within(x.dir, own) && !has(own, SETTINGS))) return d;
      return has(own, BUILDS) ? own : d;
    }
    if (d === root) break;
  }
  return own;
}
/**
 * The Gradle project a file or folder belongs to: the deepest of its build's projects that
 * contains it (settings.gradle's; a project the root configures needs no build file of its own),
 * or the nearest folder with a build file; null outside any build.
 */
export function gradleProjectOf(root, p) {
  const abs = path.resolve(p);
  const buildRoot = gradleRootOf(root, abs);
  if (!buildRoot) return null;
  let best = buildRoot;
  for (const x of settingsOf(buildRoot).projects) if (within(x.dir, abs) && x.dir.length > best.length) best = x.dir;
  const own = ownProjectDir(abs, buildRoot);
  return own && own.length > best.length ? own : best;
}
/** Whether a folder is a project of its Gradle build. */
export const isGradleProject = (root, dir) => gradleProjectOf(root, dir) === path.resolve(dir);
/** A project's Gradle path from its folder: `:` (the root), `:core`, `:libs:util` (as settings.gradle names it). */
export function projectPath(buildRoot, dir) {
  const d = path.resolve(dir);
  const named = settingsOf(buildRoot).projects.find((x) => x.dir === d);
  if (named) return named.path;
  const rel = path.relative(buildRoot, d);
  return rel ? ':' + rel.split(path.sep).join(':') : ':';
}
/** A task of a project: `:core:test`, or `test` at the root (`:test` would be the root's only). */
export const taskOf = (pp, task) => (pp === ':' ? `:${task}` : `${pp}:${task}`);

/** The projects settings.gradle includes: ['core', 'libs:util'] (`include 'a', ':b'`, `include("a")`). */
const stripComments = (t) => String(t || '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
export function includes(text) {
  const out = [];
  const src = stripComments(text);
  for (const m of src.matchAll(/\binclude\s*\(?((?:\s*['"][^'"\n]+['"]\s*,?)+)\)?/g)) {
    for (const q of m[1].matchAll(/['"]([^'"\n]+)['"]/g)) out.push(q[1].replace(/^:/, ''));
  }
  return [...new Set(out)];
}
/** What a build file applies: java, groovy, application, spring boot, kotlin, … (ids, roughly). */
export function pluginsOf(text) {
  const t = String(text || '');
  const ids = new Set();
  for (const m of t.matchAll(/\bid\s*\(?\s*['"]([\w.-]+)['"]/g)) ids.add(m[1]);
  for (const m of t.matchAll(/apply\s+plugin\s*:\s*['"]([\w.-]+)['"]/g)) ids.add(m[1]);
  for (const m of t.matchAll(/^\s*(java|groovy|application|`java-library`|java-library|war)\s*$/gm)) ids.add(m[1].replace(/`/g, ''));
  if (/kotlin\s*\(\s*["']jvm["']\s*\)/.test(t)) ids.add('org.jetbrains.kotlin.jvm');
  return [...ids];
}
/** The text of a `{ … }` block from its opening brace. */
function blockAt(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i); }
  return text.slice(open + 1);
}
const readFirst = (d, names) => { for (const n of names) { try { return { name: n, text: fs.readFileSync(path.join(d, n), 'utf8') }; } catch { /* next */ } } return null; };

/**
 * The Gradle builds in a folder (it, or up to 3 folders down): [{dir, name, settings, wrapper,
 * projects: [{path, dir, name, buildFile, plugins}]}]; `dir`s relative to the folder.
 */
export function gradleBuilds(root) {
  const builds = [];
  const visit = (d, depth) => {
    // every build: also one below another build that does not include it (a build of its own)
    if (isGradleDir(d)) {
      const r = gradleRootOf(root, d) || d;
      if (!builds.some((b) => path.join(root, b.dir) === r)) builds.push(readBuild(root, r));
    }
    if (depth >= 3) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !['node_modules', 'target', 'build', 'src', 'out', 'bin'].includes(e.name)) visit(path.join(d, e.name), depth + 1);
  };
  visit(root, 0);
  // the builds they include (includeBuild): builds of their own
  for (let i = 0; i < builds.length; i++) {
    for (const d of settingsOf(path.join(root, builds[i].dir)).builds) {
      if (within(root, d) && isGradleDir(d) && !builds.some((b) => path.join(root, b.dir) === d)) builds.push(readBuild(root, d));
    }
  }
  return builds;
}
function readBuild(root, dir) {
  const s = readFirst(dir, SETTINGS);
  const name = /rootProject\.name\s*=\s*['"]([^'"]+)['"]/.exec(s?.text || '')?.[1] || path.basename(dir);
  const project = (pp, d, nm) => {
    const b = readFirst(d, BUILDS);
    return { path: pp, dir: path.relative(root, d) || '.', name: nm, buildFile: b ? path.relative(root, path.join(d, b.name)) : null, plugins: pluginsOf(b?.text) };
  };
  const projects = [project(':', dir, name)];
  for (const x of settingsOf(dir).projects) projects.push(project(x.path, x.dir, x.path.split(':').pop()));
  // what the root applies to its projects (subprojects { apply plugin: … }, project(':app') { … })
  const rootText = readFirst(dir, BUILDS)?.text || '';
  const give = (p, text) => { for (const id of pluginsOf(text)) if (!p.plugins.includes(id)) p.plugins.push(id); };
  let own = rootText; // the root's own: without the blocks for other projects
  for (const m of rootText.matchAll(/\b(subprojects|allprojects|project\s*\(\s*['"]:?([\w:.-]+)['"]\s*\))\s*\{/g)) {
    const body = blockAt(rootText, m.index + m[0].length - 1);
    if (m[1] !== 'allprojects') own = own.replace(body, '');
    for (const p of projects) if (m[1] === 'allprojects' || (m[1] === 'subprojects' ? p.path !== ':' : p.path === ':' + m[2])) give(p, body);
  }
  projects[0].plugins = pluginsOf(own);
  return { dir: path.relative(root, dir) || '.', name, settings: s ? path.relative(root, path.join(dir, s.name)) : null, wrapper: fs.existsSync(path.join(dir, 'gradlew')), projects };
}

/** `gradle tasks --all` of a project: [{group, name, description}] (Gradle's own list). */
export function parseTasks(text) {
  const out = [];
  let group = null;
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^-{3,}$/.test(lines[i + 1] || '') && l.trim()) { group = l.replace(/ tasks$/i, '').trim(); i++; continue; }
    if (!group || /^(Rules|Pattern:|To see|BUILD)/.test(l)) continue;
    const m = /^([\w:-]+)(?: - (.*))?$/.exec(l);
    if (m) out.push({ group, name: m[1].split(':').pop(), path: m[1], description: m[2] || '' });
  }
  return out;
}
export function listTasks({ cmd, cwd, pp, env, timeout = 180000 }) {
  return new Promise((resolve, reject) => {
    execFile(cmd[0], [...cmd.slice(1), '-q', '--console=plain', '-I', INIT_SCRIPT, taskOf(pp, 'tasks'), '--all'], { cwd, env, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(new Error((stderr || err.message).trim().split('\n').slice(-6).join('\n')));
      resolve(parseTasks(stdout));
    });
  });
}

// ------------------------------------------------------------------ integration tests
const SRC_EXTS = ['java', 'groovy', 'kt'];
/** Does a project have integration tests of their own (src/integrationTest)? */
export const hasIntegrationTests = (projectDir) => fs.existsSync(path.join(projectDir, 'src', 'integrationTest'));
/**
 * The test task of a test class in a project: `integrationTest` for a class under
 * src/integrationTest (its file, else found there by its name), else `test`.
 */
export function testTaskOf(projectDir, { file = null, className = '' } = {}) {
  if (file) return /[/\\]src[/\\]integrationTest[/\\]/.test(file) ? 'integrationTest' : 'test';
  if (!hasIntegrationTests(projectDir)) return 'test';
  const rel = String(className).replace(/\$.*$/, '').replace(/\./g, path.sep);
  const base = path.join(projectDir, 'src', 'integrationTest');
  let langs; try { langs = fs.readdirSync(base); } catch { return 'test'; }
  for (const l of langs) for (const x of SRC_EXTS) if (fs.existsSync(path.join(base, l, `${rel}.${x}`))) return 'integrationTest';
  return 'test';
}
/** The projects of a build with integration tests (src/integrationTest), by their folders. */
function integrationProjects(buildRoot) {
  const dirs = [buildRoot, ...settingsOf(buildRoot).projects.map((p) => p.dir)];
  return dirs.filter(hasIntegrationTests);
}

/**
 * The Gradle arguments for a job (the same jobs as Maven's plan()): {reactor (the build's folder),
 * args, modules, planned, label, debugPorts}. `tests` come found already ([{className, method,
 * module, task?}]; task: `test` or `integrationTest`).
 */
export function gradlePlan(buildRoot, job, { extraArgs = [], tests = null, label = '', tasks = null } = {}) {
  const o = job.options || {};
  // Debug: the first test task's JVM waits on -PideDebugPort; with integration tests too, theirs
  // on a port of its own (-PideDebugPort_integrationTest: a session each, ide-init.gradle)
  // every project's test tasks (a task name alone runs it in every project that has it): with
  // the integration tests where there are, when asked
  const all = tasks || (job.scope === 'all-it' && integrationProjects(buildRoot).length ? ['test', 'integrationTest'] : ['test']);
  const named = (t) => (x) => x === t || x.endsWith(`:${t}`);
  const runs = tests ? { unit: tests.some((t) => (t.task || 'test') === 'test'), it: tests.some((t) => t.task === 'integrationTest') } : { unit: all.some(named('test')), it: all.some(named('integrationTest')) };
  const debugPorts = [];
  if (job.debugPort) {
    if (runs.unit) debugPorts.push({ port: job.debugPort, which: 'unit' });
    if (runs.it) debugPorts.push({ port: runs.unit ? job.debugPortIt || job.debugPort + 1 : job.debugPort, which: 'it' });
  }
  const debugArgs = debugPorts.map((d, i) => (i === 0 ? `-PideDebugPort=${d.port}` : `-PideDebugPort_integrationTest=${d.port}`));
  const base = ['--console=plain', '-I', INIT_SCRIPT, ...extraArgs, ...(o.offline ? ['--offline'] : []), ...debugArgs];
  const rel = (d) => projectPath(buildRoot, d);
  if (job.kind === 'goals') {
    const mod = job.moduleDir && job.moduleDir !== buildRoot ? rel(job.moduleDir) : null;
    // a bare task in a project: that project's (`test` in :core is :core:test)
    const words = String(job.goals || '').trim().split(/\s+/).filter(Boolean);
    if (!words.length) throw Object.assign(new Error('no tasks to run (e.g. build)'), { status: 400 });
    const tasks = words.map((w) => (mod && !w.startsWith('-') && !w.includes(':') ? `${mod}:${w}` : w));
    return { reactor: buildRoot, args: [...base, ...tasks, ...(o.skipTests ? ['-x', 'test'] : [])], modules: [], planned: [], label: `gradle ${words.join(' ')}${mod ? ` · ${mod}` : ''}` };
  }
  if (job.kind === 'compile') return { reactor: buildRoot, args: [...base, 'classes', 'testClasses'], modules: [], planned: [], label: 'Compile (main and test code)' };
  if (!tests) return { reactor: buildRoot, args: [...base, ...all], modules: [], planned: [], label: label || (runs.it ? 'All tests incl. integration' : 'All tests'), debugPorts };
  // per project and test task: --tests filters (Class, Class.method; a Spock feature as named)
  const by = new Map();
  for (const t of tests) {
    const m = t.module || buildRoot;
    const k = `${m}\n${t.task || 'test'}`;
    if (!by.has(k)) by.set(k, { m, task: t.task || 'test', ts: [] });
    by.get(k).ts.push(t);
  }
  const args = [...base];
  for (const { m, task, ts } of by.values()) {
    args.push(taskOf(rel(m), task));
    for (const t of ts) args.push('--tests', t.method ? `${t.className}.${t.method}` : t.className);
  }
  const mods = [...new Set([...by.values()].map((x) => x.m))];
  return { reactor: buildRoot, args, modules: mods.filter((m) => m !== buildRoot || mods.length === 1), planned: tests.map((t) => ({ className: t.className, method: t.method || null, module: t.module, ...(t.task === 'integrationTest' ? { it: true } : {}) })), label, debugPorts };
}

/** The Gradle version line (`Gradle 9.7.1`), for Settings; resolves with null when it does not run. */
export function gradleVersion(cmd, javaHome = '') {
  const env = { ...process.env };
  if (javaHome) env.JAVA_HOME = javaHome;
  return new Promise((resolve) => execFile(cmd[0], [...cmd.slice(1), '--version'], { env, encoding: 'utf8', timeout: 60000 }, (err, out) => resolve(err ? null : /Gradle [^\s]+/.exec(out)?.[0] || null)));
}
