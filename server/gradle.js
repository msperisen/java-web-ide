// Gradle for the IDE, beside Maven (server/maven.js runs the jobs of both): which Gradle, a
// build's projects (settings.gradle), what a run runs (tasks, compile, tests), Gradle's tasks.
//
// Which Gradle: the Build setting, else the build's ./gradlew, else `gradle` on the PATH, else the
// newest Gradle the wrapper downloaded into ~/.gradle/wrapper/dists. Every run gets the IDE's
// init script (ide-init.gradle): test classes are announced as they run, tests always run, Debug
// makes the test JVM wait for the debugger, and `ideClasspath` gives Run its classpath.
// Test results are Gradle's JUnit XML reports (build/test-results/<task>/TEST-*.xml), the same
// format as Surefire's.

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
  const w = buildRoot && path.join(buildRoot, 'gradlew');
  if (w && fs.existsSync(w)) return { cmd: isExe(w) ? [w] : ['sh', w], via: 'the build’s wrapper (gradlew)', path: w };
  const g = onPath('gradle');
  if (g) return { cmd: [g], via: 'gradle on the PATH', path: g };
  const d = wrapperDist();
  if (d) return { cmd: [d], via: 'a Gradle the wrapper downloaded (~/.gradle/wrapper)', path: d };
  return { problem: 'no Gradle: the build has no gradlew, there is no gradle on the PATH, and none in ~/.gradle/wrapper; set one in Settings › Build' };
}

/**
 * The Gradle build a folder or file belongs to: the topmost folder with a settings.gradle from it
 * up to `root`, else the nearest with a build.gradle; null when none.
 */
export function gradleRootOf(root, p = root) {
  let d = path.resolve(p);
  try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch { d = path.dirname(d); }
  let settings = null, build = null;
  for (; d === root || d.startsWith(root + path.sep); d = path.dirname(d)) {
    if (has(d, SETTINGS)) settings = d;
    if (!build && has(d, BUILDS)) build = d;
    if (d === root) break;
  }
  return settings || build;
}
/**
 * The Gradle project a file or folder belongs to: the folder of the deepest project of its build
 * (settings.gradle's includes; a project needs no build file of its own) that contains it; null
 * outside any build.
 */
export function gradleProjectOf(root, p) {
  const abs = path.resolve(p);
  const buildRoot = gradleRootOf(root, abs);
  if (!buildRoot) return null;
  let best = buildRoot;
  for (const inc of includes(readFirst(buildRoot, SETTINGS)?.text)) {
    const d = path.join(buildRoot, ...inc.split(':'));
    if ((abs === d || abs.startsWith(d + path.sep)) && d.length > best.length) best = d;
  }
  return best;
}
/** Whether a folder is a project of its Gradle build. */
export const isGradleProject = (root, dir) => gradleProjectOf(root, dir) === path.resolve(dir);
/** A project's Gradle path from its folder: `:` (the root), `:core`, `:libs:util`. */
export function projectPath(buildRoot, dir) {
  const rel = path.relative(buildRoot, dir);
  return rel ? ':' + rel.split(path.sep).join(':') : ':';
}
/** A task of a project: `:core:test`, or `test` at the root (`:test` would be the root's only). */
export const taskOf = (pp, task) => (pp === ':' ? `:${task}` : `${pp}:${task}`);

/** The projects settings.gradle includes: ['core', 'libs:util'] (`include 'a', ':b'`, `include("a")`). */
export function includes(text) {
  const out = [];
  const src = String(text || '').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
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
    if (isGradleDir(d) && !builds.some((b) => d.startsWith(path.join(root, b.dir) + path.sep))) {
      const r = gradleRootOf(root, d) || d;
      if (!builds.some((b) => path.join(root, b.dir) === r)) builds.push(readBuild(root, r));
      return;
    }
    if (depth >= 3) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !['node_modules', 'target', 'build', 'src', 'out', 'bin'].includes(e.name)) visit(path.join(d, e.name), depth + 1);
  };
  visit(root, 0);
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
  for (const inc of includes(s?.text)) {
    const d = path.join(dir, ...inc.split(':'));
    projects.push(project(':' + inc, d, inc.split(':').pop()));
  }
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

/**
 * The Gradle arguments for a job (the same jobs as Maven's plan()): {reactor (the build's folder),
 * args, modules, planned, label}. `tests` come found already ([{className, method, module}]).
 */
export function gradlePlan(buildRoot, job, { extraArgs = [], tests = null, label = '' } = {}) {
  const o = job.options || {};
  const base = ['--console=plain', '-I', INIT_SCRIPT, ...extraArgs, ...(o.offline ? ['--offline'] : []), ...(job.debugPort ? [`-PideDebugPort=${job.debugPort}`] : [])];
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
  if (!tests) return { reactor: buildRoot, args: [...base, 'test'], modules: [], planned: [], label: label || 'All tests' };
  // per project: its test task with --tests filters (Class, Class.method; a Spock feature as named)
  const by = new Map();
  for (const t of tests) { const m = t.module || buildRoot; if (!by.has(m)) by.set(m, []); by.get(m).push(t); }
  const args = [...base];
  for (const [m, ts] of by) {
    args.push(taskOf(rel(m), 'test'));
    for (const t of ts) args.push('--tests', t.method ? `${t.className}.${t.method}` : t.className);
  }
  return { reactor: buildRoot, args, modules: [...by.keys()].filter((m) => m !== buildRoot || by.size === 1), planned: tests.map((t) => ({ className: t.className, method: t.method || null, module: t.module })), label };
}

/** The Gradle version line (`Gradle 9.7.1`), for Settings; resolves with null when it does not run. */
export function gradleVersion(cmd, javaHome = '') {
  const env = { ...process.env };
  if (javaHome) env.JAVA_HOME = javaHome;
  return new Promise((resolve) => execFile(cmd[0], [...cmd.slice(1), '--version'], { env, encoding: 'utf8', timeout: 60000 }, (err, out) => resolve(err ? null : /Gradle [^\s]+/.exec(out)?.[0] || null)));
}
