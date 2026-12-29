# Dispatch panel (experimental)

**English** · [繁體中文](dispatch.md)

> Let one Claude Code conversation act as the "dispatcher" and propose which work to start. The panel shows the full brief; read it first, then press "Approve" and "Start work", and Fledge opens a tab. The program only checks that you pressed both; it can't tell whether you read anything.
> This is experimental: the file format and the behavior may change. With no dispatcher project set and no dispatcher or work still running, Fledge works as if this feature didn't exist.

## Getting started

1. Open Settings → "Projects" and scroll to "Dispatcher project" at the bottom.
2. Pick a project and press "Save". Only projects already in the sidebar can be picked, including ones Fledge found by scanning, so check the full path under the menu before saving. Once saved, "Dispatch" appears in the sidebar.
3. Click "Dispatch" to open the panel, then press "New dispatcher". The card lists the project, the account, and the text Fledge adds at the start.
4. Press "Start". A confirmation appears; press "Start work" there.
5. The view stays on the panel, and the header normally says "The dispatcher is ready. Find it in the tabs above." The message goes away after about 10 seconds, and another message may replace it or the confirmation may cover it; if you don't see it, look for the tab above. Go to that tab and tell it what to do.

To turn the feature off, close the dispatcher and the work it started, go back to the same place, choose "Off" and press "Save". While a dispatcher or its work is still running, the setting can't be changed or cleared. After a refusal the menu goes back to the original project, so select again before pressing "Save". The exception is when it's still unclear whether an earlier save went through: the menu then shows what you picked that time, and updates once the current setting has been read.

## Approving work

To start work, the dispatcher writes a proposal file. A card appears under "Waiting for you" with the project, account, config folder, work ID, request ID, and the full brief.

1. Read the card. To start several at once, select them first, up to 6 at a time; they start in the order you selected them.
2. Press "Approve" (or "Approve selected: N"). This only opens a confirmation. Nothing has started yet.
3. Check the title, project, number of items and request ID in the confirmation, then press "Start work".

Started work is listed under "In progress", where you can go to it, attach it, or close it. Tabs open in the background and the view stays on the panel.

- Each dispatcher can have up to 3 pieces of work at a time, and all dispatchers together up to 6.
- When you start several at once, each one is checked separately and **only some may start**, for example when the later ones exceed the limit. Check the result on each card; don't assume the whole batch succeeded or failed.
- If a card's content changes, you are asked to read it again before you can approve it. While the confirmation is open, it closes when the panel receives an update and finds that the content changed. Panel updates may lag slightly; the background service checks the content once more when work starts.
- A new tab has the same permissions as the Claude Code tabs you open yourself. Fledge adds no arguments that loosen permissions, pick a model, or change settings.
- If the project hasn't been trusted in Claude Code yet, the new tab stops and asks whether to trust it. A program also stops when it needs you to approve a permission. This applies to dispatchers and work alike. **The panel doesn't tell you**; you have to go to the tab and look.
- Closing the dispatcher's tab ends that run, and proposals you haven't approved can't be started any more. Work that is already open isn't affected.

## Request file format

The dispatch folder is `~/.fledge/dispatch/` by default. Writing a file only makes a request; it doesn't start anything.

| File | Written by | Purpose |
|---|---|---|
| `runs/<run ID>/proposals/<id>.json` | the dispatcher | proposes a piece of work |
| `inbox/<id>.json` | you, or your other tools | asks for a new dispatcher |

```json
{
  "id": "fix-login",
  "project": "/path/to/project",
  "title": "Fix the error message on the login page",
  "brief": "The full brief"
}
```

