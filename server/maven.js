// Maven and Gradle builds and tests for the IDE: compile (a syntax and type check of main and
// test code), test runs (everything, a folder, a class, one test, or a list such as the failed
// ones), and goals or tasks from the Maven and Gradle panels. Which of the two runs a job: the
// build file nearest to what it runs (pom.xml, build.gradle / settings.gradle), or the panel's
// own (server/gradle.js has Gradle's side: its command, projects and tasks).
//
// Which Maven: the Build setting, else the project's ./mvnw, else `mvn` on the PATH, else the
// newest Maven the wrapper downloaded into ~/.m2/wrapper/dists. One job at a time per IDE; its
// output, its compile errors (javac and Groovy, any language Maven runs in) and its test results
// (Surefire's / Failsafe's XML reports, read while the run goes on) go to the pages as `build`
// messages, and stay here for pages that come later.
//
// What a test run runs: the whole build (`mvn test`, the pom's own includes; `mvn verify` with the
// integration tests) for the project; a folder's tests by their package, as a pattern the build
// matches its compiled classes against (-Dtest=com/shop/**/*; Gradle: --tests 'com.shop.*'), so
// the build decides what is a test, also by base classes in jars; a file's or a list's test
// classes (server/tests.js: by the class hierarchy) as -Dtest=Class#method,…. Always with -pl
// <their modules> -am, so a module's tests run with the code of the modules it uses, and nothing
// else's tests. Integration tests
// (the classes Failsafe runs: its includes in the module's poms, else IT*, *IT, *ITCase) run in
// `mvn verify` as -Dit.test=…; a selection of both kinds runs both filters in one verify.

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findGradle, gradleRootOf, gradlePlan, isGradleDir, gradleProjectOf, isGradleProject, projectPath, testTaskOf, hasIntegrationTests } from './gradle.js';
import { testClassesOf, indexOf } from './tests.js';

const MAX_LINES = 20000;
const SRC_EXT = /\.(java|groovy|kt)$/;

// ------------------------------------------------------------------ which Maven
const isExe = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
function onPath(name) {
  for (const d of String(process.env.PATH || '').split(path.delimiter)) if (d && isExe(path.join(d, name))) return path.join(d, name);
  return null;
}
/** The newest Maven the wrapper unpacked (~/.m2/wrapper/dists/apache-maven-<v>/<hash>/bin/mvn). */
function wrapperDist() {
  const base = path.join(process.env.MAVEN_USER_HOME || path.join(os.homedir(), '.m2'), 'wrapper', 'dists');
  const found = [];
  try {
    for (const d of fs.readdirSync(base)) {
      const m = /^apache-maven-(\d+)\.(\d+)\.(\d+)/.exec(d);
      if (!m) continue;
      for (const h of fs.readdirSync(path.join(base, d))) {
        const bin = path.join(base, d, h, 'bin', 'mvn');
        if (isExe(bin)) found.push({ bin, v: m.slice(1).map(Number) });
      }
    }
  } catch { /* none */ }
  found.sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2]);
  const best = found[0];
  return best?.bin || null;
}

/**
 * The Maven to run in `reactor`: {cmd: [program, ...args], via, version?} or {problem}.
 * `setting`: a Maven folder or program (Settings › Build), else the project's wrapper, the
 * PATH, the wrapper's downloads.
 */
export function findMaven(reactor, setting = '') {
  if (setting) {
    const p = setting.replace(/^~(?=\/|$)/, os.homedir());
    const bin = fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.join(p, 'bin', 'mvn') : p;
    if (isExe(bin)) return { cmd: [bin], via: 'the setting', path: bin };
    return { problem: `Maven not found at ${setting} (the Build setting)` };
  }
  const w = reactor && path.join(reactor, 'mvnw');
  if (w && fs.existsSync(w)) return { cmd: isExe(w) ? [w] : ['sh', w], via: 'the project’s wrapper (mvnw)', path: w };
  const m = onPath('mvn');
  if (m) return { cmd: [m], via: 'mvn on the PATH', path: m };
  const d = wrapperDist();
  if (d) return { cmd: [d], via: 'a Maven the wrapper downloaded (~/.m2/wrapper)', path: d };
  return { problem: 'no Maven: the project has no mvnw, there is no mvn on the PATH, and none in ~/.m2/wrapper; set one in Settings › Build' };
}

// ------------------------------------------------------------------ the project's modules
/** The reactor: the topmost folder with a pom.xml from `dir` up to `root` (root itself first). */
export function reactorOf(root, dir = root) {
  if (fs.existsSync(path.join(root, 'pom.xml'))) return root;
  let best = null;
  for (let d = path.resolve(dir); d.startsWith(root) && d !== path.dirname(d); d = path.dirname(d)) if (fs.existsSync(path.join(d, 'pom.xml'))) best = d;
  return best;
}
/** The module of a file or folder: the nearest folder with a pom.xml at or above it, else its Gradle project. */
export function moduleOf(root, p) {
  let d = path.resolve(p);
  try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch { d = path.dirname(d); }
  for (; d.startsWith(root); d = path.dirname(d)) { if (fs.existsSync(path.join(d, 'pom.xml'))) return d; if (d === root) break; }
  return gradleProjectOf(root, p);
}
/**
 * Which tool builds `p` (a file or folder): 'maven' or 'gradle', by the nearest build file at or
 * above it; `wanted` (a panel's) wins when the project has that build. null: neither.
 */
export function toolFor(root, p = root, wanted = null) {
  const abs = path.resolve(root, p || '.');
  if (wanted === 'gradle' && gradleRootOf(root, abs)) return 'gradle';
  if (wanted === 'maven' && reactorOf(root, abs)) return 'maven';
  let d = abs;
  try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch { d = path.dirname(d); }
  for (; d === root || d.startsWith(root + path.sep); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'pom.xml'))) return 'maven';
    if (isGradleDir(d)) return 'gradle';
    if (d === root) break;
  }
  // a folder above the builds (the IDE opened on a folder of projects): what is in it
  if (reactorOf(root, abs)) return 'maven';
  return gradleRootOf(root, abs) ? 'gradle' : null;
}

/** Where tests live: src/test (Maven's, Gradle's `test`), src/integrationTest (Gradle's `integrationTest`). */
export const TEST_DIR = /[/\\]src[/\\](test|integrationTest)[/\\]/;
/**
 * Where a folder is in the test sources: {moduleDir, set ('test' | 'integrationTest'), lang (the
 * folder below it: java, groovy, …), pkg ('com/shop', '' at the top)}, or null outside them.
 */
