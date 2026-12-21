# Base Gear Inventory / ציוד בבסיס

A mobile-first Hebrew/English app for tracking your gear at base: what's there, what's missing, and what to pack before every trip.

## Features
- **Gear tab:** a summary ring showing how much of your list is in place, quick +/− counters (tap the number to type one in), and grouped, collapsible categories
- **Two counts per item:** *how many I need* vs *how many I have*, with a "need N" or "+N spare" tag on each item
- **Three item types:**
  - 🔢 *Counted*: you track how many you have
  - ⏬ *Used up*: socks, underwear, shampoo. Each has a usage rate ("1 per day", "1 every 14 days"), and one **☀️ Day passed** tap lowers them all (with undo).
  - 🔒 *Always here*: towel, flip-flops. No counter; they sit in a quiet collapsed section. Tap "Missing?" if one disappears and it moves to the main list and the packing list.
- **Where it lives:** 🗄️ *stays at base* (closet), 🎒 *travels with me* (bag), or no fixed spot
- **Pack tab:** a checklist that saves your progress
  - *Bring to base*: everything that's short at base. Ticking an item updates its count at base.
  - *Bag checklist*: everything that travels with you, every trip
  - Share the list (WhatsApp, etc.) and start a new trip with one tap
- Filters you can combine (status + bag/closet + category) and search across names and notes
- Undo after deleting, resetting or importing
- Starter list of common items, duplicate-name warning, an "add another" mode for adding several items in a row
- Categories: pin, rename, delete
- Dark, light and auto themes; full Hebrew and English
- Export/import JSON with a backup reminder; copy the whole list as text
- Installable PWA that works offline (add to home screen)
- **Optional GitHub sync:** one file in a private GitHub repository becomes the source of truth, so an assistant (e.g. Instinct) can edit the same list. Every change, from the app or the assistant, is a line appended to `ops.jsonl`; writes use GitHub's version check, so nobody's change is lost, and conflicting edits are shown instead of overwritten. When the log grows, **Compact log** (Settings) replaces it with a verified checkpoint and keeps the old one in `archive/`. No Google services. Setup: [GITHUB_SETUP.md](GITHUB_SETUP.md). Format for other writers: [INSTINCT.md](INSTINCT.md).

## Usage
Open `index.html` in any browser. No install needed.
Data is saved locally in your browser (localStorage). Data from earlier versions loads automatically.
With GitHub sync on, the list lives in your private repository instead; the device keeps only display settings and a read-only copy of the last synced list.

Tests for the change-log rules: `node --test tests/ops.test.js`

**Live site:** https://arcdemonx.github.io/base_list/

## Moving data after a username change
Data lives in the browser, tied to the site address (`<username>.github.io`), not to the repo. After a rename the app opens empty at the new address. The old data is still in the browser, under the old address.

`rescue.html` gets it back. It has to be served from the old address, then opened in the same browser:
1. Sign in to the GitHub account that now holds the old name (`PoH-rull`).
2. Go to https://github.com/new/import. Use `https://github.com/ArcDemonX/base_list` as the URL and `base_list` as the name, and make it **Public**.
3. In the imported repo: Settings → Pages → Deploy from a branch → `master` / root → Save. Wait about a minute.
4. Open https://poh-rull.github.io/base_list/rescue.html in the browser where you used the app. Tap **Download backup** first, then **Move to new site**.

Every page on `poh-rull.github.io` shares the same storage, so one rescue page sees both apps' data.
The page only reads storage. The move puts the data in the URL `#hash`, which is never sent to any server. Anything already at the new address is kept under a `.before-restore` key.
