// server/maven.js: which Maven, what a test run runs, reading Maven's output and Surefire's
// reports, and a job with a fake mvnw (no Maven needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as M from '../server/maven.js';
import { findTests, testAt } from '../public/js/test-finder.js';

let root;
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-mvn-')));
  w('pom.xml', '<project><modules><module>core</module><module>app</module></modules></project>');
  w('core/pom.xml', '<project/>');
  w('app/pom.xml', '<project/>');
  w('core/src/main/java/shop/Item.java', 'package shop;\nclass Item {}\n');
  w('core/src/test/groovy/shop/DiscountsSpec.groovy', 'package shop\n\nimport spock.lang.Specification\n\nclass DiscountsSpec extends Specification {\n    def "applies a percentage"() {\n        expect: true\n    }\n\n    def \'describes #item.name\'() {\n        expect: true\n    }\n}\n');
  w('core/src/test/groovy/shop/BaseSpec.groovy', 'package shop\nabstract class BaseSpec extends spock.lang.Specification {}\n');
  w('core/src/test/java/shop/ItemTest.java', 'package shop;\n\nimport org.junit.jupiter.api.Test;\n\nclass ItemTest {\n    @Test\n    void builds() {}\n\n    @Test @DisplayName("x")\n    public void broken() {}\n}\n');
  w('core/src/test/java/shop/ItemIT.java', 'package shop;\nclass ItemIT { @org.junit.jupiter.api.Test void it() {} }\n');
  w('core/src/test/java/shop/Helper.java', 'package shop;\nclass Helper {}\n');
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
  assert.deepEqual(tests.map((t) => t.className).sort(), ['shop.DiscountsSpec', 'shop.ItemTest'], 'no abstract spec, no IT, no helper');
  let p = M.plan(root, { kind: 'test', path: 'core/src/test' });
  assert.deepEqual(p.args.slice(0, 6), ['-B', '-ntp', 'test', '-pl', 'core', '-am']);
  assert.match(p.args.find((a) => a.startsWith('-Dtest=')), /^-Dtest=(shop\.DiscountsSpec,shop\.ItemTest|shop\.ItemTest,shop\.DiscountsSpec)$/);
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

test('the editor’s tests in a file: Spock features, JUnit methods, the one at a line', () => {
  const spec = fs.readFileSync(path.join(root, 'core/src/test/groovy/shop/DiscountsSpec.groovy'), 'utf8');
  const f = findTests(spec, 'core/src/test/groovy/shop/DiscountsSpec.groovy');
  assert.equal(f.className, 'shop.DiscountsSpec');
  assert.deepEqual(f.methods, [{ name: 'applies a percentage', line: 6 }, { name: 'describes #item.name', line: 10 }]);
  assert.equal(testAt(f, 8).name, 'applies a percentage');
  assert.equal(testAt(f, 3), null, 'above the first: the class');
  const j = findTests(fs.readFileSync(path.join(root, 'core/src/test/java/shop/ItemTest.java'), 'utf8'), 'core/src/test/java/shop/ItemTest.java');
  assert.deepEqual(j.methods, [{ name: 'builds', line: 7 }, { name: 'broken', line: 10 }]);
  assert.equal(findTests('class Item {}', 'core/src/main/java/shop/Item.java'), null, 'not under src/test');
  assert.equal(findTests(fs.readFileSync(path.join(root, 'core/src/test/groovy/shop/BaseSpec.groovy'), 'utf8'), 'core/src/test/groovy/shop/BaseSpec.groovy'), null, 'abstract');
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
