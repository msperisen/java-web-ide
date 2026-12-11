import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProjectIndex } from '../server/indexer/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'samples', 'demo-services');

// build output (Gradle/jdtls copy sources into bin/, Maven into target/) is not source
const BUILD = new Set(['bin', 'build', 'target', 'out', '.gradle']);
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!BUILD.has(e.name)) walk(p, out); } else if (/\.(java|groovy)$/.test(e.name)) out.push(p);
  }
  return out;
}
const idx = new ProjectIndex();
for (const f of walk(root)) idx.update(path.relative(root, f), fs.readFileSync(f, 'utf8'));

const OS = 'order-service/src/main/java/com/example/orders/service/OrderService.java';
const SS = 'inventory-service/src/main/groovy/com/example/inventory/StockService.groovy';
// find 1-based position of the n-th occurrence of `needle` in file, offset into needle
function pos(file, needle, nth = 1, delta = 0) {
  const text = idx.files.get(file).text;
  let i = -1;
  for (let k = 0; k < nth; k++) i = text.indexOf(needle, i + 1);
  assert.ok(i >= 0, `needle ${needle} not found`);
  i += delta;
  const before = text.slice(0, i).split('\n');
  return [before.length, before[before.length - 1].length + 1];
}
const def = (file, needle, nth, delta) => idx.definition(file, ...pos(file, needle, nth, delta));

test('type via import', () => {
  const [d] = def(OS, 'Order order', 1);
  assert.equal(d.path, 'order-service/src/main/java/com/example/orders/domain/Order.java');
});
test('method on field receiver (interface)', () => {
  const [d] = def(OS, 'repository.save', 1, 'repository.'.length);
  assert.match(d.path, /OrderRepository\.java$/);
  assert.equal(d.name, 'save');
});
test('chained call return type: order.getStatus().isFinal()', () => {
  const [d] = def(OS, 'isFinal', 1);
  assert.match(d.path, /OrderStatus\.java$/);
});
test('record accessor line.sku()', () => {
  const [d] = def(OS, 'line.sku', 1, 5);
  assert.match(d.path, /OrderLine\.java$/);
  assert.equal(d.kind, 'field');
});
test('local variable', () => {
  const [d] = def(OS, 'order.setStatus(OrderStatus.RESERVED)', 1);
  assert.equal(d.kind, 'variable');
});
test('enum constant', () => {
  const [d] = def(OS, 'RESERVED', 1);
  assert.equal(d.kind, 'enumConstant');
});
test('groovy: item?.canReserve', () => {
  const [d] = def(SS, 'canReserve', 1);
  assert.match(d.path, /StockItem\.groovy$/);
});
test('groovy: same-class call find(sku)', () => {
  const [d] = def(SS, 'find(sku)', 1);
  assert.equal(d.name, 'find');
  assert.equal(d.kind, 'method');
});
test('find usages of interface method includes impl declaration + calls', () => {
  const repo = 'order-service/src/main/java/com/example/orders/repo/OrderRepository.java';
  const r = idx.references(repo, ...pos(repo, 'save'));
  const files = r.refs.map((x) => path.basename(x.path) + ':' + x.access);
  assert.ok(files.includes('InMemoryOrderRepository.java:declaration'), files.join());
  assert.equal(r.refs.filter((x) => x.access === 'call').length, 2, files.join());
});
test('usages of type Order across files', () => {
  const ord = 'order-service/src/main/java/com/example/orders/domain/Order.java';
  const r = idx.references(ord, ...pos(ord, 'class Order', 1, 6));
  assert.ok(r.refs.length > 10, String(r.refs.length));
});
test('incoming calls of StockService.reserve', () => {
  const [h] = idx.prepareHierarchy(SS, ...pos(SS, 'boolean reserve', 1, 8));
  const inc = idx.incomingCalls(h.id);
  assert.deepEqual(inc.map((c) => c.from.label), ['StockController.reserve(String, int)']);
});
test('outgoing calls of OrderService.placeOrder', () => {
  const [h] = idx.prepareHierarchy(OS, ...pos(OS, 'placeOrder', 1));
  const out = idx.outgoingCalls(h.id).map((c) => c.to.label);
  assert.ok(out.includes('OrderService.reserveStock(Order)'), out.join());
  assert.ok(out.includes('OrderRepository.save(Order)'), out.join());
});
test('member completion after "order."', () => {
  const text = idx.files.get(OS).text.replace('lines.forEach(order::addLine);', 'lines.forEach(order::addLine);\n        order.');
  const at = text.indexOf('order.\n') + 'order.'.length;
  const before = text.slice(0, at).split('\n');
  const c = idx.completion(OS, before.length, before[before.length - 1].length + 1, text);
  const labels = c.items.map((i) => i.label);
  assert.ok(labels.includes('getStatus') && labels.includes('total'), labels.join());
});
test('type completion offers auto-import', () => {
  const text = idx.files.get(OS).text.replace('return true;\n    }', 'InMemoryOrd\n        return true;\n    }');
  const at = text.indexOf('InMemoryOrd') + 'InMemoryOrd'.length;
  const before = text.slice(0, at).split('\n');
  const c = idx.completion(OS, before.length, before[before.length - 1].length + 1, text);
  const it = c.items.find((i) => i.label === 'InMemoryOrderRepository');
  assert.ok(it && it.additionalTextEdits, JSON.stringify(c.items.slice(0, 5)));
  assert.match(it.additionalTextEdits[0].text, /import com\.example\.orders\.repo\.InMemoryOrderRepository;/);
});
test('spring endpoints', () => {
  const eps = idx.endpoints().map((e) => `${e.http} ${e.route}`);
  assert.ok(eps.includes('POST /api/stock/{sku}/reserve'), eps.join());
  assert.ok(eps.includes('GET /api/orders/{id}'), eps.join());
});
test('fuzzy workspace symbols', () => {
  const r = idx.workspaceSymbols('OSer');
  assert.equal(r[0].name, 'OrderService');
});
