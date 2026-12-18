// server/gradle.js and Gradle's side of server/maven.js: a build's projects (settings.gradle, a
// project configured by the root), which tool runs what, the commands for compile, tests and
// tasks, `gradle tasks` read, javac's errors as Gradle shows them (in any language), the main
// classes' projects. No Gradle needed: nothing here runs it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gradleBuilds, gradleRootOf, gradleProjectOf, includes, pluginsOf, parseTasks, projectPath, taskOf, findGradle, INIT_SCRIPT } from '../server/gradle.js';
import { plan, toolFor, moduleOf, parseProblems } from '../server/maven.js';
import { mainClasses } from '../server/run.js';

let root;
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-gradle-')));
  // a Gradle build (core and app configured by the root, libs:util with its own build file) and a Maven project
  w('shop/settings.gradle', "rootProject.name = 'shop'\ninclude 'core', 'app'\ninclude(':libs:util') // the utils\n/* include 'old' */\n");
  w('shop/build.gradle', "subprojects {\n  apply plugin: 'groovy'\n  repositories { mavenCentral() }\n}\nproject(':app') {\n  apply plugin: 'application'\n}\n");
  w('shop/libs/util/build.gradle.kts', 'plugins {\n  `java-library`\n}\n');
  w('shop/core/src/main/java/shop/Item.java', 'package shop;\npublic class Item {}\n');
  w('shop/core/src/test/groovy/shop/ItemSpec.groovy', 'package shop\nclass ItemSpec extends spock.lang.Specification {\n  def "a feature"() { expect: true }\n}\n');
  w('shop/app/src/integrationTest/groovy/shop/app/CheckoutIT.groovy', 'package shop.app\nclass CheckoutIT extends spock.lang.Specification {\n  def "pays"() { expect: true }\n}\n');
  w('shop/app/src/main/java/shop/app/Main.java', 'package shop.app;\npublic class Main { public static void main(String[] a) {} }\n');
  w('shop/gradlew', '#!/bin/sh\n');
  fs.chmodSync(path.join(root, 'shop/gradlew'), 0o755);
  w('mvn/pom.xml', '<project><artifactId>m</artifactId></project>');
  w('mvn/src/test/java/a/ATest.java', 'package a;\nclass ATest { @org.junit.jupiter.api.Test void t() {} }\n');
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('settings.gradle: the projects it includes, what the build files apply', () => {
  assert.deepEqual(includes("include 'a', ':b:c'\ninclude(\"d\")\n// include 'x'\n"), ['a', 'b:c', 'd']);
  assert.deepEqual(pluginsOf("plugins {\n  id 'groovy'\n  id(\"org.springframework.boot\") version '3'\n}\napply plugin: 'war'"), ['groovy', 'org.springframework.boot', 'war']);
  const [b] = gradleBuilds(root);
  assert.equal(b.dir, 'shop');
  assert.equal(b.name, 'shop');
  assert.equal(b.wrapper, true);
  assert.deepEqual(b.projects.map((p) => [p.path, p.dir, p.buildFile]), [[':', 'shop', 'shop/build.gradle'], [':core', 'shop/core', null], [':app', 'shop/app', null], [':libs:util', 'shop/libs/util', 'shop/libs/util/build.gradle.kts']]);
  assert.deepEqual(b.projects.map((p) => p.plugins.join(',')), ['', 'groovy', 'groovy,application', 'java-library,groovy']);
  assert.deepEqual(gradleBuilds(path.join(root, 'mvn')), []);
});

