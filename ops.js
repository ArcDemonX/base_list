'use strict';
// Operation log for Google Sheets sync: the "Ops" tab.
// Every change, from the app or from an assistant, is one appended row. Current state is the
// replay of all rows in sheet order. No DOM and no network here, so Node tests can load it too.
// The row format and the rules below are documented for other writers in INSTINCT.md.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BaseOps = api;
})(typeof self !== 'undefined' ? self : this, function () {

const FORMAT = '1';
const TAB = 'Ops';
const HEADERS = ['v', 'op_id', 'ts', 'source', 'action', 'item_id', 'payload'];
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const OPID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const EDIT_FIELDS = ['name', 'target', 'cat', 'location', 'note', 'kind', 'useN', 'useEvery'];
const ADD_FIELDS = [...EDIT_FIELDS, 'qty', 'useAcc'];
const PUBLIC = new Set(['item.add', 'item.set', 'item.delete', 'item.restore', 'qty.add', 'qty.set',
  'pack.check', 'pack.uncheck', 'pack.reset', 'cat.add', 'cat.rename', 'cat.delete', 'cat.pin', 'day.pass', 'op.undo']);
const BAD = Symbol('bad');

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// numbers may arrive as numeric strings ("5") from other writers
function int(v, min, max = 1e6) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return Number.isInteger(n) && n >= min && n <= max ? n : BAD;
}
const CHECK = {
  name: v => typeof v === 'string' && v.trim() && v.trim().length <= 120 ? v.trim() : BAD,
  target: v => int(v, 1),
  qty: v => int(v, 0),
  cat: v => typeof v === 'string' && v.length <= 60 ? v : BAD,
  location: v => v === 'bag' || v === 'closet' || v === '' ? v : BAD,
  note: v => typeof v === 'string' && v.length <= 500 ? v : BAD,
  kind: v => v === 'count' || v === 'use' || v === 'fixed' ? v : BAD,
  useN: v => int(v, 1),
  useEvery: v => int(v, 1),
  useAcc: v => {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 1e6 ? n : BAD;
  },
};
const catName = v => typeof v === 'string' && v.trim() && v.length <= 60 ? v : BAD;

// numeric ids (the app's existing Date.now()-style ids) stay numbers in the UI; others stay strings
function parseId(s) { s = String(s); return /^\d{1,15}$/.test(s) ? Number(s) : s; }

// ── results ──
const ok = (inverse, warn) => warn ? { status: 'applied', inverse: inverse || null, warn } : { status: 'applied', inverse: inverse || null };
const noop = (code, detail) => ({ status: 'noop', code, detail });
const conflict = (code, detail, extra) => ({ status: 'conflict', code, detail, ...(extra || {}) });
const invalid = detail => ({ status: 'invalid', code: 'invalid', detail });

// ── state ──
function emptyState() {
  return { items: [], cats: [], pinned: [], pack: { done: [], prev: {} }, lastDay: 0, log: {}, issues: [], rows: 0 };
}
const find = (st, key) => st.items.find(i => i.key === key);
function needLive(st, key) {
  if (!key) return [null, invalid('item_id is required')];
  const it = find(st, key);
  if (!it) return [null, conflict('missing', `no item with id ${key}`)];
  if (it.deleted) return [null, conflict('deleted', `item ${key} was deleted`, { name: it.name })];
  return [it, null];
}
const addCat = (st, c) => { if (c && !st.cats.includes(c)) st.cats.push(c); };
const unpack = (st, key) => { st.pack.done = st.pack.done.filter(k => k !== key); delete st.pack.prev[key]; };

// Validate every listed field first; return [values, error]. Nothing is changed on error.
function readFields(p, allowed) {
  const out = {};
  for (const k of Object.keys(p)) {
    if (!allowed.includes(k)) return [null, invalid(`field "${k}" is not allowed here`)];
    const v = CHECK[k](p[k]);
    if (v === BAD) return [null, invalid(`bad value for "${k}"`)];
    out[k] = v;
  }
  return [out, null];
}

// ── actions ──
// Each handler validates everything before changing anything, so an op applies fully or not at all.
// The returned inverse is applied by op.undo through the same handlers (so it is checked again then).
const H = {
  'item.add'(st, op, p) {
    if (!op.key) return invalid('item_id is required');
    if (find(st, op.key)) return conflict('exists', `item id ${op.key} already exists`);
    const [f, err] = readFields(p, ADD_FIELDS);
    if (err) return err;
    if (!f.name) return invalid('name is required');
    const it = { key: op.key, name: '', target: 1, qty: 0, cat: '', location: '', note: '', kind: 'count',
      useN: 1, useEvery: 1, useAcc: 0, ...f, rev: 1, qtyOp: op.opId, deleted: false };
    addCat(st, it.cat);
    st.items.push(it);
    return ok({ action: 'item.delete', key: op.key, payload: { rev: 1 } });
  },

  // same-field edits: later rows win, but a row whose `base` no longer matches is rejected (shown, not applied)
  'item.set'(st, op, p) {
    const [it, e] = needLive(st, op.key); if (e) return e;
    if (!isObj(p.set) || !Object.keys(p.set).length) return invalid('"set" must be a non-empty object');
    const [vals, err] = readFields(p.set, EDIT_FIELDS); if (err) return err;
    const base = has(p, 'base') ? p.base : {};
    if (!isObj(base)) return invalid('"base" must be an object');
    const [bvals, berr] = readFields(base, EDIT_FIELDS); if (berr) return berr;
    for (const k of Object.keys(bvals)) {
      if (it[k] !== bvals[k]) return conflict('stale_field', `${k} is now "${it[k]}", expected "${bvals[k]}"`, { field: k, now: it[k], expected: bvals[k], name: it.name });
    }
    const changed = Object.keys(vals).filter(k => it[k] !== vals[k]);
    if (!changed.length) return noop('same', 'nothing changed');
    const old = {}, nu = {};
    changed.forEach(k => { old[k] = it[k]; nu[k] = vals[k]; it[k] = vals[k]; });
    addCat(st, it.cat);
    it.rev++;
    return ok({ action: 'item.set', key: op.key, payload: { set: old, base: nu } });
  },

  // counts: deltas never conflict with each other; the count never goes below 0
  'qty.add'(st, op, p) {
    const [it, e] = needLive(st, op.key); if (e) return e;
    const d = int(p.delta, -1e6);
    if (d === BAD || d === 0) return invalid('"delta" must be a non-zero whole number');
    const before = it.qty;
    const after = Math.max(0, before + d);
    if (after === before) return noop('clamped', `count is already 0`);
    it.qty = after; it.qtyOp = op.opId; it.rev++;
    const applied = after - before;
    return ok({ action: 'qty.add', key: op.key, payload: { delta: -applied } },
      applied !== d ? { code: 'clamped', detail: `count can't go below 0; changed by ${applied}` } : null);
  },

  'qty.set'(st, op, p) {
    const [it, e] = needLive(st, op.key); if (e) return e;
    const q = int(p.qty, 0);
    if (q === BAD) return invalid('"qty" must be a whole number ≥ 0');
    if (has(p, 'base')) {
      const b = int(p.base, 0);
      if (b === BAD) return invalid('"base" must be a whole number ≥ 0');
      if (it.qty !== b) return conflict('stale_qty', `count is now ${it.qty}, expected ${b}`, { now: it.qty, expected: b, name: it.name });
    }
    if (q === it.qty) return noop('same', 'count unchanged');
    const before = it.qty;
    it.qty = q; it.qtyOp = op.opId; it.rev++;
    return ok({ action: 'qty.set', key: op.key, payload: { qty: before, base: q } });
  },

  // delete vs edit: a delete carrying `rev` is rejected if the item changed after that rev was read;
  // any op on an item after its delete is rejected (shown) until the item is restored
  'item.delete'(st, op, p) {
    if (!op.key) return invalid('item_id is required');
    const it = find(st, op.key);
    if (!it) return conflict('missing', `no item with id ${op.key}`);
    if (it.deleted) return noop('deleted', 'already deleted');
    if (has(p, 'rev')) {
      const r = int(p.rev, 0, 1e9);
      if (r === BAD) return invalid('"rev" must be a whole number');
      if (r !== it.rev) return conflict('stale_rev', `item changed after it was read (rev ${r}, now ${it.rev})`, { name: it.name });
    }
    const packWas = { done: st.pack.done.includes(op.key), prev: st.pack.prev[op.key] || null };
    it.deleted = true; it.rev++;
    unpack(st, op.key);
    return ok({ action: 'item.restore', key: op.key, payload: {}, pack: packWas });
  },

  'item.restore'(st, op) {
    if (!op.key) return invalid('item_id is required');
    const it = find(st, op.key);
    if (!it) return conflict('missing', `no item with id ${op.key}`);
    if (!it.deleted) return noop('same', 'item is not deleted');
    it.deleted = false; it.rev++;
    addCat(st, it.cat);
    const pk = op.internal && op.pack;
    if (pk && pk.done) {
      st.pack.done.push(op.key);
      if (pk.prev) st.pack.prev[op.key] = pk.prev;
    }
    return ok({ action: 'item.delete', key: op.key, payload: { rev: it.rev } });
  },

  // Ticking a short item fills it to target and remembers the count before (same as the original app).
  'pack.check'(st, op, p) {
    const [it, e] = needLive(st, op.key); if (e) return e;
    if (st.pack.done.includes(op.key)) return noop('same', 'already checked');
    if (has(p, 'fill') && typeof p.fill !== 'boolean') return invalid('"fill" must be true or false');
    st.pack.done.push(op.key);
    if (p.fill !== false && it.qty < it.target) {
      st.pack.prev[op.key] = { qty: it.qty, op: op.opId };
      it.qty = it.target; it.qtyOp = op.opId;
    }
    it.rev++;
    return ok({ action: 'pack.uncheck', key: op.key, payload: {} });
  },

  // Unticking restores the old count only if nothing changed the count since the tick filled it.
  'pack.uncheck'(st, op) {
    const [it, e] = needLive(st, op.key); if (e) return e;
    if (!st.pack.done.includes(op.key)) return noop('same', 'not checked');
    const pv = st.pack.prev[op.key];
    unpack(st, op.key);
    let warn = null, restored = false;
    if (pv) {
      if (it.qtyOp === pv.op) { it.qty = pv.qty; it.qtyOp = op.opId; restored = true; }
      else warn = { code: 'kept_count', detail: `count changed after packing; kept ${it.qty}`, name: it.name, now: it.qty };
    }
    it.rev++;
    return ok({ action: 'pack.check', key: op.key, payload: { fill: restored } }, warn);
  },

  'pack.reset'(st) {
    if (!st.pack.done.length) return noop('same', 'checklist already empty');
    const snap = JSON.parse(JSON.stringify(st.pack));
    st.pack = { done: [], prev: {} };
    return ok({ action: 'pack.restore', key: '', payload: {}, snap });
  },

  'pack.restore'(st, op) {   // internal: only reachable through op.undo of pack.reset
    const snap = op.snap || { done: [], prev: {} };
    snap.done.forEach(k => {
      const it = find(st, k);
      if (!it || it.deleted || st.pack.done.includes(k)) return;
      st.pack.done.push(k);
      if (snap.prev[k]) st.pack.prev[k] = snap.prev[k];
    });
    return ok(null);
  },

  'cat.add'(st, op, p) {
    const c = catName(p.name); if (c === BAD) return invalid('"name" is required');
    if (st.cats.includes(c)) return noop('same', 'category exists');
    st.cats.push(c);
    return ok({ action: 'cat.delete', key: '', payload: { name: c } });
  },

  'cat.rename'(st, op, p) {
    const from = catName(p.from), to = catName(p.to);
    if (from === BAD || to === BAD) return invalid('"from" and "to" are required');
    if (!st.cats.includes(from)) return conflict('cat_missing', `no category "${from}"`);
    if (st.cats.includes(to)) return conflict('cat_exists', `category "${to}" already exists`);
    const swap = c => c === from ? to : c;
    st.cats = st.cats.map(swap); st.pinned = st.pinned.map(swap);
    st.items.forEach(i => { if (i.cat === from) i.cat = to; });
    return ok({ action: 'cat.rename', key: '', payload: { from: to, to: from } });
  },

  'cat.delete'(st, op, p) {
    const c = catName(p.name); if (c === BAD) return invalid('"name" is required');
    if (!st.cats.includes(c)) return noop('same', 'no such category');
    const idx = st.cats.indexOf(c), pinIdx = st.pinned.indexOf(c);
    const keys = st.items.filter(i => i.cat === c).map(i => i.key);
    st.cats.splice(idx, 1);
    if (pinIdx >= 0) st.pinned.splice(pinIdx, 1);
    st.items.forEach(i => { if (i.cat === c) i.cat = ''; });
    return ok({ action: 'cat.restore', key: '', payload: {}, cat: { name: c, idx, pinIdx, keys } });
  },

  'cat.restore'(st, op) {    // internal: only reachable through op.undo of cat.delete
    const r = op.cat;
    if (st.cats.includes(r.name)) return conflict('cat_exists', `category "${r.name}" already exists`);
    st.cats.splice(Math.min(r.idx, st.cats.length), 0, r.name);
    if (r.pinIdx >= 0) st.pinned.splice(Math.min(r.pinIdx, st.pinned.length), 0, r.name);
    st.items.forEach(i => { if (r.keys.includes(i.key) && i.cat === '') i.cat = r.name; });
    return ok(null);
  },

  'cat.pin'(st, op, p) {
    const c = catName(p.name); if (c === BAD) return invalid('"name" is required');
    if (typeof p.pinned !== 'boolean') return invalid('"pinned" must be true or false');
    if (!st.cats.includes(c)) return conflict('cat_missing', `no category "${c}"`);
    const on = st.pinned.includes(c);
    if (on === p.pinned) return noop('same', 'unchanged');
    if (p.pinned) st.pinned.push(c); else st.pinned = st.pinned.filter(x => x !== c);
    return ok({ action: 'cat.pin', key: '', payload: { name: c, pinned: !p.pinned } });
  },

  // Used-up items drop by their rate; fractional rates accumulate in useAcc until a whole unit is used.
  'day.pass'(st, op) {
    const changes = [];
    st.items.forEach(it => {
      if (it.deleted || it.kind !== 'use') return;
      const accBefore = it.useAcc;
      let acc = accBefore + it.useN / it.useEvery;
      const dec = Math.floor(acc + 1e-9);
      acc = Math.max(0, acc - dec);
      const before = it.qty;
      it.qty = Math.max(0, before - dec);
      it.useAcc = acc;
      const dq = before - it.qty;
      if (dq) { it.qtyOp = op.opId; it.rev++; }
      changes.push({ key: it.key, dq, dacc: acc - accBefore });
    });
    const prevDay = st.lastDay;
    const t = Date.parse(op.ts);
    if (Number.isFinite(t)) st.lastDay = t;
    return ok({ action: 'day.unpass', key: '', payload: {}, changes, lastDay: prevDay });
  },

  'day.unpass'(st, op) {     // internal: only reachable through op.undo of day.pass
    op.changes.forEach(c => {
      const it = find(st, c.key);
      if (!it || it.deleted) return;
      if (c.dq) { it.qty = Math.max(0, it.qty + c.dq); it.qtyOp = op.opId; it.rev++; }
      it.useAcc = Math.max(0, it.useAcc - c.dacc);
    });
    st.lastDay = op.lastDay;
    return ok(null);
  },

  // Undo any earlier applied op by its op_id. The inverse goes through the normal checks,
  // so undoing a stale change is rejected instead of overwriting newer data.
  'op.undo'(st, op, p) {
    if (typeof p.ref !== 'string' || !p.ref) return invalid('"ref" (an op_id) is required');
    const rec = st.log[p.ref];
    if (!rec) return conflict('undo_missing', `no operation ${p.ref}`);
    if (rec.status !== 'applied') return conflict('undo_not_applied', `operation ${p.ref} was not applied`);
    if (rec.undone) return noop('same', 'already undone');
    if (!rec.inverse) return conflict('undo_impossible', `operation ${p.ref} cannot be undone`);
    const inv = rec.inverse;
    const r = applyAction(st, { ...inv, opId: op.opId, ts: op.ts, source: op.source, internal: true, payload: inv.payload || {} });
    if (r.status !== 'applied') return { ...r, status: r.status === 'noop' ? 'noop' : 'conflict', detail: `undo: ${r.detail}` };
    rec.undone = op.opId;
    return ok(null, r.warn);
  },
};

function applyAction(st, op) {
  const fn = H[op.action];
  if (!fn || (!PUBLIC.has(op.action) && !op.internal)) return { status: 'unsupported', code: 'unsupported', detail: `unknown action "${op.action}"` };
  return fn(st, op, op.payload || {});
}

function issue(st, op, r) {
  st.issues.push({ row: op.row, opId: op.opId, ts: op.ts, source: op.source, action: op.action, key: op.key,
    status: r.status, code: r.code || (r.warn && r.warn.code), detail: r.detail || (r.warn && r.warn.detail), warn: r.warn || null });
  return null;
}

// Apply one op and record it under its op_id. A repeated op_id is a retry and is ignored.
function exec(st, op, sig) {
  const prev = st.log[op.opId];
  if (prev) {
    if (prev.sig !== sig) issue(st, op, { status: 'duplicate', code: 'dup_opid', detail: 'op_id reused with different content; ignored' });
    return prev;
  }
  let r;
  try { r = op.forceInvalid ? invalid(op.forceInvalid) : applyAction(st, op); }
  catch (e) { r = invalid(String((e && e.message) || e)); }
  const rec = { row: op.row, opId: op.opId, ts: op.ts, source: op.source, action: op.action, key: op.key, sig, ...r, undone: '' };
  st.log[op.opId] = rec;
  if ((r.status !== 'applied' && r.status !== 'noop') || r.warn) issue(st, op, r);
  return rec;
}

const cellText = (cells, i) => (cells && cells[i] != null ? String(cells[i]) : '');

function step(st, cells, row) {
  st.rows = Math.max(st.rows, row - 1);
  const c = HEADERS.map((_, i) => cellText(cells, i));
  if (c.every(x => x.trim() === '')) return null;
  const [v, opId, ts, source, action, key] = c.slice(0, 6).map(x => x.trim());
  const payloadRaw = c[6].trim();
  const base = { row, opId, ts, source, action, key };
  if (v !== FORMAT) return issue(st, base, { status: 'unsupported', code: 'format', detail: `row format "${v}" is not supported by this app version` });
  if (!OPID_RE.test(opId)) return issue(st, base, invalid('op_id is missing or has unsupported characters'));
  const sig = [action, key, payloadRaw].join('|');
  let payload = {};
  if (payloadRaw) { try { payload = JSON.parse(payloadRaw); } catch { payload = BAD; } }
  if (payload === BAD || !isObj(payload)) return exec(st, { ...base, payload: {}, forceInvalid: 'payload is not a JSON object' }, sig);
  if (key && !ID_RE.test(key)) return exec(st, { ...base, payload, forceInvalid: 'item_id may only use letters, digits, _ and -' }, sig);
  return exec(st, { ...base, payload }, sig);
}

// rows: data rows of the Ops tab in sheet order, starting at sheet row 2 (row 1 is the header)
function replay(rows) {
  const st = emptyState();
  (rows || []).forEach((cells, i) => step(st, cells, i + 2));
  return st;
}

// Apply not-yet-confirmed ops on a copy, for display only.
function withPending(st, ops) {
  const copy = structuredClone(st);
  ops.forEach(op => exec(copy, { ...op, row: 0, payload: op.payload || {} }, [op.action, op.key || '', JSON.stringify(op.payload || {})].join('|')));
  return copy;
}

function view(st) {
  const liveKeys = new Set(st.items.filter(i => !i.deleted).map(i => i.key));
  return {
    items: st.items.filter(i => !i.deleted).map(i => ({
      id: parseId(i.key), name: i.name, target: i.target, qty: i.qty, cat: i.cat, location: i.location, note: i.note,
      kind: i.kind, useN: i.useN, useEvery: i.useEvery, useAcc: i.useAcc, rev: i.rev,
    })),
    cats: [...st.cats],
    pinned: st.pinned.filter(c => st.cats.includes(c)),
    pack: { done: st.pack.done.filter(k => liveKeys.has(k)).map(parseId), prev: {} },
    lastDay: st.lastDay,
  };
}

function makeRow(op) {
  return [FORMAT, op.opId, op.ts, op.source, op.action, op.key || '', JSON.stringify(op.payload || {})];
}

return { FORMAT, TAB, HEADERS, ID_RE, OPID_RE, EDIT_FIELDS, ADD_FIELDS, replay, withPending, view, makeRow, parseId, emptyState };
});
