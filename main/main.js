'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, nativeTheme } = require('electron');
const path = require('path');
const store = require('./store');
const oauth = require('./oauth');
const google = require('./google');
const sync = require('./sync');
const widgets = require('./widgets');
const demo = require('./demo');
const { appIcon, trayIcon } = require('./icon');
const logger = require('./log');

const IS_DEMO = process.argv.includes('--demo');
const START_HIDDEN = process.argv.includes('--hidden');
const SMOKE = process.argv.includes('--smoke');

logger.boot(`main start argv=${JSON.stringify(process.argv.slice(1))} cwd=${process.cwd()} exec=${process.execPath} packaged=${app.isPackaged}`);

// A dead stdout/stderr pipe (e.g. the launching terminal closed) must never
// crash the app: console.log would otherwise throw EPIPE from a timer and
// Electron pops a "JavaScript error" dialog.
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', () => {});
}
process.on('uncaughtException', (err) => {
  if (err && err.code === 'EPIPE') return;
  try { logger.log('uncaught exception:', err.stack || String(err)); } catch {}
});

let mainWin = null;
let tray = null;
let quitting = false;

// Demo/smoke runs get an isolated profile and may coexist with the real app.
// SMOKE_REAL=1 lets a smoke run capture the real profile (diagnostics).
if (IS_DEMO || (SMOKE && !process.env.SMOKE_REAL)) {
  app.setPath('userData', path.join(require('os').tmpdir(), 'lumina-demo-data'));
} else {
  // Same profile in dev and packaged builds, so installing keeps all sign-ins.
  app.setPath('userData', path.join(app.getPath('appData'), 'lumina-calendar'));
}
logger.boot(`userData=${app.getPath('userData')}`);
if (!IS_DEMO && !SMOKE && !app.requestSingleInstanceLock()) {
  logger.boot('single-instance lock DENIED — another instance is running, quitting');
  app.quit();
} else {
  logger.boot('single-instance lock acquired');
  app.on('second-instance', () => {
    logger.boot('second-instance signal received — showing existing window');
    showMainWindow();
  });
}

app.setAppUserModelId('eco.regenesis.luminacalendar');

function showMainWindow() {
  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
    return mainWin;
  }
  return createMainWindow();
}

// The first capture of a window that is covered by another returns a stale
// frame, but it makes the window paint a current one.
async function snapshot(win) {
  await win.webContents.capturePage();
  await new Promise((r) => setTimeout(r, 300));
  return win.webContents.capturePage();
}

const themeBg = () => (nativeTheme.shouldUseDarkColors ? '#16181f' : '#f2f3f8');

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 860,
    minHeight: 560,
    show: false,
    icon: appIcon(),
    backgroundColor: themeBg(),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: themeBg(),
      symbolColor: nativeTheme.shouldUseDarkColors ? '#e8eaf2' : '#3a3f52',
      height: 42,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWin.once('ready-to-show', () => {
    if (!START_HIDDEN) mainWin.show();
  });
  // Close hides to tray; app keeps syncing the widget.
  mainWin.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      mainWin.hide();
    }
  });
  mainWin.on('closed', () => { mainWin = null; });

  nativeTheme.on('updated', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.setBackgroundColor(themeBg());
        mainWin.setTitleBarOverlay({
          color: themeBg(),
          symbolColor: nativeTheme.shouldUseDarkColors ? '#e8eaf2' : '#3a3f52',
          height: 42,
        });
      } catch {}
    }
  });

  if (SMOKE) {
    mainWin.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const view = process.env.SMOKE_VIEW;
          if (view) {
            await mainWin.webContents.executeJavaScript(
              `document.querySelector('#view-switcher [data-view="${view}"]')?.click()`);
            await new Promise((r) => setTimeout(r, 900));
          }
          if (process.env.SMOKE_JS) {
            await mainWin.webContents.executeJavaScript(process.env.SMOKE_JS);
            await new Promise((r) => setTimeout(r, 1200));
          }
          const img = await snapshot(mainWin);
          const out = process.env.SMOKE_OUT || path.join(app.getPath('temp'), 'lumina-smoke.png');
          require('fs').writeFileSync(out, img.toPNG());
          console.log('SMOKE_SAVED', out);
          const w = widgets.getWindow() || widgets.createWidget();
          await new Promise((r) => setTimeout(r, 1800));
          const wimg = await snapshot(w);
          const wout = out.replace(/\.png$/, '-widget.png');
          require('fs').writeFileSync(wout, wimg.toPNG());
          console.log('SMOKE_SAVED', wout);
        } catch (e) {
          console.error('SMOKE_FAILED', e);
        }
        quitting = true;
        app.quit();
      }, 2500);
    });
  }
  return mainWin;
}

function buildTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip('Lumina Calendar');
  const rebuild = () => {
    const cfg = store.get();
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Lumina Calendar', click: () => showMainWindow() },
      { label: 'Refresh now', click: () => sync.refreshNow() },
      { type: 'separator' },
      {
        label: 'Desktop widget',
        type: 'checkbox',
        checked: cfg.widgetEnabled,
        click: (item) => { widgets.setEnabled(item.checked); rebuild(); },
      },
      {
        label: 'Launch at startup',
        type: 'checkbox',
        checked: cfg.launchAtStartup,
        click: (item) => { setLaunchAtStartup(item.checked); rebuild(); },
      },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ]));
  };
  rebuild();
  tray.on('double-click', () => showMainWindow());
}

function setLaunchAtStartup(enabled) {
  store.set({ launchAtStartup: !!enabled });
  applyLoginItem();
}

// Re-asserted on every startup so the registry entry always matches the
// saved setting (it can be lost to system cleanups or virtualized writes).
function applyLoginItem() {
  if (!app.isPackaged || IS_DEMO || SMOKE) return; // never register dev/demo runs
  const enabled = !!store.get().launchAtStartup;
  app.setLoginItemSettings({
    openAtLogin: enabled,
    args: ['--hidden'],
  });
  const actual = app.getLoginItemSettings({ args: ['--hidden'] });
  logger.boot(`login item asserted: want=${enabled} registered=${actual.openAtLogin}`);
}

function broadcastDataChanged() {
  for (const wc of require('electron').webContents.getAllWebContents()) {
    try { wc.send('data-changed'); } catch {}
  }
}

// End a recurring series just before `instanceStart` (RFC 5545 UNTIL).
function setRuleUntil(rrule, instanceStart, allDay) {
  const cleaned = rrule
    .replace(/;?UNTIL=[^;]*/i, '')
    .replace(/;?COUNT=\d+/i, '');
  let until;
  if (allDay) {
    const d = new Date(`${instanceStart}T00:00:00`);
    d.setDate(d.getDate() - 1);
    until = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  } else {
    const t = new Date(new Date(instanceStart).getTime() - 1000);
    until = t.toISOString().replace(/[-:]|\.\d{3}/g, '');
  }
  return `${cleaned};UNTIL=${until}`;
}

// ---- IPC ----
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, arg) => {
    try {
      return { ok: true, data: await fn(arg, event) };
    } catch (err) {
      logger.log(`[ipc:${channel}] ${err.message || err}`);
      return { ok: false, error: err.message || String(err) };
    }
  });
}

