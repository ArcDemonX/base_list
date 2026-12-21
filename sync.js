'use strict';
// ── GOOGLE SHEETS SYNC (opt-in) ───────────────────────────────────────────────
// One private spreadsheet is the source of truth. Every change is a row appended to its "Ops" tab
// (format and rules: ops.js and INSTINCT.md). This file holds the Google sign-in, the Sheets API calls,
// the write queue and the sync status. app.js calls into it from its synced-mode branches.
//
// Security rules kept here:
// - Scope is drive.file: the app can only open spreadsheets it created or that you picked in Google Picker.
// - The access token is kept in memory only. It is never written to localStorage, a URL, a backup or a cache.
// - API responses are never cached by the service worker (it ignores cross-origin requests).
//   The last synced list (not the raw response) is kept in localStorage only so it can be shown read-only offline.

const SYNC_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const GIS_SRC = 'https://accounts.google.com/gsi/client';
const GAPI_SRC = 'https://apis.google.com/js/api.js';
const SK = { cfg: 'base-inv-sync-cfg-v1', cache: 'base-inv-sync-cache-v1' };
const OPS_TAB = BaseOps.TAB;

const SYNC = {
  on: false,
  cfg: { clientId: '', apiKey: '', sheetId: '', sheetName: '' },
  token: '', tokenExp: 0, tokenClient: null, tokenWaiters: [], tokenBusy: false,
  rows: [], state: null, syncedAt: 0, lastDay: 0,
  status: 'idle',          // idle | auth | loading | ok | saving | offline | error
  error: '',
  pending: [],             // [{ op, held, sent, timer }] in the order they will be appended
  sending: false,
  uncertain: [],           // [{ op, tries }] appends that failed mid-flight: may or may not be in the sheet
  seenIssues: 0,
  tamper: false,
  compacting: false,       // this device is running "compact log"
};

// ── redirect sign-in (for browsers where Google's popup can't hand the sign-in back, e.g. IronFox) ──
// Opt-in (Settings → Sign-in method). The app's own tab goes to Google and comes back to this page with
// the token in the address after "#". That part is never sent to any server; it is read and removed from
// the address immediately, before anything else runs, and the token is then kept in memory only.
const REDIRECT_KEY = 'base-inv-oauth-redirect';   // sessionStorage: one-time state + what to do after returning
const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');

(function takeRedirectReply() {
  const h = location.hash || '';
  if (!/[#&](access_token|error)=/.test(h)) return;
  const p = new URLSearchParams(h.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(REDIRECT_KEY) || 'null'); sessionStorage.removeItem(REDIRECT_KEY); } catch {}
  // the reply must answer the request this tab made in the last 10 minutes
  if (!saved || !p.get('state') || p.get('state') !== saved.state || Date.now() - saved.at > 600000) { SYNC.redirect = { error: 'redirect_state' }; return; }
  if (p.get('error')) { SYNC.redirect = { error: p.get('error'), intent: saved.intent }; return; }
  if (!(p.get('scope') || '').split(' ').includes(SYNC_SCOPE)) { SYNC.redirect = { error: 'scope', intent: saved.intent }; return; }
  SYNC.token = p.get('access_token') || '';
  SYNC.tokenExp = Date.now() + (Number(p.get('expires_in')) || 3600) * 1000 - 60000;
  SYNC.redirect = { intent: saved.intent };
})();

function startRedirect(intent) {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  const state = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  try { sessionStorage.setItem(REDIRECT_KEY, JSON.stringify({ state, intent, at: Date.now() })); } catch {}
  const q = new URLSearchParams({ client_id: SYNC.cfg.clientId, redirect_uri: redirectUri(), response_type: 'token',
    scope: SYNC_SCOPE, state, include_granted_scopes: 'false' });
  location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + q);
}

// After coming back from Google: carry on with what the tap was for
function syncAfterRedirect() {
  const r = SYNC.redirect;
  if (!r) return;
  SYNC.redirect = null;
  if (r.error) { noticeDialog(t('sync_auth_fail'), authErrorText(new Error(r.error))); return; }
  const next = {
    create: () => syncCreate(), pick: () => syncPick(), compact: () => syncCompact(false), 'compact-resume': () => syncCompact(true),
    unfreeze: () => syncUnfreeze(), 'test-create': () => syncTestCreate(), 'test-bump': () => syncTestBump(),
  }[r.intent];
  if (SYNC.on) syncRefresh(true);
  if (next) next();
}

// ── config + cache ──
function syncLoadCfg() {
  SYNC.cfg = { ...SYNC.cfg, ...readJSON(SK.cfg, {}) };
  SYNC.on = !!SYNC.cfg.sheetId;
}
function syncSaveCfg() {
  try { localStorage.setItem(SK.cfg, JSON.stringify(SYNC.cfg)); } catch {}
}
function syncWriteCache() {
  if (!SYNC.state) return;
  const data = { sheetId: SYNC.cfg.sheetId, syncedAt: SYNC.syncedAt, view: BaseOps.view(SYNC.state), issues: SYNC.state.issues.length };
  try { localStorage.setItem(SK.cache, JSON.stringify(data)); } catch {}
}

function syncInit() {
  syncLoadCfg();
  if (SYNC.cfg.clientId && SYNC.cfg.authMode !== 'redirect') loadGis().catch(() => {});   // redirect sign-in doesn't use Google's script
  if (!SYNC.on) return;
  const cache = readJSON(SK.cache, null);
  if (cache && cache.sheetId === SYNC.cfg.sheetId && cache.view) {
    SYNC.syncedAt = cache.syncedAt || 0;
    SYNC.seenIssues = cache.issues || 0;
    applyView(cache.view);
  } else {
    applyView({ items: [], cats: [], pinned: [], pack: { done: [], prev: {} }, lastDay: 0 });
  }
  SYNC.status = navigator.onLine ? 'auth' : 'offline';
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
  if (tokenValid()) syncRefresh(false);
  else setSyncStatus('auth');
}

function applyView(v) {
  S.items = v.items.map(i => ({ ...i }));
  S.cats = [...v.cats];
  S.pinned = [...v.pinned];
  S.pack = { done: [...v.pack.done], prev: {} };
  SYNC.lastDay = v.lastDay || 0;
}