export function testRootOf(abs) {
  const m = /^(.*?)[/\\]src[/\\](test|integrationTest)(?:[/\\]([^/\\]+)(?:[/\\](.*?))?)?[/\\]?$/.exec(abs);
  return m ? { moduleDir: m[1], set: m[2], lang: m[3] || null, pkg: (m[4] || '').replace(/\\/g, '/') } : null;
}
const walkSources = (abs, onFile, max = 20000) => {
  let n = 0;
  const walk = (d, depth) => {
    if (n >= max || depth > 30) return;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'target' || e.name === 'build') continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f, depth + 1);
      else if (SRC_EXT.test(e.name) && TEST_DIR.test(f)) { n++; onFile(f); }
    }
  };
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) walk(abs, 0); else if (SRC_EXT.test(abs) && TEST_DIR.test(abs)) onFile(abs);
};
/** The test sources in a folder (or a file): their paths. */
export function testSourcesIn(abs) { const out = []; walkSources(path.resolve(abs), (f) => out.push(f)); return out; }
/** A test source's class, by its path: com.shop.ItemTest. */
const classOfFile = (f) => (/[/\\]src[/\\](?:test|integrationTest)[/\\][^/\\]+[/\\](.+)\.\w+$/.exec(f)?.[1] || path.basename(f).replace(/\.\w+$/, '')).replace(/[/\\]/g, '.');
/**
 * The test classes in a folder or file: [{module, className, file}] (under src/test, not
 * abstract), as server/tests.js finds them by the class hierarchy. `index`: the IDE's project
 * index (its paths relative to `root`); without one, one is made of the project's files.
 */
export function testsIn(root, p, { index = null } = {}) {
  const ix = index || indexOf(root);
  const out = [];
  walkSources(path.resolve(p), (f) => {
    const rel = path.relative(root, f).split(path.sep).join('/');
    if (!ix.files.has(rel)) { try { ix.update(rel, fs.readFileSync(f, 'utf8')); } catch { return; } }
    for (const c of testClassesOf(ix, rel)) if (!c.abstract) out.push({ module: moduleOf(root, f), className: c.className, file: f });
  });
  return out;
}

// ------------------------------------------------------------------ the poms (the Maven panel)
const POM_NOISE = /<(dependencies|dependencyManagement|build|reporting|pluginRepositories|repositories|distributionManagement|developers|contributors|licenses|organization|scm|issueManagement|ciManagement|mailingLists|properties)>[\s\S]*?<\/\1>/g;
const tagOf = (x, name) => { const m = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(x); return m ? unxml(m[1]) : null; };
const modulesOf = (x) => [...x.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)].map((m) => unxml(m[1]));
/**
 * What the Maven panel shows of a pom: {groupId, artifactId, version, name, packaging, modules,
 * profiles: [{id, activeByDefault, modules}], parent}. Read, not evaluated: ${…} stays as written.
 */
export function readPom(text) {
  let x = String(text).replace(/<!--[\s\S]*?-->/g, '');
  const pb = /<parent>([\s\S]*?)<\/parent>/.exec(x);
  const parent = pb ? { groupId: tagOf(pb[1], 'groupId'), artifactId: tagOf(pb[1], 'artifactId'), version: tagOf(pb[1], 'version') } : null;
  if (pb) x = x.replace(pb[0], '');
  const profiles = [];
  for (const m of x.matchAll(/<profile>([\s\S]*?)<\/profile>/g)) {
    const own = m[1].replace(POM_NOISE, '');
    const id = tagOf(own, 'id');
    if (id) profiles.push({ id, activeByDefault: /<activeByDefault>\s*true\s*<\/activeByDefault>/.test(own), modules: modulesOf(own) });
  }
  const own = x.replace(/<profiles>[\s\S]*?<\/profiles>/g, '').replace(POM_NOISE, '');
  return {
    groupId: tagOf(own, 'groupId') || parent?.groupId || null, artifactId: tagOf(own, 'artifactId'), version: tagOf(own, 'version') || parent?.version || null,
    name: tagOf(own, 'name'), packaging: tagOf(own, 'packaging') || 'jar', modules: modulesOf(own), profiles, parent,
  };
}
/**
 * The Maven projects of the folder: its pom and its modules (those of profiles too, marked), as a
 * tree: [{dir, artifactId, groupId, version, name, packaging, profile?, profiles, modules: […]}].
 * Without a pom at the top: the topmost poms up to 3 folders down (a folder of services).
 */
