# Handoff: editing the Base Gear list from a Google Sheet

This is for any assistant (e.g. Instinct) that edits the inventory through Google Sheets.
The app at https://arcdemonx.github.io/base_list/ reads and writes the **same** private spreadsheet.
That spreadsheet is the only source of truth. There is no other list to keep in sync.

## Where

- **Spreadsheet:** the private sheet the owner connected in the app (Settings → Google Sheets sync → the sheet link). It is never shared by link.
- **Tab:** `Ops`. The `README` tab only explains the format. Tabs named `Ops archive …` are old, read-only backups: never read them for the current state and never write to them. Always address the tab by the name `Ops`; after a cleanup it is a new tab with the same name.
- **Range to append to:** `Ops!A:G`
- **Row 1 (headers, exact):**

| A | B | C | D | E | F | G |
|---|---|---|---|---|---|---|
| `v` | `op_id` | `ts` | `source` | `action` | `item_id` | `payload` |

| Column | Meaning |
|---|---|
| `v` | Row format version. Always `1`. |
| `op_id` | Unique id for this change, e.g. `inst-1734600000000-k3f9`. Letters, digits, `_ . : -`, at most 80 characters. **Reuse the same op_id when retrying the same change.** Duplicates are ignored, so a retry is never applied twice. |
| `ts` | ISO time, e.g. `2026-12-19T09:30:00Z`. For information only. Order comes from the row position. |
| `source` | `instinct` |
| `action` | One of the actions below. |
| `item_id` | The item's id exactly as it appears in the sheet. Blank for actions that aren't about one item. |
| `payload` | A JSON object as text, e.g. `{"delta":-2}`. Use `{}` if there's nothing to add. |

## Rules for writing

1. **Only append.** Use `spreadsheets.values.append` on `Ops!A:G` with `valueInputOption=RAW` and `insertDataOption=INSERT_ROWS`.
2. **Never sort, filter-in-place, edit, insert, clear or delete rows in `Ops`**, and never write to a specific row number. The order of rows *is* the history. The app warns the owner when rows it has already seen change.
3. One change per row. Several rows may go in a single append call; they apply top to bottom.
4. Never rewrite the whole list or add a "snapshot". Write narrow actions only.
5. Find items by `item_id`, never by row number. Look the id up by name first (see "Reading the current state").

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

Written only by the app's "compact log", never by you: `log.freeze`, `log.unfreeze`, `checkpoint.begin`, `checkpoint.item`, `checkpoint.end`.

Example rows (cells A–G):

```
1 | inst-1734601000000-a1 | 2026-12-19T09:30:00Z | instinct | qty.add    | 1733990000123 | {"delta":-2}
1 | inst-1734601000000-a2 | 2026-12-19T09:30:00Z | instinct | pack.check | 1733990000456 | {}
1 | inst-1734601000000-a3 | 2026-12-19T09:30:00Z | instinct | item.set   | 1733990000123 | {"set":{"target":8},"base":{"target":7}}
```

**Which action for which message:**
- "I used 2 pairs of socks" → `qty.add` `{"delta":-2}`
- "Brought 3 shampoos to base" → `qty.add` `{"delta":3}`
- "Packed the charger" → `pack.check`
- "Actually I have exactly 4 shirts" → `qty.set` with `base`
- If you aren't sure which item they mean, or whether "took" means used or packed, ask before writing.

## Reading the current state

Read `Ops!A2:G` (with `valueRenderOption=UNFORMATTED_VALUE`) and replay the rows **top to bottom**.

**If the first data row is `checkpoint.begin`**, the log was compacted. That makes reading much easier:
- `checkpoint.begin` gives `cats`, `pinned`, `lastDay` and the checklist: `pack.done` is the list of ticked ids, and `pack.prev` is each ticked item's count before the tick, plus the `op` that filled it.
- Each `checkpoint.item` row is one complete item. Its payload holds every field, including the current `qty`, `rev`, `useAcc`, and `qtyOp` (the `op_id` of the last change to its count).
- Start from that state, then apply the rows after `checkpoint.end` as usual. A `pack.uncheck` restores `prev.qty` only if the item's `qtyOp` still equals `prev.op`.

Rules for every row:

1. Skip blank rows and rows whose `v` isn't `1`.
2. If an `op_id` was already seen, skip the row (it's a retry).
3. Apply the action using the rules below. If it's rejected, it changes nothing at all.
4. Each item also keeps `rev`, which starts at 1 on `item.add`. It goes up by 1 every time an op changes that item, except category renames and deletes. A day pass raises it only for items whose count went down.

Rejected (changes nothing):
- Any action on an id that doesn't exist, or on a deleted item (except `item.restore`).
- `item.add` with an id that already exists.
- **Anything after a `log.freeze` row, until a `log.unfreeze` row.** The app is compacting the log; this takes a few seconds.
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

1. Append your row(s).
2. Read `Ops!A2:G` again and find your `op_id`. It must appear exactly once.
3. Replay up to and including your row and check that it was applied, not rejected.
4. Tell the owner the result with the new value, e.g. "✅ Socks −2 (now 5 of 7)". If it was rejected, say why ("the count changed to 6 meanwhile") and don't retry blindly.
5. If the append call failed or timed out, read first. If your `op_id` is there, it worked. If it isn't, retry **with the same op_id**.
6. If your row came after a `log.freeze` (rejected as paused): wait about a minute, read `Ops` again, and append the same row again with the same op_id. It will be on a fresh tab if compacting finished.

## Message to paste to Instinct

> You can read and edit my Base Gear inventory in my Google Sheet "<sheet name>" (link: <sheet link>). The rules are at https://github.com/ArcDemonX/base_list/blob/master/INSTINCT.md. In short: only append rows to `Ops!A:G` as RAW values with `source` = `instinct`; never sort or edit that tab; use `qty.add` for used/bought, `pack.check` for packed; look items up by name to get their `item_id`; after every write, re-read the sheet to confirm it applied, then tell me the new count. Ask me if an item or meaning is unclear.
