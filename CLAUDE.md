# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Lumina Calendar is a Windows-only Electron app: a multi-account Google Calendar and Google Tasks client with a tray icon and a desktop widget. It is plain JavaScript with no bundler, TypeScript or UI framework. `koffi` is the only runtime dependency.

## Commands

```bash
npm install
npm start               # real profile
npm start -- --demo     # sample data, isolated temp profile, no Google account needed
npm run dist            # build/icon.ico + NSIS installer in dist/
```

There is no test suite or linter. The only automated check is the `--smoke` flag, which loads the app, screenshots the main window and the widget, then quits. In PowerShell:

```powershell
$env:SMOKE_OUT  = "<abs path>\shot.png"   # the widget is saved as shot-widget.png
$env:SMOKE_VIEW = "week"                  # month | week | day | agenda; optional
$env:SMOKE_JS   = "document.querySelectorAll('.month-cell')[10].click()"  # optional, runs after the view switch
npx electron . --demo --smoke
```

Success prints `SMOKE_SAVED` twice. A renderer error does not fail the run, so look at the images.

- `--smoke` without `--demo` shows first-run onboarding on an empty temp profile. Adding `SMOKE_REAL=1` uses the real profile and shows the user's private calendar.
- Demo mode only fakes reads. Creating, editing or deleting in demo reaches `google.js` and fails with "not signed in", so write paths can only be tested against a real account.
- The dev build and the installed app share one profile and one single-instance lock. `npm start` just focuses the installed app if that is running.
- Demo events are dated relative to today. New event fields must be added to `main/demo.js` as well as `normalizeEvent`.

### Build problems on the author's machine

If electron-builder fails with "cannot move the file to a different disk drive" or a file-encryption error, point its cache at the project drive:

```powershell
$env:ELECTRON_BUILDER_CACHE = "A:\Calendar\.ebcache"; npm run dist
```

`electronDist` in `package.json` exists for the same reason. Electron no longer downloads itself during `npm install`, so `dist` runs `install-electron` first. The `overrides` block forces patched versions of packages that electron-builder pins to vulnerable ones. Remove an entry once electron-builder ships a fixed version.

### Running the real app from an agent shell

An agent's shell may see a virtualized copy of `%APPDATA%` and the registry. This once left the user's sign-in saved where only the agent could see it, which looked like repeated data loss. Launch the installed app through Explorer, then check `%TEMP%\lumina-boot.log`, which records the profile path, lock, config read and autostart result of every launch:

```powershell
explorer.exe "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Lumina Calendar.lnk"
```

Other errors go to `%APPDATA%\lumina-calendar\lumina.log`.

## Architecture

**Processes.** `main/` is CommonJS and owns all network access to Google, all storage and all OS integration. `renderer/` is native ES modules, with two pages (`index.html` and `widget.html`) sharing one preload and `js/api.js`. The exception is location suggestions, which `renderer/js/suggest.js` fetches from OpenStreetMap. Any new renderer host must be added to the CSP in the HTML page.

**Adding an IPC call takes three edits:** `handle('channel', fn)` in `main/main.js`, a method in `main/preload.js`, and a method in `renderer/js/api.js`. `handle` wraps results as `{ok, data|error}`, and `api.js` unwraps them and throws on error.

**Data flow.** Renderer calls `items:get` with a date range, then `sync.getItems` fetches the visible calendars and all tasks through `google.js`. `sync.js` caches events in whole-month buckets for 5 minutes and flattens Google's format in `normalizeEvent`, so the UI never sees raw API objects. After any write, a handler must call `sync.invalidate()` and `broadcastDataChanged()`. Both windows then re-request their own data. A 5-minute timer does the same, which is how changes made in Google Calendar arrive.

**Rendering.** `renderer/js/app.js` holds the single mutable `state` object. Each view is a function that rebuilds `#view` from scratch and receives its callbacks through `ctx`. `loadItems` renders at once with stale data, then again when data arrives, and uses `loadSeq` to drop superseded responses. `app.js` and `modals.js`/`settings.js`/`suggest.js` import each other, so do not use `state` at module top level in those files.

**Partial failure is reported, not hidden.** `getItems` returns an `errors` array alongside whatever loaded. The main window shows a banner and both windows retry every 15 seconds. Keep this: an empty calendar with no message looks like data loss. Permanent Tasks errors, such as an account with Google Tasks disabled, are only logged, because retrying them would show a warning forever.

**Storage** (`main/store.js`). `config.json` holds settings. `tokens.dat` is encrypted with the async `safeStorage` API and holds OAuth tokens per email plus the client secret under `__credentials`. It is decrypted once in `store.init()` and kept in memory, so token getters are synchronous, while setters return a promise that resolves once the file is saved. Read the secret with `store.getClientSecret()`, never from config. If a file exists but cannot be read, the store goes into degraded mode, which blocks saves so defaults cannot overwrite real data. `writeFileAtomic` falls back to copying because renames fail with `EXDEV` on some setups.

**Widget** (`main/widgets.js`). It must never cover other apps. It calls `SetWindowPos(HWND_BOTTOM)` through `koffi` on show, focus and move. Its sections and contents are set in the main window's Settings and stored as `widgetSections` and `widgetShow`. Like `app.js`, `widget.js` drops superseded responses with its own `loadSeq`.

## Domain rules

- **Priority (1 to 4)** resolves as local override, then the event's `extendedProperties.private.luminaPriority`, then the calendar default, then 1. The level sets how many days ahead the widget shows an event (0, 1, 7, 30; see `renderer/js/priority.js`). Google rejects custom properties on birthdays and other special event types, so those and read-only calendars use `localPriorities` in config (`usesLocalPriority()` decides).
- **"Meet with"** tries each account for the person's full events, then falls back to free/busy blocks. Those events carry `overlay: true` and are read-only. Meetings shared with the user appear twice on purpose.
- **Google PATCH merges nested objects.** Switching between all-day and timed must send the unused `date` or `dateTime` as `null`. A field left `undefined` keeps its old value, so send `''` to clear text.
- **All-day end dates are exclusive** in Google's API and in item objects. The editor converts to and from inclusive dates. Parse all-day dates with `parseWhen` in `dates.js`, because `new Date('YYYY-MM-DD')` is UTC.
- **Guest emails** are only sent when `sendUpdates` is passed.
- **Moving an event** uses Google's move endpoint within an account. Between accounts it is a copy followed by a delete, and the Meet link is lost.

## Conventions

- Escape user and Google text with `esc()` in templates, or set `textContent`. Event descriptions are untrusted HTML and go through `renderHtml()` in `richText.js`, never `innerHTML`. Task notes are plain text and use `linkify()`.
- Use `dialogs.js` instead of `confirm`/`prompt`, and `toast()` for messages.
- Colors are solid by the user's choice. Do not bring back acrylic, blur or translucent surfaces. Use the CSS variables in `styles.css` and `widget.css`, which define light and dark themes separately, and `textOn()` for text on calendar colors.
- `README.md` is public and must not contain em dashes. Its screenshots must come from `--demo`, never from real calendars.
- The license is custom: users may modify their own copy for personal use, but nobody may redistribute it, modified or not. Outside code contributions are not accepted. Do not describe the project as open source.
