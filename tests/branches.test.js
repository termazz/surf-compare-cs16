// the editor's branches (web/tas/branches.js): what a page opens with, names, and A/B pairs
const test = require('node:test'), assert = require('node:assert');
if (!globalThis.crypto) globalThis.crypto = require('node:crypto').webcrypto;      // node 18
const B = require('../web/tas/branches.js');
const op = (n) => ({ op: 'count', f: 2, n });
const two = () => [B.make('main', { ops: [op(1)] }), B.make('fast', { ops: [op(1), op(2)] })];

test('a map never edited opens with an empty main', () => {
  const c = B.choose([], null, {});
  assert.deepStrictEqual([c.list.length, c.at.name, c.at.base, c.at.ops, !!c.changed], [1, 'main', 'starter', [], false]);
});

test('without a link: the branch last worked on, or the first when it is gone', () => {
  assert.equal(B.choose(two(), null, { name: 'fast' }).at.name, 'fast');
  assert.equal(B.choose(two(), null, { name: 'deleted' }).at.name, 'main');
});

test("a link's edits never replace a branch's", () => {
  const l = two(), c = B.choose(l, { ops: [op(9)], id: 'x' }, { name: 'main', link: 'y' });
  assert.deepStrictEqual([c.at.name, c.at.ops, c.list.length, c.changed], ['from link', [op(9)], 3, true]);
  assert.deepStrictEqual(l.map((b) => b.ops.length), [1, 2]);
  assert.equal(B.choose(c.list, { ops: [op(8)], id: 'z' }, {}).at.name, 'from link 2');
});

test('a link to edits that a branch has opens that branch; on an untouched map they go into main', () => {
  assert.equal(B.choose(two(), { ops: [op(1), op(2)], id: 'x' }, {}).at.name, 'fast');
  const c = B.choose([], { base: 'best', ops: [op(4)], id: 'x' }, {});
  assert.deepStrictEqual([c.list.length, c.at.name, c.at.base, c.at.ops], [1, 'main', 'best', [op(4)]]);
});

test("the page's own address: its last edit counts, though the browser hadn't stored it yet", () => {
  const c = B.choose(two(), { ops: [op(1), op(2), op(3)], id: 'x' }, { name: 'fast', link: 'x' });
  assert.deepStrictEqual([c.list.length, c.at.name, c.at.ops.length, c.changed], [2, 'fast', 3, true]);
  // an address with too many edits to hold them: the stored ones stay
  assert.equal(B.choose(two(), { base: 'starter', ops: null, id: 'x' }, { name: 'fast', link: 'x' }).at.ops.length, 2);
});

test('names: the stem while it is free, then numbered', () => {
  const l = two();
  assert.deepStrictEqual([B.free(l, 'x'), B.free(l, 'main'), B.free(l, 'branch', true)], ['x', 'main 2', 'branch 2']);
});

test('an A/B pair from either side, and none once its A is gone', () => {
  const [a, b] = two(); b.vs = 'main';
  const P = B.pair([a, b], a), Q = B.pair([a, b], b);
  assert.deepStrictEqual([P.a, P.b, P.other, Q.other], [a, b, b, a]);
  assert.equal(B.pair([b], b), null);
  assert.equal(B.pair(two(), a), null);
});

test("B's edits on top of A's", () => {
  const [a, b] = two();
  assert.deepStrictEqual(B.beyond(a, b), [op(2)]);
  assert.equal(B.beyond(b, a), null);
  assert.equal(B.beyond(a, { ...b, base: 'best' }), null);
});