test('which project, which tool', () => {
  const shop = path.join(root, 'shop');
  assert.equal(gradleRootOf(root, path.join(shop, 'core/src/main/java/shop/Item.java')), shop);
  assert.equal(gradleProjectOf(root, path.join(shop, 'core/src/main/java/shop/Item.java')), path.join(shop, 'core'));
  assert.equal(gradleProjectOf(root, path.join(shop, 'libs/util')), path.join(shop, 'libs/util'));
  assert.equal(moduleOf(root, path.join(shop, 'app/src/main/java/shop/app/Main.java')), path.join(shop, 'app'));
  assert.equal(moduleOf(root, path.join(root, 'mvn/src/test/java/a/ATest.java')), path.join(root, 'mvn'));
  assert.equal(projectPath(shop, path.join(shop, 'libs/util')), ':libs:util');
  assert.equal(taskOf(':', 'test'), ':test');
  assert.equal(taskOf(':core', 'test'), ':core:test');
  assert.equal(toolFor(root, 'shop/core'), 'gradle');
  assert.equal(toolFor(root, 'mvn/src'), 'maven');
  assert.equal(toolFor(root, 'mvn', 'gradle'), 'maven'); // no Gradle build there
  assert.equal(toolFor(root, '.'), null); // the folder above both: neither (as Maven before: no pom.xml here)
  assert.equal(findGradle(shop).via, 'the build’s wrapper (gradlew)');
});

test('Gradle commands: compile, tests, a project, one test, tasks in a project', () => {
  const g = (job) => { const p = plan(root, { ...job, tool: 'gradle' }); return { reactor: path.relative(root, p.reactor), args: p.args.slice(p.args.indexOf(INIT_SCRIPT) + 1), label: p.label, modules: p.modules.map((m) => path.relative(root, m)) }; };
  assert.deepEqual(g({ kind: 'compile', path: 'shop' }).args, ['classes', 'testClasses']);
  assert.deepEqual(g({ kind: 'test', path: 'shop' }), { reactor: 'shop', args: ['test'], label: 'All tests', modules: [] });
  assert.deepEqual(g({ kind: 'test', path: 'shop/core' }), { reactor: 'shop', args: [':core:test'], label: 'Tests in shop/core', modules: ['shop/core'] });
  const one = g({ kind: 'test', path: 'shop/core/src/test/groovy/shop/ItemSpec.groovy', method: 'a feature [x: 1, #0]' });
  assert.deepEqual(one.args, [':core:test', '--tests', 'shop.ItemSpec.a feature']);
  assert.equal(one.label, 'ItemSpec.a feature');
  assert.deepEqual(g({ kind: 'test', tests: [{ className: 'shop.ItemSpec', module: 'shop/core' }, { className: 'shop.app.AppTest', method: 'm', module: 'shop/app' }] }).args, [':core:test', '--tests', 'shop.ItemSpec', ':app:test', '--tests', 'shop.app.AppTest.m']);
  assert.deepEqual(g({ kind: 'goals', goals: 'clean build :app:run', module: 'shop/core', options: { offline: true, skipTests: true } }), { reactor: 'shop', args: ['--offline', ':core:clean', ':core:build', ':app:run', '-x', 'test'], label: 'gradle clean build :app:run · :core', modules: [] });
  assert.deepEqual(g({ kind: 'goals', goals: 'build', module: 'shop' }).args, ['build']); // the root: every project's
  // a folder in the test sources: Gradle finds its tests, by the package; the source set's task
  const pkg = plan(root, { kind: 'test', path: 'shop/core/src/test/groovy/shop', tool: 'gradle' });
  assert.deepEqual(pkg.args.slice(pkg.args.indexOf(INIT_SCRIPT) + 1), [':core:test', '--tests', 'shop.*']);
  assert.deepEqual(pkg.planned.map((t) => t.className), ['shop.ItemSpec'], 'the tool window shows the classes found');
  assert.equal(pkg.label, 'Tests in shop/core/src/test/groovy/shop');
  assert.deepEqual(g({ kind: 'test', path: 'shop/core/src/test' }).args, [':core:test'], 'above the packages: the task');
  assert.deepEqual(g({ kind: 'test', path: 'shop/app/src/integrationTest/groovy/shop' }).args, [':app:integrationTest', '--tests', 'shop.*']);
  const debug = plan(root, { kind: 'test', path: 'shop/core', tool: 'gradle', debugPort: 5005 });
  assert.ok(debug.args.includes('-PideDebugPort=5005'));
  assert.throws(() => plan(root, { kind: 'goals', goals: ' ', module: 'shop', tool: 'gradle' }), /no tasks/);
});

