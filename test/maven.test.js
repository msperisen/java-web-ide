// server/maven.js: which Maven, what a test run runs, reading Maven's output and Surefire's
// reports, and a job with a fake mvnw (no Maven needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as M from '../server/maven.js';
import { fromCafebabe, testAt } from '../public/js/test-finder.js';
import { testClassesOf, indexOf } from '../server/tests.js';

let root;
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-mvn-')));
  // the parent configures Failsafe (its includes: *Slice and *IT); svc uses it, core does not
  w('pom.xml', '<project><modules><module>core</module><module>app</module><module>svc</module></modules><build><pluginManagement><plugins><plugin><artifactId>maven-failsafe-plugin</artifactId><configuration><includes><include>**/*Slice.java</include><include>**/*IT.java</include></includes></configuration></plugin></plugins></pluginManagement></build></project>');
  w('core/pom.xml', '<project/>');
  w('app/pom.xml', '<project/>');
  w('core/src/main/java/shop/Item.java', 'package shop;\nclass Item {}\n');
  w('core/src/test/groovy/shop/DiscountsSpec.groovy', 'package shop\n\nimport spock.lang.Specification\n\nclass DiscountsSpec extends Specification {\n    def "applies a percentage"() {\n        expect: true\n    }\n\n    def \'describes #item.name\'() {\n        expect: true\n    }\n}\n');
  w('core/src/test/groovy/shop/BaseSpec.groovy', 'package shop\nabstract class BaseSpec extends spock.lang.Specification {}\n');
  w('core/src/test/java/shop/ItemTest.java', 'package shop;\n\nimport org.junit.jupiter.api.Test;\n\nclass ItemTest {\n    @Test\n    void builds() {}\n\n    @Test @DisplayName("x")\n    public void broken() {}\n}\n');
  w('core/src/test/java/shop/ItemIT.java', 'package shop;\nclass ItemIT { @org.junit.jupiter.api.Test void it() {} }\n');
  w('core/src/test/java/shop/Helper.java', 'package shop;\nclass Helper {}\n');
  w('svc/pom.xml', '<project><parent><artifactId>shop</artifactId></parent><build><plugins><plugin><artifactId>maven-failsafe-plugin</artifactId><executions><execution><goals><goal>integration-test</goal><goal>verify</goal></goals></execution></executions></plugin></plugins></build></project>');
  w('svc/src/test/groovy/svc/LoanIT.groovy', 'package svc\nclass LoanIT extends spock.lang.Specification {\n  def "approves a loan"() { expect: true }\n  def "rejects #amount"() { expect: true }\n}\n');
  w('svc/src/test/java/svc/RepoSlice.java', 'package svc;\nclass RepoSlice { @org.junit.jupiter.api.Test void saves() {} }\n');
  w('svc/src/test/groovy/svc/RateSpec.groovy', 'package svc\nclass RateSpec extends spock.lang.Specification {\n  def "a rate"() { expect: true }\n}\n');
  w('app/src/test/groovy/shop/app/CheckoutSpec.groovy', 'package shop.app\nclass CheckoutSpec extends spock.lang.Specification {\n  def "a, b"() { expect: true }\n}\n');
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('which Maven: the setting, the project’s wrapper, else not found', () => {
  w('mvnw', '#!/bin/sh\n');
  fs.chmodSync(path.join(root, 'mvnw'), 0o755);
  assert.deepEqual(M.findMaven(root).cmd, [path.join(root, 'mvnw')]);
  assert.match(M.findMaven(root, '/nope/maven').problem, /not found at \/nope\/maven/);
  const mvnHome = path.join(root, 'tools', 'maven');
  fs.mkdirSync(path.join(mvnHome, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(mvnHome, 'bin', 'mvn'), '#!/bin/sh\n');
  fs.chmodSync(path.join(mvnHome, 'bin', 'mvn'), 0o755);
  assert.deepEqual(M.findMaven(root, mvnHome).cmd, [path.join(mvnHome, 'bin', 'mvn')], 'a Maven folder');
  fs.rmSync(path.join(root, 'mvnw'));
});

test('what a run runs: a folder, a class, one test, a list, everything', () => {
  const tests = M.testsIn(root, path.join(root, 'core'));
  assert.deepEqual(tests.map((t) => t.className).sort(), ['shop.DiscountsSpec', 'shop.ItemIT', 'shop.ItemTest'], 'no abstract spec, no helper');
  // a folder: the build finds its tests by their package (every class below it)
  let p = M.plan(root, { kind: 'test', path: 'core/src/test' });
  assert.deepEqual(p.args.slice(0, 7), ['-B', '-ntp', 'test', '-pl', 'core', '-am', '-Dtest=**/*'], 'core has no Failsafe: its ItemIT is Surefire’s');
  assert.deepEqual(p.planned.map((t) => t.className).sort(), ['shop.DiscountsSpec', 'shop.ItemIT', 'shop.ItemTest'], 'what the tool window shows before the results');
  p = M.plan(root, { kind: 'test', path: 'core/src/test/java/shop' });
  assert.ok(p.args.includes('-Dtest=shop/**/*'), p.args.join(' '));
  assert.equal(p.label, 'Tests in core/src/test/java/shop');
  assert.ok(p.args.includes('-Dmaven.test.failure.ignore=true'));
  p = M.plan(root, { kind: 'test', path: 'core/src/test/groovy/shop/DiscountsSpec.groovy', method: 'describes #item.name' });
  assert.ok(p.args.includes('-Dtest=shop.DiscountsSpec#describes #item.name'));
  assert.equal(p.label, 'DiscountsSpec.describes #item.name');
  p = M.plan(root, { kind: 'test', tests: [
    { className: 'shop.DiscountsSpec', method: 'applies a percentage [percent: 10, #0]', module: 'core' },
    { className: 'shop.DiscountsSpec', method: 'describes tea', module: 'core' },
    { className: 'shop.app.CheckoutSpec', method: 'a, b', module: 'app' },
    { className: 'x.Evil', module: '/etc' },
  ] });
  assert.ok(p.args.includes('-Dtest=shop.DiscountsSpec#applies a percentage+describes tea,shop.app.CheckoutSpec,x.Evil'), p.args.join(' '));
  assert.deepEqual(p.args.slice(3, 5), ['-pl', 'core,app'], 'a module outside the project is dropped');
  p = M.plan(root, { kind: 'test', scope: 'all' });
  assert.deepEqual(p.args, ['-B', '-ntp', 'test', '-Dmaven.test.failure.ignore=true', '-Dsurefire.failIfNoSpecifiedTests=false', '-DfailIfNoTests=false', '-DtrimStackTrace=false']);
  assert.deepEqual(M.plan(root, { kind: 'compile' }, '-o -Pdev').args, ['-B', '-ntp', '-o', '-Pdev', 'test-compile']);
  assert.throws(() => M.plan(root, { kind: 'test', path: '../..' }), /outside the project/);
  assert.throws(() => M.plan(root, { kind: 'test', path: 'core/src/main' }), /no tests in core\/src\/main/);
});

test('integration tests: Failsafe’s by its includes in the module’s poms, run in verify with -Dit.test', () => {
  // a Spock *IT spec, one feature: Failsafe (the parent's includes, the plugin declared in svc)
  let p = M.plan(root, { kind: 'test', path: 'svc/src/test/groovy/svc/LoanIT.groovy', method: 'rejects #amount' });
  assert.deepEqual(p.args, ['-B', '-ntp', 'verify', '-pl', 'svc', '-am', '-Dtest=NoSuchTest', '-Dit.test=svc.LoanIT#rejects #amount', '-Dmaven.test.failure.ignore=true', '-Dsurefire.failIfNoSpecifiedTests=false', '-DfailIfNoTests=false', '-DtrimStackTrace=false', '-Dfailsafe.failIfNoSpecifiedTests=false']);
  assert.deepEqual(p.planned, [{ className: 'svc.LoanIT', method: 'rejects #amount', module: path.join(root, 'svc'), it: true }]);
  assert.equal(p.label, 'LoanIT.rejects #amount');
  // *Slice: only by the custom includes
  p = M.plan(root, { kind: 'test', path: 'svc/src/test/java/svc/RepoSlice.java' });
  assert.ok(p.args.includes('-Dit.test=svc.RepoSlice') && p.args.includes('verify'));
  // a plain spec: Surefire, as before
  p = M.plan(root, { kind: 'test', path: 'svc/src/test/groovy/svc/RateSpec.groovy' });
  assert.deepEqual(p.args.slice(2, 7), ['test', '-pl', 'svc', '-am', '-Dtest=svc.RateSpec']);
  assert.ok(!p.args.some((a) => a.startsWith('-Dit.test')));
  // both kinds: one verify, both filters
  p = M.plan(root, { kind: 'test', tests: [{ className: 'svc.LoanIT', method: 'approves a loan', module: 'svc' }, { className: 'svc.RateSpec', module: 'svc' }, { className: 'shop.ItemIT', module: 'core' }] });
  assert.equal(p.args[2], 'verify');
  assert.ok(p.args.includes('-Dtest=svc.RateSpec,shop.ItemIT'), p.args.join(' '));
  assert.ok(p.args.includes('-Dit.test=svc.LoanIT#approves a loan'));
  assert.deepEqual(p.runs, { unit: true, it: true });
  // a folder with both: Failsafe's includes as patterns, Surefire's filter without them
  p = M.plan(root, { kind: 'test', path: 'svc' });
  assert.ok(p.args.includes('-Dit.test=**/*Slice,**/*IT'), p.args.join(' '));
  assert.ok(p.args.includes('-Dtest=**/*,!**/*Slice,!**/*IT'), p.args.join(' '));
  assert.deepEqual(p.runs, { unit: true, it: true });
  assert.deepEqual(p.planned.filter((t) => t.it).map((t) => t.className).sort(), ['svc.LoanIT', 'svc.RepoSlice']);
  p = M.plan(root, { kind: 'test', path: 'svc/src/test/groovy/svc' });
  assert.ok(p.args.includes('-Dit.test=svc/**/*Slice,svc/**/*IT'), 'under the package');
  // Failsafe's includes as %regex: no pattern can say it, the classes found run by name
  w('rx/pom.xml', '<project><build><plugins><plugin><artifactId>maven-failsafe-plugin</artifactId><configuration><includes><include>%regex[.*Check.*]</include></includes></configuration><executions><execution><goals><goal>integration-test</goal></goals></execution></executions></plugin></plugins></build></project>');
  w('rx/src/test/java/rx/DbCheck.java', 'package rx;\nclass DbCheck { @org.junit.jupiter.api.Test void a() {} }\n');
  w('rx/src/test/java/rx/UnitTest.java', 'package rx;\nclass UnitTest { @org.junit.jupiter.api.Test void a() {} }\n');
  p = M.plan(root, { kind: 'test', path: 'rx' });
  assert.ok(p.args.includes('-Dit.test=rx.DbCheck') && p.args.includes('-Dtest=rx.UnitTest'), p.args.join(' '));
  fs.rmSync(path.join(root, 'rx'), { recursive: true });
  // everything, the integration tests too
  assert.deepEqual(M.plan(root, { kind: 'test', scope: 'all-it' }).args.slice(0, 3), ['-B', '-ntp', 'verify']);
  assert.equal(M.plan(root, { kind: 'test', scope: 'all' }).args[2], 'test', 'All tests stays mvn test');
});

test('Failsafe’s configuration: defaults, its own includes and excludes, profiles, patterns', () => {
  const dflt = { configured: true, includes: M.FAILSAFE_INCLUDES, excludes: [] };
  assert.deepEqual(['a.FooIT', 'a.ITFoo', 'a.b.FooITCase', 'a.FooSlice', 'a.FooTest'].map((c) => M.isIntegrationTest(dflt, c)), [true, true, true, false, false]);
  assert.equal(M.isIntegrationTest({ ...dflt, configured: false }, 'a.FooIT'), false, 'no Failsafe in the build: Surefire runs it');
  assert.deepEqual(M.failsafeOf(root, path.join(root, 'svc')), { configured: true, includes: ['**/*Slice.java', '**/*IT.java'], excludes: [] });
  assert.equal(M.failsafeOf(root, path.join(root, 'core')).configured, false);
  // a module's own list wins over its parent's; a profile's Failsafe only when the profile is on
  w('prof/pom.xml', '<project><parent><relativePath>../pom.xml</relativePath></parent><build><plugins><plugin><artifactId>maven-failsafe-plugin</artifactId><configuration><excludes><exclude>**/Slow*</exclude></excludes></configuration></plugin></plugins></build><profiles><profile><id>it</id><build><plugins><plugin><artifactId>maven-failsafe-plugin</artifactId><configuration><includes><include>%regex[.*Check.*]</include></includes></configuration></plugin></plugins></build></profile></profiles></project>');
  let f = M.failsafeOf(root, path.join(root, 'prof'));
  assert.deepEqual([f.includes, f.excludes], [['**/*Slice.java', '**/*IT.java'], ['**/Slow*']]);
  assert.equal(M.isIntegrationTest(f, 'x.SlowIT'), false);
  f = M.failsafeOf(root, path.join(root, 'prof'), ['it']);
  assert.deepEqual(f.includes, ['%regex[.*Check.*]']);
  assert.equal(M.isIntegrationTest(f, 'x.HealthCheck'), true);
  w('alone/pom.xml', '<project><profiles><profile><id>it</id><build><plugins><plugin><artifactId>maven-failsafe-plugin</artifactId></plugin></plugins></build></profile></profiles></project>');
  assert.equal(M.failsafeOf(root, path.join(root, 'alone')).configured, false, 'its profile is off');
  assert.equal(M.failsafeOf(root, path.join(root, 'alone'), ['it']).configured, true);
  // patterns: a file's extension means the class (Groovy's too), no folder: any package
  assert.deepEqual([['**/*IT.java', 'a.b.LoanIT'], ['*Slice', 'a.RepoSlice'], ['com/acme/**/*IT.java', 'org.FooIT'], ['**/*$*', 'a.Foo$Bar'], ['${it.includes}', 'a.FooIT']].map(([p, c]) => M.matchesPattern(p, c)), [true, true, false, true, false]);
});

test('Debug: Surefire’s and Failsafe’s JVMs each wait on a port of their own', () => {
  const fake = path.join(root, 'mvn-for-debug');
  fs.writeFileSync(fake, '#!/bin/sh\n');
  fs.chmodSync(fake, 0o755);
  const mvn = new M.Maven({ root, send: () => {}, settings: () => ({ maven: fake }) });
  const flags = (c) => c.cmd.filter((a) => /^-Dmaven\.(surefire|failsafe)\.debug=/.test(a)).map((a) => a.replace(/=-agentlib.*address=127\.0\.0\.1:/, ':'));
  let c = mvn.command({ kind: 'test', path: 'svc/src/test/groovy/svc/LoanIT.groovy', debugPort: 5005, debugPortIt: 5006 });
  assert.deepEqual(flags(c), ['-Dmaven.failsafe.debug:5005']);
  assert.deepEqual(c.debugPorts, [{ port: 5005, which: 'it' }]);
  c = mvn.command({ kind: 'test', path: 'svc/src/test/groovy/svc/RateSpec.groovy', debugPort: 5005, debugPortIt: 5006 });
  assert.deepEqual(flags(c), ['-Dmaven.surefire.debug:5005']);
  c = mvn.command({ kind: 'test', path: 'svc', debugPort: 5005, debugPortIt: 5006 });
  assert.deepEqual(flags(c), ['-Dmaven.surefire.debug:5005', '-Dmaven.failsafe.debug:5006']);
  assert.deepEqual(c.debugPorts.map((d) => d.which), ['unit', 'it']);
  assert.deepEqual(mvn.command({ kind: 'test', path: 'svc' }).debugPorts, [], 'not debugging');
});

test('compile errors in Maven’s output: javac (any language, each once) and Groovy', () => {
  const out = [
    '[ERROR] /p/core/src/main/java/shop/Item.java:[14,26] Variable name nicht im Standardkonstruktor initialisiert',
    '[ERROR] /p/core/src/main/java/shop/Price.java:[8,24] Symbol nicht gefunden',
    '  Symbol: Methode getCents()',
    '  Ort: Variable item von Typ shop.Item',
    '[INFO] 2 errors',
    '[WARNING] /p/core/src/main/java/shop/Old.java:[3,1] deprecated',
    '[ERROR] Failed to execute goal … Compilation failure:',
    '[ERROR] /p/core/src/main/java/shop/Item.java:[14,26] Variable name nicht im Standardkonstruktor initialisiert',
    '[ERROR] /p/core/src/main/groovy/shop/Discounts.groovy: 18: Unexpected input: \'{\' @ line 18, column 10.',
    '[ERROR]      def x( {',
    '[ERROR] /p/core/src/test/groovy/shop/DiscountsSpec.groovy: 37: unable to resolve class Strin',
    '[ERROR]  @ line 37, column 15.',
  ];
  const ps = M.parseProblems(out);
  assert.deepEqual(ps.map((p) => `${path.basename(p.file)}:${p.line}:${p.col}:${p.severity}`), ['Item.java:14:26:1', 'Price.java:8:24:1', 'Old.java:3:1:2', 'Discounts.groovy:18:10:1', 'DiscountsSpec.groovy:37:15:1']);
  assert.equal(ps[1].message, 'Symbol nicht gefunden\nSymbol: Methode getCents()\nOrt: Variable item von Typ shop.Item');
  assert.equal(ps[4].message, 'unable to resolve class Strin');
});

test('a Surefire report: passed, failed with its trace and output, skipped, entities', () => {
  const r = M.parseReport(`<?xml version="1.0"?>
<testsuite name="shop.DiscountsSpec" time="0.25" tests="3">
  <properties><property name="a" value="b"/></properties>
  <testcase name="applies [a: 1, #0]" classname="DiscountsSpec" time="0.038"/>
  <testcase name="fails &amp; &quot;more&quot;" classname="DiscountsSpec" time="0.09">
    <failure message="Condition not satisfied:&#10;x == 7" type="org.spockframework.runtime.ConditionNotSatisfiedError"><![CDATA[Condition not satisfied:
	at shop.DiscountsSpec.fails(DiscountsSpec.groovy:37)
]]></failure>
    <system-out><![CDATA[some output
]]></system-out>
  </testcase>
  <testcase name="later" classname="DiscountsSpec" time="0"><skipped message="ignored"/></testcase>
</testsuite>`);
  assert.equal(r.className, 'shop.DiscountsSpec');
  assert.deepEqual(r.tests.map((t) => [t.name, t.status]), [['applies [a: 1, #0]', 'passed'], ['fails & "more"', 'failed'], ['later', 'skipped']]);
  assert.equal(r.tests[1].message, 'Condition not satisfied:\nx == 7');
  assert.match(r.tests[1].trace, /DiscountsSpec\.groovy:37/);
  assert.equal(r.tests[1].out, 'some output\n');
  assert.equal(M.featureOf('applies a percentage [percent: 10, cents: 1000, #0]'), 'applies a percentage');
});

test('a job: its output, the class that runs, compile errors, results, the summary; and stop', async () => {
  const fake = path.join(root, 'fake-mvn');
  fs.writeFileSync(fake, `#!/bin/sh
echo "[INFO] Scanning for projects..."
echo "[WARNING] ${root}/core/src/main/java/shop/Item.java:[2,1] something odd"
echo "[INFO] Running shop.ItemTest"
echo "output of the test"
mkdir -p core/target/surefire-reports
cat > core/target/surefire-reports/TEST-shop.ItemTest.xml <<'X'
<testsuite name="shop.ItemTest" time="0.01"><testcase name="builds" time="0.001"/><testcase name="broken" time="0.002"><failure message="one plus two" type="AssertionFailedError">boom
	at shop.ItemTest.broken(ItemTest.java:10)</failure></testcase></testsuite>
X
echo "[ERROR] Tests run: 2, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.01 s <<< FAILURE! -- in shop.ItemTest"
echo "args: $*"
if [ "$1" = "--slow" ] || echo "$*" | grep -q -- "-Dslow"; then sleep 30; fi
exit 0
`);
  fs.chmodSync(fake, 0o755);
  const evs = [];
  const mvn = new M.Maven({ root, send: (e) => evs.push(e), settings: () => ({ maven: fake, javaHome: '', args: '' }) });
  const done = new Promise((resolve) => { const t = setInterval(() => { if (evs.some((e) => e.kind === 'done')) { clearInterval(t); resolve(); } }, 50); });
  await mvn.run({ kind: 'test', path: 'core/src/test/java/shop/ItemTest.java' });
  await assert.rejects(mvn.run({ kind: 'compile' }), /a build is running/);
  await done;
  const end = evs.find((e) => e.kind === 'done');
  assert.equal(end.job.status, 'failed');
  assert.deepEqual(end.job.summary, { tests: 2, passed: 1, failed: 1, skipped: 0, errors: 0 });
  assert.ok(evs.some((e) => e.kind === 'running' && e.className === 'shop.ItemTest'));
  const res = end.results.find((r) => r.className === 'shop.ItemTest');
  assert.equal(res.module, 'core');
  assert.match(res.log, /Running shop\.ItemTest\noutput of the test\n\[ERROR\] Tests run: 2/);
  assert.deepEqual(end.problems.map((p) => [p.path, p.line, p.severity]), [['core/src/main/java/shop/Item.java', 2, 2]]);
  const st = mvn.state();
  assert.match(st.lines.join('\n'), /args: -B -ntp test -pl core -am -Dtest=shop\.ItemTest/);
  // stop: the whole process group
  const evs2 = evs.length;
  await mvn.run({ kind: 'compile' }, {});
  mvn.settings = () => ({ maven: fake, args: '-Dslow' });
  await mvn.run({ kind: 'compile' }, { replace: true });
  const t0 = Date.now();
  assert.equal(await mvn.stop(), true);
  assert.ok(Date.now() - t0 < 6000);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(evs.slice(evs2).filter((e) => e.kind === 'done').at(-1).job.status, 'stopped');
});

test('the editor’s tests: cafebabe’s answer in the IDE’s shape, the test at a line', () => {
  // cafebabe/tests: lines from 0, nested classes as children
  const classes = fromCafebabe([{ name: 'DiscountsSpec', class: 'shop.DiscountsSpec', kind: 'class', line: 4, abstract: false, children: [
    { name: 'applies a percentage', class: 'shop.DiscountsSpec', kind: 'method', line: 5, spock: true },
    { name: 'describes #item.name', class: 'shop.DiscountsSpec', kind: 'method', line: 9, spock: true },
    { name: 'Inner', class: 'shop.DiscountsSpec.Inner', kind: 'class', line: 14, children: [{ name: 'a', kind: 'method', line: 15 }] },
  ] }]);
  assert.deepEqual(classes[0].methods, [{ name: 'applies a percentage', line: 6 }, { name: 'describes #item.name', line: 10 }]);
  assert.equal(classes[0].nested[0].className, 'shop.DiscountsSpec$Inner', 'a nested class by its binary name');
  assert.equal(testAt(classes, 8).method.name, 'applies a percentage');
  assert.equal(testAt(classes, 5).method, null, 'above the first: the class');
  assert.equal(testAt(classes, 3), null, 'above the class: none');
  const inner = testAt(classes, 17);
  assert.deepEqual([inner.cls.className, inner.method.name, inner.cls.top.className], ['shop.DiscountsSpec$Inner', 'a', 'shop.DiscountsSpec']);
  // the server's answer has the same shape (server/tests.js; test/tests.test.js)
  const [it] = testClassesOf(indexOf(root), 'svc/src/test/groovy/svc/LoanIT.groovy');
  assert.deepEqual([it.className, it.methods.map((m) => m.name)], ['svc.LoanIT', ['approves a loan', 'rejects #amount']]);
  assert.deepEqual(testAt([it], 3).method.name, 'approves a loan');
});

test('the Maven panel: a pom’s project, modules and profiles; several projects without a top pom', () => {
  const p = M.readPom(`<?xml version="1.0"?>
<project>
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.3.0</version></parent>
  <!-- <artifactId>commented</artifactId> -->
  <groupId>com.shop</groupId>
  <artifactId>shop</artifactId>
  <name>The shop</name>
  <packaging>pom</packaging>
  <developers><developer><name>someone</name></developer></developers>
  <modules><module>core</module><module>app/pom.xml</module></modules>
  <dependencies><dependency><artifactId>lib</artifactId></dependency></dependencies>
  <profiles>
    <profile><id>dev</id><activation><activeByDefault>true</activeByDefault></activation></profile>
    <profile><id>extra</id><modules><module>tools</module></modules></profile>
  </profiles>
</project>`);
  assert.deepEqual([p.groupId, p.artifactId, p.version, p.name, p.packaging], ['com.shop', 'shop', '3.3.0', 'The shop', 'pom']);
  assert.deepEqual(p.modules, ['core', 'app/pom.xml']);
  assert.deepEqual(p.profiles, [{ id: 'dev', activeByDefault: true, modules: [] }, { id: 'extra', activeByDefault: false, modules: ['tools'] }]);

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-poms-')));
  const put = (rel, t) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), t); };
  put('services/orders/pom.xml', '<project><artifactId>orders</artifactId><modules><module>api</module><module>../../outside</module></modules><profiles><profile><id>it</id></profile></profiles></project>');
  put('services/orders/api/pom.xml', '<project><parent><artifactId>orders</artifactId><version>1.0</version></parent><artifactId>orders-api</artifactId></project>');
  put('billing/pom.xml', '<project><artifactId>billing</artifactId></project>');
  put('billing/target/classes/META-INF/pom.xml', '<project><artifactId>copy</artifactId></project>');
  const ps = M.mavenProjects(dir);
  assert.deepEqual(ps.map((x) => [x.dir, x.artifactId, x.modules.map((m) => `${m.dir}:${m.artifactId}:${m.version}`)]), [
    ['billing', 'billing', []],
    ['services/orders', 'orders', ['services/orders/api:orders-api:1.0']],
  ]);
  assert.deepEqual(ps[1].profiles, [{ id: 'it', activeByDefault: false }]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('goals and the panel’s options: offline, profiles, skip tests, a module with -am', () => {
  assert.deepEqual(M.splitArgs(`clean  install -Dmsg="a b" -P'x,y'`), ['clean', 'install', '-Dmsg=a b', '-Px,y']);
  const opts = { offline: true, skipTests: true, profiles: ['dev', '!slow', 'bad name;rm'] };
  assert.deepEqual(M.optionArgs(opts, 'goals'), ['-o', '-P', 'dev,!slow', '-DskipTests']);
  assert.deepEqual(M.optionArgs(opts, 'test'), ['-o', '-P', 'dev,!slow'], 'a test run runs its tests');
  let p = M.plan(root, { kind: 'goals', goals: 'clean install', module: 'app', alsoMake: true, options: opts }, '-s my.xml');
  assert.deepEqual(p.args, ['-B', '-ntp', '-s', 'my.xml', '-o', '-P', 'dev,!slow', '-DskipTests', 'clean', 'install', '-pl', 'app', '-am']);
  assert.equal(p.label, 'mvn clean install · app');
  p = M.plan(root, { kind: 'goals', goals: 'dependency:tree' });
  assert.deepEqual(p.args, ['-B', '-ntp', 'dependency:tree']);
  p = M.plan(root, { kind: 'test', path: 'core/src/test/java/shop/ItemTest.java', options: opts });
  assert.deepEqual(p.args.slice(0, 6), ['-B', '-ntp', '-o', '-P', 'dev,!slow', 'test']);
  assert.throws(() => M.plan(root, { kind: 'goals', goals: '  ' }), /no goals/);
  assert.throws(() => M.plan(root, { kind: 'goals', goals: 'install', module: '../x' }), /outside the project/);
});

test('Copy Maven Command: the line a run runs, quoted for a shell, the wrapper as ./mvnw', () => {
  assert.equal(M.shellQuote('-Dtest=shop.ItemTest'), '-Dtest=shop.ItemTest');
  assert.equal(M.shellQuote('-Dtest=shop.Spec#it’s fine'), `'-Dtest=shop.Spec#it’s fine'`);
  assert.equal(M.shellQuote("a'b"), `'a'\\''b'`);
  assert.equal(M.shellLine([path.join(root, 'mvnw'), '-B', '-Dtest=X#a b'], root, '/jdk 21'), `JAVA_HOME='/jdk 21' ./mvnw -B '-Dtest=X#a b'`);
  fs.writeFileSync(path.join(root, 'mvnw'), '#!/bin/sh\n');
  fs.chmodSync(path.join(root, 'mvnw'), 0o755);
  try {
    const mvn = new M.Maven({ root, send: () => {}, settings: () => ({ args: '-s my.xml' }) });
    const c = mvn.command({ kind: 'test', tests: [{ className: 'shop.DiscountsSpec', method: 'describes tea [item: x, #0]', module: 'core' }], options: { offline: true } });
    assert.equal(c.cwd, root);
    assert.equal(c.line, `./mvnw -B -ntp -s my.xml -o test -pl core -am '-Dtest=shop.DiscountsSpec#describes tea' -Dmaven.test.failure.ignore=true -Dsurefire.failIfNoSpecifiedTests=false -DfailIfNoTests=false -DtrimStackTrace=false`);
    assert.equal(mvn.job, null, 'nothing ran');
  } finally { fs.rmSync(path.join(root, 'mvnw')); }
});
