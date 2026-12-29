/* ============================================================
   LIC Manager — Application Logic
   ============================================================ */

// ---------- CONFIG ----------
// GOOGLE_CLIENT_ID is loaded from .env at startup (see loadEnv).
let GOOGLE_CLIENT_ID = '';
const DRIVE_FILE_NAME = 'LIC-Policies/data.json';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const STORAGE_KEY = 'lic-manager-records';
const THEME_KEY = 'lic-manager-theme';
const TOKEN_KEY = 'lic-manager-gtoken';
const APP_VERSION = '1.1.0';
const DELETED_KEY = 'lic-manager-deleted';
const PENDING_SYNC_KEY = 'lic-manager-pending-sync';
const STATE_KEY = 'lic-manager-oauth-state';
const DRIVE_FOLDER = DRIVE_FILE_NAME.split('/')[0];
const DRIVE_FILE = DRIVE_FILE_NAME.split('/')[1];
const MODES = { 'Monthly': 1, '3 Months': 3, 'Half-Yearly': 6, 'Yearly': 12 };

// ---------- STATE ----------
let records = [];
let currentView = 'home';
let editingId = null;
let googleToken = null;
let midnightTimer = null;
let deleted = {}; // id -> time deleted, so deletions sync too
let envError = 'Still loading .env, try again';
let syncing = false;
let searchQuery = '';
const collapsed = new Set();

/** Parse a simple KEY=VALUE .env text (no export, no multiline). */
function parseEnvText(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** Load GOOGLE_CLIENT_ID from ./.env (served as a static file). */
async function loadEnv() {
  try {
    const res = await fetch('./.env', { cache: 'no-store' });
    if (!res.ok) throw new Error(`Could not load .env (HTTP ${res.status})`);
    const id = (parseEnvText(await res.text()).GOOGLE_CLIENT_ID || '').trim();
    if (!id) envError = 'GOOGLE_CLIENT_ID is missing from .env';
    else if (id.startsWith('YOUR_')) envError = 'GOOGLE_CLIENT_ID in .env is still the placeholder';
    else if (!id.endsWith('.apps.googleusercontent.com')) envError = 'GOOGLE_CLIENT_ID in .env must end with .apps.googleusercontent.com';
    else { GOOGLE_CLIENT_ID = id; envError = ''; }
  } catch (err) {
    envError = err instanceof TypeError ? `Could not load .env: ${err.message}` : err.message;
  }
}

// ---------- UTILITIES ----------
function uid() {
  return 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

function todayMidnight() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function parseDate(str) {
  // Accepts dd/mm/yyyy or yyyy-mm-dd
  if (!str) return null;
  str = String(str).trim();
  let y, m, d;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    [y, m, d] = str.split('-').map(Number);
  } else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(str)) {
    const parts = str.split('/').map(Number);
    d = parts[0];
    m = parts[1];
    y = parts[2];
  } else {
    return null;
  }
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  dt.setHours(0, 0, 0, 0);
  return dt;
}

function formatDate(dt) {
  if (!dt) return '';
  const d = dt instanceof Date ? dt : parseDate(dt);
  if (!d) return '';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function monthEnd(year, monthIndex) {
  return new Date(year, monthIndex + 1, 0); // day 0 = last day of the previous month
}

// The effective due date of a policy: last day of its due month
function dueOf(record) {
  const d = parseDate(record.dueDate);
  return d ? monthEnd(d.getFullYear(), d.getMonth()) : null;
}

function formatMonth(record) {
  const d = dueOf(record);
  return d ? d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }) : '';
}

function toISODate(dt) {
  const d = dt instanceof Date ? dt : parseDate(dt);
  if (!d) return '';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}


function daysBetween(a, b) {
  // a and b are Date at midnight
  return Math.round((b - a) / 86400000);
}

// Months are compared as one number: year * 12 + month index
const monthNo = (d) => d.getFullYear() * 12 + d.getMonth();
const monthLabel = (n) => new Date(Math.floor(n / 12), n % 12).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });

/** Year is worked out automatically: the occurrence from 6 months back to 5 months ahead. */
function autoDueDate(monthIndex) {
  const now = monthNo(new Date());
  let n = new Date().getFullYear() * 12 + monthIndex;
  if (n < now - 6) n += 12;
  if (n > now + 5) n -= 12;
  return monthEnd(Math.floor(n / 12), n % 12);
}

function isPremiumMonth(r, n) {
  const due = dueOf(r);
  return !!due && (n - monthNo(due)) % (MODES[r.mode] || 1) === 0;
}

function premiumState(r, n) {
  if ((r.history || []).includes(n)) return 'Paid';
  const due = monthNo(dueOf(r));
  if (n < due) return 'No record';
  const end = monthEnd(Math.floor(n / 12), n % 12);
  const late = daysBetween(end, todayMidnight());
  if (late >= 7) return 'Defaulter';
  if (late >= 0) return 'Pending';
  return 'Upcoming';
}

/** Every premium from the current due month to December of this year. */
function scheduleHTML(r) {
  const due = dueOf(r);
  if (!due) return '';
  const year = Math.max(new Date().getFullYear(), due.getFullYear());
  let rows = '';
  for (let n = monthNo(due); n <= year * 12 + 11; n += MODES[r.mode] || 1) {
    rows += `<div class="detail-row"><span class="key">${monthLabel(n)}</span><span class="val">${premiumState(r, n)}</span></div>`;
  }
  const paid = [...(r.history || [])].sort((a, b) => b - a).map(monthLabel).join(', ');
  return `<h3 class="sub-head">Premiums to pay up to Dec ${year}</h3><div class="detail-list">${rows}</div>
    ${paid ? `<h3 class="sub-head">Paid earlier</h3><p class="paid-list">${paid}</p>` : ''}`;
}