| Field | Rules |
|---|---|
| `id` | only ASCII `a`–`z`, `0`–`9` and the hyphen `-`, 1 to 32 characters, same as the file name (`fix-login.json`) |
| `project` | full path of the project. It must be in the sidebar and can't be the dispatcher project. Ignored for `inbox` requests |
| `title` | a single line, up to 80 characters, not blank. No `@` or backticks, and, ignoring leading spaces, it can't start with `/`, `!` or `#` |
| `brief` | up to 8,000 characters, not blank, line breaks and tabs allowed. `@` is replaced with the full-width `＠` so Claude Code doesn't take it as a file to read |

- The file must be a single JSON object encoded in UTF-8.
- Neither the title nor the brief may contain invisible characters, except line breaks and tabs in the brief and the ones emoji are built from.
- A file can be up to 128 KB. The panel reads up to 50 proposals per run and 20 inbox requests at a time, newest first.
- Files that end in `.json` but have an invalid ID aren't opened; the panel only says how many it skipped. Other extensions, including uppercase `.JSON`, are ignored and not counted.
- Fledge creates `runs/`; you create `inbox/` yourself. The folders must be yours and nobody else may write to them, or the panel says they can't be read.
- **Don't put passwords or keys in a brief.** It ends up in the program's launch arguments, which programs running under the same account on the same computer can see.

### Inbox files are never deleted for you

Fledge doesn't delete or move any request file. Ones that started since this launch and haven't changed are no longer shown; ones that lost contact, or reuse an ID with new content, still appear. After a restart, files that are still there go under "Earlier requests", because Fledge can't tell whether you handled them. Delete the ones you don't need from the folder. The same goes for old `runs/<run ID>/` folders: once the run has ended, you can delete them.

## When a card can't be started

The program records the reason as a code; the panel shows a plain explanation.

| Code | Meaning | What to do |
|---|---|---|
| `unreadable` | The file can't be read: wrong format, not UTF-8, too large, not finished, or not yours | It recovers once the file is complete. If it doesn't, check the encoding, the format and the owner |
| `id_mismatch` | The `id` inside the file differs from the file name | Make them the same |
| `id_reused` | This ID was already started, or lost contact while starting, and its content has changed since | First check whether the original work is running or already done; submit it with a new ID only if you still need to |
| `start_lost` | Contact was lost while starting, and it may have run | It can't be approved again. It may still be running, and in rare cases the program can't be stopped: look at the tabs above and at changes in the project, and submit it again only once you're sure the same work isn't running or already done, using a new ID if it came from a request file. The slot it takes up is freed only when Fledge or its background service restarts |
| `title_invalid` | The title breaks the rules | Fix it using the table above |
| `brief_empty` | There's no brief | Add one |
| `brief_too_long` | The brief is over 8,000 characters | Shorten it, or put it in a file in the project and ask for that file to be read |
| `brief_has_control` | The brief contains invisible characters | Remove them; text copied from web pages often has them |
| `project_unknown` | The project isn't in the sidebar | Add the project to Fledge first |
| `project_missing` | The project's folder can't be found, or the request has no project or not a full path | Check that `project` is there, that it's a full path, and that the folder still exists |
| `project_is_dispatcher` | This is the dispatcher's own project | Use another project |
| `account_unresolved` | The project's account isn't set up | Check Settings → "Accounts & fees" |
| `account_ambiguous` | The same folder is in the sidebar more than once with different accounts | Keep only one |
| `config_unreadable` | Fledge's settings file can't be read, or its content makes the project scan fail | Check the content of the settings file, not only that it exists |
| `path_unsupported` | The project path, account or config folder contains invisible characters; or the text Fledge adds at the start contains `@`, usually from the path of the dispatch folder | Find which one it is and rename it. An `@` in an ordinary work project's path isn't necessarily blocked |
| `run_ended` | This run has ended | Open a new dispatcher and ask it to submit again |

## What this protects against, and what it doesn't

**It protects against a misled conversation.** If a tab reads a web page or a file with instructions hidden in it and writes a reasonable-looking proposal file, that file only adds a card to the panel. Writing files alone doesn't start anything.

**It doesn't protect against programs running under the same account on your computer**, including programs started by commands in a tab. They can bypass the panel:

