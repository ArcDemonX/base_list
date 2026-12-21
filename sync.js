'use strict';
// ── GITHUB SYNC (opt-in) ──────────────────────────────────────────────────────
// One file in a PRIVATE GitHub repository is the source of truth: ops.jsonl. Every change, from the
// app or from an assistant (Instinct), is one JSON line appended at the end (format and rules: ops.js
// and INSTINCT.md). This file holds the GitHub API calls, the write queue and the sync status.
// app.js calls into it from its synced-mode branches.
//
// How a write stays safe with several writers: GitHub's contents API replaces the whole file, but only
// if we send the "sha" (version id) of the file we read. If someone else wrote in between, GitHub
// refuses (409), we re-read, put our lines after theirs and try again. Nobody's line is ever lost.
//
// Security rules kept here:
// - Only a fine-grained token (github_pat_…) is accepted; it should be limited to the one data repo,
//   with Contents read/write and nothing else. It is stored on this device only (localStorage), never
//   in the site, the repo, a URL, a backup file or the service-worker cache.
// - Public repositories are refused, so the list can't be published by mistake.
// - API responses are never cached by the service worker (it ignores cross-origin requests).
//   The last synced list (not the raw response) is kept in localStorage only so it can be shown read-only offline.

const GH_API = 'https://api.github.com';
const LOG_PATH = 'ops.jsonl';
const SITE_REPO = 'arcdemonx/base_list';           // this public site: never a data destination
const SK = { cfg: 'base-inv-sync-cfg-v2', cache: 'base-inv-sync-cache-v2' };
const LOG_HEADER = JSON.stringify({ format: 'base-gear-ops', v: '1',
  rule: 'Append-only: add one JSON line per change at the end. Never edit, reorder or delete lines. See README.md.' });

const SYNC = {
  on: false,
  cfg: { repo: '', token: '', branch: '', connected: false, check: '' },
  file: null,              // { text, sha } of ops.jsonl as last read or written
  lines: [], rows: [], state: null, syncedAt: 0, lastDay: 0,
  status: 'idle',          // idle | auth | loading | ok | saving | offline | error
  error: '',
  pending: [],             // [{ op, held, sent, timer }] in the order they will be appended
  sending: false,
  uncertain: [],           // [{ op, tries }] writes that failed mid-flight: may or may not be in the file
  seenIssues: 0,
  tamper: false,
  compacting: false,       // this device is running "compact log"
  checking: false,
  notice: '',
};

// ── config + cache ──
function syncLoadCfg() {
  SYNC.cfg = { ...SYNC.cfg, ...readJSON(SK.cfg, {}) };
  SYNC.on = !!(SYNC.cfg.connected && SYNC.cfg.repo && SYNC.cfg.token);
}
function syncSaveCfg() {
  try { localStorage.setItem(SK.cfg, JSON.stringify(SYNC.cfg)); } catch {}
}
function syncWriteCache() {
  if (!SYNC.state) return;
  const data = { repo: SYNC.cfg.repo, syncedAt: SYNC.syncedAt, view: BaseOps.view(SYNC.state), issues: SYNC.state.issues.length };
  try { localStorage.setItem(SK.cache, JSON.stringify(data)); } catch {}
}

// The old Google Sheets version kept its settings under v1 keys. Move its last synced list onto this
// device (so nothing is lost), then delete every Google setting the app had stored.
function migrateFromSheets() {
  let moved = 0;
  try {
    const old = readJSON('base-inv-sync-cfg-v1', null);
    const cache = readJSON('base-inv-sync-cache-v1', null);
    if (old && old.sheetId && cache && cache.sheetId === old.sheetId && cache.view && Array.isArray(cache.view.items)) {
      const v = cache.view;
      [K.items, K.cats, K.pinned, K.pack].forEach(k => {
        const cur = localStorage.getItem(k);
        if (cur !== null) localStorage.setItem(k + '.before-sync', cur);
      });
      localStorage.setItem(K.items, JSON.stringify(normalizeItems(v.items)));
      localStorage.setItem(K.cats, JSON.stringify(v.cats || []));
      localStorage.setItem(K.pinned, JSON.stringify(v.pinned || []));
      localStorage.setItem(K.pack, JSON.stringify({ done: (v.pack && v.pack.done) || [], prev: {} }));
      moved = v.items.length || -1;
    }
    ['base-inv-sync-cfg-v1', 'base-inv-sync-cache-v1', 'base-inv-sync-test-v1'].forEach(k => localStorage.removeItem(k));
    sessionStorage.removeItem('base-inv-oauth-redirect');
  } catch {}
  return moved;
}

function syncInit() {
  const moved = migrateFromSheets();
  if (moved) { load(); SYNC.notice = t('sync_migrated', Math.max(moved, 0)); }
  syncLoadCfg();
  if (!SYNC.on) return;
  const cache = readJSON(SK.cache, null);
  if (cache && cache.repo === SYNC.cfg.repo && cache.view) {
    SYNC.syncedAt = cache.syncedAt || 0;
    SYNC.seenIssues = cache.issues || 0;
    applyView(cache.view);
  } else {
    applyView({ items: [], cats: [], pinned: [], pack: { done: [], prev: {} }, lastDay: 0 });
  }
  SYNC.status = navigator.onLine ? 'loading' : 'offline';
}

// After the app has drawn itself: say what happened at start-up and load the list
function syncAfterInit() {
  if (SYNC.notice) { noticeDialog(t('sync_migrated_t'), SYNC.notice); SYNC.notice = ''; }
  if (SYNC.on && navigator.onLine) syncRefresh(true);
}

function syncBindEvents() {
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncWake(); });
  window.addEventListener('online', syncWake);
  window.addEventListener('offline', () => { if (SYNC.on) setSyncStatus('offline'); });
}

// returning to the tab, or reception coming back
function syncWake() {
  if (!SYNC.on) return;
  if (!navigator.onLine) { setSyncStatus('offline'); return; }
  syncRefresh(false);
}

function applyView(v) {
  S.items = v.items.map(i => ({ ...i }));
  S.cats = [...v.cats];
  S.pinned = [...v.pinned];
  S.pack = { done: [...v.pack.done], prev: {} };
  SYNC.lastDay = v.lastDay || 0;
}

// What the UI shows: the replayed log plus our own not-yet-confirmed changes (marked ⏳).
function syncApplyDisplay() {
  if (!SYNC.state) return;
  const ops = SYNC.pending.map(p => p.op);
  applyView(BaseOps.view(ops.length ? BaseOps.withPending(SYNC.state, ops) : SYNC.state));
}

function syncPendingKeys() {
  return new Set(SYNC.pending.map(p => p.op.key).filter(Boolean));
}

function syncRender(patchId) {
  syncApplyDisplay();
  renderSyncBar();
  // don't wipe an inline number the user is typing
  if (document.activeElement && document.activeElement.classList.contains('step-input')) { renderTop(); return; }
  if (patchId != null && S.view === 'inv' && document.querySelector(`.item[data-id="${patchId}"]`)) patchItem(patchId);
  else renderAll();
}

// ── status bar ──
function setSyncStatus(s, err) {
  SYNC.status = s;
  if (err !== undefined) SYNC.error = err;
  renderSyncBar();
}