function loadRecords() {
  const read = (key, fallback, valid) => {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    try {
      const value = JSON.parse(raw);
      if (!valid(value)) throw new Error('unexpected format');
      return value;
    } catch (err) {
      localStorage.setItem(key + '-corrupt', raw); // keep a copy before anything overwrites it
      showToast(`Saved data is damaged (${err.message}). A backup copy was kept.`, 'error');
      return fallback;
    }
  };
  records = read(STORAGE_KEY, [], Array.isArray).filter(Boolean);
  deleted = read(DELETED_KEY, {}, (v) => v && typeof v === 'object');
}

function saveRecords() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    localStorage.setItem(DELETED_KEY, JSON.stringify(deleted));
  } catch (err) {
    showToast(`Could not save on this device: ${err.message}`, 'error');
    throw err;
  }
}

// ---------- STATUS MACHINE ----------
function deriveStatus(record) {
  if (record.paid === true) return 'Paid';
  const D = dueOf(record);
  if (!D) return 'none';
  const T = todayMidnight();
  const diff = daysBetween(D, T); // positive if T is after D
  if (diff < 0) return 'none'; // T < D
  if (diff < 7) return 'Pending'; // T >= D && T < D+7
  return 'Defaulter'; // T >= D+7
}

function isDueSoon(record) {
  if (record.paid) return false;
  const D = dueOf(record);
  if (!D) return false;
  const T = todayMidnight();
  const diff = daysBetween(D, T); // negative if due in future
  // T >= D-2 && T <= D  =>  diff between -2 and 0 inclusive
  return diff >= -2 && diff <= 0;
}

function isPending(record) {
  return deriveStatus(record) === 'Pending';
}

function isDefaulter(record) {
  return deriveStatus(record) === 'Defaulter';
}

function advanceDueDate(record) {
  const D = dueOf(record);
  if (!D) return record.dueDate;
  return formatDate(monthEnd(D.getFullYear(), D.getMonth() + (MODES[record.mode] || 1)));
}

// ---------- THEME ----------
function getPreferredTheme() {
  const stored = localStorage.getItem(THEME_KEY) || 'auto';
  return stored;
}

function resolveTheme(pref) {
  if (pref === 'light') return 'light';
  if (pref === 'dark') return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(pref) {
  const resolved = resolveTheme(pref);
  document.documentElement.setAttribute('data-theme', resolved);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
  }
  // Update theme buttons
  document.querySelectorAll('.theme-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.theme === pref);
  });
}

function setTheme(pref) {
  localStorage.setItem(THEME_KEY, pref);
  applyTheme(pref);
}

// ---------- TOAST ----------
function showToast(msg, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'error' ? ' error' : type === 'success' ? ' success' : '');
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 200ms';
    setTimeout(() => el.remove(), 220);
  }, type === 'error' ? 6000 : 2800);
}

// ---------- SVG ICONS (inline helpers) ----------
const icons = {
  home: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
  data: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>`,
  settings: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>`,
  cloud: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>`,
  close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>`,
  chevron: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>`,
  empty: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/><path d="M12 8v8" opacity="0"/></svg>`,
  brand: `<svg viewBox="0 0 28 28" fill="none"><rect width="28" height="28" rx="7" fill="currentColor" opacity="0.15"/><path d="M7 18V9h3.2l3.6 7.2L17.4 9H20.6v9h-2.4v-5.4L15.4 18h-2.2l-2.8-5.4V18H7z" fill="currentColor"/><circle cx="22" cy="8" r="2.5" fill="#f5a623"/></svg>`
};

// ---------- RENDER HELPERS ----------
function chipHTML(status) {
  if (status === 'Pending') return `<span class="chip chip-pending">Pending</span>`;
  if (status === 'Defaulter') return `<span class="chip chip-defaulter">Defaulter</span>`;
  if (status === 'Paid') return `<span class="chip chip-paid">Paid</span>`;
  return '';
}

function homeCardHTML(r) {
  return `
    <div class="policy-card" data-id="${escapeHtml(r.id)}" role="button" tabindex="0">
      <div class="row-top">
        <span class="name">${escapeHtml(r.name)}</span>
        <span class="amount">${formatMonth(r)}</span>
      </div>
      <div class="row-meta">
        <span>${escapeHtml(r.policyNumber)}</span>
        <span>+91 ${escapeHtml(r.phone)}</span>
      </div>
    </div>`;
}