// What the UI shows: the replayed sheet plus our own not-yet-confirmed changes (marked ⏳).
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
  return SYNC.on && navigator.onLine && SYNC.status !== 'offline' && SYNC.status !== 'error' &&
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
    cls = 'err';
    html = `🧹 <span>${t('cp_interrupted')}</span><button class="sb-btn" data-action="sync-compact-resume">${t('cp_resume')}</button><button class="sb-btn" data-action="sync-unfreeze">${t('cp_cancel')}</button>`;
  }
  else if (SYNC.status === 'offline') { cls = 'off'; html = `📴 <b>${t('sync_st_offline')}</b><span>${when ? t('sync_from_time', when) : ''}</span>`; }
  else if (SYNC.status === 'error') { cls = 'err'; html = `⚠️ <span>${esc(SYNC.error || t('sync_error'))}</span><button class="sb-btn" data-action="sync-connect">${t('sync_retry')}</button>`; }
  else if (SYNC.status === 'auth') { cls = 'auth'; html = `🔑 <span>${t('sync_st_auth')}${when ? ` · ${t('sync_from_time', when)}` : ''}</span><button class="sb-btn" data-action="sync-connect">${t('sync_connect_btn')}</button>`; }
  else if (busy || SYNC.status === 'saving') { cls = 'busy'; html = `⏳ <span>${t('sync_st_saving')}</span>`; }
  else if (SYNC.status === 'loading') { cls = 'busy'; html = `⏳ <span>${t('sync_st_loading')}</span>`; }
  else html = `☁️ <span>${t('sync_st_ok', when)}</span>`;
  if (SYNC.tamper) html += `<div class="sb-warn">⚠️ ${t('sync_tamper')}</div>`;
  el.className = 'sync-bar sb-' + cls;
  el.innerHTML = html;
}

// ── Google sign-in (token kept in memory only) ──
const scripts = {};
function loadScript(src) {
  if (!scripts[src]) {
    scripts[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.async = true; s.onload = resolve;
      s.onerror = () => { delete scripts[src]; reject(new Error('load ' + src)); };
      document.head.appendChild(s);
    });
  }
  return scripts[src];
}
const gisReady = () => !!(window.google && google.accounts && google.accounts.oauth2);

// Google's sign-in script can be blocked by privacy browsers (IronFox, Brave, uBlock Origin lists
// that hide "Sign in with Google"). Blockers sometimes swap in an empty script, so "loaded" isn't enough:
// the google.accounts.oauth2 object has to exist.
let gisState = 'idle';   // idle | loading | ready | blocked
function loadGis() {
  if (gisReady()) { gisState = 'ready'; return Promise.resolve(); }
  gisState = 'loading';
  return loadScript(GIS_SRC).then(
    () => { if (gisReady()) { gisState = 'ready'; return; } gisState = 'blocked'; delete scripts[GIS_SRC]; throw new Error('gis-blocked'); },
    () => { gisState = 'blocked'; throw new Error('gis-blocked'); },
  ).finally(() => { if (S.view === 'settings') renderSettings(); });
}
const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('gis-slow')), ms))]);

// Readable reason for a failed sign-in (codes come from Google Identity Services or from loadGis)
function authErrorText(e) {
  const m = (e && e.message) || '';
  if (m === 'gis-blocked') return t('sync_gis_blocked');
  if (m === 'gis-slow') return t('sync_gis_slow');
  if (m === 'popup_failed_to_open') return t('sync_popup_blocked');
  if (m === 'popup_closed') return t('sync_auth_cancel');
  if (m === 'popup_stuck') return t('sync_popup_stuck');
  if (m === 'redirect_state') return t('sync_redirect_state');
  if (m === 'access_denied') return t('sync_access_denied');
  if (m === 'no-client') return t('sync_cfg_bad');
  return t('sync_auth_fail') + (m && m !== 'auth' ? ` (${m})` : '');
}
const tokenValid = () => !!SYNC.token && Date.now() < SYNC.tokenExp;

function settleToken(err) {
  SYNC.tokenBusy = false;
  SYNC.tokenWaiters.splice(0).forEach(w => (err ? w.reject(err) : w.resolve(SYNC.token)));
}

// Must run inside a tap/keypress handler: browsers only allow the Google popup from a user gesture.
// intent: what to continue with if this sign-in goes through a redirect (see syncAfterRedirect)
function requestToken(intent) {
  if (tokenValid()) return Promise.resolve(SYNC.token);
  if (SYNC.cfg.authMode === 'redirect') {
    if (!SYNC.cfg.clientId) return Promise.reject(new Error('no-client'));
    if (!intent) return Promise.reject(Object.assign(new Error('auth'), { auth: true }));
    // leaving the page drops edits that haven't reached the sheet yet: never do that silently
    const unsent = SYNC.pending.length || (SYNC.sending ? 1 : 0);
    if (unsent && !confirm(t('sync_redirect_unsent', unsent))) return Promise.reject(new Error('cancelled'));
    startRedirect(intent);
    return new Promise(() => {});   // this page is leaving for Google
  }
  const wait = new Promise((resolve, reject) => SYNC.tokenWaiters.push({ resolve, reject }));
  if (SYNC.tokenBusy) return wait;
  if (!SYNC.cfg.clientId) { settleToken(new Error('no-client')); return wait; }
  SYNC.tokenBusy = true;
  if (gisReady()) openGooglePopup();
  // Not loaded yet: wait briefly. Browsers keep a tap "fresh" for about 5 seconds, so the popup is still allowed.
  else timeout(loadGis(), 3500).then(openGooglePopup, e => settleToken(e));
  return wait;
}

function openGooglePopup() {
  if (!SYNC.tokenClient) {
    SYNC.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: SYNC.cfg.clientId,
      scope: SYNC_SCOPE,
      callback: resp => {
        if (!resp || resp.error) return settleToken(new Error((resp && resp.error) || 'auth'));
        if (!google.accounts.oauth2.hasGrantedAllScopes(resp, SYNC_SCOPE)) return settleToken(new Error('scope'));
        SYNC.token = resp.access_token;
        SYNC.tokenExp = Date.now() + (Number(resp.expires_in) || 3600) * 1000 - 60000;
        settleToken(null);
      },
      // closing a window that sat open for a while usually means it went blank (scripts blocked on accounts.google.com)
      error_callback: e => {
        const type = (e && e.type) || 'popup';
        settleToken(new Error(type === 'popup_closed' && Date.now() - SYNC.tokenStart > 8000 ? 'popup_stuck' : type));
      },
    });
  }
  SYNC.tokenStart = Date.now();
  try { SYNC.tokenClient.requestAccessToken({ prompt: '' }); }
  catch (e) { settleToken(e); }
}

function syncConnect() {
  if (!navigator.onLine) { setSyncStatus('offline'); toast(t('sync_offline_ro')); return; }
  requestToken('sync').then(() => syncRefresh(true), e => toast(authErrorText(e)));
}

