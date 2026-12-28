# Dispatch panel (experimental)

**English** · [繁體中文](dispatch.md)

> Let one Claude Code conversation act as the "dispatcher" and propose which work to start. Fledge opens a tab only after you have read the full text in the panel and confirmed it.
> This is experimental: the file format and the behavior may change. With no dispatcher project set, Fledge works as if this feature didn't exist.

## Getting started

1. Open Settings → "Projects" and scroll to "Dispatcher project" at the bottom.
2. Pick a project and press "Save". Only projects already in the sidebar can be picked. "Dispatch" appears in the sidebar.
3. Click "Dispatch" to open the panel, then press "New dispatcher". The card lists the project, the account, and the text Fledge adds at the start.
4. Press "Start". A confirmation appears; press "Start work" there.
5. The view stays on the panel, and the header says "The dispatcher is ready. Find it in the tabs above." Go to that tab and tell it what to do.

To turn the feature off, close the dispatcher and the work it started, go back to the same place, choose "Off" and press "Save". While dispatch tabs are open, the setting can't be changed or cleared.

## Approving work

To start work, the dispatcher writes a proposal file. A card appears under "Waiting for you" with the project, account, config folder, work ID, request ID, and the full brief.

1. Read the card. To start several at once, select them first; they start in the order you selected them.
2. Press "Approve" (or "Approve selected: N"). This only opens a confirmation. Nothing has started yet.
3. Check the title, project, number of items and request ID in the confirmation, then press "Start work".

Started work is listed under "In progress", where you can go to it, attach it, or close it. Tabs open in the background and the view stays on the panel.

- Each dispatcher can have up to 3 pieces of work at a time, and all dispatchers together up to 6.
- If a card's content changes, you are asked to read it again before you can approve it. If it changes while the confirmation is open, the confirmation closes by itself.
- A new tab has the same permissions as the Claude Code tabs you open yourself. Fledge adds no arguments that loosen permissions, pick a model, or change settings.
- If the project hasn't been trusted in Claude Code yet, the new tab stops and asks whether to trust it. **The panel doesn't tell you**; you have to go to the tab and look.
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
| `id` | lowercase letters, digits and hyphens, up to 32 characters, same as the file name (`fix-login.json`) |
| `project` | full path of the project. It must be in the sidebar and can't be the dispatcher project. Ignored for `inbox` requests |
| `title` | a single line, up to 80 characters. No `@` or backticks, and it can't start with `/`, `!` or `#` |
| `brief` | up to 8,000 characters, line breaks allowed. `@` is replaced with the full-width `＠` so Claude Code doesn't take it as a file to read |

- Neither the title nor the brief may contain invisible characters, except the ones emoji are built from.
- A file can be up to 128 KB. The panel reads up to 50 proposals per run and 20 inbox requests at a time, newest first.
- Files with invalid names aren't opened; the panel only says how many it skipped.
- Fledge creates `runs/`; you create `inbox/` yourself. The folders must be yours and nobody else may write to them, or the panel says they can't be read.
- **Don't put passwords or keys in a brief.** It ends up in the program's launch arguments, which programs running under the same account on the same computer can see.

### Inbox files are never deleted for you

Fledge doesn't delete or move any request file. Ones handled since this launch are no longer shown. After a restart, files that are still there go under "Earlier requests", because Fledge can't tell whether you handled them. Delete the ones you don't need from the folder. The same goes for old `runs/<run ID>/` folders: once the run has ended, you can delete them.

## When a card can't be started

The program records the reason as a code; the panel shows a plain explanation.

| Code | Meaning | What to do |
|---|---|---|
| `unreadable` | The file can't be read: wrong format, too large, not finished, or not yours | It recovers once the file is complete. If it doesn't, check the format and the owner |
| `id_mismatch` | The `id` inside the file differs from the file name | Make them the same |
| `id_reused` | This ID was already started, and the content has changed | Submit it again with a new ID |
| `start_lost` | Contact was lost while starting, and it may have run | It can't be approved again. Submit it with a new ID; the slot it takes up is freed only when Fledge restarts |
| `title_invalid` | The title breaks the rules | Fix it using the table above |
| `brief_empty` | There's no brief | Add one |
| `brief_too_long` | The brief is over 8,000 characters | Shorten it, or put it in a file in the project and ask for that file to be read |
| `brief_has_control` | The brief contains invisible characters | Remove them; text copied from web pages often has them |
| `project_unknown` | The project isn't in the sidebar | Add the project to Fledge first |
| `project_missing` | The project's folder can't be found | Check the path |
| `project_is_dispatcher` | This is the dispatcher's own project | Use another project |
| `account_unresolved` | The project's account isn't set up | Check Settings → "Accounts & fees" |
| `account_ambiguous` | The same folder is in the sidebar more than once with different accounts | Keep only one |
| `config_unreadable` | Fledge's settings file can't be read | Check the settings file |
| `path_unsupported` | The path or account contains invisible characters or `@` | Rename the folder |
| `run_ended` | This run has ended | Open a new dispatcher and ask it to submit again |

