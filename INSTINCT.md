# Handoff: editing the Base Gear list in GitHub

This is for any assistant (e.g. Instinct) that edits the inventory.
The app at https://arcdemonx.github.io/base_list/ reads and writes the **same** file in a private GitHub repository.
That file is the only source of truth. There is no other list to keep in sync. No Google services are involved.

## Where

- **Repository:** the owner's **private** data repository, e.g. `ArcDemonX/base_list_data` (the owner gives you the exact name). Never the public `ArcDemonX/base_list` site repository.
- **Branch:** the repository's default branch (`main`).
- **File:** `ops.jsonl` in the repository root. `README.md` only explains the format. Files in `archive/` are old, read-only logs: never read them for the current state and never write to them.
- **Access:** a fine-grained personal access token limited to that one repository, **Contents: Read and write**, nothing else. Send it as `Authorization: Bearer <token>`. Keep it in your vault; never put it in a message, URL or file.

### File format

UTF-8 text, one JSON object per line, ending with a newline.

- **Line 1 is the header.** Leave it exactly as it is: `{"format":"base-gear-ops","v":"1","rule":"…"}`
- **Every other line is one change:**

```
{"v":"1","op_id":"inst-1734601000000-a1","ts":"2026-12-19T09:30:00Z","source":"instinct","action":"qty.add","item_id":"1733990000123","payload":{"delta":-2}}
```

| Field | Meaning |
|---|---|
| `v` | Line format version. Always `"1"`. |
| `op_id` | Unique id for this change, e.g. `inst-1734600000000-k3f9`. Letters, digits, `_ . : -`, at most 80 characters. **Reuse the same op_id when retrying the same change.** Duplicates are ignored, so a retry is never applied twice. |
| `ts` | ISO time, e.g. `2026-12-19T09:30:00Z`. For information only. Order comes from the line position. |
| `source` | `"instinct"` |
| `action` | One of the actions below. |
| `item_id` | The item's id, as a string, exactly as in the file. `""` for actions that aren't about one item. |
| `payload` | A JSON object, e.g. `{"delta":-2}`. Use `{}` if there's nothing to add. |

## Reading and writing the file

GitHub REST API, base `https://api.github.com`, headers `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`.

**Read:** `GET /repos/{owner}/{repo}/contents/ops.jsonl`
- Keep the response's `sha`: it identifies this exact version of the file.
- `content` is base64 (with line breaks). Decode it as **UTF-8** (item names are in Hebrew).
- If the file is over 1 MB, `content` is empty: `GET /repos/{owner}/{repo}/git/blobs/{sha}` returns it instead.

**Write (append):**
1. Read the file and keep `sha` (as above).
2. New text = the old text exactly as read, plus your line(s) at the end, each ending with `\n`. If the old text didn't end with a newline, add one before your lines. Change nothing else.
3. `PUT /repos/{owner}/{repo}/contents/ops.jsonl` with JSON body
   `{"message":"instinct: qty.add 1733990000123","content":"<new text, UTF-8, base64>","sha":"<sha from step 1>"}`
4. **409 Conflict** (or 422 mentioning `sha`) means someone else wrote first (e.g. the app). Go back to step 1, re-read, and add your line(s) after theirs, **with the same op_id**. Never force or skip the `sha`.
5. Success returns the new `content.sha`.

## Rules for writing

1. **Only append.** Never edit, reorder, reformat or delete existing lines, and never change line 1. The order of lines *is* the history. The app warns the owner when lines it has already seen change.
2. One change per line. Several lines may go in one PUT; they apply top to bottom.
3. Never rewrite the whole list or add a "snapshot". Write narrow actions only.
4. Find items by `item_id`, never by line number. Look the id up by name first (see "Reading the current state").
5. Commit messages: a short action summary like `instinct: qty.add <item_id>`. Don't put item names or notes there.

## Actions