function dataCardHTML(r) {
  const status = deriveStatus(r);
  return `
    <div class="policy-card" data-id="${escapeHtml(r.id)}" role="button" tabindex="0">
      <div class="row-top">
        <span class="name">${escapeHtml(r.name)}</span>
        ${chipHTML(status)}
      </div>
      <div class="row-meta">
        <span>${escapeHtml(r.policyNumber)}</span>
        <span>${escapeHtml(r.mode)}</span>
        <span>Due ${formatMonth(r)}</span>
      </div>
    </div>`;
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------- VIEWS ----------
function renderHome() {
  const dueSoon = records.filter(isDueSoon);
  const pending = records.filter(isPending);
  const defaulters = records.filter(isDefaulter);

  const el = document.getElementById('view-home');
  const today = formatDate(todayMidnight());

  let html = `
    <div class="topbar-meta" style="margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;">
      <div>
        <div class="label">Today</div>
        <div class="date">${today}</div>
      </div>
      <button class="btn-sync" id="btn-sync-home" aria-label="Sync with Google Drive">
        ${icons.cloud} Sync
      </button>
    </div>`;

  if (dueSoon.length === 0 && pending.length === 0 && defaulters.length === 0) {
    html += `
      <div class="empty-state">
        ${icons.empty}
        <p>All clear — nothing due right now</p>
      </div>`;
  } else {
    html += buildSection('Due within 2 days', 'due-soon', dueSoon);
    html += buildSection('Pending', 'pending', pending);
    html += buildSection('Defaulter', 'defaulter', defaulters);
  }

  el.innerHTML = html;

  document.getElementById('btn-sync-home')?.addEventListener('click', () => doSync());
}

function buildSection(title, cls, list) {
  if (list.length === 0) return '';
  const cards = list.map(homeCardHTML).join('');
  return `
    <div class="section ${cls}${collapsed.has(cls) ? ' collapsed' : ''}" data-section="${cls}">
      <div class="section-header" role="button" tabindex="0">
        <span class="dot"></span>
        <span class="title">${title}</span>
        <span class="count">${list.length}</span>
        <span class="chevron">${icons.chevron}</span>
      </div>
      <div class="section-body">${cards}</div>
    </div>`;
}

function renderSearch() {
  const el = document.getElementById('view-search');
  el.innerHTML = `
    <div class="search-box">
      <span class="search-icon">${icons.search}</span>
      <input type="search" id="search-input" placeholder="Search name, policy, phone…" autocomplete="off" aria-label="Search policies">
    </div>
    <div id="search-results"></div>`;

  const input = document.getElementById('search-input');
  const results = document.getElementById('search-results');

  function runSearch() {
    const q = input.value.trim().toLowerCase();
    if (!q) {
      results.innerHTML = `<div class="empty-state"><p>Type to search policies</p></div>`;
      return;
    }
    const matched = records.filter((r) =>
      (r.name || '').toLowerCase().includes(q) ||
      (r.policyNumber || '').toLowerCase().includes(q) ||
      (r.phone || '').includes(q)
    );
    if (matched.length === 0) {
      results.innerHTML = `<div class="empty-state"><p>No policies found</p></div>`;
      return;
    }
    results.innerHTML = matched.map(dataCardHTML).join('');
  }

  input.value = searchQuery;
  input.addEventListener('input', () => { searchQuery = input.value; runSearch(); });
  runSearch();
}

let timeline = null; // selected month number, or null for all policies

function renderData() {
  const el = document.getElementById('view-data');
  const sorted = [...records].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const list = timeline === null ? sorted : sorted.filter((r) => isPremiumMonth(r, timeline));
  const shown = timeline ?? monthNo(new Date());
  const thisYear = new Date().getFullYear();
  const years = new Set([Math.floor(shown / 12)]);
  for (let y = thisYear - 10; y <= thisYear + 5; y++) years.add(y);
  const card = (r) => timeline === null ? dataCardHTML(r)
    : `<div class="policy-card" data-id="${escapeHtml(r.id)}" role="button" tabindex="0">
        <div class="row-top"><span class="name">${escapeHtml(r.name)}</span><span class="amount">${premiumState(r, timeline)}</span></div>
        <div class="row-meta"><span>${escapeHtml(r.policyNumber)}</span><span>${escapeHtml(r.mode)}</span></div>
      </div>`;

  el.innerHTML = `
    <div class="data-header">
      <span class="count-label">${list.length} polic${list.length === 1 ? 'y' : 'ies'}${timeline === null ? '' : ' due in ' + monthLabel(timeline)}</span>
      <button class="btn-sync" id="btn-sync-data" aria-label="Sync with Google Drive">${icons.cloud} Sync</button>
    </div>
    <div class="timeline">
      <button class="theme-btn ${timeline === null ? 'active' : ''}" id="t-all">All</button>
      <button class="theme-btn" id="t-prev" aria-label="Previous month">&lsaquo;</button>
      <select id="t-month" aria-label="Month">${Array.from({ length: 12 }, (_, i) => `<option value="${i}" ${shown % 12 === i ? 'selected' : ''}>${new Date(2000, i).toLocaleDateString('en-IN', { month: 'short' })}</option>`).join('')}</select>
      <select id="t-year" aria-label="Year">${[...years].sort().map((y) => `<option ${Math.floor(shown / 12) === y ? 'selected' : ''}>${y}</option>`).join('')}</select>
      <button class="theme-btn" id="t-next" aria-label="Next month">&rsaquo;</button>
    </div>
    <div class="data-list">
      ${list.length ? list.map(card).join('') : `<div class="empty-state">${icons.empty}<p>${records.length ? 'No premiums in this month' : 'No policies yet. Tap + to add one.'}</p></div>`}
    </div>`;

  const go = (n) => { timeline = n; renderData(); };
  const picked = () => Number(document.getElementById('t-year').value) * 12 + Number(document.getElementById('t-month').value);
  document.getElementById('t-all').addEventListener('click', () => go(null));
  document.getElementById('t-prev').addEventListener('click', () => go(shown - 1));
  document.getElementById('t-next').addEventListener('click', () => go(shown + 1));
  document.getElementById('t-month').addEventListener('change', () => go(picked()));
  document.getElementById('t-year').addEventListener('change', () => go(picked()));
  document.getElementById('btn-sync-data').addEventListener('click', () => doSync());
}

// Chrome and Edge let the app offer its own install button
let installPrompt = null;
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  if (currentView === 'settings') renderSettings();
});
addEventListener('appinstalled', () => {
  installPrompt = null;
  if (currentView === 'settings') renderSettings();
});

