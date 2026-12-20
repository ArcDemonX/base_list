// Run: node --test tests/ops.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const O = require('../ops.js');

let n = 0;
const row = (action, key = '', payload = {}, opts = {}) =>
  ['1', opts.id || `t-${++n}`, opts.ts || '2026-12-19T10:00:00Z', opts.source || 'test', action, key, typeof payload === 'string' ? payload : JSON.stringify(payload)];
const item = (key, f = {}) => row('item.add', key, { name: key, target: 3, qty: 0, ...f });
const st = rows => O.replay(rows);
const get = (s, key) => s.items.find(i => i.key === key);
const rec = (s, id) => s.log[id];

test('add, count deltas, clamp at zero', () => {
  const s = st([item('socks', { target: 7, qty: 2 }), row('qty.add', 'socks', { delta: 3 }), row('qty.add', 'socks', { delta: -10 }, { id: 'c' })]);
  assert.equal(get(s, 'socks').qty, 0);
  assert.equal(rec(s, 'c').status, 'applied');
  assert.equal(rec(s, 'c').warn.code, 'clamped');
});

test('retried op_id is applied once; reused op_id with other content is flagged', () => {
  const s = st([item('a'), row('qty.add', 'a', { delta: 1 }, { id: 'x' }), row('qty.add', 'a', { delta: 1 }, { id: 'x' }), row('qty.add', 'a', { delta: 5 }, { id: 'x' })]);
  assert.equal(get(s, 'a').qty, 1);
  assert.equal(s.issues.filter(i => i.code === 'dup_opid').length, 1);
});

test('qty.set with a stale base is rejected, not applied', () => {
  const s = st([item('a', { qty: 1 }), row('qty.add', 'a', { delta: 2 }), row('qty.set', 'a', { qty: 5, base: 1 }, { id: 's' })]);
  assert.equal(get(s, 'a').qty, 3);
  assert.equal(rec(s, 's').status, 'conflict');
  assert.equal(rec(s, 's').code, 'stale_qty');
});

test('same-field edits: later row wins only if its base matches', () => {
  const s = st([item('a', { note: '' }),
    row('item.set', 'a', { set: { note: 'from instinct' }, base: { note: '' } }, { id: 'i' }),
    row('item.set', 'a', { set: { note: 'from phone' }, base: { note: '' } }, { id: 'p' })]);
  assert.equal(get(s, 'a').note, 'from instinct');
  assert.equal(rec(s, 'p').code, 'stale_field');
  // without base: plain last-writer-wins
  const s2 = st([item('a'), row('item.set', 'a', { set: { note: 'x' } }), row('item.set', 'a', { set: { note: 'y' } })]);
  assert.equal(get(s2, 'a').note, 'y');
});

test('edits to other fields do not conflict', () => {
  const s = st([item('a'), row('item.set', 'a', { set: { note: 'n' }, base: { note: '' } }), row('item.set', 'a', { set: { target: 9 }, base: { target: 3 } }, { id: 'b' })]);
  assert.equal(rec(s, 'b').status, 'applied');
  assert.deepEqual([get(s, 'a').note, get(s, 'a').target], ['n', 9]);
});

test('delete vs edit: delete with old rev is rejected; edits after delete are rejected', () => {
  const s = st([item('a'), row('qty.add', 'a', { delta: 1 }), row('item.delete', 'a', { rev: 1 }, { id: 'd1' })]);
  assert.equal(rec(s, 'd1').code, 'stale_rev');
  assert.ok(!get(s, 'a').deleted);
  const s2 = st([item('a'), row('item.delete', 'a', { rev: 1 }, { id: 'd' }), row('qty.add', 'a', { delta: 1 }, { id: 'e' })]);
  assert.ok(get(s2, 'a').deleted);
  assert.equal(rec(s2, 'e').code, 'deleted');
  assert.equal(O.view(s2).items.length, 0);
});