Item fields: `name` (text), `target` (how many needed, ≥ 1), `qty` (how many there are, ≥ 0), `cat` (category), `location` (`"closet"` = stays at base, `"bag"` = travels with me, `""` = none), `note`, `kind` (`"count"` normal, `"use"` used up daily, `"fixed"` always here), `useN` and `useEvery` (uses `useN` every `useEvery` days, for `kind:"use"`).

| Action | item_id | payload | Effect |
|---|---|---|---|
| `qty.add` | item | `{"delta":-2}` | Change the count by a whole number. **Use this for "used / took / bought / brought N".** It never conflicts. The count stops at 0. |
| `qty.set` | item | `{"qty":5,"base":3}` | Set an exact count (a recount). `base` = the count you read. Rejected if the count is no longer `base`. |
| `pack.check` | item | `{}` | Tick the item on the packing checklist. If it's short, this also fills it to `target` and remembers the old count. Use `{"fill":false}` to only tick. |
| `pack.uncheck` | item | `{}` | Untick. Restores the old count only if nothing changed the count since the tick. Otherwise it keeps the current count. |
| `pack.reset` | | `{}` | Start a new trip: clear all ticks. |
| `item.add` | new id | `{"name":"Socks","target":7,"qty":2,"cat":"Clothing","location":"closet","kind":"use","useN":1,"useEvery":1}` | New item. Make a new id like `inst-1734600000000` (letters, digits, `_`, `-`, at most 40 characters). Only `name` is required. |
| `item.set` | item | `{"set":{"note":"size 42"},"base":{"note":""}}` | Change fields other than `qty`. `base` = the values you read for those fields. Rejected if any of them changed meanwhile. |
| `item.delete` | item | `{"rev":4}` | Delete. Leave out `rev`, or use the value from replay, to be rejected if the item changed meanwhile. |
| `item.restore` | item | `{}` | Un-delete. |
| `cat.add` | | `{"name":"Food"}` | New category. |
| `cat.rename` | | `{"from":"Food","to":"Snacks"}` | Renames the category and its items. |
| `cat.delete` | | `{"name":"Snacks"}` | Its items become uncategorized. |
| `cat.pin` | | `{"name":"Clothing","pinned":true}` | Pin or unpin a category at the top. |
| `day.pass` | | `{}` | "A day passed": every `kind:"use"` item drops by its rate. Only when the owner says so. |
| `op.undo` | | `{"ref":"inst-1734600000000-k3f9"}` | Undo an earlier applied change by its `op_id`. Rejected if things changed in a way that makes the undo unsafe, or if the change is from before the last checkpoint. |

Written only by the app's "compact log", never by you: `checkpoint.begin`, `checkpoint.item`, `checkpoint.end` (and, from older app versions only, `log.freeze` / `log.unfreeze`).

Example lines (each one complete JSON object on its own line):

```
{"v":"1","op_id":"inst-1734601000000-a1","ts":"2026-12-19T09:30:00Z","source":"instinct","action":"qty.add","item_id":"1733990000123","payload":{"delta":-2}}
{"v":"1","op_id":"inst-1734601000000-a2","ts":"2026-12-19T09:30:00Z","source":"instinct","action":"pack.check","item_id":"1733990000456","payload":{}}
{"v":"1","op_id":"inst-1734601000000-a3","ts":"2026-12-19T09:30:00Z","source":"instinct","action":"item.set","item_id":"1733990000123","payload":{"set":{"target":8},"base":{"target":7}}}
```

**Which action for which message:**
- "I used 2 pairs of socks" → `qty.add` `{"delta":-2}`
- "Brought 3 shampoos to base" → `qty.add` `{"delta":3}`
- "Packed the charger" → `pack.check`
- "Actually I have exactly 4 shirts" → `qty.set` with `base`
- If you aren't sure which item they mean, or whether "took" means used or packed, ask before writing.

## Reading the current state

Read `ops.jsonl` (see "Reading and writing the file") and replay the lines after the header **top to bottom**. Each line is one row; its line number is the row number the app shows.