function renderSettings() {
  const el = document.getElementById('view-settings');
  const pref = getPreferredTheme();
  el.innerHTML = `
    <div class="settings-group">
      <h3>Appearance</h3>
      <div class="settings-row">
        <div>
          <div class="label">Theme</div>
          <div class="desc">Auto follows system setting</div>
        </div>
        <div class="theme-options">
          <button class="theme-btn ${pref === 'auto' ? 'active' : ''}" data-theme="auto">Auto</button>
          <button class="theme-btn ${pref === 'light' ? 'active' : ''}" data-theme="light">Light</button>
          <button class="theme-btn ${pref === 'dark' ? 'active' : ''}" data-theme="dark">Dark</button>
        </div>
      </div>
    </div>
    <div class="settings-group">
      <h3>Google Drive Sync</h3>
      <div class="settings-row">
        <div>
          <div class="label">Sync now</div>
          <div class="desc">Pull, merge, and push policies</div>
        </div>
        <button class="btn-settings" id="btn-sync-settings">${icons.cloud} Sync</button>
      </div>
      <div class="settings-row">
        <div>
          <div class="label">Export JSON</div>
          <div class="desc">Download local data</div>
        </div>
        <button class="btn-settings" id="btn-export">Export</button>
      </div>
      <div class="settings-row">
        <div>
          <div class="label">Import JSON</div>
          <div class="desc">Replace or merge from file</div>
        </div>
        <button class="btn-settings" id="btn-import">Import</button>
      </div>
      <div class="settings-row">
        <div>
          <div class="label">Sign out of Google</div>
          <div class="desc">Clear stored access token</div>
        </div>
        <button class="btn-settings" id="btn-signout">Sign out</button>
      </div>
    </div>
    <div class="settings-group">
      <h3>Data</h3>
      <div class="settings-row">
        <div>
          <div class="label">Clear all data</div>
          <div class="desc">Deletes every policy on this device</div>
        </div>
        <button class="btn-settings danger" id="btn-clear">Clear</button>
      </div>
    </div>
    ${installPrompt ? '<button class="btn btn-secondary" id="btn-install">Install app</button>' : ''}
    <div class="settings-footer" style="overflow-wrap:anywhere">
      Authorised redirect URI: ${escapeHtml(redirectUri())}
      ${envError ? `<br><strong>${escapeHtml(envError)}</strong>` : ''}
    </div>
    <div class="settings-footer">LIC Manager v${APP_VERSION}</div>
    <input type="file" id="import-file" accept="application/json,.json" hidden>`;
  document.getElementById('btn-install')?.addEventListener('click', async () => {
    const prompt = installPrompt;
    installPrompt = null;
    await prompt.prompt();
    renderSettings();
  });

  el.querySelectorAll('.theme-btn').forEach((btn) => {
    btn.addEventListener('click', () => setTheme(btn.dataset.theme));
  });
  document.getElementById('btn-sync-settings')?.addEventListener('click', () => doSync());
  document.getElementById('btn-export')?.addEventListener('click', exportJSON);
  document.getElementById('btn-import')?.addEventListener('click', () => document.getElementById('import-file').click());
  document.getElementById('import-file')?.addEventListener('change', importJSON);
  document.getElementById('btn-signout')?.addEventListener('click', signOutGoogle);
  document.getElementById('btn-clear')?.addEventListener('click', confirmClearAll);
}

