# GitHub sync: one-time setup

The list moves into a file (`ops.jsonl`) in a **private** GitHub repository. The app and your assistant (Instinct) both read and write that one file. No Google account, sign-in window or redirect is involved: the app talks straight to GitHub's API with an access token.

About 10 minutes, all doable on the phone in IronFox (github.com works in a mobile browser).

## 1. Make a private repository for the data
1. Open https://github.com/new
2. **Repository name:** `base_list_data` (any name works; this guide uses that one)
3. Select **Private**. This matters: the app refuses public repositories.
4. Leave "Add a README" unticked (the app adds one). **Create repository**.

Don't use the site's own repository (`base_list`): it's public.

## 2. Make an access token for the app
A fine-grained token is like a password that only opens what you choose. Here: one repository, file contents only.

1. GitHub → your picture → **Settings** → **Developer settings** (bottom of the menu) → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. **Token name:** `Base Gear app (phone)`
3. **Expiration:** your choice. 90 days is a good balance; when it expires the app says so and you make a new one. Up to a year is allowed.
4. **Repository access:** **Only select repositories** → pick `base_list_data`.
5. **Permissions → Repository permissions → Contents: Read and write.** Leave everything else at "No access" ("Metadata: Read-only" is added automatically and is required).
6. **Generate token** and copy it (it starts with `github_pat_`). GitHub shows it only once.

## 3. Connect the app
1. Open the app → **Settings** → **GitHub sync**.
2. **Private repository:** `ArcDemonX/base_list_data`
3. **Access token:** paste it → **Save and check**. You should see "✅ The repository is private and the token works".
4. Tap **Connect the list to this repository** → **Start**. A backup file downloads first, then your list is copied into `ops.jsonl`.

The top bar now shows ☁️ Synced. The list refreshes when you open the app, return to it, and after every change.

Already backed up a file from the old version? Import it first (Settings → Import), check the list looks right, then connect.

## 4. Give Instinct its own token
Use a **separate** token, so you can cut off one without breaking the other.

1. Repeat step 2 with **Token name** `Instinct`, same repository, same single permission.
2. Send Instinct only this (not the token):
   - repository `ArcDemonX/base_list_data`
   - branch `main`
   - file path `ops.jsonl`
3. Paste the token into the **secure link Instinct sends you** (its vault), never into the chat.
4. Then paste it the message at the end of [INSTINCT.md](INSTINCT.md).

## Safety notes
- **What a leaked token can do:** read and change the files in `base_list_data`, nothing else: not your other repositories, not your account settings. Git keeps every version, so changes can be rolled back.
- **Phone lost, or token exposed:** GitHub → Settings → Developer settings → Fine-grained tokens → open it → **Delete**. It stops working immediately. Make a new one.
- **Where the app keeps it:** only in this browser's storage on this phone. It's never in the site, the backup file, a URL or the repository. "Delete the token from this device" in Settings removes it.
- **IronFox "delete data on quit":** wipes the saved token (and the offline copy of the list) every time you close the browser. Add an exception for `arcdemonx.github.io`, or be ready to paste the token again.
- **Never make `base_list_data` public.** If it ever is, the app stops syncing and tells you.

## How it behaves day to day
- **No reception:** you see the last synced list, marked offline and read-only. Edits aren't pretended to save.
- **Conflicts:** if Instinct changed the same count or field since you looked, your change is rejected and shown, not silently overwritten. Settings → GitHub sync lists rejected changes.
- **Compact log:** when the file passes about 1,500 lines, Settings suggests **Compact log**. It replaces the history with one line per item, keeps the old file in `archive/`, and starts over if anyone writes meanwhile.
- **Rules for the file:** only add lines at the end. Never edit, reorder or delete lines in `ops.jsonl` on GitHub.

## Troubleshooting
- **"GitHub rejected the token":** it expired or was deleted. Make a new one (step 2) and paste it in Settings.
- **"Repository not found":** a typo in the name, or the token wasn't given access to that repository (step 2.4).
- **"This repository is public":** Repository → Settings → Danger Zone → Change visibility → Private.
- **"Someone edited or deleted existing lines":** a line in `ops.jsonl` was changed by hand. Open the file's **History** on GitHub to see and restore the previous version.

## Removing the old Google setup
The app no longer contains any Google code and makes no requests to Google (the font is now hosted on the site too). Updating the app moves the last list it synced from Google Sheets onto your phone and deletes the Google settings it had stored. To remove the Google side as well:

1. **Delete the spreadsheets.** Open https://drive.google.com, search `Base Gear` and `Base List TEST`, delete each sheet (⋮ → Move to trash), then open **Trash** → **Empty trash**.
2. **Revoke the app's access.** https://myaccount.google.com/connections → find the app (the name you gave the consent screen) → **Delete all connections**.
3. **Delete the Google Cloud project.** This removes the OAuth Client ID, the API key and the enabled APIs together. https://console.cloud.google.com → pick the project → ☰ → **IAM & Admin** → **Settings** → **Shut down** → type the project ID to confirm. Google deletes it permanently after 30 days.
4. **Optional, IronFox:** remove the Google lines you added to uBlock Origin → Dashboard → My filters (`@@||accounts.google.com…`, `@@||apis.google.com…`), and any tracking-protection exceptions for `accounts.google.com`.
5. **Instinct:** if you only gave it Google Sheets access for this list, you can remove that in Instinct.
