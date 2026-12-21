'use strict';
// ── PRIVATE TEST SHEET (Settings → Google Sheets sync) ────────────────────────
// A self-contained check that Google sign-in and Sheets writes work in this browser,
// without touching the real list:
// - uses the same OAuth Client ID and drive.file sign-in as normal sync; no Picker, no API key, no extra scopes
// - creates a new, unshared spreadsheet in the signed-in account: Ops header + one fake item (Test Socks, 1 of 3)
// - never reads, writes or switches the real list or the active sync destination (SYNC.cfg.sheetId)
// - the test sheet's id is kept under its own storage key, never in the sync settings

const TEST_KEY = 'base-inv-sync-test-v1';
const TEST = { sheetId: '', title: '', itemKey: '', count: null, state: '', msg: '', busy: false };
// read directly: app.js (with readJSON) loads after this file
try { Object.assign(TEST, JSON.parse(localStorage.getItem(TEST_KEY) || '{}'), { busy: false }); } catch {}

function saveTest() {
  try { localStorage.setItem(TEST_KEY, JSON.stringify({ sheetId: TEST.sheetId, title: TEST.title, itemKey: TEST.itemKey, count: TEST.count, state: TEST.state, msg: TEST.msg })); } catch {}
}

// Everything that makes up "my real list and my sync destination", as raw stored strings.
function realSnapshot() {
  const keys = [K.items, K.cats, K.pinned, K.pack, SK.cfg];
  const stored = keys.map(k => { try { return localStorage.getItem(k); } catch { return null; } });
  return JSON.stringify({ stored, dest: SYNC.cfg.sheetId, on: SYNC.on });
}

// Refuse to touch the real destination, whatever happens
function testId() {
  if (!TEST.sheetId || TEST.sheetId === SYNC.cfg.sheetId) throw new Error(t('st_guard'));
  return TEST.sheetId;
}

function setTest(state, msg) {
  TEST.state = state; TEST.msg = msg || ''; saveTest();
  if (S.view === 'settings') renderSettings();
}

async function readTestCount() {
  const st = BaseOps.replay(await readRows(testId(), 2));
  const it = st.items.find(i => i.key === TEST.itemKey && !i.deleted);
  return { st, it };
}