// ---------- DETAIL SHEET ----------
function openDetail(id) {
  const r = records.find((x) => x.id === id);
  if (!r) return;
  const status = deriveStatus(r);
  const overlay = document.getElementById('overlay');
  const sheet = document.getElementById('sheet');
  sheet.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <div>
        <h2>${escapeHtml(r.name)}</h2>
        <div class="sub">${escapeHtml(r.policyNumber)} ${chipHTML(status)}</div>
      </div>
      <button class="sheet-close" aria-label="Close">${icons.close}</button>
    </div>
    <div class="sheet-body">
      <div class="detail-list">
        <div class="detail-row"><span class="key">Mode</span><span class="val">${escapeHtml(r.mode)}</span></div>
        <div class="detail-row"><span class="key">Date of Birth</span><span class="val">${formatDate(r.dob)}</span></div>
        <div class="detail-row"><span class="key">Phone</span><span class="val">+91 ${escapeHtml(r.phone)}</span></div>
        <div class="detail-row"><span class="key">Due Month</span><span class="val">${formatMonth(r)}</span></div>
        <div class="detail-row"><span class="key">Status</span><span class="val">${status === 'none' ? '—' : status}</span></div>
      </div>
      ${scheduleHTML(r)}
      <div class="sheet-actions">
        <button class="btn btn-secondary" id="btn-edit">${icons.edit} Edit</button>
        ${!r.paid ? `<button class="btn btn-primary" id="btn-paid">${icons.check} Mark as Paid</button>` : ''}
        <button class="btn btn-danger" id="btn-delete">${icons.trash} Delete</button>
      </div>
    </div>`;

  overlay.classList.add('open');
  overlay.setAttribute('aria-hidden', 'false');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  const closeBtn = sheet.querySelector('.sheet-close');
  closeBtn.focus();

  closeBtn.addEventListener('click', closeSheet);
  document.getElementById('btn-edit')?.addEventListener('click', () => {
    closeSheet();
    openForm(r.id);
  });
  document.getElementById('btn-paid')?.addEventListener('click', () => markPaid(r.id));
  document.getElementById('btn-delete')?.addEventListener('click', () => confirmDelete(r.id));
}

function closeSheet() {
  const overlay = document.getElementById('overlay');
  overlay.classList.remove('open');
  overlay.setAttribute('aria-hidden', 'true');
  document.getElementById('sheet').innerHTML = '';
}

// ---------- FORM (Add / Edit) ----------
function openForm(id) {
  editingId = id || null;
  const r = id ? records.find((x) => x.id === id) : null;
  const isEdit = !!r;
  const overlay = document.getElementById('overlay');
  const sheet = document.getElementById('sheet');

  sheet.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <div>
        <h2>${isEdit ? 'Edit Policy' : 'Add Policy'}</h2>
      </div>
      <button class="sheet-close" aria-label="Close">${icons.close}</button>
    </div>
    <div class="sheet-body">
      <form id="policy-form" novalidate>
        <div class="form-group">
          <label for="f-policy">Policy Number</label>
          <input id="f-policy" type="text" required ${isEdit ? 'disabled' : ''} value="${escapeHtml(r?.policyNumber || '')}" autocomplete="off">
        </div>
        <div class="form-group">
          <label for="f-name">Name</label>
          <input id="f-name" type="text" required value="${escapeHtml(r?.name || '')}" autocomplete="name">
        </div>
        <div class="form-group">
          <label for="f-mode">Mode</label>
          <select id="f-mode" required>
            ${Object.keys(MODES).map((m) =>
              `<option value="${m}" ${(r?.mode || 'Monthly') === m ? 'selected' : ''}>${m}</option>`
            ).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="f-dob">Date of Birth</label>
          <input id="f-dob" type="date" required value="${toISODate(r?.dob) || ''}">
        </div>
        <div class="form-group">
          <label for="f-phone">Phone</label>
          <div class="input-prefix">
            <span class="prefix">+91</span>
            <input id="f-phone" type="tel" inputmode="numeric" pattern="[0-9]{10}" maxlength="10" required value="${escapeHtml(r?.phone || '')}" placeholder="10 digits">
          </div>
        </div>
        <div class="form-group">
          <label for="f-due-month">Due Month</label>
          <select id="f-due-month">
            ${Array.from({ length: 12 }, (_, i) => `<option value="${i}" ${((r && dueOf(r)) || new Date()).getMonth() === i ? 'selected' : ''}>${new Date(2000, i).toLocaleDateString('en-IN', { month: 'long' })}</option>`).join('')}
          </select>
        </div>
        <p class="paid-list" id="due-preview"></p>
        <div class="sheet-actions" style="margin-top:8px">
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Add Policy'}</button>
          <button type="button" class="btn btn-secondary" id="btn-cancel-form">Cancel</button>
        </div>
      </form>
    </div>`;

  overlay.classList.add('open');
  const monthSelect = document.getElementById('f-due-month');
  const preview = () => {
    const m = Number(monthSelect.value);
    const old = r && dueOf(r);
    const d = old && old.getMonth() === m ? old : autoDueDate(m);
    document.getElementById('due-preview').textContent = `Next premium: ${monthLabel(monthNo(d))}`;
  };
  monthSelect.addEventListener('change', preview);
  preview();
  sheet.querySelector('.sheet-close').addEventListener('click', closeSheet);
  document.getElementById('btn-cancel-form').addEventListener('click', closeSheet);
  document.getElementById('policy-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitForm();
  });

  // Focus first editable field
  setTimeout(() => {
    const first = isEdit ? document.getElementById('f-name') : document.getElementById('f-policy');
    if (!sheet.contains(document.activeElement)) first?.focus(); // never steal focus mid-typing
  }, 100);
}

function submitForm() {
  const policyNumber = document.getElementById('f-policy').value.trim();
  const name = document.getElementById('f-name').value.trim();
  const mode = document.getElementById('f-mode').value;
  const dobRaw = document.getElementById('f-dob').value;
  const phone = document.getElementById('f-phone').value.trim().replace(/\D/g, '');
  const dueMonth = Number(document.getElementById('f-due-month').value);

  if (!policyNumber) {
    showToast('Policy number is required', 'error');
    return;
  }
  if (!name) {
    showToast('Name is required', 'error');
    return;
  }
  if (phone.length !== 10) {
    showToast('Phone must be exactly 10 digits', 'error');
    return;
  }
  const dob = parseDate(dobRaw);
  if (!dob || dob > todayMidnight()) {
    showToast(dob ? 'Date of birth cannot be in the future' : 'Date of birth is missing or invalid', 'error');
    return;
  }
  const oldDue = editingId && dueOf(records.find((x) => x.id === editingId) || {});
  const dueDate = oldDue && oldDue.getMonth() === dueMonth ? oldDue : autoDueDate(dueMonth);

  if (!editingId) {
    // Duplicate check on create
    if (records.some((r) => String(r.policyNumber).toLowerCase() === policyNumber.toLowerCase())) {
      showToast('Policy number already exists', 'error');
      return;
    }
    records.push({
      id: uid(),
      policyNumber,
      name,
      mode,
      dob: formatDate(dob),
      phone,
      dueDate: formatDate(dueDate),
      dueDay: dueDate.getDate(),
      paid: false,
      updatedAt: Date.now()
    });
  } else {
    const idx = records.findIndex((r) => r.id === editingId);
    if (idx === -1) return;
    const sameDue = formatDate(dueDate) === records[idx].dueDate;
    records[idx] = {
      ...records[idx],
      dueDay: sameDue ? records[idx].dueDay || dueDate.getDate() : dueDate.getDate(),
      name,
      mode,
      dob: formatDate(dob),
      phone,
      dueDate: formatDate(dueDate),
      updatedAt: Date.now()
    };
  }

  saveRecords();
  closeSheet();
  showToast(editingId ? 'Policy updated' : 'Policy added', 'success');
  editingId = null;
  refreshCurrentView();
}