test('Gradle integration tests: src/integrationTest runs with integrationTest, its JVM debugged on a port of its own', () => {
  const g = (job) => { const p = plan(root, { ...job, tool: 'gradle' }); return { args: p.args.slice(p.args.indexOf(INIT_SCRIPT) + 1), planned: p.planned, debugPorts: p.debugPorts, label: p.label }; };
  // a file under src/integrationTest, one feature
  let p = g({ kind: 'test', path: 'shop/app/src/integrationTest/groovy/shop/app/CheckoutIT.groovy', method: 'pays' });
  assert.deepEqual(p.args, [':app:integrationTest', '--tests', 'shop.app.CheckoutIT.pays']);
  assert.equal(p.planned[0].it, true);
  // by name only (Rerun Failed): found under src/integrationTest; with a unit test: both tasks, a port each
  p = g({ kind: 'test', debugPort: 5005, debugPortIt: 5006, tests: [{ className: 'shop.app.CheckoutIT', method: 'pays', module: 'shop/app' }, { className: 'shop.ItemSpec', module: 'shop/core' }] });
  assert.deepEqual(p.args, ['-PideDebugPort=5005', '-PideDebugPort_integrationTest=5006', ':app:integrationTest', '--tests', 'shop.app.CheckoutIT.pays', ':core:test', '--tests', 'shop.ItemSpec']);
  assert.deepEqual(p.debugPorts, [{ port: 5005, which: 'unit' }, { port: 5006, which: 'it' }]);
  // only integration tests: the one port
  assert.deepEqual(g({ kind: 'test', debugPort: 5005, debugPortIt: 5006, tests: [{ className: 'shop.app.CheckoutIT', module: 'shop/app' }] }).args.slice(0, 2), ['-PideDebugPort=5005', ':app:integrationTest']);
  // a project's folder: both of its test tasks; everything: test (and integrationTest when asked)
  assert.deepEqual(g({ kind: 'test', path: 'shop/app' }).args, [':app:test', ':app:integrationTest']);
  assert.deepEqual(g({ kind: 'test', path: 'shop' }).args, ['test']);
  assert.deepEqual(g({ kind: 'test', path: 'shop', scope: 'all-it' }), { args: ['test', 'integrationTest'], planned: [], debugPorts: [], label: 'All tests incl. integration' });
  // the init script: a task's own port first
  assert.match(fs.readFileSync(INIT_SCRIPT, 'utf8'), /findProperty\("ideDebugPort_\$\{t\.name\}"\) \?: project\.findProperty\('ideDebugPort'\)/);
});

test('gradle tasks --all, read', () => {
  const out = `
------------------------------------------------------------
Tasks runnable from project ':app'
------------------------------------------------------------

Application tasks
-----------------
run - Runs this project as a JVM application

Build tasks
-----------
assemble - Assembles the outputs of this project.
build - Assembles and tests this project.

Other tasks
-----------
app:compileJava - Compiles main Java source.
prepareKotlinBuildScriptModel

Rules
-----
Pattern: clean<TaskName>: Cleans the output files of a task.
`;
  assert.deepEqual(parseTasks(out).map((t) => `${t.group}/${t.name}/${t.path}/${t.description}`), [
    'Application/run/run/Runs this project as a JVM application',
    'Build/assemble/assemble/Assembles the outputs of this project.',
    'Build/build/build/Assembles and tests this project.',
    'Other/compileJava/app:compileJava/Compiles main Java source.',
    'Other/prepareKotlinBuildScriptModel/prepareKotlinBuildScriptModel/',
  ]);
});