- They can get hold of the token Fledge uses internally and ask for work to be started directly, with no confirmation on screen. This works in practice in an isolated test setup.
- They can edit Fledge's settings file and replace or clear the dispatcher project, even while dispatch tabs are open. The background service uses the new setting the next time it reads the file. The panel doesn't say the setting was changed, and what you see may still be the old one, especially a dispatcher draft that is already open. If what would be started no longer matches the card when you confirm, that attempt is refused. Dispatchers that are already open don't switch projects or stop, and work whose content hasn't changed can still start.

Such a program could already run Claude Code by itself without going through Fledge. So don't treat "this tab is in the panel" as proof that you approved it.

The panel also can't tell who wrote a proposal: work tabs can write to the same run's proposals folder. Judge a card by its content, not by the assumption that the dispatcher wrote it.

## Known limitations

### Before you press

- **Repeated clicks don't start work, but only this much is guaranteed**: while the window isn't moving, using only the mouse to click repeatedly where "Approve", "Approve selected" or "Start" could originally be clicked doesn't start work. Moving up and hitting "Start work", confirming with the keyboard, or confirming without reading the title can. While the window is moving, a separate check applies; it hasn't been verified in a real Fledge window.
- If the view happens to shift, the confirmation may be for another card. Check the title and request ID, and press "Cancel" if they're wrong.
- Clicking right after a toast that covered a button disappears may tick a box, mark a card as read, or open a confirmation. It doesn't start work directly.
- The click right after the system folder picker or context menu closes, or after you drop something you dragged or cancel the drag, may also hit a button underneath. At most it opens a confirmation, but it may also tick or untick a box or mark a card as read. Check which items are selected before you approve. Whether opening and closing a system menu over the confirmation can hit "Start work" hasn't been verified.
- If the window is too narrow or too short for the confirmation, you're asked to enlarge it or collapse the sidebar.
- With the keyboard only, focus doesn't come back by itself after a checkbox or "I've read it" is paused; press Tab once more. While the Settings window is open, Tab can still reach the panel underneath, so check where the focus is before you press.
- Not every invisible character can be caught, and a few legitimate ones are blocked, such as the flag of England emoji.

### After work starts

- Your approval applies to the exact content shown on the card, not to the files in the project: later changes to those files aren't blocked. Fledge checks again that it's the same folder before starting, but a very short gap remains between that check and the program starting.
- Fledge only knows that the program was opened, not whether it has started working.
- When a start is refused, Fledge doesn't tell the dispatcher; you have to.
- In rare cases a tab that was just opened doesn't appear by itself. Press "Attach" under "In progress".
- The first time you go to a tab opened in the background, its layout may be redrawn.
- A key you hold down while switching tabs may be sent to the program you switch to.

### When you're not sure whether it started

- Something that ends right after it starts may have no tab and may not be listed under "In progress", and the panel won't say that it ran. **Not finding a tab doesn't prove that it never ran.**
- Before submitting it again, check "In progress" and the work tabs, expand "Earlier requests", go back to the original run to see the result, and check in the project whether the work was done. Submitting right away may do the same work twice.
- Once a request disappears from the list, its result stays only in the original run and on the current screen; switching runs or reloading loses it. Inbox results may be folded into "Earlier requests".
- When the same ID comes back with new content, it may still show why the previous attempt didn't start. If two requests with the same title have both disappeared, you can't tell which one a message is about.

### Tabs and closing