function syncCanWrite() {
  return SYNC.on && navigator.onLine && !['offline', 'error', 'auth'].includes(SYNC.status) &&
    !SYNC.compacting && !(SYNC.state && SYNC.state.frozen);
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  const loc = S.lang === 'he' ? 'he-IL' : 'en-GB';
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(loc, { day: 'numeric', month: 'numeric' }) + ' ' + d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
}

function renderSyncBar() {
  const el = $('#syncBar');
  if (!el) return;
  document.body.classList.toggle('synced', SYNC.on);
  document.body.classList.toggle('readonly', SYNC.on && !syncCanWrite());
  if (!SYNC.on) { el.hidden = true; return; }
  el.hidden = false;
  const when = fmtTime(SYNC.syncedAt);
  const busy = SYNC.pending.length || SYNC.sending;
  let cls = 'ok', html;
  if (SYNC.compacting) { cls = 'busy'; html = `🧹 <span>${t('cp_running')}</span>`; }
  else if (SYNC.state && SYNC.state.frozen && SYNC.status !== 'offline') {
    // only a log.freeze line written by an older app version can cause this
    cls = 'err';
    html = `⏸ <span>${t('cp_frozen')}</span><button class="sb-btn" data-action="sync-unfreeze">${t('cp_cancel')}</button>`;
  }
  else if (SYNC.status === 'offline') { cls = 'off'; html = `📴 <b>${t('sync_st_offline')}</b><span>${when ? t('sync_from_time', when) : ''}</span>`; }
  else if (SYNC.status === 'error') { cls = 'err'; html = `⚠️ <span>${esc(SYNC.error || t('sync_error'))}</span><button class="sb-btn" data-action="sync-connect">${t('sync_retry')}</button>`; }
  else if (SYNC.status === 'auth') { cls = 'auth'; html = `🔑 <span>${t('sync_st_auth')}${when ? ` · ${t('sync_from_time', when)}` : ''}</span><button class="sb-btn" data-action="sync-settings">${t('sync_settings_btn')}</button>`; }
  else if (busy || SYNC.status === 'saving') { cls = 'busy'; html = `⏳ <span>${t('sync_st_saving')}</span>`; }
  else if (SYNC.status === 'loading') { cls = 'busy'; html = `⏳ <span>${t('sync_st_loading')}</span>`; }
  else html = `☁️ <span>${t('sync_st_ok', when)}</span>`;
  if (SYNC.tamper) html += `<div class="sb-warn">⚠️ ${t('sync_tamper')}</div>`;
  el.className = 'sync-bar sb-' + cls;
  el.innerHTML = html;
}

