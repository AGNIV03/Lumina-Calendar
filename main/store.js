'use strict';
// Config + encrypted token storage in the Electron userData directory.
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const logger = require('./log');

const DEFAULTS = {
  clientId: '',
  clientSecret: '', // legacy plaintext location — migrated into encrypted tokens.dat on startup, never saved back
  accounts: [],        // [{ email, name, picture }]
  visibility: {},      // { "email::calendarId": bool } overrides
  widgetEnabled: true,
  widgetBounds: null,  // { x, y }
  widgetSections: { today: true, overdue: true, upcoming: true, undated: false },
  widgetShow: 'all',   // all | events | tasks
  widgetTaskList: '',  // "email::listId" last used by the widget's quick add
  savedContacts: [],   // [{ email, name }] pinned "Meet with" people
  localPriorities: {}, // { "email::calId::eventId": 1-4 } for events Google won't let us tag (birthdays etc.)
  calendarPriorities: {}, // { "email::calId": 2-4 } default priority for every event in a calendar
  cachedCalendars: [],    // last successfully fetched calendar list (offline fallback)
  launchAtStartup: false,
  weekStart: 1,        // 1 = Monday, 0 = Sunday
};

let dir = null;
let configPath = null;
let tokensPath = null;
let config = null;

// Degraded mode: the config/token files exist but could not be read — on
// EFS-encrypted profiles this happens when the app auto-starts at login
// before Windows has loaded the user's encryption keys. While degraded we
// block every save (so an empty in-memory config can never clobber the real
// file) and keep retrying the read until it succeeds.
let configDegraded = false;
let tokensDegraded = false;
let onRecoveredFn = null;

let tokens = {};                     // decrypted contents of tokens.dat
let tokenWrites = Promise.resolve(); // tail of the save queue, so writes never overlap

function onRecovered(fn) { onRecoveredFn = fn; }
function isDegraded() { return configDegraded || tokensDegraded; }

function scheduleRetry() {
  const timer = setInterval(async () => {
    if (configDegraded) {
      try {
        const loaded = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config = { ...DEFAULTS, ...loaded };
        configDegraded = false;
        logger.log(`config recovered after startup race: ${config.accounts.length} account(s)`);
      } catch { return; /* keys still not loaded — keep trying */ }
    }
    if (tokensDegraded) await loadTokens();
    if (isDegraded()) return;
    clearInterval(timer);
    await migrateSecretIfNeeded();
    try { onRecoveredFn?.(); } catch {}
  }, 5000);
}

async function init() {
  dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  logger.init(dir);
  configPath = path.join(dir, 'config.json');
  tokensPath = path.join(dir, 'tokens.dat');
  let loaded = null;
  try {
    loaded = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    logger.boot(`config read OK (${JSON.stringify(loaded.accounts?.length)} accounts)`);
  } catch (e1) {
    logger.boot(`config read FAILED: code=${e1.code} ${e1.message}`);
    // main file unreadable — a stranded .tmp from an interrupted save may
    // hold the newest good copy
    try {
      loaded = JSON.parse(fs.readFileSync(`${configPath}.tmp`, 'utf8'));
      logger.log('config.json unreadable, recovered from config.json.tmp');
    } catch {
      let exists = true;
      try { exists = fs.existsSync(configPath); } catch {}
      if (exists) {
        // real data is there but unreadable (EFS keys not loaded yet at
        // login): run degraded, keep retrying, never save over it
        configDegraded = true;
        logger.log('config.json exists but is unreadable — degraded start, retrying:', e1.message);
      }
    }
  }
  config = { ...DEFAULTS, ...(loaded || {}) };
  logger.log(`store loaded: ${config.accounts.length} account(s), creds=${!!config.clientId}${configDegraded ? ' (DEGRADED)' : ''}`);
  await loadTokens();
  if (isDegraded()) scheduleRetry();
  // move any plaintext secret into encrypted storage as early as safely possible
  await migrateSecretIfNeeded();
  // clean up stranded temp files from interrupted saves
  if (!isDegraded()) {
    for (const f of [`${configPath}.tmp`, `${tokensPath}.tmp`]) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
}

// Safest-possible write: temp file + rename when the OS allows it. Some
// Windows setups (EFS-encrypted profiles) reject even same-folder renames
// with EXDEV, so fall back to copy+delete, then to a plain direct write.
// This must never throw for a recoverable reason — a failed save must not
// take down callers like the token-refresh path.
function writeFileAtomic(file, data) {
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
    return;
  } catch (e) {
    logger.log(`atomic rename failed for ${path.basename(file)} (${e.code}), using fallback`);
  }
  try {
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
    return;
  } catch {}
  fs.writeFileSync(file, data);
  try { fs.unlinkSync(tmp); } catch {}
}