export function mavenProjects(root) {
  const seen = new Set();
  const load = (dir, depth) => {
    if (seen.has(dir) || depth > 15) return null;
    let text;
    try { text = fs.readFileSync(path.join(dir, 'pom.xml'), 'utf8'); } catch { return null; }
    seen.add(dir);
    const p = readPom(text);
    const kids = [];
    for (const { m, profile } of [...p.modules.map((m) => ({ m })), ...p.profiles.flatMap((pr) => pr.modules.map((m) => ({ m, profile: pr.id })))]) {
      let d = path.resolve(dir, m);
      if (/\.xml$/.test(d)) d = path.dirname(d);
      if (!inside(root, d)) continue;
      const c = load(d, depth + 1);
      if (c) kids.push(profile ? { ...c, profile } : c);
    }
    return { dir: path.relative(root, dir) || '.', artifactId: p.artifactId || path.basename(dir), groupId: p.groupId, version: p.version, name: p.name, packaging: p.packaging, profiles: p.profiles.map(({ id, activeByDefault }) => ({ id, activeByDefault })), modules: kids };
  };
  const out = [];
  if (fs.existsSync(path.join(root, 'pom.xml'))) { const r = load(root, 0); if (r) out.push(r); return out; }
  const walk = (d, depth) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || e.name.startsWith('.') || ['node_modules', 'target', 'build', 'src'].includes(e.name)) continue;
      const f = path.join(d, e.name);
      if (seen.has(f)) continue;
      if (fs.existsSync(path.join(f, 'pom.xml'))) { const r = load(f, 0); if (r) out.push(r); } else if (depth < 2) walk(f, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

// ------------------------------------------------------------------ Surefire or Failsafe
// Which plugin runs a test class: Failsafe when the module's build has it (its pom, a parent
// pom in the project, a profile that is on) and the class matches its includes and not its
// excludes; else Surefire. Surefire's own includes and excludes do not matter here: -Dtest=…
// runs the classes it names whatever they say.
export const FAILSAFE_INCLUDES = ['**/IT*.java', '**/*IT.java', '**/*ITCase.java'];
const listOf = (x, outer, inner) => {
  const m = new RegExp(`<${outer}>([\\s\\S]*?)</${outer}>`).exec(x);
  return m ? [...m[1].matchAll(new RegExp(`<${inner}>\\s*([^<]*?)\\s*</${inner}>`, 'g'))].map((i) => unxml(i[1])).filter(Boolean) : null;
};
/**
 * A pom's build plugins and those of its profiles: [{artifactId, managed (pluginManagement),
 * profile: null | {id, activeByDefault}, includes, excludes}] (includes / excludes: the first
 * list in the plugin's configuration or its executions'; null: none).
 */
export function pomPlugins(text) {
  const x = String(text).replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  const scan = (part, profile) => {
    const build = /<build>([\s\S]*?)<\/build>/.exec(part)?.[1];
    if (!build) return;
    const pm = /<pluginManagement>([\s\S]*?)<\/pluginManagement>/.exec(build);
    const take = (t, managed) => {
      for (const m of t.matchAll(/<plugin>([\s\S]*?)<\/plugin>/g)) out.push({ artifactId: tagOf(m[1], 'artifactId'), managed, profile, includes: listOf(m[1], 'includes', 'include'), excludes: listOf(m[1], 'excludes', 'exclude') });
    };
    if (pm) take(pm[1], true);
    take(pm ? build.replace(pm[0], '') : build, false);
  };
  for (const m of x.matchAll(/<profile>([\s\S]*?)<\/profile>/g)) {
    const id = tagOf(m[1].replace(/<build>[\s\S]*?<\/build>/, ''), 'id');
    if (id) scan(m[1], { id, activeByDefault: /<activeByDefault>\s*true\s*<\/activeByDefault>/.test(m[1]) });
  }
  scan(x.replace(/<profiles>[\s\S]*?<\/profiles>/g, '').replace(/<reporting>[\s\S]*?<\/reporting>/g, ''), null);
  return out;
}
/** The poms a module inherits from in the project: its own first, then its parents' (<relativePath>, default ../pom.xml). */
function pomChain(root, moduleDir) {
  const out = [];
  let file = path.join(moduleDir, 'pom.xml');
  for (let i = 0; i < 12 && inside(root, file); i++) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { break; }
    out.push(text);
    const parent = /<parent>([\s\S]*?)<\/parent>/.exec(text.replace(/<!--[\s\S]*?-->/g, ''))?.[1];
    if (!parent || /<relativePath\s*\/>/.test(parent)) break; // none, or one from a repository
    let next = path.resolve(path.dirname(file), tagOf(parent, 'relativePath') || '..');
    if (!/\.xml$/.test(next)) next = path.join(next, 'pom.xml');
    if (next === file) break;
    file = next;
  }
  return out;
}
/**
 * Failsafe in a module: {configured, includes, excludes}. `profiles`: the Maven panel's (`id`
 * on, `!id` off); a profile is on when it is chosen, or active by default and not turned off.
 * The nearest list wins (the module's pom before its parents'), as Maven's configuration does.
 */
export function failsafeOf(root, moduleDir, profiles = []) {
  const want = new Set(profiles.filter((p) => !/^[!-]/.test(p)));
  const off = new Set(profiles.filter((p) => /^[!-]/.test(p)).map((p) => p.slice(1)));
  const on = (pr) => !pr || want.has(pr.id) || (pr.activeByDefault && !off.has(pr.id));
  const entries = pomChain(root, moduleDir).flatMap((t) => pomPlugins(t)).filter((e) => e.artifactId === 'maven-failsafe-plugin' && on(e.profile));
  return {
    configured: entries.some((e) => !e.managed),
    includes: entries.find((e) => e.includes?.length)?.includes || FAILSAFE_INCLUDES,
    excludes: entries.find((e) => e.excludes?.length)?.excludes || [],
  };
}
/**
 * Does an include / exclude pattern match a class? Patterns as Surefire and Failsafe read them:
 * `**\/*IT.java` (a file's extension means its class, Groovy's too), `*Slice` (no folder: in any
 * package), `%regex[.*IT.*]` (against `pkg/Name.class`).
 */