async function syncTestCreate() {
  if (TEST.busy) return;
  if (!navigator.onLine) { toast(t('sync_offline_ro')); return; }
  try { await requestToken('test-create'); } catch (e) { noticeDialog(t('sync_auth_fail'), authErrorText(e)); return; }
  const ok = await confirmDialog(t('st_create_c'), t('st_create_s'), t('st_create_btn'));
  if (!ok) return;
  const before = realSnapshot();
  TEST.busy = true; setTest('busy', t('st_working'));
  try {
    const d = new Date(), pad = x => String(x).padStart(2, '0');
    const title = `Base List TEST ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
    const ss = await api('', { method: 'POST', body: { properties: { title }, sheets: [{ properties: { title: OPS_TAB, gridProperties: { frozenRowCount: 1 } } }] } });
    if (!ss || !ss.spreadsheetId || ss.spreadsheetId === SYNC.cfg.sheetId) throw new Error(t('st_guard'));
    Object.assign(TEST, { sheetId: ss.spreadsheetId, title, itemKey: 'test-socks', count: null });
    saveTest();
    await api(sheetPath(testId(), `${OPS_TAB}!A1:G1`), { method: 'PUT', query: { valueInputOption: 'RAW' }, body: { values: [BaseOps.HEADERS] } });
    await appendOps(testId(), [newOp('item.add', TEST.itemKey, { name: 'Test Socks', target: 3, qty: 1, kind: 'count' })]);
    const { it } = await readTestCount();
    TEST.count = it ? it.qty : null;
    const same = realSnapshot() === before;
    if (it && it.qty === 1 && it.target === 3 && same) setTest('created', t('st_created'));
    else setTest('fail', same ? t('st_bad_read', TEST.count) : t('st_real_changed'));
  } catch (e) {
    setTest('fail', e.net ? t('sync_offline_ro') : e.auth ? authErrorText(e) : e.message);
  } finally { TEST.busy = false; if (S.view === 'settings') renderSettings(); }
}

async function syncTestBump() {
  if (TEST.busy || !TEST.sheetId) return;
  if (!navigator.onLine) { toast(t('sync_offline_ro')); return; }
  try { await requestToken('test-bump'); } catch (e) { noticeDialog(t('sync_auth_fail'), authErrorText(e)); return; }
  const before = realSnapshot();
  TEST.busy = true; setTest('busy', t('st_working'));
  try {
    // exact change 1 → 2: rejected (and reported) if the test count isn't 1 anymore
    const op = newOp('qty.set', TEST.itemKey, { qty: 2, base: 1 });
    await appendOps(testId(), [op]);                 // values.append on Ops!A:G, RAW + INSERT_ROWS
    const { st, it } = await readTestCount();        // re-read and replay the whole test log
    const rec = st.log[op.opId];
    TEST.count = it ? it.qty : null;
    const same = realSnapshot() === before;
    if (rec && rec.status === 'applied' && it && it.qty === 2 && same) setTest('ok', t('st_ok'));
    else if (!same) setTest('fail', t('st_real_changed'));
    else setTest('fail', rec && rec.status !== 'applied' ? t('st_rejected', rec.detail || rec.code, TEST.count) : t('st_bad_read', TEST.count));
  } catch (e) {
    setTest('fail', e.net ? t('sync_offline_ro') : e.auth ? authErrorText(e) : e.message);
  } finally { TEST.busy = false; if (S.view === 'settings') renderSettings(); }
}

function syncTestHTML() {
  if (!SYNC.cfg.clientId) return '';
  const url = TEST.sheetId ? `https://docs.google.com/spreadsheets/d/${encodeURIComponent(TEST.sheetId)}/edit` : '';
  const icon = { ok: '✅', created: '🧪', fail: '⚠️', busy: '⏳' }[TEST.state] || '';
  return `<div class="card test-card">
    <h3 class="card-title">🧪 ${t('st_title')}</h3>
    <p class="hint">${t('st_desc')}</p>
    <button class="btn btn-soft" data-action="sync-test-create"${TEST.busy ? ' disabled' : ''}>🧪 ${t('st_create')}</button>
    ${TEST.sheetId ? `<div class="test-panel">
      <div class="sync-sheet"><a href="${url}" target="_blank" rel="noopener">📄 ${esc(TEST.title || t('st_open'))}</a></div>
      <p class="hint">Test Socks: <b>${TEST.count == null ? '?' : TEST.count}</b> / 3</p>
      <button class="btn btn-primary" data-action="sync-test-bump"${TEST.busy ? ' disabled' : ''}>${t('st_bump')}</button>
    </div>` : ''}
    ${TEST.msg ? `<p class="test-msg test-${TEST.state}">${icon} ${esc(TEST.msg)}</p>` : ''}
  </div>`;
}

Object.assign(SYNC_STRINGS.he, {
  st_title: 'בדיקה: גיליון פרטי לניסיון',
  st_desc: 'יוצר גיליון פרטי נפרד עם פריט מזויף אחד, כדי לבדוק שההתחברות והכתיבה ל-Google עובדות בדפדפן הזה. בלי בוחר קבצים ובלי מפתח API. הרשימה האמיתית והגדרות הסנכרון לא נוגעים.',
  st_create: 'צור גיליון בדיקה פרטי',
  st_create_c: 'ליצור גיליון בדיקה פרטי?',
  st_create_s: 'ייווצר גיליון חדש ולא משותף בחשבון Google שלך, עם הפריט "Test Socks" (1 מתוך 3). הרשימה האמיתית שלך לא נקראת ולא משתנה, וגיליון הבדיקה לא הופך ליעד הסנכרון.',
  st_create_btn: 'צור',
  st_open: 'פתח גיליון בדיקה',
  st_bump: 'שנה את Test Socks מ-1 ל-2',
  st_working: 'עובד על זה…',
  st_created: 'גיליון הבדיקה נוצר ונקרא בחזרה: Test Socks = 1 מתוך 3.',
  st_ok: 'הצליח: הכמות היא 2 אחרי קריאה מחדש, והרשימה האמיתית ויעד הסנכרון לא השתנו.',
  st_rejected: (d, n) => `השינוי נדחה (${d}). הכמות בגיליון הבדיקה: ${n}.`,
  st_bad_read: n => `הקריאה מחדש לא החזירה את הצפוי (הכמות: ${n}).`,
  st_real_changed: 'עצירה: משהו ברשימה האמיתית או ביעד הסנכרון השתנה בזמן הבדיקה. לא מציג הצלחה.',
  st_guard: 'מסרב לכתוב: זה לא גיליון הבדיקה.',
});
Object.assign(SYNC_STRINGS.en, {
  st_title: 'Test: private trial sheet',
  st_desc: "Creates a separate private sheet with one fake item, to check that Google sign-in and writing work in this browser. No file picker and no API key. Your real list and sync settings aren't touched.",
  st_create: 'Create private test sheet',
  st_create_c: 'Create a private test sheet?',
  st_create_s: 'A new, unshared sheet is created in your Google account with the item "Test Socks" (1 of 3). Your real list is not read or changed, and the test sheet does not become your sync destination.',
  st_create_btn: 'Create',
  st_open: 'Open test sheet',
  st_bump: 'Change Test Socks from 1 to 2',
  st_working: 'Working on it…',
  st_created: 'Test sheet created and read back: Test Socks = 1 of 3.',
  st_ok: 'Success: the count is 2 after re-reading, and your real list and sync destination are unchanged.',
  st_rejected: (d, n) => `The change was rejected (${d}). Count in the test sheet: ${n}.`,
  st_bad_read: n => `Re-reading didn't return what was expected (count: ${n}).`,
  st_real_changed: 'Stopped: something in your real list or sync destination changed during the test. Not showing success.',
  st_guard: "Refusing to write: that isn't the test sheet.",
});