**If the first line after the header is `checkpoint.begin`**, the log was compacted. That makes reading much easier:
- `checkpoint.begin` gives `cats`, `pinned`, `lastDay` and the checklist: `pack.done` is the list of ticked ids, and `pack.prev` is each ticked item's count before the tick, plus the `op` that filled it.
- Each `checkpoint.item` row is one complete item. Its payload holds every field, including the current `qty`, `rev`, `useAcc`, and `qtyOp` (the `op_id` of the last change to its count).
- Start from that state, then apply the rows after `checkpoint.end` as usual. A `pack.uncheck` restores `prev.qty` only if the item's `qtyOp` still equals `prev.op`.

Rules for every row:

1. Skip blank lines and lines whose `v` isn't `"1"`.
2. If an `op_id` was already seen, skip the row (it's a retry).
3. Apply the action using the rules below. If it's rejected, it changes nothing at all.
4. Each item also keeps `rev`, which starts at 1 on `item.add`. It goes up by 1 every time an op changes that item, except category renames and deletes. A day pass raises it only for items whose count went down.

Rejected (changes nothing):
- Any action on an id that doesn't exist, or on a deleted item (except `item.restore`).
- `item.add` with an id that already exists.
- Anything after a `log.freeze` line, until a `log.unfreeze` line (only older app versions wrote these).
- `qty.set` whose `base` ≠ the current count.
- `item.set` where any `base` field ≠ its current value.
- `item.delete` whose `rev` ≠ the current `rev`.
- Invalid values or JSON.

Not rejected:
- **Same field edited twice:** the later row wins, unless its `base` no longer matches. Then it's rejected and shown to the owner. Without `base`, the later row simply wins.
- **Delete vs edit:** a delete with an old `rev` is rejected. After a delete, later edits to that item are rejected until `item.restore`.
- **pack.check:** if `fill` isn't `false` and `qty < target`, remember `prev = qty`, then set `qty = target`.
- **pack.uncheck:** restore `qty = prev` only if the last op that changed this item's count was that `pack.check`. Otherwise keep the count.
- **day.pass:** for each `use` item: `acc = acc + useN/useEvery`, then `drop = floor(acc)`, `acc = acc − drop`, `qty = max(0, qty − drop)`. `acc` starts at the item's `useAcc` (0 if not given).

**What's missing:**
- *Bring to base:* every item whose `location` isn't `"bag"` and whose `qty < target`. Amount = `target − qty`.
- *Bag checklist:* every item with `location = "bag"`, every trip.
- *Already packed:* items ticked with `pack.check` and not unticked or reset since.

## Verifying a write (do this every time)

1. PUT your line(s) as above and get `200`/`201`.
2. Read `ops.jsonl` again and find your `op_id`. It must appear exactly once.
3. Replay up to and including your line and check that it was applied, not rejected.
4. Tell the owner the result with the new value, e.g. "✅ Socks −2 (now 5 of 7)". If it was rejected, say why ("the count changed to 6 meanwhile") and don't retry blindly.
5. If the PUT failed or timed out, read first. If your `op_id` is there, it worked. If it isn't, retry **with the same op_id** (starting again from a fresh read and `sha`).

## Message to paste to Instinct

> You can read and edit my Base Gear inventory. It's the file `ops.jsonl` on the `main` branch of my private GitHub repository `<owner>/<repo>`. Use the fine-grained token in your vault (Bearer). The rules are at https://github.com/ArcDemonX/base_list/blob/master/INSTINCT.md. In short: GET the file and keep its `sha`, add one JSON line per change at the end with `"source":"instinct"`, PUT it back with that `sha`; on 409, re-read and retry with the same `op_id`. Never edit or delete existing lines. Use `qty.add` for used/bought and `pack.check` for packed; look items up by name to get their `item_id`. After every write, re-read the file to confirm it applied, then tell me the new count. Ask me if an item or meaning is unclear.