export function matchesPattern(pattern, className) {
  const cls = String(className).replace(/\./g, '/');
  const pat = String(pattern).trim();
  const rx = /^%regex\[(.*)\]$/.exec(pat);
  if (rx) { try { return new RegExp(`^(?:${rx[1]})$`).test(`${cls}.class`); } catch { return false; } }
  if (!pat || /\$\{/.test(pat)) return false; // a property: not evaluated here
  let p = pat.replace(/\\/g, '/').replace(/\.(java|class|groovy|kt)$/, '');
  if (!p.includes('/')) p = `**/${p}`;
  let re = '';
  for (let i = 0; i < p.length; i++) {
    if (p.startsWith('**/', i)) { re += '(?:.*/)?'; i += 2; } else if (p.startsWith('**', i)) { re += '.*'; i += 1; } else if (p[i] === '*') re += '[^/]*'; else if (p[i] === '?') re += '[^/]'; else re += p[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(cls);
}
/** Is a test class Failsafe's (an integration test) in a module with this Failsafe (failsafeOf)? */
export const isIntegrationTest = (failsafe, className) => !!failsafe?.configured && failsafe.includes.some((p) => matchesPattern(p, className)) && !failsafe.excludes.some((p) => matchesPattern(p, className));

// ------------------------------------------------------------------ the command
/** Arguments as a shell would split them (quotes group, no variables): `-Dx="a b" clean`. */
export function splitArgs(s) {
  const out = [];
  let cur = null;
  let q = null;
  for (const ch of String(s || '')) {
    if (q) { if (ch === q) q = null; else cur += ch; } else if (ch === '"' || ch === "'") { q = ch; cur ??= ''; } else if (/\s/.test(ch)) { if (cur !== null) out.push(cur); cur = null; } else cur = (cur ?? '') + ch;
  }
  if (cur !== null) out.push(cur);
  return out;
}
/**
 * The Maven panel's options, for every run: offline (-o), profiles (-P a,!b: on, or off what is
 * on by default), skip tests (-DskipTests: goals only; a test run runs its tests).
 */
export function optionArgs(o = {}, kind = 'goals') {
  const profiles = (Array.isArray(o.profiles) ? o.profiles : []).map(String).filter((p) => /^[!-]?[\w.:-]+$/.test(p));
  return [...(o.offline ? ['-o'] : []), ...(profiles.length ? ['-P', profiles.join(',')] : []), ...(o.skipTests && kind !== 'test' ? ['-DskipTests'] : [])];
}
/** A Spock iteration ("feature [a: 1, #0]") runs as its feature. */
export const featureOf = (name) => String(name).replace(/ \[[^\]]*#\d+\]$/, '');
/** -Dtest's list: Class, Class#m1+m2 (a name with , or + runs its whole class: -Dtest cannot say it). */
export function testFilter(tests) {
  const by = new Map();
  for (const t of tests) {
    if (!by.has(t.className)) by.set(t.className, new Set());
    const s = by.get(t.className);
    if (s === 'all') continue;
    const m = t.method ? featureOf(t.method) : null;
    if (!m || /[,+]/.test(m)) by.set(t.className, 'all');
    else s.add(m);
  }
  return [...by].map(([c, s]) => (s === 'all' || !s.size ? c : `${c}#${[...s].join('+')}`)).join(',');
}

/**
 * The Maven arguments for a job: {args, reactor, modules, planned}. `job`: {kind: 'compile'},
 * {kind: 'test', scope: 'all'}, {kind: 'test', path} (a folder or a file: its tests),
 * {kind: 'test', path, method}, {kind: 'test', tests: [{className, method?, module?|file?}]}.
 */
export function plan(root, job, extraArgs = '', ctx = {}) {
  if (job.tool === 'gradle') return planGradle(root, job, extraArgs, ctx);
  const base = ['-B', '-ntp', ...splitArgs(extraArgs), ...optionArgs(job.options, job.kind)];
  if (job.kind === 'goals') {
    const goals = splitArgs(job.goals);
    if (!goals.length) throw httpError(400, 'no goals to run (e.g. clean install)');
    const abs = path.resolve(root, job.module || '.');
    if (!inside(root, abs)) throw httpError(400, 'outside the project');
    const reactor = reactorOf(root, abs);
    if (!reactor) throw httpError(400, 'no pom.xml in this project: goals run with Maven');
    // a module of the reactor: -pl it (-am: with the modules it needs, built first)
    const mod = abs !== reactor && fs.existsSync(path.join(abs, 'pom.xml')) ? path.relative(reactor, abs) : null;
    const pl = mod ? ['-pl', mod, ...(job.alsoMake ? ['-am'] : [])] : [];
    return { reactor, args: [...base, ...goals, ...pl], modules: [], planned: [], label: `mvn ${goals.join(' ')}${mod ? ` · ${path.relative(root, abs)}` : reactor !== root ? ` · ${path.relative(root, reactor)}` : ''}` };
  }
  if (job.kind === 'compile') {
    const reactor = reactorOf(root, job.path ? path.resolve(root, job.path) : root);
    if (!reactor) throw httpError(400, 'no pom.xml in this project: the build runs Maven');
    return { reactor, args: [...base, 'test-compile'], modules: [], planned: [], label: 'Compile (main and test code)' };
  }
  const testArgs = ['-Dmaven.test.failure.ignore=true', '-Dsurefire.failIfNoSpecifiedTests=false', '-DfailIfNoTests=false', '-DtrimStackTrace=false'];
  let tests;
  let label;
  if (job.tests) {
    tests = job.tests.map((t) => ({ className: String(t.className), method: t.method ? String(t.method) : null, module: inside(root, t.module ? path.resolve(root, t.module) : t.file ? moduleOf(root, path.resolve(root, t.file)) : null) }));
    label = tests.length === 1 ? `${simple(tests[0].className)}${tests[0].method ? '.' + featureOf(tests[0].method) : ''}` : `${tests.length} tests`;
  } else {
    const abs = path.resolve(root, job.path || '.');
    if (!abs.startsWith(root)) throw httpError(400, 'outside the project');
    const reactor = reactorOf(root, abs);
    if (!reactor) throw httpError(400, 'no pom.xml in this project: tests run with Maven');
    // the whole project: Maven's own idea of the tests (the pom's includes and excludes);
    // with the integration tests: up to verify (Failsafe's goals run there)
    if (job.scope === 'all-it') return { reactor, args: [...base, 'verify', ...testArgs], modules: [], planned: [], label: 'All tests incl. integration', runs: { unit: true, it: true } };
    if (job.scope === 'all' || abs === reactor) return { reactor, args: [...base, 'test', ...testArgs], modules: [], planned: [], label: 'All tests', runs: { unit: true } };
    const found = testsIn(root, abs, ctx);
    // a folder: the build finds its tests (by their package)
    const byPattern = !job.method && fs.statSync(abs).isDirectory() && folderPlan(root, abs, found, base, testArgs, job);
    if (byPattern) return byPattern;
    if (!found.length) throw httpError(400, `no tests in ${path.relative(root, abs) || 'the project'} (JUnit, TestNG or Spock tests under src/test)`);
    tests = found.map((t) => ({ ...t, method: job.method || null }));
    const rel = path.relative(root, abs);
    label = job.method ? `${simple(tests[0].className)}.${featureOf(job.method)}` : fs.statSync(abs).isDirectory() ? `Tests in ${rel}` : simple(tests[0].className);
  }
  const reactor = reactorOf(root, tests[0].module || root);
  if (!reactor) throw httpError(400, 'no pom.xml for these tests');
  const modules = [...new Set(tests.map((t) => t.module).filter((m) => m && m !== reactor))];
  const pl = modules.length ? ['-pl', modules.map((m) => path.relative(reactor, m)).join(','), '-am'] : [];
  // Surefire's or Failsafe's: by the module's Failsafe (read once per module)
  const failsafe = new Map();
  const isIt = (t) => {
    const m = t.module || reactor;
    if (!failsafe.has(m)) failsafe.set(m, failsafeOf(root, m, job.options?.profiles || []));
    return isIntegrationTest(failsafe.get(m), t.className);
  };
  const its = tests.filter(isIt);
  const units = tests.filter((t) => !its.includes(t));
  const planned = tests.map((t) => ({ className: t.className, method: t.method ? featureOf(t.method) : null, module: t.module, ...(its.includes(t) ? { it: true } : {}) }));
  if (!its.length) return { reactor, args: [...base, 'test', ...pl, `-Dtest=${testFilter(tests)}`, ...testArgs], modules, label, planned, runs: { unit: true } };
  // integration tests: verify, Failsafe's -Dit.test (the same filter as -Dtest); Surefire runs
  // the others of the selection, or nothing (a name no class has)
  return {
    reactor, modules, label, planned, runs: { unit: units.length > 0, it: true },
    args: [...base, 'verify', ...pl, `-Dtest=${units.length ? testFilter(units) : 'NoSuchTest'}`, `-Dit.test=${testFilter(its)}`, ...testArgs, '-Dfailsafe.failIfNoSpecifiedTests=false'],
  };
}
/**
 * A folder's tests for Maven, by their package: -Dtest with the package's path and every class
 * below it (com/shop, then **, then *: the comment cannot spell the pattern),
 * with -pl its modules. Its integration tests (Failsafe's includes, by name, in modules that
 * declare Failsafe): verify, -Dit.test with those includes under the package, and Surefire's
 * filter leaves them out. null when that cannot be said as patterns (Failsafe's includes as
 * %regex, modules with and without Failsafe together): then the classes found run by name.
 */
function folderPlan(root, abs, found, base, testArgs, job) {
  const srcs = testSourcesIn(abs);
  if (!srcs.length) return null;
  const modules = [...new Set(srcs.map((f) => moduleOf(root, f)).filter(Boolean))];
  const reactor = reactorOf(root, modules[0] || abs);
  if (!reactor) return null;
  const tr = testRootOf(abs);
  const prefix = tr?.lang ? tr.pkg : '';
  const all = prefix ? `${prefix}/**/*` : '**/*';
  const fsOf = new Map(modules.map((m) => [m, failsafeOf(root, m, job.options?.profiles || [])]));
  const isIt = (f, cls) => isIntegrationTest(fsOf.get(moduleOf(root, f)), cls);
  const mods = modules.filter((m) => m !== reactor);
  const pl = mods.length ? ['-pl', mods.map((m) => path.relative(reactor, m)).join(','), '-am'] : [];
  const planned = found.map((t) => ({ className: t.className, method: null, module: t.module, ...(isIt(t.file, t.className) ? { it: true } : {}) }));
  const label = `Tests in ${path.relative(root, abs)}`;
  const its = srcs.filter((f) => isIt(f, classOfFile(f)));
  if (!its.length) return { reactor, modules, label, planned, runs: { unit: true }, args: [...base, 'test', ...pl, `-Dtest=${all}`, ...testArgs] };
  if (modules.some((m) => !fsOf.get(m).configured)) return null;
  const pat = (x) => /^\*\*\/([^/%]+?)(?:\.java|\.class|\.groovy|\.kt)?$/.exec(x)?.[1] || null;
  const uniq = (xs) => [...new Set(xs)];
  const inc = uniq(modules.flatMap((m) => fsOf.get(m).includes)).map(pat);
  const exc = uniq(modules.flatMap((m) => fsOf.get(m).excludes)).map(pat);
  if (!inc.length || inc.some((x) => !x) || exc.some((x) => !x)) return null;
  const units = srcs.length > its.length;
  const unitFilter = units ? [all, ...inc.map((x) => `!**/${x}`)].join(',') : 'NoSuchTest';
  const itFilter = [...inc.map((x) => (prefix ? `${prefix}/**/${x}` : `**/${x}`)), ...exc.map((x) => `!**/${x}`)].join(',');
  return {
    reactor, modules, label, planned, runs: { unit: units, it: true },
    args: [...base, 'verify', ...pl, `-Dtest=${unitFilter}`, `-Dit.test=${itFilter}`, ...testArgs, '-Dfailsafe.failIfNoSpecifiedTests=false'],
  };
}
/** A job for Gradle: what plan() does for Maven (a folder's tests by their package, the others found the same way). */
function planGradle(root, job, extraArgs, ctx = {}) {
  const opts = { extraArgs: splitArgs(extraArgs) };
  const where = path.resolve(root, (job.kind === 'goals' ? job.module : job.path) || job.tests?.[0]?.module || (job.tests?.[0]?.file ? path.dirname(job.tests[0].file) : '.'));
  if (!inside(root, where)) throw httpError(400, 'outside the project');
  const buildRoot = gradleRootOf(root, where) || gradleRootOf(root, root);
  if (!buildRoot) throw httpError(400, 'no build.gradle in this project: this runs with Gradle');
  if (job.kind === 'goals') return gradlePlan(buildRoot, { ...job, moduleDir: where }, opts);
  if (job.kind === 'compile') return gradlePlan(buildRoot, job, opts);
  let tests;
  let label;
  if (job.tests) {
    tests = job.tests.map((t) => {
      const file = t.file ? inside(root, path.resolve(root, t.file)) : null;
      const module = inside(root, t.module ? path.resolve(root, t.module) : file ? moduleOf(root, file) : null) || buildRoot;
      return { className: String(t.className), method: t.method ? featureOf(String(t.method)) : null, module, task: testTaskOf(module, { file, className: t.className }) };
    });
    label = tests.length === 1 ? `${simple(tests[0].className)}${tests[0].method ? '.' + tests[0].method : ''}` : `${tests.length} tests`;
  } else {
    if (job.scope === 'all' || job.scope === 'all-it' || where === buildRoot || where === root) return gradlePlan(buildRoot, { ...job, kind: 'test' }, opts);
    // a project's folder: its test task (and its integrationTest), as its build has them
    if (isGradleProject(root, where)) {
      const pp = projectPath(buildRoot, where);
      const tasks = hasIntegrationTests(where) ? ['test', 'integrationTest'] : ['test'];
      const p = gradlePlan(buildRoot, { ...job, kind: 'test' }, { ...opts, tasks: tasks.map((t) => (pp === ':' ? `:${t}` : `${pp}:${t}`)), label: `Tests in ${path.relative(root, where)}` });
      p.modules = [where];
      return p;
    }
    const found = testsIn(root, where, ctx);
    // a folder: the build finds its tests, by the package (--tests 'com.shop.*') in its source set's task
    const tr = !job.method && fs.statSync(where).isDirectory() ? testRootOf(where) : null;
    const project = tr && isGradleProject(root, tr.moduleDir) ? tr.moduleDir : null;
    if (project) {
      const pp = projectPath(buildRoot, project);
      const task = tr.set === 'integrationTest' ? 'integrationTest' : 'test';
      const lbl = `Tests in ${path.relative(root, where)}`;
      const p = tr.lang && tr.pkg
        ? gradlePlan(buildRoot, { ...job, kind: 'test' }, { ...opts, tests: [{ className: `${tr.pkg.replace(/\//g, '.')}.*`, module: project, task }], label: lbl })
        : gradlePlan(buildRoot, { ...job, kind: 'test' }, { ...opts, tasks: [pp === ':' ? `:${task}` : `${pp}:${task}`], label: lbl });
      p.modules = [project];
      p.planned = found.map((t) => ({ className: t.className, method: null, module: t.module, ...(task === 'integrationTest' ? { it: true } : {}) }));
      return p;
    }
    if (!found.length) throw httpError(400, `no tests in ${path.relative(root, where) || 'the project'} (JUnit, TestNG or Spock tests under src/test)`);
    tests = found.map((t) => ({ ...t, module: t.module || buildRoot, method: job.method ? featureOf(job.method) : null, task: testTaskOf(t.module || buildRoot, { file: t.file }) }));
    label = job.method ? `${simple(tests[0].className)}.${featureOf(job.method)}` : fs.statSync(where).isDirectory() ? `Tests in ${path.relative(root, where)}` : simple(tests[0].className);
  }
  return gradlePlan(buildRoot, job, { ...opts, tests, label });
}
const simple = (c) => String(c).split('.').pop();
/**
 * The JVMs a Debug run waits in: [{port, which: 'unit' | 'it'}]. `runs`: what the plan runs
 * ({unit, it}); the first gets `debugPort`, the second `debugPortIt` (server/index.js gives both).
 */
export function debugPortsOf(request, runs = { unit: true }) {
  if (!request.debugPort) return [];
  const out = [];
  if (runs.unit) out.push({ port: request.debugPort, which: 'unit' });
  if (runs.it) out.push({ port: out.length ? request.debugPortIt || request.debugPort + 1 : request.debugPort, which: 'it' });
  return out;
}
const inside = (root, p) => (p && (p === root || p.startsWith(root + path.sep)) ? p : null);
function httpError(status, message) { return Object.assign(new Error(message), { status }); }

// ------------------------------------------------------------------ reading the output
/**
 * Compile errors and warnings in Maven's output: javac's `[ERROR] /f.java:[12,5] text` (with
 * its indented lines after it), Groovy's `/f.groovy: 18: text @ line 18, column 10.`. Each
 * once (Maven repeats them in its summary). [{file (absolute), line, col, severity: 1 | 2, message}]
 */
const JAVAC_PLAIN = /^(\/[^:]+\.java):(\d+): ([^\s:/][^:/]{0,24}): (.*)$/;
const WARNING_WORD = /warn|avert|avvert|advert|aviso|ostrzeż|varov|警告|경고|предупр/i;
export function parseProblems(lines) {
  const out = [];
  const seen = new Set();
  const add = (p) => { const k = `${p.file}:${p.line}:${p.col}:${p.message}`; if (!seen.has(k)) { seen.add(k); out.push(p); } };
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m = /^\[(ERROR|WARNING)\] (\/[^:\[]+\.(?:java|kt)):\[(\d+),(\d+)\] (.*)$/.exec(l);
    if (m) { cur && add(cur); cur = { file: m[2], line: +m[3], col: +m[4], severity: m[1] === 'ERROR' ? 1 : 2, message: m[5].trim() }; continue; }
    // javac as Gradle shows it: `/f.java:12: error: text` (the word in the JDK's language:
    // Fehler, erreur, …), the source line, a caret under the column
    m = JAVAC_PLAIN.exec(l);
    if (m) {
      cur && add(cur);
      cur = { file: m[1], line: +m[2], col: 1, severity: WARNING_WORD.test(m[3]) ? 2 : 1, message: m[4].trim() };
      const caret = /^(\s*)\^\s*$/.exec(lines[i + 2] || '');
      if (caret) { cur.col = caret[1].length + 1; i += 2; }
      continue;
    }
    m = /^(?:\[(?:ERROR|WARNING)\] )?(\/[^:]+\.(?:groovy|gvy|gy)): (\d+): (.*?)(?:\s*@ line (\d+), column (\d+)\.)?\s*$/.exec(l);
    if (m) {
      cur && add(cur);
      cur = { file: m[1], line: +m[2], col: m[5] ? +m[5] : 1, severity: 1, message: m[3].trim() };
      const at = !m[4] && /^(?:\[ERROR\] )?\s*@ line (\d+), column (\d+)\./.exec(lines[i + 1] || '');
      if (at) { cur.col = +at[2]; i++; }
      add(cur); cur = null;
      continue;
    }
    // javac's further lines of one message ("  symbol: …")
    if (cur && /^(\[(ERROR|WARNING)\])?\s{2,}\S/.test(l) && !/^\[(ERROR|WARNING)\]\s+(at |->)/.test(l)) { cur.message += '\n' + l.replace(/^\[(ERROR|WARNING)\]/, '').trim(); continue; }
    if (cur) { add(cur); cur = null; }
  }
  if (cur) add(cur);
  return out;
}

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unxml = (s) => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e] ?? m));
const attrs = (s) => { const o = {}; for (const m of String(s).matchAll(/([\w:-]+)="([^"]*)"/g)) o[m[1]] = unxml(m[2]); return o; };
const body = (s) => { if (s == null) return ''; const parts = [...s.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)]; return parts.length ? parts.map((p) => p[1]).join('') : unxml(s); };

/**
 * One Surefire / Failsafe report (TEST-<class>.xml): {className, time, tests: [{name, status:
 * passed | failed | error | skipped, time, message, type, trace, out, err}]}.
 */
export function parseReport(xml) {
  const suite = /<testsuite\b([^>]*)>/.exec(xml);
  if (!suite) return null;
  const sa = attrs(suite[1]);
  const tests = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const a = attrs(m[1]);
    const inner = m[2] || '';
    const fail = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(inner);
    const skip = /<skipped\b([^>]*?)(?:\/>|>([\s\S]*?)<\/skipped>)/.exec(inner);
    const fa = fail ? attrs(fail[2]) : skip ? attrs(skip[1]) : {};
    const out = /<system-out>([\s\S]*?)<\/system-out>/.exec(inner);
    const err = /<system-err>([\s\S]*?)<\/system-err>/.exec(inner);
    tests.push({
      name: a.name || '', status: fail ? (fail[1] === 'failure' ? 'failed' : 'error') : skip ? 'skipped' : 'passed', time: Number(a.time) || 0,
      message: fa.message || null, type: fa.type || null, trace: fail ? body(fail[3]) : null, out: out ? body(out[1]) : '', err: err ? body(err[1]) : '',
    });
  }
  return { className: sa.name, time: Number(sa.time) || 0, tests };
}