// ── GitHub API ──
// UTF-8 safe base64 (the list is in Hebrew; plain btoa() only handles Latin-1)
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(String(b64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function gh(path, { method = 'GET', body, token = SYNC.cfg.token } = {}) {
  if (!token) throw Object.assign(new Error('auth'), { auth: true });
  if (!navigator.onLine) throw Object.assign(new Error('offline'), { net: true });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  let res;
  try {
    res = await fetch(GH_API + path, {
      method, cache: 'no-store', signal: ctl.signal, credentials: 'omit',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw Object.assign(new Error('network'), { net: true });
  } finally { clearTimeout(timer); }
  let data = null;
  try { data = await res.json(); } catch {}
  if (res.ok) return data;
  const msg = (data && data.message) || 'HTTP ' + res.status;
  if (res.status === 401) throw Object.assign(new Error('auth'), { auth: true, status: 401 });
  // the file changed since we read it (or appeared meanwhile): re-read and retry
  if (res.status === 409 || (res.status === 422 && /sha/i.test(msg))) throw Object.assign(new Error(msg), { conflict: true, status: res.status });
  if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') throw Object.assign(new Error(t('sync_rate')), { status: 403 });
  throw Object.assign(new Error(msg), { status: res.status });
}
const repoPath = (repo = SYNC.cfg.repo) => '/repos/' + repo.split('/').map(encodeURIComponent).join('/');
const filePath = p => p.split('/').map(encodeURIComponent).join('/');

// → { text, sha } or null if the file doesn't exist
async function readFile(path) {
  const branch = SYNC.cfg.branch;
  let d;
  try { d = await gh(`${repoPath()}/contents/${filePath(path)}${branch ? '?ref=' + encodeURIComponent(branch) : ''}`); }
  catch (e) { if (e.status === 404) return null; throw e; }
  if (!d || Array.isArray(d) || d.type !== 'file') throw new Error(t('sync_not_file', path));
  // files over 1 MB come without content: fetch them as a git blob (up to 100 MB)
  if (d.encoding !== 'base64' || (!d.content && d.size > 0)) d = { ...d, ...(await gh(`${repoPath()}/git/blobs/${d.sha}`)) };
  return { text: b64decode(d.content), sha: d.sha };
}

// Whole-file write. With sha: only if the file is still exactly that version. Without: only if it doesn't exist yet.
async function putFile(path, text, sha, message) {
  const body = { message, content: b64encode(text), ...(SYNC.cfg.branch ? { branch: SYNC.cfg.branch } : {}), ...(sha ? { sha } : {}) };
  const d = await gh(`${repoPath()}/contents/${filePath(path)}`, { method: 'PUT', body });
  return d.content.sha;
}

// ── the log file: ops.jsonl ──
// Line 1 is the header. Every other line is one change:
// {"v":"1","op_id":"…","ts":"…","source":"…","action":"…","item_id":"…","payload":{…}}
// Line numbers double as the "row" numbers BaseOps reports (line 2 = first change).
const opToLine = op => JSON.stringify({ v: BaseOps.FORMAT, op_id: op.opId, ts: op.ts, source: op.source, action: op.action, item_id: op.key || '', payload: op.payload || {} });

function lineToCells(line) {
  if (!line.trim()) return [];
  let o;
  try { o = JSON.parse(line); } catch { o = null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return ['1', '', '', '', '', '', ''];   // reported as an invalid line
  const p = o.payload;
  return [o.v == null ? '' : String(o.v), o.op_id, o.ts, o.source, o.action, o.item_id == null ? '' : o.item_id,
    typeof p === 'string' ? p : JSON.stringify(p == null ? {} : p)].map(x => (x == null ? '' : String(x)));
}

function splitLines(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
function headerOk(line) {
  try { const h = JSON.parse(line); return !!h && h.format === 'base-gear-ops' && String(h.v) === BaseOps.FORMAT; } catch { return false; }
}
function parseLog(text) {
  const lines = splitLines(text);
  if (lines.length && !headerOk(lines[0])) throw new Error(t('sync_bad_header'));
  return { lines, rows: lines.slice(1).map(lineToCells) };
}
const firstAction = lines => { try { return JSON.parse(lines[1]).action; } catch { return ''; } };
// After "compact log", the file starts over with a checkpoint: a replaced log, not a hand edit.
const replacedLog = (old, lines) => firstAction(lines) === 'checkpoint.begin' && lines[1] !== old[1];
const isPrefix = (a, b) => a.length <= b.length && a.every((l, i) => l === b[i]);

// Take a version of the file as the current one. Returns false for a stale read (older than what we have).
function adoptText(text, sha) {
  const { lines, rows } = parseLog(text);
  const old = SYNC.lines;
  if (SYNC.file && old.length) {
    if (sha === SYNC.file.sha) { SYNC.syncedAt = Date.now(); syncWriteCache(); return true; }
    if (lines.length < old.length && isPrefix(lines, old)) return false;      // GitHub served an older copy for a moment
    // lines already seen must still be there, unchanged and in the same order
    if (!isPrefix(old, lines) && !replacedLog(old, lines)) SYNC.tamper = true;
  }
  SYNC.file = { text, sha };
  SYNC.lines = lines;
  SYNC.rows = rows;
  SYNC.state = BaseOps.replay(rows);
  SYNC.syncedAt = Date.now();
  syncWriteCache();
  return true;
}

const commitMsg = ops => 'app: ' + (ops.length === 1 ? `${ops[0].action}${ops[0].key ? ' ' + ops[0].key : ''}` : `${ops.length} changes`);

// The only way the app adds to the log: our lines go after everything already there.
async function appendOps(ops) {
  const add = ops.map(opToLine).join('\n') + '\n';
  for (let attempt = 0; attempt < 6; attempt++) {
    if (!SYNC.file) {
      const f = await readFile(LOG_PATH);
      if (!f) throw Object.assign(new Error(t('sync_no_file')), { status: 404 });
      adoptText(f.text, f.sha);
    }
    const base = SYNC.file.text;
    const text = base + (base && !base.endsWith('\n') ? '\n' : '') + add;
    try {
      const sha = await putFile(LOG_PATH, text, SYNC.file.sha, commitMsg(ops));
      adoptText(text, sha);          // GitHub confirmed it committed exactly this text
      return;
    } catch (e) {
      if (!e.conflict) throw e;
      SYNC.file = null;              // someone else (e.g. Instinct) wrote first: re-read, then add after their lines
      await sleep(250 * (attempt + 1));
    }
  }
  throw new Error(t('sync_busy'));
}

// ── refresh ──
let refreshing = null;
function syncRefresh() {
  if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
  return refreshing;
}

async function doRefresh() {
  if (!SYNC.on) return false;
  if (!SYNC.cfg.token) { setSyncStatus('auth'); return false; }
  const repo = SYNC.cfg.repo;
  if (!SYNC.state || SYNC.status === 'auth' || SYNC.status === 'error') setSyncStatus('loading');
  try {
    const f = await readFile(LOG_PATH);
    if (!f) throw Object.assign(new Error(t('sync_no_file')), { status: 404 });
    if (repo !== SYNC.cfg.repo || !SYNC.on) return false;   // disconnected meanwhile
    adoptText(f.text, f.sha);
    SYNC.status = 'ok';
    resolveSent();
    resolveUncertain();
    reportOtherIssues();
    syncRender();
    return true;
  } catch (e) {
    syncFail(e);
    syncRender();
    return false;
  }
}

function syncFail(e) {
  if (e.net) setSyncStatus('offline');
  else if (e.auth) setSyncStatus('auth');
  else if (e.status === 404 && e.message !== 'Not Found') setSyncStatus('error', e.message);
  else if (e.status === 403 || e.status === 404) setSyncStatus('error', t('sync_no_access'));
  else setSyncStatus('error', e.message);
}

// ── write queue ──
const sleep = ms => new Promise(r => setTimeout(r, ms));
function newOpId() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return 'app-' + Date.now().toString(36) + '-' + [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}
function newOp(action, key, payload) {
  return { opId: newOpId(), ts: new Date().toISOString(), source: 'app', action, key: key == null ? '' : String(key), payload: payload || {} };
}

// Called at the start of a tap that will change shared data. Returns false if the list is read-only right now.
function syncPrepare() {
  if (!navigator.onLine || SYNC.status === 'offline') { toast(t('sync_offline_ro')); return false; }
  if (SYNC.compacting || (SYNC.state && SYNC.state.frozen)) { toast(t('cp_paused')); return false; }
  if (!SYNC.cfg.token || SYNC.status === 'auth') { toast(t('sync_st_auth')); return false; }
  if (SYNC.status === 'error') { toast(SYNC.error || t('sync_error')); return false; }
  return true;
}

// Queue ops for appending. Returns the ops (for undo by op_id), or null if not writable.
function syncWrite(ops, patchId) {
  if (!syncPrepare()) return null;
  flushHeld();
  ops.forEach(op => SYNC.pending.push({ op }));
  syncRender(patchId);
  pumpQueue();
  return ops;
}

function syncUndo(op) {
  return syncWrite([newOp('op.undo', '', { ref: op.opId })]);
}

// +/− taps on one item are merged for a moment into a single qty.add line
function syncQty(id, d) {
  if (!syncPrepare()) return;
  const key = String(id);
  let p = SYNC.pending.find(x => x.held && x.op.key === key);
  if (!p) { p = { op: newOp('qty.add', key, { delta: 0 }), held: true }; SYNC.pending.push(p); }
  p.op.payload.delta += d;
  clearTimeout(p.timer);
  p.timer = setTimeout(() => { p.held = false; dropZeroDeltas(); pumpQueue(); syncRender(); }, 700);
  syncRender(id);
}
function dropZeroDeltas() {
  SYNC.pending = SYNC.pending.filter(p => p.held || p.sent || p.op.action !== 'qty.add' || p.op.payload.delta);
}
function flushHeld() {
  SYNC.pending.forEach(p => { if (p.held) { clearTimeout(p.timer); p.held = false; } });
  dropZeroDeltas();
}

async function pumpQueue() {
  if (SYNC.sending) return;
  const batch = [];
  for (const p of SYNC.pending) { if (p.held) break; if (!p.sent) batch.push(p); }
  if (!batch.length) return;
  SYNC.sending = true;
  setSyncStatus('saving');
  try {
    if (refreshing) await refreshing;
    await appendOps(batch.map(p => p.op));
    batch.forEach(p => { p.sent = true; });
    SYNC.status = 'ok';
    resolveSent();                      // replay the committed file and check every op we just wrote
    reportOtherIssues();
  } catch (e) {
    const drop = new Set(batch);
    SYNC.pending = SYNC.pending.filter(p => !drop.has(p));
    if (e.net || e.name === 'AbortError') {
      // the request may or may not have reached GitHub: don't claim either way until we can look
      batch.forEach(p => SYNC.uncertain.push({ op: p.op, tries: 0 }));
      SYNC.file = null;
      toast(t('sync_not_saved_net'));
      setSyncStatus('offline');
    } else {
      toast(e.auth ? t('sync_not_saved_auth') : t('sync_not_saved_err', e.message));
      syncFail(e);
    }
  } finally {
    SYNC.sending = false;
  }
  syncRender();
  if (SYNC.pending.some(p => !p.held && !p.sent)) pumpQueue();
}

// After a read or write: every op we appended must show up in the replay. Report what happened to it.
function resolveSent() {
  const st = SYNC.state;
  const keep = [];
  const problems = [];
  SYNC.pending.forEach(p => {
    if (!p.sent) { keep.push(p); return; }
    const rec = st.log[p.op.opId];
    if (!rec) { problems.push(t('sync_unverified')); return; }
    if (rec.status === 'applied') { if (rec.warn) toast(describeWarn(rec)); }
    else if (rec.status !== 'noop') problems.push(describeResult(rec));
  });
  SYNC.pending = keep;
  if (problems.length) noticeDialog(t('cf_title'), problems.join('\n'));
}

function resolveUncertain() {
  const st = SYNC.state;
  SYNC.uncertain = SYNC.uncertain.filter(u => {
    const rec = st.log[u.op.opId];
    if (rec) {
      if (rec.status === 'applied') toast(t('sync_late_saved'));
      else if (rec.status !== 'noop') noticeDialog(t('cf_title'), describeResult(rec));
      return false;
    }
    return ++u.tries < 3;
  });
}

// changes from other writers (e.g. Instinct) that were rejected
function reportOtherIssues() {
  const all = SYNC.state.issues;
  if (all.length < SYNC.seenIssues) SYNC.seenIssues = 0;   // the log was replaced by a checkpoint
  const fresh = all.slice(SYNC.seenIssues).filter(i => i.source !== 'app' && i.status !== 'applied' && !i.warn);
  SYNC.seenIssues = all.length;
  syncWriteCache();
  if (fresh.length) toast(t('sync_other_issue', fresh.length));
}

// ── messages ──
function itemNameByKey(key) {
  const it = SYNC.state && SYNC.state.items.find(i => i.key === key);
  return it ? it.name : key;
}
const FIELD_LABEL = { name: 'f_name', target: 'f_target', cat: 'f_cat', location: 'f_loc', note: 'f_note', kind: 'f_kind', useN: 'f_use_rate', useEvery: 'f_use_rate' };
function describeResult(rec) {
  const name = rec.name || itemNameByKey(rec.key);
  switch (rec.code) {
    case 'stale_qty': return t('cf_stale_qty', name, rec.now, rec.expected);
    case 'stale_field': return t('cf_stale_field', name, t(FIELD_LABEL[rec.field] || rec.field), rec.now);
    case 'stale_rev': return t('cf_stale_rev', name);
    case 'deleted': return t('cf_deleted', name);
    case 'missing': return t('cf_missing', name);
    case 'exists': return t('cf_exists', name);
    case 'cat_exists': case 'cat_missing': return t('cf_generic', rec.detail);
    case 'undo_missing': case 'undo_not_applied': case 'undo_impossible': return t('cf_undo');
    default:
      if (rec.action === 'op.undo') return t('cf_undo');
      return t('cf_generic', rec.detail || rec.code);
  }
}
function describeWarn(rec) {
  const w = rec.warn, name = itemNameByKey(rec.key);
  if (w.code === 'kept_count') return t('wn_kept', name, w.now);
  if (w.code === 'clamped') return t('wn_clamped', name);
  return w.detail;
}

// ── settings: repository + token ──
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const TOKEN_RE = /^github_pat_[A-Za-z0-9_]{20,}$/;

// Save the repo and (if typed) a new token, then check them against GitHub. The token field is never
// filled back in: an empty field keeps the saved token.
async function syncSaveCreds(repo, token) {
  repo = repo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  token = token.trim();
  if (!REPO_RE.test(repo)) { toast(t('sync_repo_bad')); return; }
  if (repo.toLowerCase() === SITE_REPO) { noticeDialog(t('sync_error'), t('sync_repo_site')); return; }
  if (token && !TOKEN_RE.test(token)) { noticeDialog(t('sync_error'), t('sync_token_bad')); return; }
  if (!token && !SYNC.cfg.token) { toast(t('sync_token_missing')); return; }
  if (repo !== SYNC.cfg.repo) SYNC.cfg.branch = '';
  SYNC.cfg.repo = repo;
  if (token) SYNC.cfg.token = token;
  SYNC.cfg.check = '';
  syncSaveCfg();
  await syncCheck();
  // a new token while connected: start syncing again
  if (SYNC.on && SYNC.cfg.check === 'ok') syncRefresh();
}

// Is the repo reachable with this token, and private? → cfg.check: ok | public | auth | missing | net | error
async function syncCheck() {
  SYNC.checking = true;
  if (S.view === 'settings') renderSettings();
  try {
    const r = await gh(repoPath());
    if (!r.private) SYNC.cfg.check = 'public';
    else { SYNC.cfg.check = 'ok'; SYNC.cfg.branch = r.default_branch || 'main'; }
  } catch (e) {
    SYNC.cfg.check = e.net ? 'net' : e.auth ? 'auth' : e.status === 404 ? 'missing' : 'error';
  }
  SYNC.checking = false;
  syncSaveCfg();
  if (S.view === 'settings') renderSettings();
  return SYNC.cfg.check === 'ok';
}

async function syncForgetToken() {
  const ok = await confirmDialog(t('sync_forget_c'), t('sync_forget_s'), t('sync_forget'));
  if (!ok) return;
  if (SYNC.on) await syncDisconnect(true);
  SYNC.cfg.token = ''; SYNC.cfg.check = '';
  syncSaveCfg();
  renderSettings();
}

// ── connect: start the repo's log from this device's list, or use the list already there ──
// The local list as ops. A ticked item whose fill can still be undone is replayed as
// "count before the tick" + pack.check, so unticking after the move still restores it.
function seedOps() {
  const ops = [];
  const used = new Set();
  S.cats.forEach(c => ops.push(newOp('cat.add', '', { name: c })));
  S.pinned.forEach(c => ops.push(newOp('cat.pin', '', { name: c, pinned: true })));
  let fresh = Date.now();
  S.items.forEach(i => {
    let key = String(i.id);
    if (!BaseOps.ID_RE.test(key) || used.has(key)) { while (used.has(String(fresh))) fresh++; key = String(fresh++); }
    used.add(key);
    const done = S.pack.done.includes(i.id);
    const prev = S.pack.prev[i.id];
    const refill = done && prev != null && i.qty === i.target && prev < i.target;
    ops.push(newOp('item.add', key, { name: i.name, target: i.target, qty: refill ? prev : i.qty, cat: i.cat, location: i.location,
      note: i.note, kind: i.kind, useN: i.useN, useEvery: i.useEvery, useAcc: i.useAcc }));
    if (done) ops.push(newOp('pack.check', key, { fill: refill }));
  });
  return ops;
}

const DATA_README = `# Base Gear inventory data (private)

This repository is the shared list for the Base Gear app. Keep it **private**.

- \`ops.jsonl\` is the list. Line 1 is a header; every other line is one change, as a JSON object.
  Current state = all lines replayed top to bottom.
- Only ever **append** lines at the end. Never edit, reorder or delete existing lines.
- To write: GET \`/repos/{owner}/{repo}/contents/ops.jsonl\` (keep its \`sha\`), add your lines at the end,
  PUT the whole file back (base64) with that \`sha\`. A 409 means someone wrote first: GET again and retry.
- \`archive/\` holds old logs replaced by "compact log". Read-only; never write there.

Full format, actions and rules: https://github.com/ArcDemonX/base_list/blob/master/INSTINCT.md
`;

async function withBusy(fn) {
  toast(t('sync_working'));
  try { return await fn(); }
  catch (e) {
    if (e.net) toast(t('sync_offline_ro'));
    else if (e.auth) noticeDialog(t('sync_error'), t('sync_token_rejected'));
    else noticeDialog(t('sync_error'), e.message);
  }
}

async function syncLink() {
  if (!navigator.onLine) { toast(t('sync_offline_ro')); return; }
  if (!(await syncCheck())) return;
  await withBusy(async () => {
    const f = await readFile(LOG_PATH);
    const parsed = f ? parseLog(f.text) : null;       // throws on a file that isn't ours
    if (parsed && parsed.rows.length) {
      const st = BaseOps.replay(parsed.rows);
      const ok = await confirmDialog(t('sync_use_c', SYNC.cfg.repo), t('sync_use_s', BaseOps.view(st).items.length, S.items.length), t('sync_use_btn'));
      if (!ok) return;
      exportData();
      switchTo(f.text, f.sha);
      return;
    }
    const ok = await confirmDialog(t('sync_start_c', SYNC.cfg.repo), t('sync_start_s', S.items.length), t('sync_start_btn'));
    if (!ok) return;
    exportData();
    if (!(await readFile('README.md'))) await putFile('README.md', DATA_README, null, 'app: add README').catch(() => {});
    const ops = seedOps();
    const text = [LOG_HEADER, ...ops.map(opToLine)].join('\n') + '\n';
    const sha = await putFile(LOG_PATH, text, f ? f.sha : null, `app: start list (${S.items.length} items)`);
    // verify: read the committed file back; it must replay to exactly this device's list
    const back = await readFile(LOG_PATH);
    const use = back && back.sha === sha ? back.text : text;
    const st = BaseOps.replay(parseLog(use).rows);
    const bad = ops.filter(op => !st.log[op.opId] || st.log[op.opId].status !== 'applied');
    if (bad.length || BaseOps.view(st).items.length !== S.items.length) throw new Error(t('sync_verify_fail'));
    switchTo(use, sha);
  });
}

function switchTo(text, sha) {
  SYNC.file = null; SYNC.lines = [];
  adoptText(text, sha);
  SYNC.cfg.connected = true;
  syncSaveCfg();
  SYNC.on = true;
  SYNC.seenIssues = SYNC.state.issues.length;
  SYNC.tamper = false;
  SYNC.pending = []; SYNC.uncertain = [];
  SYNC.status = 'ok';
  syncWriteCache();
  syncRender();
  toast(t('sync_on'));
}

async function syncDisconnect(quiet) {
  if (!quiet) {
    const ok = await confirmDialog(t('sync_off_c'), t('sync_off_s'), t('sync_off'));
    if (!ok) return;
  }
  const copy = SYNC.state && await confirmDialog(t('sync_off_copy_c'), t('sync_off_copy_s'), t('sync_copy_yes'), t('sync_copy_no'));
  if (copy) {
    const v = BaseOps.view(SYNC.state);
    try {
      [K.items, K.cats, K.pinned, K.pack].forEach(k => {
        const cur = localStorage.getItem(k);
        if (cur !== null) localStorage.setItem(k + '.before-sync', cur);
      });
      localStorage.setItem(K.items, JSON.stringify(normalizeItems(v.items)));
      localStorage.setItem(K.cats, JSON.stringify(v.cats));
      localStorage.setItem(K.pinned, JSON.stringify(v.pinned));
      localStorage.setItem(K.pack, JSON.stringify({ done: v.pack.done, prev: {} }));
    } catch { toast(t('save_fail')); return; }
  }
  SYNC.pending.forEach(p => clearTimeout(p.timer));
  Object.assign(SYNC, { on: false, file: null, lines: [], rows: [], state: null, pending: [], uncertain: [], syncedAt: 0, tamper: false, status: 'idle', error: '' });
  SYNC.cfg.connected = false;
  syncSaveCfg();
  try { localStorage.removeItem(SK.cache); } catch {}
  load();
  renderSyncBar();
  renderAll();
}

// ── compact log: checkpoint + archive ────────────────────────────────────────
// 1. Read the log and build the checkpoint: one line per item, carrying everything later lines depend on.
// 2. Replay the checkpoint: its fingerprint must equal the old log's exactly, or nothing is written.
// 3. Replace ops.jsonl with it, but only if the file is still the version we read (sha). If anyone
//    appended meanwhile, GitHub refuses and we start over from 1, so no change can be lost.
// 4. Save the old log as archive/ops-<date>.jsonl (Git history keeps every version anyway).
const CP_SUGGEST = 1500;          // lines: Settings recommends compacting from here

async function syncCompact() {
  if (SYNC.compacting) return;
  if (!navigator.onLine) { toast(t('sync_offline_ro')); return; }
  const ok = await confirmDialog(t('cp_c'), t('cp_s', SYNC.rows.length), t('cp_btn'));
  if (!ok) return;
  SYNC.compacting = true;
  renderSyncBar();
  try {
    // let our own queued changes land first
    flushHeld(); pumpQueue();
    for (let i = 0; (SYNC.pending.length || SYNC.sending) && i < 60; i++) await sleep(300);
    if (SYNC.pending.length) throw new Error(t('cp_pending'));
    let done = null;
    for (let attempt = 0; attempt < 4 && !done; attempt++) {
      const f = await readFile(LOG_PATH);
      if (!f) throw new Error(t('sync_no_file'));
      adoptText(f.text, f.sha);
      const oldState = SYNC.state, oldRows = SYNC.rows.length;
      const d = new Date(), pad = x => String(x).padStart(2, '0');
      const archive = `archive/ops-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.jsonl`;
      const cps = BaseOps.checkpointOps(oldState, { archive, rows: oldRows, freeze: oldState.frozen }, newOp);
      const text = [LOG_HEADER, ...cps.map(opToLine)].join('\n') + '\n';
      const st = BaseOps.replay(parseLog(text).rows);
      if (st.cp !== 'closed' || st.issues.length || BaseOps.fingerprint(st) !== BaseOps.fingerprint(oldState)) throw new Error(t('cp_verify_fail'));
      try {
        const sha = await putFile(LOG_PATH, text, f.sha, `app: compact log (${oldRows} lines → ${cps.length}), old log in ${archive}`);
        done = { text, sha, archive, oldRows, oldText: f.text, lines: cps.length };
      } catch (e) {
        if (!e.conflict) throw e;
        await sleep(400 * (attempt + 1));      // someone wrote meanwhile: start over with their lines included
      }
    }
    if (!done) throw new Error(t('sync_busy'));
    adoptText(done.text, done.sha);
    SYNC.seenIssues = 0; SYNC.tamper = false;
    syncWriteCache();
    let archived = true;
    try { await putFile(done.archive, done.oldText, null, 'app: archive of the log before compacting'); } catch { archived = false; }
    noticeDialog(t('cp_done_t'), t('cp_done_s', done.oldRows, done.lines, archived ? done.archive : t('cp_git_history')));
  } catch (e) {
    noticeDialog(t('cp_fail_t'), (e.net ? t('sync_offline_ro') : e.auth ? t('sync_token_rejected') : e.message) + '\n' + t('cp_fail_s'));
  } finally {
    SYNC.compacting = false;
    await syncRefresh().catch(() => {});
    syncRender();
  }
}

// Lift a pause (log.freeze) left in the log by an older app version
async function syncUnfreeze() {
  const ok = await confirmDialog(t('cp_cancel_c'), t('cp_cancel_s'), t('cp_cancel'));
  if (!ok) return;
  try { await appendOps([newOp('log.unfreeze', '', {})]); }
  catch (e) { syncFail(e); }
  await syncRefresh();
}

// ── settings card ──
function checkHTML() {
  if (SYNC.checking) return `<p class="chk-status chk-loading">⏳ ${t('sync_checking')}</p>`;
  const c = SYNC.cfg.check;
  if (!c) return '';
  const cls = c === 'ok' ? 'ready' : 'blocked';
  const icon = c === 'ok' ? '✅' : c === 'net' ? '📴' : '⛔';
  return `<p class="chk-status chk-${cls}">${icon} ${t('sync_chk_' + c)}</p>`;
}

function credsFormHTML() {
  return `<form class="sync-form" data-form="sync-cfg">
    <label class="field"><span class="field-label">${t('sync_repo')}</span>
      <input class="input" id="syncRepo" autocomplete="off" spellcheck="false" autocapitalize="off" dir="ltr" value="${esc(SYNC.cfg.repo)}" placeholder="ArcDemonX/base_list_data"></label>
    <label class="field"><span class="field-label">${t('sync_token')}</span>
      <input class="input" id="syncToken" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" dir="ltr" value=""
        placeholder="${SYNC.cfg.token ? esc(t('sync_token_saved')) : 'github_pat_…'}"></label>
    <button class="btn btn-soft" type="submit"${SYNC.checking ? ' disabled' : ''}>${t('sync_save_check')}</button>
  </form>
  ${checkHTML()}`;
}

function syncSettingsHTML() {
  const guide = `<p class="hint"><a href="https://github.com/ArcDemonX/base_list/blob/master/GITHUB_SETUP.md" target="_blank" rel="noopener">${t('sync_guide')}</a></p>`;
  if (!SYNC.on) {
    return `<div class="card">
      <h3 class="card-title">☁️ ${t('sync_title')}</h3>
      <p class="hint">${t('sync_desc')}</p>
      ${credsFormHTML()}
      ${SYNC.cfg.check === 'ok' ? `<button class="btn btn-primary sync-actions" data-action="sync-link">🔗 ${t('sync_link')}</button>` : ''}
      ${SYNC.cfg.token ? `<p class="hint"><button class="link" data-action="sync-forget">${t('sync_forget')}</button></p>` : ''}
      ${guide}
    </div>`;
  }
  const issues = SYNC.state ? SYNC.state.issues.slice(-12).reverse() : [];
  const url = `https://github.com/${SYNC.cfg.repo.split('/').map(encodeURIComponent).join('/')}/blob/${encodeURIComponent(SYNC.cfg.branch || 'main')}/${LOG_PATH}`;
  return `<div class="card">
    <h3 class="card-title">☁️ ${t('sync_title')}</h3>
    <div class="sync-sheet"><a href="${url}" target="_blank" rel="noopener">📄 ${esc(SYNC.cfg.repo)} / ${LOG_PATH}</a></div>
    <p class="hint">${SYNC.syncedAt ? t('sync_last', fmtTime(SYNC.syncedAt)) : t('sync_never')}</p>
    <div class="btn-grid">
      <button class="btn btn-soft" data-action="sync-connect">🔄 ${t('sync_now')}</button>
      <button class="btn btn-danger-ghost" data-action="sync-off">⏏ ${t('sync_off')}</button>
    </div>
    ${SYNC.status === 'auth' ? credsFormHTML() : ''}
    <p class="hint"><button class="link" data-action="sync-forget">${t('sync_forget')}</button></p>
    <h4 class="sync-sub">${t('cp_title')}</h4>
    <p class="hint${SYNC.rows.length >= CP_SUGGEST ? ' cp-suggest' : ''}">${t('cp_rows', SYNC.rows.length)}${SYNC.rows.length >= CP_SUGGEST ? ' · ' + t('cp_suggest') : ''}</p>
    <button class="btn btn-soft" data-action="sync-compact"${SYNC.rows.length < 2 ? ' disabled' : ''}>🧹 ${t('cp_btn')}</button>
    <h4 class="sync-sub">${t('sync_issues')}</h4>
    ${issues.length ? `<ul class="sync-issues">${issues.map(i => `<li>
      <span class="si-meta">${esc(fmtTime(Date.parse(i.ts)) || '')} · ${esc(i.source || '?')} · ${t('sync_row', i.row)}</span>
      <span class="si-msg">${esc(i.warn ? describeWarn(i) : describeResult(i))}</span></li>`).join('')}</ul>`
      : `<p class="muted">${t('sync_no_issues')}</p>`}
    ${guide}
  </div>`;
}

const SYNC_STRINGS = {
  he: {
    sync_title: 'סנכרון דרך GitHub',
    sync_desc: 'הרשימה עוברת לקובץ במאגר GitHub פרטי שלך, ואפשר לעדכן אותה גם דרך Instinct. בלי Google בכלל. המדריך מסביר איך ליצור את המאגר והמפתח.',
    sync_guide: 'מדריך הגדרה (GitHub)',
    sync_repo: 'מאגר פרטי (owner/name)', sync_token: 'מפתח גישה (fine-grained token)',
    sync_token_saved: 'שמור במכשיר — השאר ריק כדי לא לשנות',
    sync_save_check: 'שמור ובדוק',
    sync_repo_bad: 'שם המאגר צריך להיות בצורה owner/name',
    sync_repo_site: 'זה המאגר הציבורי של האתר עצמו. צור מאגר פרטי נפרד לרשימה (ראה מדריך).',
    sync_token_bad: 'צריך מפתח fine-grained שמתחיל ב-github_pat_ (מוגבל למאגר אחד, Contents: Read and write). מפתחות classic (ghp_) לא מתקבלים כי הם פותחים את כל המאגרים שלך.',
    sync_token_missing: 'הדבק מפתח גישה',
    sync_checking: 'בודק את המאגר…',
    sync_chk_ok: 'המאגר פרטי והמפתח עובד',
    sync_chk_public: 'המאגר הזה ציבורי — כל אחד יכול לקרוא אותו. הפוך אותו לפרטי (Settings ← Danger Zone ← Change visibility) ובדוק שוב.',
    sync_chk_auth: 'GitHub דחה את המפתח (פג תוקף, בוטל או הודבק חלקית). צור מפתח חדש והדבק אותו.',
    sync_chk_missing: 'המאגר לא נמצא, או שהמפתח לא קיבל גישה אליו (Repository access ← Only select repositories).',
    sync_chk_net: 'אין חיבור. נסה שוב כשתהיה קליטה.',
    sync_chk_error: 'הבדיקה נכשלה. נסה שוב.',
    sync_link: 'חבר את הרשימה למאגר',
    sync_forget: 'מחק את המפתח מהמכשיר',
    sync_forget_c: 'למחוק את המפתח מהמכשיר?', sync_forget_s: 'הסנכרון ייעצר במכשיר הזה. המאגר והרשימה שבו לא משתנים. כדי לבטל את המפתח לגמרי, מחק אותו גם ב-GitHub.',
    sync_start_c: r => `להתחיל את הרשימה ב-${r}?`,
    sync_start_s: n => `${n} הפריטים שלך יועתקו לקובץ ops.jsonl במאגר. קודם יורד קובץ גיבוי. הרשימה במכשיר הזה נשארת כמו שהיא.`,
    sync_start_btn: 'התחל', sync_use_btn: 'השתמש',
    sync_use_c: r => `להשתמש ברשימה שכבר ב-${r}?`,
    sync_use_s: (a, b) => `יש בה ${a} פריטים. ${b} הפריטים במכשיר נשארים כאן כגיבוי ולא ימוזגו. קודם יורד קובץ גיבוי.`,
    sync_bad_header: 'הקובץ ops.jsonl במאגר הזה לא בפורמט של האפליקציה. השתמש במאגר אחר או מחק את הקובץ.',
    sync_not_file: p => `${p} במאגר הוא לא קובץ`,
    sync_no_file: 'הקובץ ops.jsonl לא נמצא במאגר. אם הוא נמחק, נתק וחבר מחדש.',
    sync_verify_fail: 'לא הצלחתי לוודא שההעתקה למאגר הצליחה. לא עברתי לסנכרון — בדוק את הקובץ.',
    sync_busy: 'הקובץ משתנה כל הזמן (כותבים אחרים). נסה שוב בעוד רגע.',
    sync_rate: 'GitHub הגביל זמנית את מספר הבקשות. נסה שוב בעוד כמה דקות.',
    sync_token_rejected: 'GitHub דחה את המפתח. הדבק מפתח חדש בהגדרות.',
    sync_on: 'מסונכרן עם GitHub ☁️',
    sync_st_ok: d => `מסונכרן${d ? ` · ${d}` : ''}`, sync_st_saving: 'שומר…', sync_st_loading: 'מסנכרן…',
    sync_st_auth: 'צריך מפתח GitHub תקף — עדכן בהגדרות', sync_settings_btn: 'הגדרות',
    sync_st_offline: 'אין קליטה — לקריאה בלבד', sync_from_time: d => `רשימה מ-${d}`,
    sync_retry: 'נסה שוב', sync_error: 'שגיאת סנכרון',
    sync_offline_ro: 'אין קליטה — הרשימה לקריאה בלבד עד שתחזור קליטה',
    sync_not_saved_auth: 'לא נשמר — GitHub דחה את המפתח',
    sync_not_saved_net: 'לא נשמר — אין חיבור',
    sync_not_saved_err: e => `לא נשמר: ${e}`,
    sync_unverified: 'שינוי נשלח אבל לא נמצא בקובץ — בדוק אותו שוב',
    sync_late_saved: 'שינוי מקודם כן הגיע למאגר',
    sync_no_access: 'אין גישה למאגר. אולי הוא נמחק, הפך לציבורי או שהמפתח לא מאפשר כתיבה.',
    sync_local_only: 'לא זמין בזמן סנכרון',
    sync_working: 'עובד על זה…',
    sync_now: 'סנכרן עכשיו', sync_off: 'נתק',
    sync_off_c: 'לנתק את הסנכרון?', sync_off_s: 'המאגר והקובץ לא משתנים ולא נמחקים.',
    sync_off_copy_c: 'להעתיק את הרשימה המסונכרנת למכשיר?',
    sync_off_copy_s: 'כן: המכשיר יקבל את הרשימה כמו שהיא במאגר (הרשימה המקומית הישנה נשמרת כגיבוי). לא: חוזרים לרשימה שהייתה במכשיר לפני הסנכרון.',
    sync_copy_yes: 'העתק', sync_copy_no: 'לא',
    sync_last: d => `סנכרון אחרון: ${d}`, sync_never: 'עוד לא סונכרן במכשיר הזה',
    sync_issues: 'שינויים שנדחו או הותאמו', sync_no_issues: 'אין', sync_row: n => `שורה ${n}`,
    sync_tamper: 'מישהו ערך או מחק שורות קיימות ב-ops.jsonl. מותר רק להוסיף שורות בסוף.',
    sync_other_issue: n => n === 1 ? 'שינוי אחד במאגר נדחה — פרטים בהגדרות' : `${n} שינויים במאגר נדחו — פרטים בהגדרות`,
    sync_about: 'הרשימה שמורה במאגר GitHub הפרטי שלך. בלי קליטה רואים את הרשימה האחרונה שסונכרנה, לקריאה בלבד.',
    sync_migrated_t: 'Google הוסר',
    sync_migrated: n => `הסנכרון עם Google Sheets הוסר מהאפליקציה. הרשימה האחרונה שסונכרנה (${n} פריטים) הועתקה למכשיר הזה. הרשימה המקומית הקודמת נשמרה כגיבוי.`,
    f_use_rate: 'קצב שימוש',
    cf_title: 'שינוי לא נשמר',
    cf_stale_qty: (n, now, exp) => `${n}: לא נשמר — הכמות השתנתה בינתיים ל-${now} (ראית ${exp}).`,
    cf_stale_field: (n, f, now) => `${n}: לא נשמר — "${f}" שונה בינתיים ל-"${now}".`,
    cf_stale_rev: n => `${n}: לא נמחק — הפריט השתנה בינתיים.`,
    cf_deleted: n => `${n}: לא נשמר — הפריט נמחק.`,
    cf_missing: n => `${n}: לא נשמר — הפריט לא קיים.`,
    cf_exists: n => `${n}: כבר קיים פריט עם המזהה הזה.`,
    cf_undo: 'אי אפשר לבטל — דברים השתנו מאז.',
    cf_generic: d => `השינוי נדחה: ${d}`,
    wn_kept: (n, q) => `${n}: הסימון בוטל. הכמות השתנתה אחרי האריזה, אז היא נשארת ${q}.`,
    wn_clamped: n => `${n}: הכמות לא יורדת מתחת ל-0`,
    ok: 'הבנתי',
    cp_title: 'דחיסת היומן', cp_btn: 'דחוס יומן',
    cp_rows: n => `${n} שורות ביומן`, cp_suggest: 'מומלץ לדחוס',
    cp_c: 'לדחוס את היומן?',
    cp_s: n => `${n} השורות יוחלפו בשורת נקודת-שמירה אחת לכל פריט. היומן הישן נשמר בתיקייה archive במאגר (והיסטוריית Git שומרת כל גרסה). אם מישהו כותב באמצע, הדחיסה מתחילה מחדש ושום שינוי לא הולך לאיבוד. ביטול פעולה לא יגיע אחורה מעבר לנקודה הזו.`,
    cp_running: 'דוחס את היומן…',
    cp_paused: 'דחיסת יומן בתהליך — רגע',
    cp_frozen: 'היומן מושהה (מגרסה ישנה של האפליקציה) — שינויים לא נשמרים',
    cp_cancel: 'בטל השהיה',
    cp_cancel_c: 'לבטל את ההשהיה?', cp_cancel_s: 'היומן ימשיך כרגיל.',
    cp_pending: 'יש שינויים שעוד לא נשמרו. נסה שוב בעוד רגע.',
    cp_verify_fail: 'היומן החדש לא יצא זהה לישן, אז לא הוחלף. לא השתנה כלום.',
    cp_done_t: 'היומן נדחס ✓',
    cp_done_s: (a, b, name) => `${a} שורות → ${b}. הרשימה ורשימת האריזה זהות. הישן שמור ב-${name}.`,
    cp_git_history: 'היסטוריית Git של המאגר',
    cp_fail_t: 'הדחיסה לא הושלמה',
    cp_fail_s: 'היומן לא הוחלף; הרשימה כמו שהייתה.',
  },
  en: {
    sync_title: 'GitHub sync',
    sync_desc: 'Your list moves into a file in a private GitHub repository of yours, so you can also update it through Instinct. No Google at all. The guide shows how to make the repository and the token.',
    sync_guide: 'Setup guide (GitHub)',
    sync_repo: 'Private repository (owner/name)', sync_token: 'Access token (fine-grained)',
    sync_token_saved: 'Saved on this device — leave empty to keep it',
    sync_save_check: 'Save and check',
    sync_repo_bad: 'The repository must look like owner/name',
    sync_repo_site: "That's this site's own public repository. Make a separate private repository for the list (see the guide).",
    sync_token_bad: "This needs a fine-grained token starting with github_pat_ (limited to one repository, Contents: Read and write). Classic tokens (ghp_) aren't accepted because they open all your repositories.",
    sync_token_missing: 'Paste an access token',
    sync_checking: 'Checking the repository…',
    sync_chk_ok: 'The repository is private and the token works',
    sync_chk_public: 'This repository is public — anyone can read it. Make it private (Settings → Danger Zone → Change visibility) and check again.',
    sync_chk_auth: 'GitHub rejected the token (expired, revoked or pasted partly). Make a new one and paste it.',
    sync_chk_missing: "Repository not found, or the token wasn't given access to it (Repository access → Only select repositories).",
    sync_chk_net: 'No connection. Try again when you have reception.',
    sync_chk_error: 'The check failed. Try again.',
    sync_link: 'Connect the list to this repository',
    sync_forget: 'Delete the token from this device',
    sync_forget_c: 'Delete the token from this device?', sync_forget_s: "Syncing stops on this device. The repository and the list in it aren't changed. To disable the token completely, delete it on GitHub too.",
    sync_start_c: r => `Start the list in ${r}?`,
    sync_start_s: n => `Your ${n} items are copied into ops.jsonl in the repository. A backup file downloads first. The list on this device stays as it is.`,
    sync_start_btn: 'Start', sync_use_btn: 'Use it',
    sync_use_c: r => `Use the list already in ${r}?`,
    sync_use_s: (a, b) => `It has ${a} items. Your ${b} items on this device stay here as a backup and are not merged. A backup file downloads first.`,
    sync_bad_header: "ops.jsonl in this repository isn't in the app's format. Use another repository or delete that file.",
    sync_not_file: p => `${p} in the repository isn't a file`,
    sync_no_file: 'ops.jsonl was not found in the repository. If it was deleted, disconnect and connect again.',
    sync_verify_fail: "Couldn't verify the copy into the repository. Nothing was switched; check the file.",
    sync_busy: 'The file keeps changing (other writers). Try again in a moment.',
    sync_rate: 'GitHub is temporarily limiting requests. Try again in a few minutes.',
    sync_token_rejected: 'GitHub rejected the token. Paste a new one in Settings.',
    sync_on: 'Synced with GitHub ☁️',
    sync_st_ok: d => `Synced${d ? ` · ${d}` : ''}`, sync_st_saving: 'Saving…', sync_st_loading: 'Syncing…',
    sync_st_auth: 'A valid GitHub token is needed — update it in Settings', sync_settings_btn: 'Settings',
    sync_st_offline: 'Offline — read-only', sync_from_time: d => `list from ${d}`,
    sync_retry: 'Retry', sync_error: 'Sync error',
    sync_offline_ro: 'Offline — the list is read-only until you have reception',
    sync_not_saved_auth: 'Not saved — GitHub rejected the token',
    sync_not_saved_net: 'Not saved — no connection',
    sync_not_saved_err: e => `Not saved: ${e}`,
    sync_unverified: "A change was sent but isn't in the file — check it again",
    sync_late_saved: 'A change from earlier did reach the repository',
    sync_no_access: "No access to the repository. It may have been deleted or made public, or the token can't write.",
    sync_local_only: 'Not available while syncing',
    sync_working: 'Working on it…',
    sync_now: 'Sync now', sync_off: 'Disconnect',
    sync_off_c: 'Disconnect syncing?', sync_off_s: "The repository and the file aren't changed or deleted.",
    sync_off_copy_c: 'Copy the synced list to this device?',
    sync_off_copy_s: 'Yes: this device gets the list as it is in the repository (the old local list is kept as a backup). No: go back to the list this device had before syncing.',
    sync_copy_yes: 'Copy', sync_copy_no: 'No',
    sync_last: d => `Last synced: ${d}`, sync_never: 'Not synced on this device yet',
    sync_issues: 'Rejected or adjusted changes', sync_no_issues: 'None', sync_row: n => `line ${n}`,
    sync_tamper: 'Someone edited or deleted existing lines in ops.jsonl. Only add lines at the end.',
    sync_other_issue: n => n === 1 ? '1 change in the repository was rejected — see Settings' : `${n} changes in the repository were rejected — see Settings`,
    sync_about: 'Your list lives in your private GitHub repository. Without reception you see the last synced list, read-only.',
    sync_migrated_t: 'Google removed',
    sync_migrated: n => `Google Sheets sync was removed from the app. Your last synced list (${n} items) was copied to this device. The previous local list was kept as a backup.`,
    f_use_rate: 'usage rate',
    cf_title: 'A change was not saved',
    cf_stale_qty: (n, now, exp) => `${n}: not saved — the count changed to ${now} meanwhile (you saw ${exp}).`,
    cf_stale_field: (n, f, now) => `${n}: not saved — ${f} was changed meanwhile to "${now}".`,
    cf_stale_rev: n => `${n}: not deleted — it was changed meanwhile.`,
    cf_deleted: n => `${n}: not saved — the item was deleted.`,
    cf_missing: n => `${n}: not saved — no such item.`,
    cf_exists: n => `${n}: an item with that id already exists.`,
    cf_undo: "Can't undo — things changed since.",
    cf_generic: d => `Change rejected: ${d}`,
    wn_kept: (n, q) => `${n}: unchecked. The count changed after packing, so it stays ${q}.`,
    wn_clamped: n => `${n}: the count can't go below 0`,
    ok: 'OK',
    cp_title: 'Compact log', cp_btn: 'Compact log',
    cp_rows: n => `${n} lines in the log`, cp_suggest: 'compacting recommended',
    cp_c: 'Compact the log?',
    cp_s: n => `The ${n} lines are replaced by one checkpoint line per item. The old log is saved in the repository's archive folder (and Git history keeps every version). If someone writes meanwhile, compacting starts over, so no change is lost. Undo won't reach back past this point.`,
    cp_running: 'Compacting the log…',
    cp_paused: 'Compacting the log — one moment',
    cp_frozen: "The log is paused (by an older app version) — changes aren't saved",
    cp_cancel: 'Unpause',
    cp_cancel_c: 'Unpause the log?', cp_cancel_s: 'The log carries on as before.',
    cp_pending: 'Some changes are still saving. Try again in a moment.',
    cp_verify_fail: "The new log didn't come out identical to the old one, so it wasn't switched. Nothing changed.",
    cp_done_t: 'Log compacted ✓',
    cp_done_s: (a, b, name) => `${a} lines → ${b}. Inventory and packing list are identical. The old log is kept in ${name}.`,
    cp_git_history: "the repository's Git history",
    cp_fail_t: "Compacting didn't finish",
    cp_fail_s: 'The log was not replaced; the list is as it was.',
  },
};
