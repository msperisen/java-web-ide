// Which classes are tests (server/tests.js): by the class hierarchy, not by names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProjectIndex } from '../server/indexer/index.js';
import { testClassesOf, runnersOf } from '../server/tests.js';

const FILES = {
  'm/src/test/groovy/b/IntegrationBase.groovy': 'package b\nimport spock.lang.Specification\nabstract class IntegrationBase extends Specification {\n  def setup() {}\n}\n',
  'm/src/test/groovy/b/LoanChecks.groovy': 'package b\nclass LoanChecks extends IntegrationBase {\n  def setup() {}\n  def "approves a loan"() { expect: true }\n  def helper() { 1 }\n}\n',
  'm/src/test/groovy/b/RateSpec.groovy': 'package b\nimport spock.lang.*\nclass RateSpec extends Specification {\n  def approvesRate() {\n    given:\n    def x = 1\n    expect:\n    x == 1\n  }\n  private int helper() { 2 }\n}\n',
  'm/src/test/groovy/b/BaseSpec.groovy': 'package b\nabstract class BaseSpec extends spock.lang.Specification {\n  def "shared feature"() { expect: true }\n}\n',
  'm/src/test/groovy/b/OnlyInherits.groovy': 'package b\nclass OnlyInherits extends BaseSpec {}\n',
  'm/src/test/java/b/AbstractRepoTest.java': 'package b;\nimport org.junit.jupiter.api.Test;\npublic abstract class AbstractRepoTest {\n  @Test void saves() {}\n}\n',
  'm/src/test/java/b/JpaRepoCheck.java': 'package b;\npublic class JpaRepoCheck extends AbstractRepoTest {}\n',
  'm/src/test/java/b/Outer.java': 'package b;\nimport org.junit.jupiter.api.*;\nclass Outer {\n  @Nested class Inner {\n    @Test void a() {}\n  }\n}\n',
  'm/src/test/java/b/LegacyTest.java': 'package b;\nimport junit.framework.TestCase;\npublic class LegacyTest extends TestCase {\n  public void testA() {}\n  public void helper() {}\n}\n',
  'm/src/test/java/b/SlowTest.java': 'package b;\nimport org.junit.jupiter.api.Test;\n@Test\n@interface SlowTest {}\n',
  'm/src/test/java/b/MetaCheck.java': 'package b;\nclass MetaCheck {\n  @SlowTest void a() {}\n}\n',
  'm/src/test/java/b/Helper.java': 'package b;\n// see @Test in FooTest\nclass Helper {}\n',
  'm/src/test/java/b/NgCheck.java': 'package b;\nimport org.testng.annotations.Test;\n@Test\npublic class NgCheck {\n  public void one() {}\n  private void two() {}\n}\n',
  'm/src/test/groovy/b/Two.groovy': 'package b\nimport spock.lang.Specification\nclass FirstSpec extends Specification { def "a"() { expect: true } }\nclass SecondSpec extends Specification { def "b"() { expect: true } }\n',
  'm/src/test/java/b/Plain.java': 'package b;\nclass Plain extends Specification {}\n',
  'm/src/main/java/b/Prod.java': 'package b;\nclass Prod { @org.junit.jupiter.api.Test void x() {} }\n',
};
const ix = new ProjectIndex();
for (const [p, t] of Object.entries(FILES)) ix.update(p, t);
const of = (name) => testClassesOf(ix, Object.keys(FILES).find((p) => p.endsWith(`/${name}`)));
const methods = (c) => c.methods.map((m) => `${m.name}:${m.line}`);

test('Spock: by Specification anywhere above, not by the name; features by a string name or blocks', () => {
  const [c] = of('LoanChecks.groovy');
  assert.equal(c.className, 'b.LoanChecks');
  assert.equal(c.spock, true, 'its base class (another name) extends Specification');
  assert.deepEqual(methods(c), ['approves a loan:4'], 'not setup(), not a helper');
  assert.deepEqual(methods(of('RateSpec.groovy')[0]), ['approvesRate:4'], 'a feature without a string name: by its blocks (import spock.lang.*)');
  const [o] = of('OnlyInherits.groovy');
  assert.equal(o.inherited, true, 'its features come from the base spec');
  assert.deepEqual(of('IntegrationBase.groovy'), [], 'a base spec without features: no test');
  assert.equal(of('BaseSpec.groovy')[0].abstract, true, 'abstract: listed, its subclasses run it');
  assert.deepEqual(of('Plain.java'), [], 'a class of its own called Specification (not Spock’s, no tests)');
  assert.deepEqual(of('Two.groovy').map((c) => c.className), ['b.FirstSpec', 'b.SecondSpec'], 'two specs in a file');
});

test('JUnit and TestNG: inherited tests, JUnit 3, annotations that carry @Test, @Nested, @Test on the class', () => {
  assert.equal(of('JpaRepoCheck.java')[0].inherited, true);
  assert.deepEqual(methods(of('LegacyTest.java')[0]), ['testA:4']);
  assert.deepEqual(methods(of('MetaCheck.java')[0]), ['a:3'], '@SlowTest carries @Test');
  const [outer] = of('Outer.java');
  assert.deepEqual(outer.nested.map((n) => [n.className, methods(n)]), [['b.Outer$Inner', ['a:5']]]);
  assert.deepEqual(methods(of('NgCheck.java')[0]), ['one:5'], 'TestNG: the public methods');
  assert.deepEqual(of('Helper.java'), [], '@Test in a comment is no test');
  assert.deepEqual(of('Prod.java'), [], 'only under src/test');
});

test('the classes that run an abstract one; the editor’s text before it is saved', () => {
  assert.deepEqual(runnersOf(ix, 'b.AbstractRepoTest').map((r) => r.className), ['b.JpaRepoCheck']);
  assert.deepEqual(runnersOf(ix, 'b.BaseSpec').map((r) => r.className), ['b.OnlyInherits']);
  const [c] = testClassesOf(ix, 'm/src/test/java/b/Helper.java', 'package b;\nclass Helper extends AbstractRepoTest {}\n');
  assert.equal(c.inherited, true, 'unsaved text');
});