// ── Sheets API ──
async function api(path, { method = 'GET', body, query } = {}) {
  if (!tokenValid()) throw Object.assign(new Error('auth'), { auth: true });
  if (!navigator.onLine) throw Object.assign(new Error('offline'), { net: true });
  const url = SHEETS_API + path + (query ? '?' + new URLSearchParams(query) : '');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  let res;
  try {
    res = await fetch(url, {
      method, cache: 'no-store', signal: ctl.signal,
      headers: { Authorization: 'Bearer ' + SYNC.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw Object.assign(new Error('network'), { net: true });
  } finally { clearTimeout(timer); }
  if (res.status === 401) { SYNC.token = ''; throw Object.assign(new Error('auth'), { auth: true }); }
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw Object.assign(new Error((data && data.error && data.error.message) || 'HTTP ' + res.status), { status: res.status });
  return data;
}
const sheetPath = (id, a1) => `/${encodeURIComponent(id)}/values/${encodeURIComponent(a1)}`;

// fromRow is a sheet row number; row 1 is the header
async function readRows(id, fromRow, tab = OPS_TAB) {
  const d = await api(sheetPath(id, `${tab}!A${fromRow}:G`), { query: { valueRenderOption: 'UNFORMATTED_VALUE', majorDimension: 'ROWS' } });
  return (d && d.values) || [];
}

// The only write the app ever makes to the Ops tab: append rows as RAW values (never parsed as formulas).
function appendOps(id, ops, tab = OPS_TAB) {
  return api(sheetPath(id, `${tab}!A:G`) + ':append', {
    method: 'POST',
    query: { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
    body: { majorDimension: 'ROWS', values: ops.map(BaseOps.makeRow) },
  });
}

const rowSig = r => BaseOps.HEADERS.map((_, i) => (r && r[i] != null ? String(r[i]) : '')).join('\u0001');
// After "compact log", Ops is a new tab that starts with a checkpoint: a replaced log, not a hand edit.
const replacedLog = (old, rows) => !!(rows[0] && String(rows[0][4]).trim() === 'checkpoint.begin' && rowSig(rows[0]) !== rowSig(old[0]));

// ── refresh ──
let refreshing = null;
function syncRefresh(full) {
  if (!refreshing) refreshing = doRefresh(full).finally(() => { refreshing = null; });
  return refreshing;
}

async function doRefresh(full) {
  if (!SYNC.on) return false;
  if (!tokenValid()) { setSyncStatus(navigator.onLine ? 'auth' : 'offline'); return false; }
  const id = SYNC.cfg.sheetId;
  if (!SYNC.state) setSyncStatus('loading');
  try {
    const old = SYNC.rows, n = old.length;
    let rows;
    if (full || !SYNC.state || !n) {
      rows = await readRows(id, 2);
      // rows already seen must still be there, unchanged and in the same order
      if (SYNC.state && n && !replacedLog(old, rows) && !old.every((r, i) => rowSig(r) === rowSig(rows[i]))) SYNC.tamper = true;
    } else {
      // re-read from our last known row: if it moved or changed, the tab was edited by hand
      const more = await readRows(id, n + 1);
      if (more.length && rowSig(more[0]) === rowSig(old[n - 1])) rows = old.slice(0, n - 1).concat(more);
      else { rows = await readRows(id, 2); if (!replacedLog(old, rows)) SYNC.tamper = true; }
    }
    if (id !== SYNC.cfg.sheetId) return false;   // disconnected meanwhile
    SYNC.rows = rows;
    SYNC.state = BaseOps.replay(rows);
    SYNC.syncedAt = Date.now();
    syncWriteCache();
    SYNC.status = 'ok';
    resolveSent(full);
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
  else if (e.status === 403 || e.status === 404) setSyncStatus('error', t('sync_no_access'));
  else setSyncStatus('error', e.message);
}

// ── write queue ──
function newOpId() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return 'app-' + Date.now().toString(36) + '-' + [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}
function newOp(action, key, payload) {
  return { opId: newOpId(), ts: new Date().toISOString(), source: 'app', action, key: key == null ? '' : String(key), payload: payload || {} };
}

// Called at the start of a tap that will change shared data. Opens Google sign-in while we still
// have the user gesture. Returns false if the list is read-only right now.
function syncPrepare() {
  if (!navigator.onLine || SYNC.status === 'offline') { toast(t('sync_offline_ro')); return false; }
  if (SYNC.compacting || (SYNC.state && SYNC.state.frozen)) { toast(t('cp_paused')); return false; }
  if (SYNC.status === 'error') { toast(SYNC.error || t('sync_error')); return false; }
  if (!tokenValid() && SYNC.cfg.authMode === 'redirect') { toast(t('sync_tap_sync')); return false; }
  if (!tokenValid() && !SYNC.tokenBusy) requestToken().catch(() => {});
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

// +/− taps on one item are merged for a moment into a single qty.add row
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
  let appended = false;
  try {
    if (!tokenValid()) await requestToken();
    await appendOps(SYNC.cfg.sheetId, batch.map(p => p.op));
    appended = true;
    batch.forEach(p => { p.sent = true; });
    if (refreshing) await refreshing;
    await syncRefresh(false);           // read back and check every op we just wrote
  } catch (e) {
    const drop = new Set(batch);
    SYNC.pending = SYNC.pending.filter(p => !drop.has(p));
    if (!appended && (e.net || e.name === 'AbortError')) {
      // the request may or may not have reached Google: don't claim either way until we can look
      batch.forEach(p => SYNC.uncertain.push({ op: p.op, tries: 0 }));
      toast(t('sync_not_saved_net'));
      setSyncStatus('offline');
    } else if (!appended) {
      toast(e.status ? t('sync_not_saved_err', e.message) : t('sync_not_saved_auth') + ' — ' + authErrorText(e));
      if (e.status) syncFail(e);
    }
  } finally {
    SYNC.sending = false;
  }
  syncRender();
  if (SYNC.pending.some(p => !p.held && !p.sent)) pumpQueue();
}

// After a refresh: every op we appended must show up in the replay. Report what happened to it.
function resolveSent(fullRead) {
  const st = SYNC.state;
  const keep = [];
  const problems = [];
  SYNC.pending.forEach(p => {
    if (!p.sent) { keep.push(p); return; }
    const rec = st.log[p.op.opId];
    if (!rec) { if (fullRead) problems.push(t('sync_unverified')); else keep.push(p); return; }
    if (rec.status === 'applied') { if (rec.warn) toast(describeWarn(rec)); }
    else if (rec.status !== 'noop') problems.push(describeResult(rec));
  });
  SYNC.pending = keep;
  if (keep.some(p => p.sent) && !fullRead) setTimeout(() => syncRefresh(true), 0);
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

// ── connect: create a new sheet, or pick one ──
const README_LINES = [
  'Base Gear inventory: how this spreadsheet works',
  'The "Ops" tab is the list. Each row is one change. Current state = all rows replayed top to bottom.',
  'Only ever APPEND rows to Ops (values.append, valueInputOption RAW). Never sort, edit, insert or delete rows there.',
  'Columns: v | op_id | ts | source | action | item_id | payload (JSON object).',
  'Tabs named "Ops archive ..." are old, read-only backups made by "compact log". Never write to them; always use "Ops".',
  'Full format, actions and rules: https://github.com/ArcDemonX/base_list/blob/master/INSTINCT.md',
];

async function setupOpsTab(id, opsSheetId, addReadme) {
  await api(sheetPath(id, `${OPS_TAB}!A1:G1`), { method: 'PUT', query: { valueInputOption: 'RAW' }, body: { values: [BaseOps.HEADERS] } });
  if (addReadme) await api(sheetPath(id, 'README!A1'), { method: 'PUT', query: { valueInputOption: 'RAW' }, body: { values: README_LINES.map(l => [l]) } });
  // a warning (not a lock) if someone edits the tab by hand in the Sheets UI
  await api(`/${encodeURIComponent(id)}:batchUpdate`, { method: 'POST', body: { requests: [{ addProtectedRange: { protectedRange: {
    range: { sheetId: opsSheetId }, warningOnly: true, description: 'Append-only change log. Do not sort, edit or delete rows.' } } }] } });
}

// The local list as ops. A ticked item whose fill can still be undone is replayed as
// "count before the tick" + pack.check, so unticking after the move still restores it.
function seedOps() {
  const ops = [];
  const used = new Set();
  S.cats.forEach(c => ops.push(newOp('cat.add', '', { name: c })));
  S.pinned.forEach(c => ops.push(newOp('cat.pin', '', { name: c, pinned: true })));
  let fresh = Date.now();
  const keyOf = {};
  S.items.forEach(i => {
    let key = String(i.id);
    if (!BaseOps.ID_RE.test(key) || used.has(key)) { while (used.has(String(fresh))) fresh++; key = String(fresh++); }
    used.add(key); keyOf[i.id] = key;
    const done = S.pack.done.includes(i.id);
    const prev = S.pack.prev[i.id];
    const refill = done && prev != null && i.qty === i.target && prev < i.target;
    ops.push(newOp('item.add', key, { name: i.name, target: i.target, qty: refill ? prev : i.qty, cat: i.cat, location: i.location,
      note: i.note, kind: i.kind, useN: i.useN, useEvery: i.useEvery, useAcc: i.useAcc }));
    if (done) ops.push(newOp('pack.check', key, { fill: refill }));
  });
  return ops;
}

async function withBusy(fn) {
  toast(t('sync_working'));
  try { return await fn(); }
  catch (e) {
    if (e.net) toast(t('sync_offline_ro'));
    else if (e.auth) toast(authErrorText(e));
    else noticeDialog(t('sync_error'), e.message);
  }
}

async function seedAndSwitch(id, title) {
  const ops = seedOps();
  if (ops.length) await appendOps(id, ops);
  const rows = await readRows(id, 2);
  const st = BaseOps.replay(rows);
  const bad = ops.filter(op => !st.log[op.opId] || st.log[op.opId].status !== 'applied');
  if (bad.length || BaseOps.view(st).items.length !== S.items.length) throw new Error(t('sync_verify_fail'));
  switchTo(id, title, rows, st);
}

function switchTo(id, title, rows, st) {
  SYNC.cfg.sheetId = id;
  SYNC.cfg.sheetName = title || '';
  syncSaveCfg();
  SYNC.on = true;
  SYNC.rows = rows;
  SYNC.state = st;
  SYNC.syncedAt = Date.now();
  SYNC.seenIssues = st.issues.length;
  SYNC.tamper = false;
  SYNC.pending = []; SYNC.uncertain = [];
  SYNC.status = 'ok';
  syncWriteCache();
  syncRender();
  toast(t('sync_on'));
}

async function syncCreate() {
  try { await requestToken('create'); } catch (e) { noticeDialog(t('sync_auth_fail'), authErrorText(e)); return; }
  const ok = await confirmDialog(t('sync_create_c'), t('sync_create_s', S.items.length), t('sync_create_btn'));
  if (!ok) return;
  exportData();
  await withBusy(async () => {
    const ss = await api('', { method: 'POST', body: {
      properties: { title: t('sync_sheet_title') },
      sheets: [{ properties: { title: OPS_TAB, gridProperties: { frozenRowCount: 1 } } }, { properties: { title: 'README' } }],
    } });
    const opsSheet = ss.sheets.find(s => s.properties.title === OPS_TAB);
    await setupOpsTab(ss.spreadsheetId, opsSheet.properties.sheetId, true);
    await seedAndSwitch(ss.spreadsheetId, ss.properties.title);
  });
}

async function showPicker() {
  await loadScript(GAPI_SRC);
  await new Promise((resolve, reject) => gapi.load('picker', { callback: resolve, onerror: reject }));
  return new Promise(resolve => {
    const view = new google.picker.DocsView(google.picker.ViewId.SPREADSHEETS)
      .setMode(google.picker.DocsViewMode.LIST).setIncludeFolders(false);
    new google.picker.PickerBuilder()
      .addView(view)
      .setOAuthToken(SYNC.token)
      .setDeveloperKey(SYNC.cfg.apiKey)
      .setAppId(SYNC.cfg.clientId.split('-')[0])   // the project number: grants drive.file access to the picked file
      .setLocale(S.lang === 'he' ? 'iw' : 'en')
      .setCallback(d => {
        if (d.action === google.picker.Action.PICKED) resolve(d.docs[0]);
        else if (d.action === google.picker.Action.CANCEL) resolve(null);
      })
      .build()
      .setVisible(true);
  });
}

async function syncPick() {
  try { await requestToken('pick'); } catch (e) { noticeDialog(t('sync_auth_fail'), authErrorText(e)); return; }
  let doc;
  try { doc = await showPicker(); } catch { noticeDialog(t('sync_error'), t('sync_picker_fail')); return; }
  if (!doc) return;
  await withBusy(async () => {
    const id = doc.id;
    const meta = await api(`/${encodeURIComponent(id)}`, { query: { fields: 'properties.title,sheets.properties(sheetId,title)' } });
    const title = meta.properties.title;
    const tabs = meta.sheets.map(s => s.properties);
    let ops = tabs.find(p => p.title === OPS_TAB);
    let rows = [];
    if (ops) {
      const head = await api(sheetPath(id, `${OPS_TAB}!A1:G1`), { query: { valueRenderOption: 'UNFORMATTED_VALUE' } });
      const h = (head.values && head.values[0]) || [];
      if (h.length && rowSig(h) !== rowSig(BaseOps.HEADERS)) { noticeDialog(t('sync_error'), t('sync_bad_header')); return; }
      if (!h.length) await setupOpsTab(id, ops.sheetId, !tabs.some(p => p.title === 'README'));
      rows = await readRows(id, 2);
    }
    if (rows.length) {
      const st = BaseOps.replay(rows);
      const ok = await confirmDialog(t('sync_pick_use_c', title), t('sync_pick_use_s', BaseOps.view(st).items.length, S.items.length), t('sync_use_btn'));
      if (!ok) return;
      exportData();
      switchTo(id, title, rows, st);
      return;
    }
    const ok = await confirmDialog(t('sync_pick_setup_c', title), t('sync_create_s', S.items.length), t('sync_setup_btn'));
    if (!ok) return;
    exportData();
    if (!ops) {
      const reqs = [{ addSheet: { properties: { title: OPS_TAB, gridProperties: { frozenRowCount: 1 } } } }];
      const addReadme = !tabs.some(p => p.title === 'README');
      if (addReadme) reqs.push({ addSheet: { properties: { title: 'README' } } });
      const r = await api(`/${encodeURIComponent(id)}:batchUpdate`, { method: 'POST', body: { requests: reqs } });
      ops = r.replies[0].addSheet.properties;
      await setupOpsTab(id, ops.sheetId, addReadme);
    }
    await seedAndSwitch(id, title);
  });
}

async function syncDisconnect() {
  const ok = await confirmDialog(t('sync_off_c'), t('sync_off_s'), t('sync_off'));
  if (!ok) return;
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
  Object.assign(SYNC, { on: false, rows: [], state: null, pending: [], uncertain: [], syncedAt: 0, tamper: false, status: 'idle', error: '' });
  SYNC.cfg.sheetId = ''; SYNC.cfg.sheetName = '';
  syncSaveCfg();
  try { localStorage.removeItem(SK.cache); } catch {}
  load();
  renderSyncBar();
  renderAll();
}

function syncSaveCreds(clientId, apiKey) {
  clientId = clientId.trim(); apiKey = apiKey.trim();
  if (!/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId)) { toast(t('sync_cfg_bad')); return false; }
  // the API key is only needed for the "Existing sheet" picker, so it may be left empty
  if (apiKey && !/^[A-Za-z0-9_-]{20,}$/.test(apiKey)) { toast(t('sync_key_bad')); return false; }
  if (clientId !== SYNC.cfg.clientId) { SYNC.tokenClient = null; SYNC.token = ''; }
  SYNC.cfg.clientId = clientId; SYNC.cfg.apiKey = apiKey;
  syncSaveCfg();
  loadGis().catch(() => {});
  toast(t('sync_cfg_saved'));
  return true;
}

// ── compact log: checkpoint + archive ────────────────────────────────────────
// 1. Pause: append log.freeze to Ops. Every later row (app or assistant) is rejected and reported, not lost.
// 2. Write the full state as checkpoint rows into a temporary tab.
// 3. Replay the temporary tab: its fingerprint must equal the old log's exactly. Otherwise undo everything.
// 4. One batchUpdate renames Ops → "Ops archive <date>" and the temporary tab → Ops, so every writer keeps using "Ops".
// The archive stays in the same private spreadsheet, with a "don't edit" warning, and is never read again.
const CP_SUGGEST = 1500;          // rows: Settings recommends compacting from here
const CP_TMP = 'Ops (new)';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function sheetMeta(id) {
  const m = await api(`/${encodeURIComponent(id)}`, { query: { fields: 'properties.title,sheets.properties(sheetId,title),sheets.protectedRanges(protectedRangeId,range)' } });
  return m.sheets.map(s => ({ ...s.properties, protectedRanges: s.protectedRanges || [] }));
}
const batch = (id, requests) => api(`/${encodeURIComponent(id)}:batchUpdate`, { method: 'POST', body: { requests } });

async function syncCompact(resume) {
  if (SYNC.compacting) return;
  if (!navigator.onLine) { toast(t('sync_offline_ro')); return; }
  try { await requestToken(resume ? 'compact-resume' : 'compact'); } catch (e) { noticeDialog(t('sync_auth_fail'), authErrorText(e)); return; }
  if (!resume) {
    const ok = await confirmDialog(t('cp_c'), t('cp_s', SYNC.rows.length), t('cp_btn'));
    if (!ok) return;
  }
  const id = SYNC.cfg.sheetId;
  let myFreeze = '';
  SYNC.compacting = true;
  renderSyncBar();
  try {
    // let our own queued changes land first
    flushHeld(); pumpQueue();
    for (let i = 0; (SYNC.pending.length || SYNC.sending) && i < 60; i++) await sleep(300);
    if (SYNC.pending.length) throw new Error(t('cp_pending'));
    if (!(await syncRefresh(true))) throw Object.assign(new Error('refresh'), { net: SYNC.status === 'offline' });

    // 1. pause
    if (!SYNC.state.frozen) {
      const fr = newOp('log.freeze', '', { reason: 'checkpoint' });
      await appendOps(id, [fr]);
      myFreeze = fr.opId;
      if (!(await syncRefresh(true))) throw Object.assign(new Error('refresh'), { net: true });
      if (SYNC.state.frozen !== fr.opId) { myFreeze = ''; throw new Error(t('cp_busy')); }
    }
    const oldState = SYNC.state, oldRows = SYNC.rows.length, fp = BaseOps.fingerprint(oldState);
    const d = new Date(), pad = x => String(x).padStart(2, '0');
    const archive = `Ops archive ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;

    // 2. fresh tab with the checkpoint
    let tabs = await sheetMeta(id);
    const stale = tabs.find(x => x.title === CP_TMP);
    if (stale) await batch(id, [{ deleteSheet: { sheetId: stale.sheetId } }]);
    const added = await batch(id, [{ addSheet: { properties: { title: CP_TMP, gridProperties: { frozenRowCount: 1 } } } }]);
    const tmpId = added.replies[0].addSheet.properties.sheetId;
    await api(sheetPath(id, `${CP_TMP}!A1:G1`), { method: 'PUT', query: { valueInputOption: 'RAW' }, body: { values: [BaseOps.HEADERS] } });
    const cps = BaseOps.checkpointOps(oldState, { archive, rows: oldRows, freeze: oldState.frozen }, newOp);
    for (let i = 0; i < cps.length; i += 400) await appendOps(id, cps.slice(i, i + 400), CP_TMP);

    // 3. verify: the new log must replay to exactly the same state
    const rows = await readRows(id, 2, CP_TMP);
    const st = BaseOps.replay(rows);
    if (st.cp !== 'closed' || st.issues.length || BaseOps.fingerprint(st) !== fp) {
      await batch(id, [{ deleteSheet: { sheetId: tmpId } }]).catch(() => {});
      throw new Error(t('cp_verify_fail'));
    }

    // 4. swap names in one step; the new Ops gets the same "append only" warning
    tabs = await sheetMeta(id);
    const ops = tabs.find(x => x.title === OPS_TAB);
    await batch(id, [
      { updateSheetProperties: { properties: { sheetId: ops.sheetId, title: archive }, fields: 'title' } },
      { updateSheetProperties: { properties: { sheetId: tmpId, title: OPS_TAB }, fields: 'title' } },
      { addProtectedRange: { protectedRange: { range: { sheetId: tmpId }, warningOnly: true, description: 'Append-only change log. Do not sort, edit or delete rows.' } } },
      ...ops.protectedRanges.map(pr => ({ updateProtectedRange: { protectedRange: { protectedRangeId: pr.protectedRangeId,
        description: 'Archived change log (read-only backup). Never edit or write here.' }, fields: 'description' } })),
    ]);
    myFreeze = '';
    SYNC.rows = rows; SYNC.state = st; SYNC.syncedAt = Date.now(); SYNC.seenIssues = 0; SYNC.tamper = false;
    syncWriteCache();
    const rejected = oldState.issues.filter(i => i.code === 'frozen' && i.source !== 'app').length;
    noticeDialog(t('cp_done_t'), t('cp_done_s', oldRows, rows.length, archive) + (rejected ? '\n' + t('cp_rejected', rejected) : ''));
  } catch (e) {
    // lift our own pause so nothing stays blocked (if the swap did happen, this lands as a no-op in the new log)
    if (myFreeze) { try { await appendOps(id, [newOp('log.unfreeze', '', { ref: myFreeze })]); } catch {} }
    noticeDialog(t('cp_fail_t'), (e.net ? t('sync_offline_ro') : e.auth ? authErrorText(e) : e.message) + (myFreeze ? '' : '\n' + t('cp_fail_s')));
  } finally {
    SYNC.compacting = false;
    await syncRefresh(true).catch(() => {});
    syncRender();
  }
}

// Lift a pause left behind by an interrupted compaction (e.g. the phone lost reception mid-way)
async function syncUnfreeze() {
  try { await requestToken('unfreeze'); } catch (e) { toast(authErrorText(e)); return; }
  const ok = await confirmDialog(t('cp_cancel_c'), t('cp_cancel_s'), t('cp_cancel'));
  if (!ok) return;
  try { await appendOps(SYNC.cfg.sheetId, [newOp('log.unfreeze', '', {})]); }
  catch (e) { syncFail(e); }
  await syncRefresh(true);
}

// ── settings card ──
function authModeHTML() {
  const mode = SYNC.cfg.authMode === 'redirect' ? 'redirect' : 'popup';
  return `<div class="set-row auth-mode"><span>${t('sync_am')}</span>${segHTML('sync-auth-mode', mode, [['popup', t('sync_am_popup')], ['redirect', t('sync_am_redirect')]])}</div>
    ${mode === 'redirect' ? `<p class="hint">${t('sync_am_redirect_d')}<br><code dir="ltr">${esc(redirectUri())}</code></p>` : ''}`;
}
function syncSetAuthMode(mode) {
  SYNC.cfg.authMode = mode === 'redirect' ? 'redirect' : 'popup';
  syncSaveCfg();
  renderSettings();
}

function gisStatusHTML() {
  if (SYNC.cfg.authMode === 'redirect') return '';
  const st = gisReady() ? 'ready' : gisState;
  const label = { ready: '✅ ' + t('sync_gis_ready'), loading: '⏳ ' + t('sync_gis_loading'), blocked: '⛔ ' + t('sync_gis_blocked'), idle: '⏳ ' + t('sync_gis_loading') }[st];
  return `<p class="gis-status gis-${st}">${label}${st === 'blocked' ? ` <button class="link" data-action="sync-gis-retry">${t('sync_retry')}</button>` : ''}</p>`;
}
function syncSettingsHTML() {
  if (!SYNC.on) {
    const has = SYNC.cfg.clientId && SYNC.cfg.apiKey;
    return `<div class="card">
      <h3 class="card-title">☁️ ${t('sync_title')}</h3>
      <p class="hint">${t('sync_desc')}</p>
      ${SYNC.cfg.clientId ? gisStatusHTML() + authModeHTML() : ''}
      <form class="sync-form" data-form="sync-cfg">
        <label class="field"><span class="field-label">OAuth Client ID</span>
          <input class="input" id="syncClientId" autocomplete="off" spellcheck="false" dir="ltr" value="${esc(SYNC.cfg.clientId)}" placeholder="1234…apps.googleusercontent.com"></label>
        <label class="field"><span class="field-label">API key</span>
          <input class="input" id="syncApiKey" autocomplete="off" spellcheck="false" dir="ltr" value="${esc(SYNC.cfg.apiKey)}" placeholder="AIza…"></label>
        <button class="btn btn-soft" type="submit">${t('save')}</button>
      </form>
      ${has ? `<div class="btn-grid sync-actions">
        <button class="btn btn-primary" data-action="sync-create">➕ ${t('sync_create')}</button>
        <button class="btn btn-soft" data-action="sync-pick">📄 ${t('sync_pick')}</button>
      </div>` : ''}
      <p class="hint"><a href="https://github.com/ArcDemonX/base_list/blob/master/SHEETS_SETUP.md" target="_blank" rel="noopener">${t('sync_guide')}</a></p>
    </div>`;
  }
  const issues = SYNC.state ? SYNC.state.issues.slice(-12).reverse() : [];
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(SYNC.cfg.sheetId)}/edit`;
  return `<div class="card">
    <h3 class="card-title">☁️ ${t('sync_title')}</h3>
    <div class="sync-sheet"><a href="${url}" target="_blank" rel="noopener">📄 ${esc(SYNC.cfg.sheetName || t('sync_open_sheet'))}</a></div>
    <p class="hint">${SYNC.syncedAt ? t('sync_last', fmtTime(SYNC.syncedAt)) : t('sync_never')}</p>
    ${gisStatusHTML()}${authModeHTML()}
    <div class="btn-grid">
      <button class="btn btn-soft" data-action="sync-connect">🔄 ${t('sync_now')}</button>
      <button class="btn btn-danger-ghost" data-action="sync-off">⏏ ${t('sync_off')}</button>
    </div>
    <h4 class="sync-sub">${t('cp_title')}</h4>
    <p class="hint${SYNC.rows.length >= CP_SUGGEST ? ' cp-suggest' : ''}">${t('cp_rows', SYNC.rows.length)}${SYNC.rows.length >= CP_SUGGEST ? ' · ' + t('cp_suggest') : ''}</p>
    <button class="btn btn-soft" data-action="sync-compact"${SYNC.rows.length < 2 ? ' disabled' : ''}>🧹 ${t('cp_btn')}</button>
    <h4 class="sync-sub">${t('sync_issues')}</h4>
    ${issues.length ? `<ul class="sync-issues">${issues.map(i => `<li>
      <span class="si-meta">${esc(fmtTime(Date.parse(i.ts)) || '')} · ${esc(i.source || '?')} · ${t('sync_row', i.row)}</span>
      <span class="si-msg">${esc(i.warn ? describeWarn(i) : describeResult(i))}</span></li>`).join('')}</ul>`
      : `<p class="muted">${t('sync_no_issues')}</p>`}
  </div>`;
}

const SYNC_STRINGS = {
  he: {
    sync_title: 'סנכרון עם Google Sheets',
    sync_desc: 'הרשימה עוברת לגיליון Google פרטי שלך, ואפשר לעדכן אותה גם דרך Instinct. מדריך ההגדרה מסביר איך להשיג את שני הערכים.',
    sync_guide: 'מדריך הגדרה (Google Cloud)',
    sync_create: 'גיליון חדש מהרשימה שלי', sync_pick: 'גיליון קיים',
    sync_cfg_bad: 'ה-Client ID לא נראה תקין (צריך להיגמר ב-apps.googleusercontent.com)', sync_key_bad: 'מפתח ה-API לא נראה תקין',
    sync_cfg_saved: 'נשמר',
    sync_create_c: 'ליצור גיליון Google פרטי?',
    sync_create_s: n => `${n} הפריטים שלך יועתקו אליו. קודם יורד קובץ גיבוי. הרשימה במכשיר הזה נשארת כמו שהיא.`,
    sync_create_btn: 'צור', sync_setup_btn: 'הגדר', sync_use_btn: 'השתמש',
    sync_sheet_title: 'ציוד בבסיס · Base Gear',
    sync_pick_setup_c: n => `להגדיר את "${n}"?`,
    sync_pick_use_c: n => `להשתמש ברשימה שב-"${n}"?`,
    sync_pick_use_s: (a, b) => `יש בו ${a} פריטים. ${b} הפריטים במכשיר נשארים כאן כגיבוי ולא ימוזגו. קודם יורד קובץ גיבוי.`,
    sync_bad_header: 'בגיליון הזה יש לשונית "Ops" בפורמט אחר. בחר גיליון אחר.',
    sync_verify_fail: 'לא הצלחתי לוודא שההעתקה לגיליון הצליחה. לא עברתי לסנכרון — בדוק את הגיליון.',
    sync_on: 'מסונכרן עם Google Sheets ☁️',
    sync_st_ok: d => `מסונכרן${d ? ` · ${d}` : ''}`, sync_st_saving: 'שומר…', sync_st_loading: 'מסנכרן…',
    sync_st_auth: 'לחץ כדי לסנכרן', sync_st_offline: 'אין קליטה — לקריאה בלבד', sync_from_time: d => `רשימה מ-${d}`,
    sync_connect_btn: 'סנכרן', sync_retry: 'נסה שוב', sync_error: 'שגיאת סנכרון',
    sync_offline_ro: 'אין קליטה — הרשימה לקריאה בלבד עד שתחזור קליטה',
    sync_gis_ready: 'ההתחברות ל-Google מוכנה',
    sync_gis_loading: 'ההתחברות ל-Google נטענת…',
    sync_gis_blocked: 'הדפדפן חוסם את ההתחברות של Google (חוסם פרסומות/מעקב). אפשר את accounts.google.com לאתר הזה — ראה מדריך.',
    sync_gis_slow: 'ההתחברות ל-Google נטענת לאט. בדוק קליטה ולחץ שוב.',
    sync_popup_blocked: 'הדפדפן חסם את חלון ההתחברות של Google. אפשר חלונות קופצים לאתר הזה ולחץ שוב.',
    sync_auth_cancel: 'ההתחברות בוטלה',
    sync_popup_stuck: 'חלון Google נשאר ריק? הדפדפן לא מעביר את ההתחברות חזרה לאפליקציה. בהגדרות ← סנכרון ← שיטת התחברות, בחר "הפניה (IronFox)" ונסה שוב.',
    sync_redirect_state: 'התשובה מ-Google לא תאמה לבקשה מהמכשיר הזה, אז לא נעשה בה שימוש. לחץ סנכרן שוב.',
    sync_redirect_unsent: n => `${n} שינויים עדיין לא נשמרו בגיליון ויאבדו במעבר ל-Google. להמשיך?`,
    sync_tap_sync: 'קודם לחץ "סנכרן" בפס העליון כדי להתחבר ל-Google',
    sync_am: 'שיטת התחברות', sync_am_popup: 'חלון קופץ', sync_am_redirect: 'הפניה (IronFox)',
    sync_am_redirect_d: 'הלשונית עוברת ל-Google וחוזרת. האסימון מופיע לרגע בכתובת אחרי # (לא נשלח לשום שרת ונמחק מיד). צריך להוסיף ב-Google Cloud תחת Authorized redirect URIs בדיוק את הכתובת:',
    sync_access_denied: 'Google סירב: ודא שה-Gmail שלך ברשימת Test users.',
    sync_auth_fail: 'ההתחברות ל-Google בוטלה או נכשלה',
    sync_not_saved_auth: 'לא נשמר — צריך להתחבר ל-Google',
    sync_not_saved_net: 'לא נשמר — אין חיבור',
    sync_not_saved_err: e => `לא נשמר: ${e}`,
    sync_unverified: 'שינוי נשלח אבל לא נמצא בגיליון — בדוק אותו שוב',
    sync_late_saved: 'שינוי מקודם כן הגיע לגיליון',
    sync_no_access: 'אין גישה לגיליון. אולי הוא נמחק, או שצריך לבחור אותו שוב.',
    sync_local_only: 'לא זמין בזמן סנכרון עם Google Sheets',
    sync_picker_fail: 'בוחר הקבצים של Google לא נפתח — אולי בגלל הגדרות הפרטיות של הדפדפן. השתמש ב"גיליון חדש מהרשימה שלי".',
    sync_working: 'עובד על זה…',
    sync_now: 'סנכרן עכשיו', sync_off: 'נתק', sync_open_sheet: 'פתח גיליון',
    sync_off_c: 'לנתק מ-Google Sheets?', sync_off_s: 'הגיליון עצמו לא משתנה ולא נמחק.',
    sync_off_copy_c: 'להעתיק את הרשימה המסונכרנת למכשיר?',
    sync_off_copy_s: 'כן: המכשיר יקבל את הרשימה כמו שהיא בגיליון (הרשימה המקומית הישנה נשמרת כגיבוי). לא: חוזרים לרשימה שהייתה במכשיר לפני הסנכרון.',
    sync_copy_yes: 'העתק', sync_copy_no: 'לא',
    sync_last: d => `סנכרון אחרון: ${d}`, sync_never: 'עוד לא סונכרן במכשיר הזה',
    sync_issues: 'שינויים שנדחו או הותאמו', sync_no_issues: 'אין', sync_row: n => `שורה ${n}`,
    sync_tamper: 'מישהו ערך או מיין את לשונית Ops ידנית. מותר רק להוסיף שורות בסוף.',
    sync_other_issue: n => n === 1 ? 'שינוי אחד בגיליון נדחה — פרטים בהגדרות' : `${n} שינויים בגיליון נדחו — פרטים בהגדרות`,
    sync_about: 'הרשימה שמורה בגיליון Google הפרטי שלך. בלי קליטה רואים את הרשימה האחרונה שסונכרנה, לקריאה בלבד.',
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
    cp_s: n => `${n} השורות יוחלפו בשורת נקודת-שמירה אחת לכל פריט. היומן הישן נשמר בגיליון כלשונית "Ops archive" לקריאה בלבד. בזמן הפעולה (כמה שניות) אי אפשר לשנות דברים, גם לא דרך Instinct. ביטול פעולה לא יגיע אחורה מעבר לנקודה הזו.`,
    cp_running: 'דוחס את היומן — שינויים מושהים…',
    cp_paused: 'דחיסת יומן בתהליך — שינויים מושהים לרגע',
    cp_interrupted: 'דחיסת היומן נקטעה — שינויים מושהים',
    cp_resume: 'המשך', cp_cancel: 'בטל השהיה',
    cp_cancel_c: 'לבטל את ההשהיה?', cp_cancel_s: 'היומן הנוכחי ימשיך כרגיל, בלי דחיסה.',
    cp_pending: 'יש שינויים שעוד לא נשמרו. נסה שוב בעוד רגע.',
    cp_busy: 'מכשיר אחר כבר דוחס את היומן.',
    cp_verify_fail: 'היומן החדש לא יצא זהה לישן, אז לא הוחלף. לא השתנה כלום.',
    cp_done_t: 'היומן נדחס ✓',
    cp_done_s: (a, b, name) => `${a} שורות → ${b}. הרשימה ורשימת האריזה זהות. הישן שמור בלשונית "${name}".`,
    cp_rejected: n => `${n} שינויים מ-Instinct הגיעו בזמן הדחיסה ונדחו — צריך לשלוח אותם שוב.`,
    cp_fail_t: 'הדחיסה לא הושלמה',
    cp_fail_s: 'אם היומן נשאר מושהה, לחץ "המשך" או "בטל השהיה" בפס העליון.',
  },
  en: {
    sync_title: 'Google Sheets sync',
    sync_desc: 'Your list moves into a private Google Sheet of yours, so you can also update it through Instinct. The setup guide shows how to get these two values.',
    sync_guide: 'Setup guide (Google Cloud)',
    sync_create: 'New sheet from my list', sync_pick: 'Existing sheet',
    sync_cfg_bad: "That Client ID doesn't look right (it ends in apps.googleusercontent.com)", sync_key_bad: "That API key doesn't look right",
    sync_cfg_saved: 'Saved',
    sync_create_c: 'Create a private Google Sheet?',
    sync_create_s: n => `Your ${n} items are copied into it. A backup file downloads first. The list on this device stays as it is.`,
    sync_create_btn: 'Create', sync_setup_btn: 'Set up', sync_use_btn: 'Use it',
    sync_sheet_title: 'Base Gear · ציוד בבסיס',
    sync_pick_setup_c: n => `Set up "${n}"?`,
    sync_pick_use_c: n => `Use the list in "${n}"?`,
    sync_pick_use_s: (a, b) => `It has ${a} items. Your ${b} items on this device stay here as a backup and are not merged. A backup file downloads first.`,
    sync_bad_header: 'This sheet has an "Ops" tab in a different format. Pick another sheet.',
    sync_verify_fail: "Couldn't verify the copy into the sheet. Nothing was switched; check the sheet.",
    sync_on: 'Synced with Google Sheets ☁️',
    sync_st_ok: d => `Synced${d ? ` · ${d}` : ''}`, sync_st_saving: 'Saving…', sync_st_loading: 'Syncing…',
    sync_st_auth: 'Tap to sync', sync_st_offline: 'Offline — read-only', sync_from_time: d => `list from ${d}`,
    sync_connect_btn: 'Sync', sync_retry: 'Retry', sync_error: 'Sync error',
    sync_offline_ro: 'Offline — the list is read-only until you have reception',
    sync_gis_ready: 'Google sign-in is ready',
    sync_gis_loading: 'Google sign-in is loading…',
    sync_gis_blocked: 'Your browser is blocking Google sign-in (ad/tracker blocker). Allow accounts.google.com on this site — see the guide.',
    sync_gis_slow: 'Google sign-in is slow to load. Check reception and tap again.',
    sync_popup_blocked: "The browser blocked Google's sign-in window. Allow pop-ups for this site and tap again.",
    sync_auth_cancel: 'Sign-in was cancelled',
    sync_popup_stuck: "Did Google's window stay blank? Your browser isn't passing the sign-in back to the app. Go to Settings → Google Sheets sync → Sign-in method, choose \"Redirect (IronFox)\" and try again.",
    sync_redirect_state: "Google's reply didn't match a sign-in started on this device, so it wasn't used. Tap Sync again.",
    sync_redirect_unsent: n => `${n} change(s) haven't reached the sheet yet and will be lost when this page goes to Google. Continue?`,
    sync_tap_sync: 'First tap "Sync" in the top bar to sign in to Google',
    sync_am: 'Sign-in method', sync_am_popup: 'Pop-up', sync_am_redirect: 'Redirect (IronFox)',
    sync_am_redirect_d: 'This tab goes to Google and comes back. The token briefly appears in the address after # (never sent to any server, removed immediately). In Google Cloud, add exactly this under Authorized redirect URIs:',
    sync_access_denied: 'Google refused: make sure your Gmail is on the Test users list.',
    sync_auth_fail: 'Google sign-in was cancelled or failed',
    sync_not_saved_auth: 'Not saved — sign in to Google first',
    sync_not_saved_net: 'Not saved — no connection',
    sync_not_saved_err: e => `Not saved: ${e}`,
    sync_unverified: "A change was sent but isn't in the sheet — check it again",
    sync_late_saved: 'A change from earlier did reach the sheet',
    sync_no_access: 'No access to the sheet. It may have been deleted, or you need to pick it again.',
    sync_local_only: 'Not available while syncing with Google Sheets',
    sync_picker_fail: "Google's file picker didn't open — possibly the browser's privacy settings. Use \"New sheet from my list\" instead.",
    sync_working: 'Working on it…',
    sync_now: 'Sync now', sync_off: 'Disconnect', sync_open_sheet: 'Open sheet',
    sync_off_c: 'Disconnect from Google Sheets?', sync_off_s: 'The sheet itself is not changed or deleted.',
    sync_off_copy_c: 'Copy the synced list to this device?',
    sync_off_copy_s: "Yes: this device gets the list as it is in the sheet (the old local list is kept as a backup). No: go back to the list this device had before syncing.",
    sync_copy_yes: 'Copy', sync_copy_no: 'No',
    sync_last: d => `Last synced: ${d}`, sync_never: 'Not synced on this device yet',
    sync_issues: 'Rejected or adjusted changes', sync_no_issues: 'None', sync_row: n => `row ${n}`,
    sync_tamper: 'The Ops tab was edited or sorted by hand. Only append rows at the end.',
    sync_other_issue: n => n === 1 ? '1 change in the sheet was rejected — see Settings' : `${n} changes in the sheet were rejected — see Settings`,
    sync_about: 'Your list lives in your private Google Sheet. Without reception you see the last synced list, read-only.',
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
    cp_rows: n => `${n} rows in the log`, cp_suggest: 'compacting recommended',
    cp_c: 'Compact the log?',
    cp_s: n => `The ${n} rows are replaced by one checkpoint row per item. The old log stays in the sheet as a read-only "Ops archive" tab. For a few seconds nothing can be changed, including through Instinct. Undo won't reach back past this point.`,
    cp_running: 'Compacting the log — changes paused…',
    cp_paused: 'Compacting the log — changes are paused for a moment',
    cp_interrupted: 'Compacting was interrupted — changes paused',
    cp_resume: 'Resume', cp_cancel: 'Unpause',
    cp_cancel_c: 'Unpause without compacting?', cp_cancel_s: 'The current log just carries on as before.',
    cp_pending: 'Some changes are still saving. Try again in a moment.',
    cp_busy: 'Another device is already compacting the log.',
    cp_verify_fail: "The new log didn't come out identical to the old one, so it wasn't switched. Nothing changed.",
    cp_done_t: 'Log compacted ✓',
    cp_done_s: (a, b, name) => `${a} rows → ${b}. Inventory and packing list are identical. The old log is kept in the "${name}" tab.`,
    cp_rejected: n => `${n} changes from Instinct arrived during compacting and were rejected — they need to be sent again.`,
    cp_fail_t: "Compacting didn't finish",
    cp_fail_s: 'If changes stay paused, tap "Resume" or "Unpause" in the top bar.',
  },
};
