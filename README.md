# LIC Manager PWA

Offline-first Progressive Web App for tracking LIC insurance policies. Data lives in `localStorage` and can optionally sync across devices via a private Google Drive file.

**No backend. No frameworks. No CDN dependencies.**

## Files

| File | Purpose |
|------|---------|
| `index.html` | App shell |
| `styles.css` | Design tokens, themes, layout, nav animations |
| `app.js` | All logic (status machine, CRUD, sync, theme) |
| `.env` | Local config — put your Google Client ID here |
| `.env.example` | Template for `.env` |
| `manifest.json` | PWA manifest (installable) |
| `sw.js` | Service worker — offline app shell |

## Quick start

1. Serve the folder over **HTTPS** (or `localhost`). A static server is enough:
   ```bash
   npx serve .
   # or: python -m http.server 8080
   ```
2. Open the URL on a phone or desktop browser.
3. On Android Chrome / iOS Safari you should see an install prompt (or “Add to Home Screen”).

The app works fully offline after the first load. Sync is optional.

## Google Drive Sync setup (one-time)

Sync uses the **Google Drive API** with the narrow `drive.file` scope (only files the app creates).

### 1. Create a Google Cloud project

1. Go to [Google Cloud Console](https://console.cloud.google.com/).
2. Create a new project (or pick an existing one).
3. Enable **Google Drive API**:
   - APIs & Services → Library → search “Google Drive API” → Enable.

### 2. Create an OAuth 2.0 Client ID

1. APIs & Services → Credentials → **Create Credentials** → **OAuth client ID**.
2. If prompted, configure the OAuth consent screen:
   - User type: **External** (or Internal for Workspace).
   - App name: `LIC Manager`.
   - Scopes: add `https://www.googleapis.com/auth/drive.file`.
   - Test users: add your Google account while the app is in Testing status.
3. Application type: **Web application**.
4. Authorised JavaScript origins — add every origin you will use, e.g.:
   - `http://localhost:8080`
   - `https://your-domain.com`
5. Authorised redirect URI: copy the exact value shown at the bottom of the app's Settings screen.
6. Copy the **Client ID** (ends with `.apps.googleusercontent.com`).

### 3. Put the Client ID in `.env`

Copy the example file (if you only have the example) and edit `.env`:

```bash
cp .env.example .env
```

Then set:

```env
GOOGLE_CLIENT_ID=your-real-id.apps.googleusercontent.com
```

The app loads `./.env` at startup (no build step). Restart or hard-refresh after changing it.

> Web OAuth Client IDs are public by design (they live in the browser). Still avoid committing a production `.env` if your repo is public — use `.env.example` in git and keep the real value local, or inject it at deploy time.

### 4. Use Sync

- Tap **Sync** on Home, Data, or Settings.
- First time: Google sign-in page opens (redirect); grant Drive file access.
- The app creates a folder `LIC-Policies` and a file `data.json` (visible only to this app under `drive.file` scope).
- Later taps merge remote + local by record `id` using `updatedAt` (last-write-wins per policy), then push the result back.

Token and its expiry are stored in `localStorage`. Deletions sync too. If a call returns 401, the next Sync will ask you to sign in again. **Sign out of Google** in Settings clears the token.

## Data model

Each policy has:

- `id` — internal, used for cloud merge  
- `policyNumber` — unique, locked after create  
- `name`, `mode` (Monthly / 3 Months / Half-Yearly / Yearly)  
- `dob`, `dueDate` — stored/display as `dd/mm/yyyy`  
- `phone` — exactly 10 digits (`+91` shown as fixed prefix)  
- `amount` — rupees with 2 decimals  
- `paid` — boolean (manual only)  
- `updatedAt` — epoch ms for merge  

### Due-status rules

| Condition | Status |
|-----------|--------|
| Today before due date, unpaid | none (hidden from Home) |
| Today ≥ due and < due+7 days, unpaid | **Pending** |
| Today ≥ due+7 days, unpaid | **Defaulter** |
| `paid === true` | **Paid** (manual; never auto-cleared by the engine) |

**Due within 2 days** on Home: unpaid and today is between due−2 and due inclusive.

**Mark as Paid** advances `dueDate` by the mode step (from the *old* due date), then sets `paid` back to `false` so the new cycle starts clean.

Statuses recompute on launch, every view switch, when the tab becomes visible, and at local midnight if the app stays open.

## Themes

Settings → **Auto / Light / Dark**. Auto follows `prefers-color-scheme` live. The `theme-color` meta tag updates with the active theme.

## Accessibility

- Visible focus rings  
- `aria-label` on icon-only controls  
- Sheet: `role="dialog"`, `aria-modal`, Escape and backdrop close  
- `prefers-reduced-motion` disables animations  
- Tap targets ≥ 44px; safe-area insets on notched devices  

## Notes

- No emoji in the UI — all icons are inline SVG.  
- Policy number is immutable after creation; to correct it, delete and re-add.  
- Sync is **manual** (button). An automatic attempt runs on launch only if a valid token already exists.  
- Failed sync never discards local data.  
- For production, host over HTTPS and keep the OAuth client restricted to your origins.

## License

Use freely for personal or commercial projects. No warranty.