test('pack check fills to target; uncheck restores old count', () => {
  const s = st([item('a', { qty: 1, target: 4 }), row('pack.check', 'a', {}, { id: 'c' }), row('pack.uncheck', 'a')]);
  assert.equal(get(s, 'a').qty, 1);
  assert.deepEqual(s.pack.done, []);
});

test('uncheck never overwrites a newer stock edit', () => {
  const s = st([item('a', { qty: 1, target: 4 }), row('pack.check', 'a'), row('qty.add', 'a', { delta: -1 }), row('pack.uncheck', 'a', {}, { id: 'u' })]);
  assert.equal(get(s, 'a').qty, 3);
  assert.equal(rec(s, 'u').status, 'applied');
  assert.equal(rec(s, 'u').warn.code, 'kept_count');
  assert.ok(!s.pack.done.includes('a'));
  // a day pass after packing counts as a newer stock edit too
  const s2 = st([item('a', { qty: 1, target: 4, kind: 'use' }), row('pack.check', 'a'), row('day.pass'), row('pack.uncheck', 'a')]);
  assert.equal(get(s2, 'a').qty, 3);
});

test('pack check with fill:false only marks done', () => {
  const s = st([item('a', { qty: 1 }), row('pack.check', 'a', { fill: false }), row('pack.uncheck', 'a')]);
  assert.equal(get(s, 'a').qty, 1);
});

test('pack reset and undo restore the checklist and old counts', () => {
  const s = st([item('a', { qty: 1 }), row('pack.check', 'a'), row('pack.reset', '', {}, { id: 'r' }), row('op.undo', '', { ref: 'r' }), row('pack.uncheck', 'a')]);
  assert.equal(get(s, 'a').qty, 1);
});

test('day pass with fractional rate, and undo', () => {
  const rows = [item('sh', { kind: 'use', qty: 2, target: 2, useN: 1, useEvery: 2 })];
  rows.push(row('day.pass', '', {}, { id: 'd1', ts: '2026-12-01T08:00:00Z' }));
  let s = st(rows);
  assert.equal(get(s, 'sh').qty, 2); assert.equal(get(s, 'sh').useAcc, 0.5);
  rows.push(row('day.pass', '', {}, { id: 'd2', ts: '2026-12-02T08:00:00Z' }));
  s = st(rows);
  assert.equal(get(s, 'sh').qty, 1); assert.equal(get(s, 'sh').useAcc, 0);
  assert.equal(s.lastDay, Date.parse('2026-12-02T08:00:00Z'));
  rows.push(row('op.undo', '', { ref: 'd2' }));
  s = st(rows);
  assert.equal(get(s, 'sh').qty, 2); assert.equal(get(s, 'sh').useAcc, 0.5);
  assert.equal(s.lastDay, Date.parse('2026-12-01T08:00:00Z'));
});

test('undo of a stale qty.set is rejected', () => {
  const s = st([item('a', { qty: 1 }), row('qty.set', 'a', { qty: 5, base: 1 }, { id: 's' }), row('qty.add', 'a', { delta: 1 }), row('op.undo', '', { ref: 's' }, { id: 'u' })]);
  assert.equal(get(s, 'a').qty, 6);
  assert.equal(rec(s, 'u').status, 'conflict');
});

test('undo delete brings item back with its checklist state', () => {
  const s = st([item('a', { qty: 0 }), row('pack.check', 'a'), row('item.delete', 'a', {}, { id: 'd' }), row('op.undo', '', { ref: 'd' }), row('pack.uncheck', 'a')]);
  assert.ok(!get(s, 'a').deleted);
  assert.equal(get(s, 'a').qty, 0);
});

