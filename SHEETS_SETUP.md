# Google Sheets sync: one-time setup

Sync is optional. Without it the app works exactly as before (data stays in the browser).
With it, the list lives in one private Google Sheet that both the app and your assistant edit.

You need two values from Google Cloud: an **OAuth Client ID** and an **API key**. Neither one is a secret,
but neither goes in this repo either: you type them into the app's Settings on your own device.
The app never uses a client secret and never stores your sign-in token.

## 1. Create a project
1. Open https://console.cloud.google.com/ and sign in with the Google account that should own the sheet.
2. Project picker (top bar) → **New project** → name it e.g. `base-list` → Create, then select it.

## 2. Turn on the APIs
**APIs & Services → Library**, then enable:
- **Google Sheets API**: reading and appending rows.
- **Google Picker API**: the "Existing sheet" file chooser.
- **Google Drive API**: some Picker setups need it to grant access to the file you pick. Turning it on is harmless.

## 3. Consent screen
**APIs & Services → OAuth consent screen**. Newer consoles call it "Google Auth Platform", with Branding / Audience / Data access pages.
1. User type **External**. App name e.g. `Base Gear`, your email as support and developer contact.
2. **Data access / Scopes** → Add → `https://www.googleapis.com/auth/drive.file` ("See, edit, create and delete only the specific Google Drive files you use with this app"). Add nothing else.
3. **Audience:** leave the publishing status on **Testing** and add **your own Gmail** under *Test users*.
   Only test users can sign in, so nobody else can use your Client ID even though the site is public.

## 4. OAuth Client ID (the "authorized origin")
**APIs & Services → Credentials → Create credentials → OAuth client ID**
- Application type: **Web application**
- **Authorized JavaScript origins:** `https://arcdemonx.github.io`
  - Exactly this: `https`, no path, no trailing slash. The origin is the site's address without `/base_list/`.
  - Optional, for testing on your computer: `http://localhost:8000`
- **Authorized redirect URIs:** leave empty if you sign in with the normal pop-up.
  **IronFox:** add exactly `https://arcdemonx.github.io/base_list/` (with the trailing slash). See 6½, step 0.
- Create, then copy the **Client ID** (`1234567890-xxxx.apps.googleusercontent.com`).
  Ignore the client secret. The app doesn't use it; don't paste it anywhere.

## 5. API key (for the file picker only)
**Credentials → Create credentials → API key**, then **Edit API key**:
- **Application restrictions:** Websites → add `https://arcdemonx.github.io/*`
- **API restrictions:** Restrict key → **Google Picker API** only.
  (Sheets calls use your sign-in, not this key. The restrictions mean a copied key is useless elsewhere.)

## 6. Connect in the app
1. Open the app → **Settings → Google Sheets sync**. Paste the Client ID and API key → **Save**.
2. Choose one:
   - **New sheet from my list:** creates a private sheet in your Drive and copies your current list into it.
   - **Existing sheet:** pick a sheet in Google Picker. A sheet with an `Ops` tab from this app is used as-is; an empty one is set up and filled from your list.
3. Either way, a backup JSON file downloads first, and the list on the device is kept (not merged) as a fallback.
4. Google will warn that the app "hasn't been verified". That's expected for your own app in Testing mode → *Continue*.

## 6½. Privacy browsers (IronFox, Brave, Firefox with uBlock Origin)
### 0. IronFox: use Redirect sign-in (the fix for a blank/black Google window)
In IronFox, Google's sign-in **window** can go blank after you approve, even with uBlock allowed: the browser
doesn't pass the sign-in from that window back to the app. Redirect sign-in skips that window entirely.

1. Google Cloud → **APIs & Services → Credentials** → your OAuth client → **Authorized redirect URIs → Add URI**:
   `https://arcdemonx.github.io/base_list/` (exactly, with the trailing slash) → **Save**. Changes can take a few minutes to apply.
2. In the app: **Settings → Google Sheets sync → Sign-in method → Redirect (IronFox)**. The card shows the exact address it expects. It must match step 1 character for character.
3. Tap **Sync** (or any Google button). The app's own tab goes to Google and then returns to the app, and the action you tapped continues.

What's different, and why it's still safe:
- The token comes back in the address after `#` for a moment. That part of an address is never sent to any server, including GitHub.
  The app removes it from the address before anything else runs and keeps the token in memory only. It is not saved to storage, backups or the sheet.
- Each sign-in carries a one-time random code. The app accepts the token only if it answers a sign-in that this tab started in the last 10 minutes,
  so a link with someone else's token in it is ignored.