/** One word for a POSIX shell: as it is when it is safe, else in single quotes. */
export function shellQuote(a) { return /^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`; }
/** A command as a line to paste into a terminal in `cwd`: [JAVA_HOME=…] program args (the project's wrapper as ./mvnw). */
export function shellLine(cmd, cwd, javaHome = '') {
  const words = cmd.map((a) => (a === path.join(cwd, 'mvnw') ? './mvnw' : a === path.join(cwd, 'gradlew') ? './gradlew' : a));
  return `${javaHome ? `JAVA_HOME=${shellQuote(javaHome)} ` : ''}${words.map(shellQuote).join(' ')}`;
}

// ------------------------------------------------------------------ a job
export class Maven {
  /** `send(ev)`: to the pages. `settings()`: the Build settings now ({maven, javaHome, args}). */
  constructor({ root, send, settings = () => ({}), index = () => null }) {
    this.root = root;
    this.index = index;
    this.send = send;
    this.settings = settings;
    this.job = null;
    this.proc = null;
  }
  /** What a page needs to show the last job: its meta, its output (the end), problems, results. */
  state() {
    const j = this.job;
    if (!j) return { job: null };
    return { job: this.meta(), lines: j.lines.slice(-5000), firstLine: Math.max(0, j.lines.length - 5000), problems: j.problems, results: [...j.results.values()], planned: j.planned, running: j.running, logs: Object.fromEntries(j.logs) };
  }
  meta() {
    const j = this.job;
    return { id: j.id, kind: j.kind, tool: j.tool, debug: !!j.request?.debugPort, debugPorts: j.debugPorts || [], label: j.label, request: j.request, cmd: j.cmd, cwd: j.cwd, line: j.line, started: j.started, ended: j.ended || null, status: j.status, code: j.code ?? null, via: j.via, summary: j.summary || null };
  }
  /**
   * What a request runs, without running it: {cmd, cwd, line (for a terminal in cwd), javaHome,
   * plan, mvn}. Copy Maven Command shows `line`.
   */
  command(request) {
    const s = this.settings() || {};
    const where = request.kind === 'goals' ? request.module : request.path || request.tests?.[0]?.module || request.tests?.[0]?.file;
    const tool = toolFor(this.root, where || '.', request.tool);
    if (!tool) throw httpError(400, 'no pom.xml or build.gradle in this project: builds and tests run with Maven or Gradle');
    request = { ...request, tool };
    const javaHome = s.javaHome ? s.javaHome.replace(/^~(?=\/|$)/, os.homedir()) : '';
    if (tool === 'gradle') {
      const p = plan(this.root, request, s.gradleArgs, { index: this.index() });
      const g = findGradle(p.reactor, s.gradle);
      if (g.problem) throw httpError(400, g.problem);
      // --continue: the other projects' tests also run when one project's fail
      const cmd = [...g.cmd, ...(request.kind === 'test' ? ['--continue'] : []), ...p.args];
      return { tool, cmd, cwd: p.reactor, line: shellLine(cmd, p.reactor, javaHome), javaHome, plan: p, mvn: g, debugPorts: p.debugPorts || [] };
    }
    const p = plan(this.root, request, s.args, { index: this.index() });
    const mvn = findMaven(p.reactor, s.maven);
    if (mvn.problem) throw httpError(400, mvn.problem);
    // Debug: the test JVM waits for the debugger on its port (server/debug.js attaches). Surefire's
    // and Failsafe's JVMs run one after the other: each its own port, its own debug session
    const debugPorts = debugPortsOf(request, p.runs);
    const jdwp = (port) => `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`;
    const debug = debugPorts.map((d) => `-Dmaven.${d.which === 'it' ? 'failsafe' : 'surefire'}.debug=${jdwp(d.port)}`);
    const cmd = [...mvn.cmd, ...p.args, ...debug];
    return { tool, cmd, cwd: p.reactor, line: shellLine(cmd, p.reactor, javaHome), javaHome, plan: p, mvn, debugPorts };
  }
  /** Starts a job; one at a time (`replace`: the running one is stopped first). */
  async run(request, { replace = false } = {}) {
    if (this.job?.status === 'running') {
      if (!replace) throw httpError(409, 'a build is running: stop it first');
      await this.stop();
    }
    const c = this.command(request);
    const p = c.plan;
    const env = { ...process.env };
    if (c.javaHome) { env.JAVA_HOME = c.javaHome; env.PATH = `${path.join(env.JAVA_HOME, 'bin')}${path.delimiter}${env.PATH}`; }
    const j = this.job = {
      id: Date.now().toString(36), kind: request.kind, tool: c.tool, label: p.label, request, cmd: c.cmd, cwd: c.cwd, line: c.line, via: c.mvn.via,
      started: Date.now(), status: 'running', lines: [], problems: [], results: new Map(), planned: p.planned, logs: new Map(), modules: p.modules, running: null, reportsSeen: new Map(), debugPorts: c.debugPorts,
    };
    this.send({ kind: 'start', job: this.meta(), planned: j.planned });
    let proc;
    try {
      proc = spawn(j.cmd[0], j.cmd.slice(1), { cwd: j.cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return this.finish(j, -1, e.message); }
    this.proc = proc;
    let pending = [];
    let partial = '';
    const flush = () => { if (pending.length) { this.send({ kind: 'out', id: j.id, from: j.lines.length - pending.length, lines: pending }); pending = []; } };
    const timer = setInterval(() => { flush(); this.scanReports(j); }, 400);
    const onData = (d) => {
      const text = partial + d.toString('utf8');
      const parts = text.split(/\r?\n/);
      partial = parts.pop();
      for (const l of parts) this.line(j, l, pending);
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (e) => { this.line(j, `[ide] ${e.message}`, pending); });
    proc.on('close', (code, signal) => {
      clearInterval(timer);
      if (partial) this.line(j, partial, pending);
      flush();
      this.finish(j, code ?? -1, signal || j.stopping ? `stopped (${signal || 'by request'})` : null);
    });
    return this.meta();
  }
  /** One line of output: kept, sent, and read (compile errors, which test class runs). */
  line(j, l, pending) {
    if (j.lines.length >= MAX_LINES) { if (j.lines.length === MAX_LINES) { j.lines.push('[ide] … the output goes on; the IDE keeps the first lines only'); pending.push(j.lines.at(-1)); } return; }
    j.lines.push(l);
    pending.push(l);
    const run = /^\[(?:INFO|IDE)\] Running (\S+)\s*$/.exec(l);
    if (run) { j.running = { className: run[1], from: j.lines.length }; this.send({ kind: 'running', id: j.id, className: run[1] }); return; }
    const end = /^\[(?:INFO|ERROR|WARNING)\] Tests run: .* in (\S+)\s*$/.exec(l) || /^\[IDE\] Finished (\S+)\s*$/.exec(l);
    if (end && j.running?.className === end[1]) { j.logs.set(end[1], j.lines.slice(j.running.from - 1, j.lines.length).join('\n')); j.running = null; }
    // compile errors as they come (javac lists them before the summary)
    if (/\.(java|kt):\[\d+,\d+\]|\.java:\d+: [^\s:/][^:/]{0,24}: |\.(groovy|gvy|gy): \d+: |@ line \d+, column \d+\./.test(l) || (j.problems.length && /^\[(ERROR|WARNING)\]\s{2,}/.test(l))) {
      clearTimeout(j.probTimer);
      j.probTimer = setTimeout(() => this.problems(j), 150);
    }
  }
  problems(j) {
    const ps = parseProblems(j.lines).map((p) => ({ ...p, path: p.file.startsWith(this.root + path.sep) ? path.relative(this.root, p.file) : null }));
    j.problems = ps;
    this.send({ kind: 'problems', id: j.id, problems: ps });
  }
  /** The reports written since the job started: new results to the pages. */
  scanReports(j) {
    const dirs = new Map(); // a folder of reports -> its module
    // Maven: <module>/target/surefire-reports; Gradle: <project>/build/test-results/<test task>
    const add = (m) => {
      if (j.tool === 'gradle') {
        const base = path.join(m, 'build', 'test-results');
        let ents; try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch { return; }
        for (const e of ents) if (e.isDirectory()) dirs.set(path.join(base, e.name), m);
      } else for (const d of ['surefire-reports', 'failsafe-reports']) dirs.set(path.join(m, 'target', d), m);
    };
    const mods = j.modules.length ? j.modules : [j.cwd];
    mods.forEach(add);
    // a run of the whole project: every module's reports
    if (!j.modules.length) {
      const out = j.tool === 'gradle' ? 'build' : 'target';
      const walk = (d, depth) => {
        let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'src') continue;
          const f = path.join(d, e.name);
          if (e.name === out) add(d); else if (depth < 6) walk(f, depth + 1);
        }
      };
      walk(j.cwd, 0);
    }
    const changed = [];
    for (const [d, module] of dirs) {
      let files; try { files = fs.readdirSync(d); } catch { continue; }
      for (const f of files) {
        if (!/^TEST-.*\.xml$/.test(f)) continue;
        const file = path.join(d, f);
        let st; try { st = fs.statSync(file); } catch { continue; }
        if (st.mtimeMs < j.started - 1000 || j.reportsSeen.get(file) === st.mtimeMs) continue;
        let r; try { r = parseReport(fs.readFileSync(file, 'utf8')); } catch { continue; }
        if (!r) continue; // still being written
        j.reportsSeen.set(file, st.mtimeMs);
        const res = { ...r, module: path.relative(this.root, module) || '.', log: j.logs.get(r.className) || null };
        j.results.set(`${res.module}:${r.className}`, res);
        changed.push(res);
      }
    }
    if (changed.length) this.send({ kind: 'results', id: j.id, results: changed });
  }
  finish(j, code, note) {
    if (j.status !== 'running') return;
    this.scanReports(j);
    clearTimeout(j.probTimer);
    if (j.lines.some((l) => /\.(java|kt):\[\d+,\d+\]|\.java:\d+: [^\s:/][^:/]{0,24}: |\.(groovy|gvy|gy): \d+: /.test(l))) this.problems(j);
    // logs of classes that came after their report
    for (const r of j.results.values()) if (!r.log && j.logs.has(r.className)) r.log = j.logs.get(r.className);
    const all = [...j.results.values()].flatMap((r) => r.tests);
    const count = (s) => all.filter((t) => t.status === s).length;
    j.summary = { tests: all.length, passed: count('passed'), failed: count('failed') + count('error'), skipped: count('skipped'), errors: j.problems.filter((p) => p.severity === 1).length };
    j.code = code;
    j.ended = Date.now();
    j.status = note && /stopped/.test(note) ? 'stopped' : j.summary.failed ? 'failed' : code !== 0 ? 'error' : 'passed';
    if (note) j.lines.push(`[ide] ${note}`);
    this.proc = null;
    this.send({ kind: 'done', job: this.meta(), results: [...j.results.values()], problems: j.problems });
  }
  /** Stops the running job (its whole process group: Maven and the test JVMs it forked). */
  stop() {
    const p = this.proc;
    if (!p || p.exitCode !== null) return Promise.resolve(false);
    // Maven's JVM handles SIGTERM itself and exits 143, without a signal: so it is noted here
    if (this.job) this.job.stopping = true;
    return new Promise((resolve) => {
      const kill = (sig) => { try { process.platform === 'win32' ? p.kill(sig) : process.kill(-p.pid, sig); } catch { /* gone */ } };
      const t = setTimeout(() => kill('SIGKILL'), 5000);
      p.once('close', () => { clearTimeout(t); resolve(true); });
      kill('SIGTERM');
    });
  }
}

/** The Maven version line (`Apache Maven 3.9.9 …`), for Settings; null when it does not run. */
export function mavenVersion(cmd, javaHome = '') {
  try {
    const env = { ...process.env };
    if (javaHome) env.JAVA_HOME = javaHome;
    const out = execFileSync(cmd[0], [...cmd.slice(1), '-v'], { env, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    return /Apache Maven [^\s]+/.exec(out)?.[0] || out.split('\n')[0];
  } catch { return null; }
}