function save() {
  if (configDegraded) {
    logger.log('config save SKIPPED: real file is unreadable (degraded start)');
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  // once migrated, the secret lives encrypted in tokens.dat — drop the empty
  // legacy field; until migration succeeds keep it so it can't be lost
  const out = { ...config };
  if (!out.clientSecret) delete out.clientSecret;
  writeFileAtomic(configPath, JSON.stringify(out, null, 2));
}

function get() {
  return config;
}

function set(patch) {
  Object.assign(config, patch);
  save();
}

async function loadTokens() {
  let raw;
  try {
    raw = fs.readFileSync(tokensPath);
  } catch (e) {
    if (e.code === 'ENOENT') { tokensDegraded = false; return; } // nothing saved yet
    raw = null;
    noteTokensUnreadable(e);
  }
  if (!raw) return;
  try {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(raw);
    tokens = JSON.parse(result);
    if (tokensDegraded) logger.log('tokens recovered after startup race');
    tokensDegraded = false;
    if (shouldReEncrypt) saveTokens().catch(() => {});
  } catch (e) {
    noteTokensUnreadable(e);
  }
}

function noteTokensUnreadable(e) {
  if (!tokensDegraded) logger.log('tokens.dat exists but is unreadable — degraded, will retry:', e.message);
  tokensDegraded = true;
}

// Resolves once the current tokens are on disk; rejects if they could not be saved.
function saveTokens() {
  const write = async () => {
    if (tokensDegraded) throw new Error('saved sign-ins are unreadable (degraded start)');
    const data = await safeStorage.encryptStringAsync(JSON.stringify(tokens));
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(tokensPath, data);
  };
  const done = tokenWrites.then(write);
  tokenWrites = done.catch((e) => logger.log('token save failed:', e.message));
  return done;
}

// The OAuth client secret is stored under a reserved key inside the encrypted
// tokens.dat ("__credentials" can never collide with an account email).
const CREDS_KEY = '__credentials';

function getClientSecret() {
  // legacy fallback: config still holds the plaintext secret until migration succeeds
  return config.clientSecret || tokens[CREDS_KEY]?.clientSecret || '';
}

function setClientSecret(secret) {
  tokens[CREDS_KEY] = { ...tokens[CREDS_KEY], clientSecret: secret };
  return saveTokens();
}

// One-time move of a plaintext secret out of config.json. The plaintext copy is
// dropped only after the encrypted one is safely on disk.
async function migrateSecretIfNeeded() {
  if (!config.clientSecret || isDegraded()) return;
  try {
    await setClientSecret(config.clientSecret);
    config.clientSecret = '';
    save();
    logger.log('client secret migrated from plaintext config.json into encrypted tokens.dat');
  } catch (e) {
    logger.log('client secret migration failed (will retry on next start):', e.message);
  }
}

function getTokens(email) {
  return tokens[email] || null;
}

function setTokens(email, tok) {
  tokens[email] = { ...tokens[email], ...tok };
  return saveTokens();
}

function deleteTokens(email) {
  delete tokens[email];
  return saveTokens();
}

// Effective visibility for a calendar entry from Google's calendarList.
function isCalendarVisible(email, cal) {
  const key = `${email}::${cal.id}`;
  if (key in config.visibility) return !!config.visibility[key];
  return cal.selected !== false;
}

function setCalendarVisibility(email, calendarId, visible) {
  config.visibility[`${email}::${calendarId}`] = !!visible;
  save();
}

function setLocalPriority(email, calendarId, eventId, priority) {
  const key = `${email}::${calendarId}::${eventId}`;
  if (!config.localPriorities) config.localPriorities = {};
  // store explicit 1s too — they override a calendar-level default
  if (priority >= 1 && priority <= 4) config.localPriorities[key] = priority;
  else delete config.localPriorities[key];
  save();
}

function getLocalPriority(email, calendarId, ev) {
  const lp = config.localPriorities || {};
  return lp[`${email}::${calendarId}::${ev.id}`]
    ?? (ev.recurringEventId ? lp[`${email}::${calendarId}::${ev.recurringEventId}`] : undefined);
}

function setCalendarPriority(email, calendarId, priority) {
  const key = `${email}::${calendarId}`;
  if (!config.calendarPriorities) config.calendarPriorities = {};
  if (priority > 1) config.calendarPriorities[key] = priority;
  else delete config.calendarPriorities[key]; // 1 = no default
  save();
}

function getCalendarPriority(email, calendarId) {
  return (config.calendarPriorities || {})[`${email}::${calendarId}`];
}

module.exports = {
  init, get, set,
  isDegraded, onRecovered,
  getClientSecret, setClientSecret,
  getTokens, setTokens, deleteTokens,
  isCalendarVisible, setCalendarVisibility,
  setLocalPriority, getLocalPriority,
  setCalendarPriority, getCalendarPriority,
};