test('javac errors as Gradle shows them, in the JDK’s language; Groovy’s', () => {
  const ps = parseProblems([
    '> Task :core:compileJava FAILED',
    '/w/Item.java:12: Fehler: Symbol nicht gefunden',
    '    public String getName() { return nam; }',
    '                                     ^',
    '  Symbol: Variable nam',
    '  Ort: Klasse Item',
    '/w/B.java:3: warning: [deprecation] old() in A has been deprecated',
    '    a.old();',
    '     ^',
    '2 errors',
    '/w/D.groovy: 12: Unexpected input: \'(\' @ line 12, column 42.',
  ]);
  assert.deepEqual(ps.map((p) => `${p.file}:${p.line}:${p.col}:${p.severity} ${p.message.replace(/\n/g, ' | ')}`), [
    '/w/Item.java:12:38:1 Symbol nicht gefunden | Symbol: Variable nam | Ort: Klasse Item',
    '/w/B.java:3:6:2 [deprecation] old() in A has been deprecated',
    '/w/D.groovy:12:42:1 Unexpected input: \'(\'',
  ]);
});

test('a top-level build: a project in another folder, an included build, a build of its own, Maven below it', () => {
  const top = path.join(root, 'top');
  w('top/settings.gradle', "rootProject.name = 'top'\ninclude 'lib', 'app'\nproject(':lib').projectDir = file('libs/the-lib')\nincludeBuild 'services/inv'\n");
  w('top/build.gradle', "plugins { id 'base' }\n");
  w('top/libs/the-lib/build.gradle', "plugins { id 'java-library' }\n");
  w('top/app/build.gradle', "plugins { id 'application' }\n");
  w('top/app/src/main/java/app/App.java', 'package app;\nclass App { public static void main(String[] a) {} }\n');
  w('top/services/inv/settings.gradle', "rootProject.name = 'inv'\n");
  w('top/services/inv/build.gradle', "plugins { id 'application' }\n");
  w('top/services/inv/src/main/java/inv/InvMain.java', 'package inv;\nclass InvMain { public static void main(String[] a) {} }\n');
  w('top/services/alone/settings.gradle', "rootProject.name = 'alone'\n");
  w('top/services/alone/build.gradle', "plugins { id 'java' }\n");
  w('top/services/alone/src/main/java/alone/A.java', 'package alone;\nclass A {}\n');
  w('top/mvn-svc/pom.xml', '<project/>');
  w('top/mvn-svc/src/main/java/m/M.java', 'package m;\nclass M {}\n');
  const at = (rel) => path.join(top, rel);
  const r = (p) => p && (path.relative(top, p) || '.');
  assert.equal(r(gradleRootOf(root, at('libs/the-lib/src'))), '.');
  assert.equal(r(gradleProjectOf(root, at('libs/the-lib/src'))), 'libs/the-lib');
  assert.equal(projectPath(top, at('libs/the-lib')), ':lib');
  assert.equal(r(gradleProjectOf(root, at('app/src/main/java/app/App.java'))), 'app');
  assert.equal(r(gradleRootOf(root, at('services/inv/src/main/java/inv/InvMain.java'))), 'services/inv');
  assert.equal(r(gradleRootOf(root, at('services/alone/src'))), 'services/alone');
  assert.equal(toolFor(root, at('mvn-svc/src')), 'maven');
  const t = gradleBuilds(root).filter((b) => b.dir.startsWith('top'));
  assert.deepEqual(t.map((b) => `${b.dir}: ${b.projects.map((p) => `${p.path}=${p.dir}`).join(' ')}`).sort(), [
    'top/services/alone: :=top/services/alone',
    'top/services/inv: :=top/services/inv',
    'top: :=top :lib=top/libs/the-lib :app=top/app',
  ]);
  const p = plan(root, { kind: 'test', path: 'top/libs/the-lib', tool: 'gradle' });
  assert.equal(p.args.at(-1), ':lib:test');
  assert.equal(plan(root, { kind: 'test', path: 'top/services/inv', tool: 'gradle' }).reactor, at('services/inv'));
  fs.rmSync(top, { recursive: true, force: true });
});

test('main classes in Gradle projects belong to their project', () => {
  const m = mainClasses(root).find((x) => x.className === 'shop.app.Main');
  assert.equal(m.module, 'shop/app');
});