test('categories: rename follows items and pins, delete + undo', () => {
  const s = st([row('cat.add', '', { name: 'Clothing' }), item('a', { cat: 'Clothing' }), row('cat.pin', '', { name: 'Clothing', pinned: true }),
    row('cat.rename', '', { from: 'Clothing', to: 'ביגוד' }), row('cat.delete', '', { name: 'ביגוד' }, { id: 'cd' })]);
  assert.equal(get(s, 'a').cat, '');
  const s2 = st([row('cat.add', '', { name: 'C' }), item('a', { cat: 'C' }), row('cat.pin', '', { name: 'C', pinned: true }), row('cat.delete', '', { name: 'C' }, { id: 'cd' }), row('op.undo', '', { ref: 'cd' })]);
  assert.deepEqual([s2.cats, s2.pinned, get(s2, 'a').cat], [['C'], ['C'], 'C']);
});

test('invalid rows are reported and change nothing', () => {
  const s = st([item('a', { qty: 2 }), row('qty.add', 'a', 'not json', { id: 'j' }), row('qty.add', 'a', { delta: 'lots' }, { id: 'k' }),
    ['2', 'v2', '', '', 'qty.add', 'a', '{"delta":1}'], row('fly', 'a', {}, { id: 'f' }), row('item.set', 'a', { set: { qty: 9 } }, { id: 'q' }),
    row('pack.restore', '', {}, { id: 'pr' }), [], ['', '', '', '', '', '', '']]);
  assert.equal(get(s, 'a').qty, 2);
  assert.deepEqual(['j', 'k', 'f', 'q', 'pr'].map(id => rec(s, id).status), ['invalid', 'invalid', 'unsupported', 'invalid', 'unsupported']);
  assert.ok(s.issues.some(i => i.code === 'format'));
});

test('numeric strings and numbers from other writers are accepted', () => {
  const s = O.replay([[1, 'n1', '', 'instinct', 'item.add', 1734567890123, '{"name":"Socks","target":"7","qty":"2"}'], [1, 'n2', '', 'instinct', 'qty.add', '1734567890123', '{"delta":"-1"}']]);
  const v = O.view(s);
  assert.equal(v.items[0].id, 1734567890123);
  assert.equal(v.items[0].qty, 1);
});

test('withPending applies ops on a copy only', () => {
  const s = st([item('a')]);
  const p = O.withPending(s, [{ opId: 'p1', action: 'qty.add', key: 'a', payload: { delta: 2 } }]);
  assert.equal(get(p, 'a').qty, 2);
  assert.equal(get(s, 'a').qty, 0);
});

test('makeRow round-trips through replay', () => {
  const r = O.makeRow({ opId: 'm1', ts: 'x', source: 'app', action: 'item.add', key: 'k1', payload: { name: '=SUM(A1)', target: 2 } });
  const s = O.replay([r]);
  assert.equal(get(s, 'k1').name, '=SUM(A1)');
});

// ── checkpoint + archive ──
const cpRows = (st, from) => O.checkpointOps(st, from || { archive: 'Ops archive test' },
  (action, key, payload) => ({ opId: `cp-${++n}`, ts: '2026-12-20T10:00:00Z', source: 'app', action, key, payload })).map(O.makeRow);

function busyLog() {
  return [
    row('cat.add', '', { name: 'Clothing' }), row('cat.add', '', { name: 'Hygiene' }), row('cat.add', '', { name: 'Empty cat' }),
    row('cat.pin', '', { name: 'Hygiene', pinned: true }),
    item('socks', { target: 7, qty: 2, cat: 'Clothing', kind: 'use', note: ' size 42 ' }),
    item('shampoo', { target: 1, qty: 1, cat: 'Hygiene', kind: 'use', useN: 1, useEvery: 14, location: 'closet' }),
    item('charger', { target: 1, qty: 1, location: 'bag', cat: '' }),
    item('gone', { qty: 1 }),
    row('pack.check', 'socks'),                    // fills 2 → 7, remembers 2
    row('pack.check', 'charger'),
    row('day.pass', '', {}, { ts: '2026-12-18T08:00:00Z' }),   // socks 7→6, shampoo acc 1/14
    row('pack.check', 'gone'), row('item.delete', 'gone'),
    row('item.set', 'charger', { set: { note: 'USB-C' } }),
  ];
}