function registerIpc() {
  handle('state:get', async () => {
    const cfg = store.get();
    return {
      demo: IS_DEMO,
      degraded: store.isDegraded(),
      hasCredentials: IS_DEMO || (!!cfg.clientId && !!store.getClientSecret()),
      accounts: IS_DEMO ? demo.accounts() : cfg.accounts,
      clientId: cfg.clientId,
      widgetEnabled: cfg.widgetEnabled,
      widgetSections: cfg.widgetSections,
      widgetShow: cfg.widgetShow,
      launchAtStartup: cfg.launchAtStartup,
      weekStart: cfg.weekStart,
      savedContacts: cfg.savedContacts,
      calendars: await sync.getCalendars().catch(() => []),
    };
  });

  handle('creds:set', async ({ clientId, clientSecret }) => {
    store.set({ clientId: (clientId || '').trim() });
    // leaving the secret blank keeps the previously saved one; when provided it
    // goes straight into encrypted storage, never touching config.json
    if (clientSecret) await store.setClientSecret(clientSecret.trim());
    return true;
  });

  handle('account:add', async () => {
    const cfg = store.get();
    const clientSecret = store.getClientSecret();
    if (!cfg.clientId || !clientSecret) {
      throw new Error('Add your Google OAuth Client ID and Secret in Settings first.');
    }
    const result = await oauth.authorize(cfg.clientId, clientSecret);
    const { email, name, picture, ...tokens } = result;
    await store.setTokens(email, tokens);
    const accounts = cfg.accounts.filter((a) => a.email !== email);
    accounts.push({ email, name, picture });
    store.set({ accounts });
    await sync.refreshNow();
    return { email, name };
  });

  handle('account:remove', async (email) => {
    const cfg = store.get();
    store.set({ accounts: cfg.accounts.filter((a) => a.email !== email) });
    await store.deleteTokens(email);
    await sync.refreshNow();
    return true;
  });

  handle('calendars:list', ({ force } = {}) => sync.getCalendars(!!force));

  handle('calendar:priority', ({ accountEmail, calendarId, priority }) => {
    store.setCalendarPriority(accountEmail, calendarId, Number(priority) || 1);
    sync.invalidate();
    broadcastDataChanged();
    return true;
  });

  handle('calendar:visibility', ({ accountEmail, calendarId, visible }) => {
    store.setCalendarVisibility(accountEmail, calendarId, visible);
    sync.invalidate();
    broadcastDataChanged();
    return true;
  });

  handle('items:get', (p) => sync.getItems(p || {}));

  handle('event:create', async ({ accountEmail, calendarId, resource, opts }) => {
    const created = await google.insertEvent(accountEmail, calendarId, resource, opts || {});
    sync.invalidate();
    broadcastDataChanged();
    return created;
  });

  handle('event:update', async ({ accountEmail, calendarId, eventId, patch, opts }) => {
    const updated = await google.patchEvent(accountEmail, calendarId, eventId, patch, opts || {});
    sync.invalidate();
    broadcastDataChanged();
    return updated;
  });

  // Save edits AND move the event to another calendar. Same account uses
  // Google's native move; another account has no move API, so it's a
  // create-copy-then-delete.
  handle('event:move', async ({ from, to, patch, opts }) => {
    const o = opts || {};
    if (from.accountEmail === to.accountEmail) {
      await google.patchEvent(from.accountEmail, from.calendarId, from.eventId, patch, o);
      await google.moveEvent(from.accountEmail, from.calendarId, from.eventId, to.calendarId, o);
    } else {
      // strip the explicit nulls the editor adds for PATCH semantics —
      // they're invalid on an insert
      const resource = JSON.parse(JSON.stringify(patch, (k, v) => (v === null ? undefined : v)));
      await google.insertEvent(to.accountEmail, to.calendarId, resource, o);
      await google.deleteEvent(from.accountEmail, from.calendarId, from.eventId, {});
    }
    sync.invalidate();
    broadcastDataChanged();
    return true;
  });

  handle('freebusy:query', (p) => sync.meetWithSchedule(p));

  // priority for locked event types (birthday, out-of-office, Gmail events):
  // Google rejects extendedProperties on them, so it lives in local config
  handle('priority:set-local', ({ accountEmail, calendarId, eventId, priority }) => {
    store.setLocalPriority(accountEmail, calendarId, eventId, Number(priority) || 1);
    sync.invalidate();
    broadcastDataChanged();
    return true;
  });

  handle('contacts:add', ({ email, name }) => {
    const cfg = store.get();
    const cleaned = (email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) throw new Error('Enter a valid email address.');
    const contacts = cfg.savedContacts.filter((c) => c.email !== cleaned);
    contacts.push({ email: cleaned, name: (name || '').trim() });
    contacts.sort((a, b) => a.email.localeCompare(b.email));
    store.set({ savedContacts: contacts });
    return contacts;
  });

  handle('contacts:remove', (email) => {
    const cfg = store.get();
    const contacts = cfg.savedContacts.filter((c) => c.email !== email);
    store.set({ savedContacts: contacts });
    return contacts;
  });

  // scope: 'single' | 'following' | 'all' (recurring); plain delete otherwise.
  // sendUpdates: 'all' emails a cancellation to guests, 'none'/omitted stays silent.
  handle('event:delete', async ({ accountEmail, calendarId, eventId, scope, recurringEventId, instanceStart, allDay, sendUpdates }) => {
    const opts = sendUpdates ? { sendUpdates } : {};
    if (scope === 'all' && recurringEventId) {
      await google.deleteEvent(accountEmail, calendarId, recurringEventId, opts);
    } else if (scope === 'following' && recurringEventId) {
      const master = await google.getEvent(accountEmail, calendarId, recurringEventId);
      const recurrence = (master.recurrence || []).map((r) =>
        r.startsWith('RRULE:') ? setRuleUntil(r, instanceStart, allDay) : r);
      if (!recurrence.some((r) => r.startsWith('RRULE:'))) {
        throw new Error('Could not update the recurrence rule for this series.');
      }
      await google.patchEvent(accountEmail, calendarId, recurringEventId, { recurrence }, opts);
    } else {
      await google.deleteEvent(accountEmail, calendarId, eventId, opts);
    }
    sync.invalidate();
    broadcastDataChanged();
    return true;
  });

  handle('tasklists:get', () => sync.getTaskLists());

  handle('task:create', async ({ accountEmail, tasklistId, resource }) => {
    const created = await google.insertTask(accountEmail, tasklistId, resource);
    sync.invalidate();
    broadcastDataChanged();
    return created;
  });

  handle('task:toggle', async ({ accountEmail, tasklistId, taskId, completed }) => {
    const patch = completed
      ? { status: 'completed' }
      : { status: 'needsAction', completed: null };
    const updated = await google.patchTask(accountEmail, tasklistId, taskId, patch);
    sync.invalidate();
    broadcastDataChanged();
    return updated;
  });

  handle('task:delete', async ({ accountEmail, tasklistId, taskId }) => {
    await google.deleteTask(accountEmail, tasklistId, taskId);
    sync.invalidate();
    broadcastDataChanged();
    return true;
  });

  handle('widget:set-enabled', (enabled) => {
    widgets.setEnabled(enabled);
    return true;
  });

  handle('widget:get-options', () => {
    const { widgetSections, widgetShow, widgetTaskList } = store.get();
    return { widgetSections, widgetShow, widgetTaskList };
  });

  handle('widget:set-options', ({ sections, show, taskList }) => {
    const patch = {};
    if (sections) patch.widgetSections = { ...store.get().widgetSections, ...sections };
    if (show) patch.widgetShow = show;
    if (taskList) patch.widgetTaskList = taskList;
    store.set(patch);
    broadcastDataChanged();
    return true;
  });

  handle('settings:launch-at-startup', (enabled) => {
    setLaunchAtStartup(enabled);
    return true;
  });

  handle('sync:refresh', () => sync.refreshNow());

  handle('app:open-main', () => { showMainWindow(); return true; });

  handle('external:open', (url) => {
    if (typeof url === 'string' && /^(https?:\/\/|mailto:)/i.test(url)) shell.openExternal(url);
    return true;
  });
}

app.whenReady().then(async () => {
  logger.boot('whenReady fired');
  await store.init();
  logger.boot(`store.init done: accounts=${store.get().accounts.length} degraded=${store.isDegraded()}`);
  if (!store.isDegraded()) applyLoginItem();
  // login-time EFS race: when the real config becomes readable, reload live
  store.onRecovered(() => {
    applyLoginItem();
    if (store.get().widgetEnabled) widgets.createWidget();
    sync.refreshNow();
  });
  registerIpc();
  sync.setBroadcast(broadcastDataChanged);
  sync.startTimer();
  buildTray();
  createMainWindow();
  if (store.get().widgetEnabled && !SMOKE) widgets.createWidget();
});

app.on('before-quit', () => { quitting = true; });

// Keep running in the tray when all windows are closed.
app.on('window-all-closed', () => {
  if (quitting) app.quit();
});

app.on('activate', () => showMainWindow());