// ---------- ACTIONS ----------
function markPaid(id) {
  const idx = records.findIndex((r) => r.id === id);
  if (idx === -1) return;
  const r = records[idx];
  const paidFor = dueOf(r);
  if (paidFor) r.history = [...new Set([...(r.history || []), monthNo(paidFor)])];
  r.dueDate = advanceDueDate(r);
  r.paid = false; // new cycle starts unpaid
  r.updatedAt = Date.now();
  saveRecords();
  closeSheet();
  showToast('Marked paid — due date advanced', 'success');
  refreshCurrentView();
}

function confirmDelete(id) {
  const overlay = document.getElementById('overlay');
  const sheet = document.getElementById('sheet');
  sheet.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <h2>Delete Policy</h2>
      <button class="sheet-close" aria-label="Close">${icons.close}</button>
    </div>
    <div class="sheet-body">
      <div class="confirm-box">
        <p>This will permanently remove the policy, including from Google Drive at the next sync. This cannot be undone.</p>
        <div class="confirm-actions">
          <button class="btn btn-secondary" id="btn-cancel-del">Cancel</button>
          <button class="btn btn-danger" id="btn-confirm-del">Delete</button>
        </div>
      </div>
    </div>`;
  sheet.querySelector('.sheet-close').addEventListener('click', closeSheet);
  document.getElementById('btn-cancel-del').addEventListener('click', closeSheet);
  document.getElementById('btn-confirm-del').addEventListener('click', () => {
    deleted[id] = Date.now();
    records = records.filter((r) => r.id !== id);
    saveRecords();
    closeSheet();
    showToast('Policy deleted', 'success');
    refreshCurrentView();
  });
}

function confirmClearAll() {
  const overlay = document.getElementById('overlay');
  const sheet = document.getElementById('sheet');
  sheet.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <h2>Clear All Data</h2>
      <button class="sheet-close" aria-label="Close">${icons.close}</button>
    </div>
    <div class="sheet-body">
      <div class="confirm-box">
        <p>Delete every policy on this device? The next sync will also delete them from Google Drive. Export first if you want a backup.</p>
        <div class="confirm-actions">
          <button class="btn btn-secondary" id="btn-cancel-clear">Cancel</button>
          <button class="btn btn-danger" id="btn-confirm-clear">Clear All</button>
        </div>
      </div>
    </div>`;
  overlay.classList.add('open');
  sheet.querySelector('.sheet-close').addEventListener('click', closeSheet);
  document.getElementById('btn-cancel-clear').addEventListener('click', closeSheet);
  document.getElementById('btn-confirm-clear').addEventListener('click', () => {
    records.forEach((r) => { deleted[r.id] = Date.now(); });
    records = [];
    saveRecords();
    closeSheet();
    showToast('All data cleared', 'success');
    refreshCurrentView();
  });
}

function exportJSON() {
  const payload = {
    version: 1,
    updatedAt: Date.now(),
    records
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'lic-policies-export.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Exported', 'success');
}

/** Validate one imported record; throws the exact reason. */
function readImported(x) {
  if (!x || !String(x.policyNumber || '').trim()) throw new Error('policy number is missing');
  const dob = parseDate(x.dob);
  const due = parseDate(x.dueDate);
  const phone = String(x.phone || '').replace(/\D/g, '');
  if (!String(x.name || '').trim()) throw new Error('name is missing');
  if (!(x.mode in MODES)) throw new Error(`unknown mode "${x.mode}"`);
  if (!dob) throw new Error('date of birth is missing or invalid');
  if (!due) throw new Error('due date is missing or invalid');
  if (phone.length !== 10) throw new Error('phone must be exactly 10 digits');
  return {
    id: String(x.id || uid()), policyNumber: String(x.policyNumber).trim(), name: String(x.name).trim(),
    mode: x.mode, dob: formatDate(dob), phone, dueDate: formatDate(due),
    history: Array.isArray(x.history) ? x.history.filter(Number.isInteger) : [], paid: x.paid === true,
    updatedAt: Number(x.updatedAt) || Date.now()
  };
}

async function importJSON(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  e.target.value = '';
  try {
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : data?.records;
    if (!Array.isArray(list)) throw new Error('the file has no "records" list');
    const errors = [];
    const incoming = [];
    list.forEach((x, i) => {
      try { incoming.push(readImported(x)); }
      catch (err) { errors.push(`record ${i + 1}: ${err.message}`); }
    });
    // Importing a policy that was deleted earlier restores it
    incoming.forEach((r) => {
      if (deleted[r.id]) { delete deleted[r.id]; r.updatedAt = Date.now(); }
    });
    records = mergeData({ records, deleted }, { records: incoming }).records;
    saveRecords();
    refreshCurrentView();
    if (errors.length) showToast(`Imported ${incoming.length}, skipped ${errors.length}. First problem: ${errors[0]}`, 'error');
    else showToast(`Imported ${incoming.length} records`, 'success');
  } catch (err) {
    showToast(`Import failed: ${err.message}`, 'error');
  }
}