test('checkpoint reproduces the exact state, including packing memory and fractional usage', () => {
  const old = st(busyLog());
  const fresh = st(cpRows(old));
  assert.equal(fresh.cp, 'closed');
  assert.deepEqual(fresh.issues, []);
  assert.equal(O.fingerprint(fresh), O.fingerprint(old));
  assert.deepEqual(O.view(fresh), O.view(old));
  assert.ok(Math.abs(get(fresh, 'shampoo').useAcc - 1 / 14) < 1e-12);
});

test('after a checkpoint, unticking still follows the same rules as before', () => {
  const base = busyLog();
  // ticked before the checkpoint, count untouched since: untick restores the remembered count
  const s1 = st([...cpRows(st([item('a', { qty: 1, target: 4 }), row('pack.check', 'a')])), row('pack.uncheck', 'a')]);
  assert.equal(get(s1, 'a').qty, 1);
  // socks were ticked, then a day pass changed the count: untick keeps the count, in old and new log alike
  const oldThen = st([...base, row('pack.uncheck', 'socks')]);
  const newThen = st([...cpRows(st(base)), row('pack.uncheck', 'socks')]);
  assert.equal(get(newThen, 'socks').qty, get(oldThen, 'socks').qty);
  assert.equal(get(newThen, 'socks').qty, 6);
});

test('later rows after a checkpoint behave like they would on the old log', () => {
  const base = busyLog();
  const more = [row('qty.add', 'socks', { delta: -2 }), row('day.pass', '', {}, { ts: '2026-12-21T08:00:00Z' }),
    row('item.set', 'charger', { set: { note: 'x' }, base: { note: 'USB-C' } }), row('cat.rename', '', { from: 'Hygiene', to: 'Bath' })];
  const a = st([...base, ...more]);
  const b = st([...cpRows(st(base)), ...more]);
  assert.equal(O.fingerprint(a), O.fingerprint(b));
  assert.deepEqual(O.view(a), O.view(b));
});

test('undo cannot reach back past a checkpoint', () => {
  const base = [item('a'), row('qty.add', 'a', { delta: 2 }, { id: 'before' })];
  const s = st([...cpRows(st(base)), row('op.undo', '', { ref: 'before' }, { id: 'u' })]);
  assert.equal(rec(s, 'u').code, 'undo_missing');
  assert.equal(get(s, 'a').qty, 2);
});

test('a checkpoint must be first and must add up', () => {
  const late = st([item('x'), ...cpRows(st([item('a')]))]);
  assert.ok(late.issues.some(i => i.code === 'checkpoint_bad'));
  const rows = cpRows(st([item('a'), item('b')]));
  rows.splice(2, 1);                                  // drop one checkpoint.item
  const broken = st([...rows, row('qty.add', 'a', { delta: 1 }, { id: 'after' })]);
  assert.equal(broken.cp, 'broken');
  assert.equal(rec(broken, 'after').code, 'checkpoint_bad');
  // nothing else may be written while a checkpoint is still open
  const open = st([cpRows(st([item('a')]))[0], row('qty.add', 'a', { delta: 1 }, { id: 'mid' })]);
  assert.equal(rec(open, 'mid').code, 'checkpoint_open');
});

test('freeze rejects writes; after unfreeze the same op_id can be retried', () => {
  const s = st([item('a'), row('log.freeze', '', { reason: 'checkpoint' }, { id: 'f' }),
    row('qty.add', 'a', { delta: 1 }, { id: 'late' }), row('log.unfreeze'), row('qty.add', 'a', { delta: 1 }, { id: 'late' })]);
  assert.equal(get(s, 'a').qty, 1);
  assert.equal(rec(s, 'late').status, 'applied');
  assert.ok(s.issues.some(i => i.code === 'frozen' && i.opId === 'late'));
  const frozen = st([item('a'), row('log.freeze'), row('qty.add', 'a', { delta: 5 })]);
  assert.equal(get(frozen, 'a').qty, 0);
  assert.ok(frozen.frozen);
});