## What this protects against, and what it doesn't

**It protects against a misled conversation.** If a tab reads a web page or a file with instructions hidden in it and writes a reasonable-looking proposal, all it can do is add a card to the panel. Writing files alone doesn't start anything.

**It doesn't protect against programs running under the same account on your computer**, including programs started by commands in a tab. They can bypass the panel:

- They can get hold of the token Fledge uses internally and ask for work to be started directly, with no confirmation on screen. This works in practice in an isolated test setup.
- They can edit Fledge's settings file and replace the dispatcher project. The change takes effect immediately, even while dispatch tabs are open, and the panel doesn't say the setting was changed. The card and the confirmation do show the project that will really be used, so look at the path before you press.

Such a program could already run Claude Code by itself without going through Fledge. So don't treat "this tab is in the panel" as proof that you approved it.

The panel also can't tell who wrote a proposal: work tabs can write to the same run's proposals folder. Judge a card by its content, not by the assumption that the dispatcher wrote it.

## Known limitations

### Before you press

- **Repeated clicks don't start work, but only this much is guaranteed**: while the window isn't moving, clicking repeatedly where "Approve", "Approve selected" or "Start" could be clicked doesn't start work. Moving up and hitting "Start work", confirming with the keyboard, or confirming without reading the title can.
- If the view happens to shift, the confirmation may be for another card. Check the title and request ID, and press "Cancel" if they're wrong.
- Clicking right after a toast that covered a button disappears may tick a box, mark a card as read, or open a confirmation. It doesn't start work directly.
- The click right after the system folder picker or context menu closes, or after you drop something you dragged, may also hit a button underneath. At most it opens a confirmation. Whether opening and closing a system menu over the confirmation can hit "Start work" hasn't been verified.
- If the window is too narrow or too short for the confirmation, you're asked to enlarge it or collapse the sidebar.
- Not every invisible character can be caught, and a few legitimate ones are blocked, such as the flag of England emoji.

### After work starts

- What your approval fixes is the content handed to Claude Code, not the files in the project. Later changes to files in the project folder aren't blocked.
- Fledge only knows that the program was opened, not whether it has started working.
- If work ends right after it starts, the panel may not say that it ran. Before submitting it again, check "In progress" and the work tabs.
- When a start is refused, Fledge doesn't tell the dispatcher; you have to.
- In rare cases a tab that was just opened doesn't appear by itself. Press "Attach" under "In progress".
- The first time you go to a tab opened in the background, its layout may be redrawn.
- A key you hold down while switching tabs may be sent to the program you switch to.

### Tabs and closing

- A reattached tab doesn't show its earlier scrollback, and if it was printing at the moment it was disconnected, a little output may be missing.
- Output from a tab left unattached for more than 60 seconds isn't kept; when you reattach it, you see only the current screen.
- If you press close and it doesn't close, text typed during that time may be lost.
- Closing work usually takes up to about 4 seconds. After closing a dispatcher you may occasionally see "Ended, but the process is still running"; close it once more.
- If a program never reads its input, the input takes up memory until that tab ends.

### Other

- **After Fledge restarts, earlier runs are no longer shown** and can't be resumed. The files are still there; open a new dispatcher and submit again.
- Once an ID has been started, it can't be used again until Fledge restarts.
- After you switch the interface language, cards you haven't approved change to the new language and need to be read again.
- If one start gets stuck, other starts, panel updates and settings changes wait for it. Closing a dispatcher isn't affected.
- With a very large number of proposal files near the size limit, the panel slows down. Restarting Fledge fixes it.
- Only ordinary file permissions are checked on the dispatch folder, not macOS access control lists (ACLs). Putting it on a network drive isn't recommended.
- If the dispatcher project is cleared directly in the settings file while dispatch tabs are open, cards say "This project isn't in the sidebar." The real reason is that no dispatcher project is set.
- Dispatchers don't coordinate with each other. The limits count only within one Fledge window and one launch.