- A reattached tab doesn't show its earlier scrollback, and if it was printing at the moment it was disconnected, a little output may be missing.
- If an unattached tab prints a lot in the first 60 seconds, its program may pause until someone reads the output. After 60 seconds the output is read and not kept the next time the panel updates; if the panel can't update, the program may stay paused. When you reattach it, you see only the current screen.
- If you press close and it doesn't close, text typed during that time, text still waiting to be sent, and output from that time may all be lost.
- If the connection drops after a close was sent, you can act again only after at least about 10 seconds and once the panel has read the latest state. The original close may arrive later, so **a tab you reattach can still end suddenly**; don't type anything important in it yet.
- Closing work usually takes up to about 4 seconds, about 8 when it's retried, and longer when things are busy. After closing a dispatcher you may occasionally see "Ended, but the process is still running"; you can close it again, but it may still not close.
- If a program never reads its input, the input takes up memory until that tab ends. It builds up even if you don't type, because the terminal answers the program's queries automatically, and there's no limit; close such a tab when you see one.

### Other

- **After Fledge or its background service restarts, earlier runs are no longer shown** and can't be resumed, and the record of what you approved is cleared. The files are still there; open a new dispatcher and submit again. Requests left in the inbox may appear again.
- Within one run, a proposal ID that has been started can't be used again; different runs can use the same ID. An inbox ID that has been started can't be used again until Fledge or its background service restarts.
- After you switch the interface language, cards you haven't approved change to the new language and need to be read again.
- If one start gets stuck, other starts, panel updates and settings changes may have to wait for it. When things are too busy, "New dispatcher" may ask you to try again; if a start you already sent is still being checked, wait for the panel to find out instead of submitting it again. Closing a dispatcher doesn't wait for the checks before it, but does wait while a program is being created.
- With a very large number of proposal files that are near the size limit and packed with tiny pieces of data, the panel's buttons may stay unavailable. Restarting Fledge fixes it. Proposals written in the format above normally don't cause this.
- Only ordinary file permissions are checked on the dispatch folder, not macOS access control lists (ACLs). A request file that others can write to, or that has a hard link elsewhere, isn't necessarily blocked either, so these checks don't prove who wrote a file. Putting it on a network drive isn't recommended.
- If the dispatcher project is cleared directly in the settings file while dispatch tabs are open, cards say "This project isn't in the sidebar." The real reason is that no dispatcher project is set.
- If two settings cards are saved at almost the same time (or you save right after opening Settings) and the one sent first comes back later, "Dispatcher project" may show an old value. "Dispatch" in the sidebar may disappear with it, or come back after you turned dispatch off (opening it says the feature is off); the "New dispatcher" button may disappear too. The saved setting hasn't changed at that point. Close and reopen Settings: once the latest settings have been read, the display is usually right again, but it may still show the old value just after opening. **If it looks wrong, don't press "Save" on this card**: that stores the old value and may clear the dispatcher project. While a dispatcher or its work is still running, such a save is refused.
- If the connection drops while you're saving "Dispatcher project", or there's no response for about 10 seconds, that save may still go through later. Even after the display has been read again, the value it shows may be out of date. If it was read only after you closed Settings and you open them again much later, they may still first say "This is the setting as it was just read. Check that it's the one you want.", although that was a while ago. Open Settings again a little later to check the current value.
- If a save says the project you just picked can't be found, it means the project being saved. If you press "Save" without picking again, that's the one already shown in the menu.
- Whether an inbox request goes under "Earlier requests", with a reminder that it may have been handled already, depends partly on the file's modification time. If that time changes while you're confirming the same content, the reminder may not appear in time; what gets started isn't different because of it.
- Once a run has ended, every proposal in it that wasn't handled says "This run has ended, so no new work can be started."; even if the file actually can't be read, you won't see that reason.
- If you restart the background service right after sending a start, the panel may briefly show the start result from the previous launch, until it reads the new state.
- Ended dispatchers aren't tucked away separately: they stay in the same row as the running ones, after them, so the row gets long after many runs.
- If you right-click in a terminal, choose "Paste" and switch to another tab right away, the text may still go into the original tab. Regular tabs do this too.
- If a regular tab loses its connection just as it opens and then reconnects, pasting several lines afterwards may send them one line at a time. Dispatch tabs don't do this.
- Dispatchers don't coordinate with each other. The limits count only within one Fledge window and one launch.