// ---------- GOOGLE DRIVE SYNC ----------
function loadToken() {
  try {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY));
    googleToken = t && t.expiresAt > Date.now() ? t.value : null;
  } catch {
    googleToken = null;
  }
}

function saveToken(value, expiresIn) {
  googleToken = value;
  if (value) localStorage.setItem(TOKEN_KEY, JSON.stringify({ value, expiresAt: Date.now() + (Number(expiresIn) - 60) * 1000 }));
  else localStorage.removeItem(TOKEN_KEY);
}

function signOutGoogle() {
  saveToken(null);
  showToast('Signed out of Google', 'success');
}

function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

function startGoogleAuth() {
  if (envError) return showToast(envError, 'error');
  const state = uid() + uid();
  sessionStorage.setItem(STATE_KEY, state);
  sessionStorage.setItem(PENDING_SYNC_KEY, '1');
  location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'token',
    scope: DRIVE_SCOPE,
    state
  }));
}

/** Read the result Google puts in the URL. Returns true if a sync should follow. */
function handleAuthReturn() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.has('access_token') && !p.has('error')) return false;
  history.replaceState(null, '', location.pathname + location.search);
  const expected = sessionStorage.getItem(STATE_KEY);
  const pending = sessionStorage.getItem(PENDING_SYNC_KEY);
  sessionStorage.removeItem(STATE_KEY);
  sessionStorage.removeItem(PENDING_SYNC_KEY);
  if (!expected || p.get('state') !== expected) {
    showToast('Google sign-in rejected: state did not match. Tap Sync again.', 'error');
  } else if (p.has('error')) {
    showToast(`Google sign-in failed: ${p.get('error_description') || p.get('error')}`, 'error');
  } else {
    saveToken(p.get('access_token'), p.get('expires_in') || 3600);
    return !!pending;
  }
  return false;
}

/** All Google API calls go through here, so errors carry Google's own message. */
async function driveRequest(url, options = {}) {
  let res;
  try {
    res = await fetch(url.startsWith('http') ? url : `https://www.googleapis.com/drive/v3${url}`, {
      ...options,
      headers: { ...options.headers, Authorization: `Bearer ${googleToken}` }
    });
  } catch (err) {
    throw new Error(navigator.onLine ? `Could not reach Google Drive: ${err.message}` : 'You are offline. Changes are saved on this device.');
  }
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  const detail = body?.error?.message || res.statusText || 'no details';
  if (res.status === 401) {
    saveToken(null);
    throw new Error(`Sign-in expired, tap Sync again (401: ${detail})`);
  }
  throw new Error(`Google Drive error ${res.status}: ${detail}`);
}

async function findFiles(q) {
  const params = new URLSearchParams({ q: `${q} and trashed=false`, fields: 'files(id)', orderBy: 'modifiedTime desc' });
  return (await (await driveRequest(`/files?${params}`)).json()).files || [];
}

async function findOrCreateFolder() {
  const mime = 'application/vnd.google-apps.folder';
  const [found] = await findFiles(`name='${DRIVE_FOLDER}' and mimeType='${mime}'`);
  if (found) return found.id;
  const res = await driveRequest('/files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: DRIVE_FOLDER, mimeType: mime })
  });
  return (await res.json()).id;
}

async function createDriveFile(folderId) {
  const res = await driveRequest('/files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: DRIVE_FILE, parents: [folderId], mimeType: 'application/json' })
  });
  return (await res.json()).id;
}

/** Newest version of each policy wins; deletions beat older edits. */
function mergeData(local, remote) {
  const gone = { ...local.deleted };
  for (const [id, t] of Object.entries(remote.deleted || {})) gone[id] = Math.max(t, gone[id] || 0);
  const newer = (a, b) => (b.updatedAt || 0) > (a.updatedAt || 0) ? b : a;
  const byId = new Map();
  for (const r of [...local.records, ...remote.records]) {
    if (!r || !r.id) continue;
    byId.set(r.id, byId.has(r.id) ? newer(byId.get(r.id), r) : r);
  }
  const byNumber = new Map();
  for (const r of byId.values()) {
    if (gone[r.id] >= (r.updatedAt || 0)) continue;
    const key = String(r.policyNumber).toLowerCase();
    const other = byNumber.get(key);
    if (!other) { byNumber.set(key, r); continue; }
    const keep = newer(other, r);
    gone[(keep === r ? other : r).id] = Date.now();
    byNumber.set(key, keep);
  }
  return { records: [...byNumber.values()], deleted: gone };
}