- The token only reaches files this app created or you picked (`drive.file`) and expires after about an hour.
  IronFox's own history may keep that address until then. If you share your phone's history, clear it, or just let the token expire.
- Signing in leaves the page. If edits are still waiting to save (⏳), the app asks first. Once the hour is up, new edits are refused with "tap Sync first"; they never look saved when they weren't.

Redirect sign-in also doesn't need Google's sign-in script, so the "⛔ blocking Google sign-in" warning below no longer applies. The rest of this section is for the normal pop-up sign-in.

These browsers often block Google's sign-in script. When that happens, the app's Settings card shows
"⛔ Your browser is blocking Google sign-in". Fix it for this site only:

1. **uBlock Origin** (built into IronFox). Pick one:
   - Easiest: open the app → browser menu ⋮ → Extensions → uBlock Origin → tap the big **power button** so it turns grey for this site → reload.
   - Narrower: uBlock Origin → Dashboard → **My filters**, add these lines → Apply changes:
     ```
     @@||accounts.google.com/gsi/client^$script,domain=arcdemonx.github.io
     @@||apis.google.com/js/api.js^$script,domain=arcdemonx.github.io
     @@||accounts.google.com^$document
     ```
   - **Google's sign-in window needs it too.** That window is a page on `accounts.google.com`, not on this site.
     If it goes **blank/black after you approve**, uBlock is blocking it: in that window tap ⋮ → Extensions → uBlock Origin →
     turn the power button **off for accounts.google.com**, close the blank window, and tap Sync again.
     The `@@||accounts.google.com^$document` line above does the same thing permanently.
2. **Enhanced Tracking Protection:** tap the shield/lock icon in the address bar → turn protection **off for this site**, and do the same once in Google's sign-in window (for `accounts.google.com`).
3. Reload the app. Settings should now show "✅ Google sign-in is ready".
4. **Pop-ups:** sign-in opens a small Google window. If the app says the browser blocked it, allow pop-ups for the site when the browser asks.
5. **Delete data on quit:** if IronFox is set to delete cookies and site data when you close it, the app forgets your Client ID, API key and last synced list every time,
   and Google asks for your password on each sign-in. Add an exception for `arcdemonx.github.io` and `accounts.google.com`, or turn that setting off.
6. Use **New sheet from my list**, not *Existing sheet*. The file picker is an embedded Google page that strict cookie isolation can break.

## 7. Give your assistant access
Your assistant reads and writes the sheet through its own Google Sheets connection to your account.
Send it the sheet link and [INSTINCT.md](INSTINCT.md) (there's a ready-made message at the end of that file).
Don't share the sheet by link, and don't publish it to the web.

## How it behaves day to day
- **Sign-in:** the sign-in token stays in memory and lasts about an hour. After reopening the app, tap **Sync** in the bar at the top.
  Tapping any change button does the same.
- **Refresh:** on sign-in, when you return to the app, and after every change you make.
- **No reception:** you see the last synced list, clearly marked *Offline — read-only*. Changes are blocked, not queued. Nothing pretends to be saved.
- **Conflicts:** if the sheet changed after you looked (e.g. your assistant used 2 socks while you typed a new count), your change is rejected and you're told why.
  Nothing silently overwrites a newer change.
- **Disabled while synced:** import from file, starter list, reset all counts, delete entire list.
- **Disconnect** (Settings): the sheet is left untouched. You can copy its list back to the device.

## Troubleshooting
- "Your browser is blocking Google sign-in": see the privacy-browser section above.
- "Google refused: make sure your Gmail is on the Test users list": add it under the consent screen's Audience page.
- `origin_mismatch` on sign-in: the Authorized JavaScript origin isn't exactly `https://arcdemonx.github.io`.
- `redirect_uri_mismatch` (Redirect sign-in): the Authorized redirect URI isn't exactly `https://arcdemonx.github.io/base_list/`. Copy it from the Settings card. Saving in Cloud can take a few minutes to apply.
- Google's window goes blank/black after approving (IronFox): switch to Redirect sign-in (6½, step 0).
- `access_denied`: your Gmail isn't on the Test users list.
- Picker opens but the sheet won't load (403/404): the API key restrictions or the Drive API. The app uses the number before the `-` in the Client ID as the Picker's App ID; that should be your project number (shown in the Cloud console's project info).
- "The Ops tab was edited or sorted by hand": someone changed old rows. Use Version history (File → Version history) to restore the tab, then only append.