async function doSync({ interactive = true } = {}) {
  if (syncing) return;
  if (!navigator.onLine) {
    if (interactive) showToast('You are offline. Changes are saved on this device.', 'error');
    return;
  }
  loadToken();
  if (!googleToken) {
    if (interactive) startGoogleAuth();
    return;
  }
  syncing = true;
  try {
    showToast('Syncing…');
    const folderId = await findOrCreateFolder();
    let [file] = await findFiles(`name='${DRIVE_FILE}' and '${folderId}' in parents`);
    // Older versions could leave data.json outside the folder
    if (!file) [file] = await findFiles(`name='${DRIVE_FILE}'`);
    let remote = { records: [] };
    if (file) {
      const text = await (await driveRequest(`/files/${file.id}?alt=media`)).text();
      if (text.trim()) {
        try { remote = JSON.parse(text); }
        catch (err) { throw new Error(`The Drive file is damaged and was not overwritten: ${err.message}`); }
        if (!Array.isArray(remote?.records)) throw new Error('The Drive file has no "records" list and was not overwritten');
      }
    }
    const merged = mergeData({ records, deleted }, remote);
    records = merged.records;
    deleted = merged.deleted;
    saveRecords();
    refreshCurrentView();

    const id = file ? file.id : await createDriveFile(folderId);
    await driveRequest(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, updatedAt: Date.now(), ...merged })
    });
    showToast('Synced with Google Drive', 'success');
  } catch (err) {
    console.error(err);
    showToast(err.message, 'error');
  } finally {
    syncing = false;
  }
}

// ---------- NAVIGATION ----------
function switchView(name) {
  if (name === 'add') {
    openForm(null);
    return;
  }
  currentView = name;
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  document.getElementById(`view-${name}`)?.classList.add('active');

  // Update nav active states
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.classList.toggle('active', item.dataset.nav === name);
  });
  document.querySelectorAll('.sidebar-nav-item').forEach((item) => {
    item.classList.toggle('active', item.dataset.nav === name);
  });

  // Title
  const titles = { home: 'Home', search: 'Search', data: 'Data', settings: 'Settings' };
  const titleEl = document.getElementById('page-title');
  if (titleEl) {
    titleEl.innerHTML = `<span key="${name}">${titles[name] || name}</span>`;
  }

  refreshCurrentView();
  const view = document.getElementById(`view-${name}`);
  view.classList.add('enter');
  setTimeout(() => view.classList.remove('enter'), 600);
  window.scrollTo(0, 0);
  if (name === 'search') document.getElementById('search-input').focus();
}

function refreshCurrentView() {
  // Recompute statuses implicitly by re-rendering
  switch (currentView) {
    case 'home': renderHome(); break;
    case 'search': renderSearch(); break;
    case 'data': renderData(); break;
    case 'settings': renderSettings(); break;
  }
}

// ---------- MIDNIGHT TIMER ----------
function scheduleMidnightRefresh() {
  if (midnightTimer) clearTimeout(midnightTimer);
  const now = new Date();
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  const ms = next - now;
  midnightTimer = setTimeout(() => {
    refreshCurrentView();
    scheduleMidnightRefresh();
  }, ms + 500);
}

// ---------- INIT ----------
/** Rubber-band pull at the top and bottom edges. iOS already does this itself. */
function enableElasticScroll() {
  if (!matchMedia('(pointer: coarse)').matches || CSS.supports('-webkit-touch-callout', 'none') ||
      matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.documentElement.classList.add('elastic');
  const main = document.querySelector('.main');
  let startY = null;
  addEventListener('touchstart', (e) => {
    startY = e.touches.length === 1 && !e.target.closest('.overlay, .bottom-nav') ? e.touches[0].clientY : null;
    main.style.transition = 'none';
  }, { passive: true });
  addEventListener('touchmove', (e) => {
    if (startY === null) return;
    const dy = e.touches[0].clientY - startY;
    const atTop = scrollY <= 0;
    const atBottom = scrollY + innerHeight >= document.documentElement.scrollHeight - 1;
    const pulling = (dy > 0 && atTop) || (dy < 0 && atBottom);
    main.style.transform = pulling ? `translateY(${Math.sign(dy) * Math.pow(Math.abs(dy), 0.75)}px)` : '';
  }, { passive: true });
  const release = () => {
    startY = null;
    main.style.transition = 'transform 450ms cubic-bezier(0.22, 1.4, 0.36, 1)';
    main.style.transform = '';
  };
  addEventListener('touchend', release);
  addEventListener('touchcancel', release);
}

function init() {
  enableElasticScroll();
  applyTheme(getPreferredTheme()); // first, to avoid a flash of the wrong theme
  loadRecords();
  loadToken();
  document.querySelector('.sidebar-footer').textContent = `v${APP_VERSION}`;
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (getPreferredTheme() === 'auto') applyTheme('auto');
  });

  // One set of listeners for every card and section header
  const main = document.querySelector('.main');
  const activate = (e) => {
    const card = e.target.closest('.policy-card');
    if (card) return openDetail(card.dataset.id);
    const section = e.target.closest('.section-header')?.parentElement;
    if (section) {
      const name = section.dataset.section;
      section.classList.toggle('collapsed') ? collapsed.add(name) : collapsed.delete(name);
    }
  };
  main.addEventListener('click', activate);
  main.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.policy-card, .section-header')) {
      e.preventDefault();
      activate(e);
    }
  });

  // Nav bindings
  document.querySelectorAll('[data-nav]').forEach((el) => {
    el.addEventListener('click', () => switchView(el.dataset.nav));
  });

  // Overlay backdrop / Escape
  const overlay = document.getElementById('overlay');
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
  });

  // Visibility change — recompute statuses
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshCurrentView();
  });

  scheduleMidnightRefresh();

  // Register service worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Initial view
  switchView('home');

  // Load config without delaying the first screen
  loadEnv().then(() => {
    const returning = handleAuthReturn();
    if (currentView === 'settings') renderSettings();
    if (!envError && (returning || googleToken)) doSync({ interactive: false });
  });
}

document.addEventListener('DOMContentLoaded', init);
