# Tasks, the resume note, and two skills

**English** · [繁體中文](tasks-and-resume-note.md)

> This guide covers the "what you ask the AI to remember" layer and how its pieces fit together: the task panel, the resume note, `fledge-tasks`, and `resume-note`.
> By the end you'll know the file formats, what a typical day looks like, and what Fledge deliberately leaves alone.

<img src="../assets/screenshot-tasks.png" alt="Task panel" width="820">

## Three parts

| Part | Where it lives | What it does |
|---|---|---|
| Task panel | Fledge's "Tasks" tab | Reads and writes each project's `.fledge/tasks/*.md`; reads the first 20 lines of `.fledge/state.md` to pull out the "next step" |
| `fledge-tasks` skill | `~/.claude/skills/fledge-tasks/` | Lets Claude Code read and write the same stack of task files |
| `resume-note` skill | `~/.claude/skills/resume-note/` | Lets Claude Code write `.fledge/state.md` when you wrap up |

The panel is fully usable without the skills — add, change status, delete, edit in place, open in an external editor; nothing is missing. What you lose is the AI side: without the skills, Claude doesn't know the format, so it can't open tasks or write the resume note, and the "next step" column stays empty.

## File formats

### A task: `.fledge/tasks/NN-short-name.md`

One file per item. No database, no index file — the panel and the AI both read and write the markdown files directly.

```markdown
---
status: todo
source: me
created: 2026-09-13
---

# Export filename should be configurable

It's hard-coded right now; a second export overwrites the first.
```

| Where | Field | Value |
|---|---|---|
| Filename prefix `NN` | Number | Sequential from `01`; the **single source of truth**, never written into frontmatter |
| frontmatter | `status` | `todo` / `doing` / `done` / `parked` (Parked: "later" — not counted as unfinished; folded under To do in the panel) |
| frontmatter | `source` | `me` (created from the panel) or `ai` (opened by Claude) |
| frontmatter | `created` | `YYYY-MM-DD` |
| First `# ` line | Title | One line |
| After that | Body | Free text, optional |

Field names and values are always in English — that's the format contract between the panel and the skill. The title and body can be in any language.

**Numbers can collide.** The panel and the AI each assign numbers ("highest + 1"), so creating tasks from both at the same time can produce the same number. When that happens, the panel shows both, flags both, and you rename one of the files by hand. Not adding locking is deliberate: a coordination mechanism for a rare case isn't worth the complexity.

### The resume note: `.fledge/state.md`

Overwritten, not appended — it records where things stand now, not history. History is what git log is for.

The short form (most wrap-ups):

```markdown
# project-name — wire the export filename to config

> Updated: 2026-09-13

**Stuck on**: `build_filename()` in `routes/export.py` isn't wired to the setting yet

**Next**: read `export_name` from config, pass it into `build_filename()`, add one test

**Gotcha**: run tests with `.venv/bin/pytest`; the system python has no pytest
```

The full form (for when a phase is done and the next hasn't started) adds five sections: what to load, what state to confirm, the full procedure, working conventions, and things a fresh session needs to know. The template is in the skill.

**The `**Next**:` label is the contract with the panel.** The panel reads only the first 20 lines of the file and recognizes only this label (`**下一步**：` works too, regardless of UI language). If the label isn't in the first 20 lines, the "next step" card doesn't appear.

**The first line is a contract too.** The panel takes the part after ` — ` in `# project-name — phase` and shows it as the title of the "next step" card, so the phase should say which piece of work this is, not a fixed phrase like "current state". It must be the first line starting with `# ` within the first 20 lines, and the separator is "—" with one space on each side; without it, the panel shows the whole line.

## Day to day

1. **Start of the day**: open the Tasks tab — project tree on the left, ticket list in the middle; click "Next step" and a drawer opens on the right with the whole resume note, the one the AI wrote when you last wrapped up; you can edit it right there in the drawer and hit Save.
2. **Pick a project**: the middle column becomes that project's ticket list; click a ticket and its content opens in a drawer on the right. Edit the body right there (a small markdown subset, with drafts so switching tabs loses nothing), or hit "open in editor" to use your own.
3. **Open a session and work**: click the project in the sidebar. When something comes up that needs handling later, tell Claude "**open a task** for this". It writes a file in the format above; switch back to the panel and it's there.
4. **Ask for status**: "**what's on the list**", "**what's still open**" — Claude reads only the frontmatter and titles; it never dumps every task's body into context.
5. **Wrap up**: "**write the resume note**". Claude writes it from what the session actually did; you don't type a thing.

### Saying "remember this" goes to the memory system instead

Claude Code's built-in memory system also responds to "remember this", and it outranks any skill. Say just "remember this" and the memory system usually takes it — `fledge-tasks` never even loads. The dividing line:

| What you want to keep | Say | Where it goes |
|---|---|---|
| Something this project needs done later | "open a task", "add it to the list" | `.fledge/tasks/` |
| A preference, a correction to how it works, a cross-project fact | "remember this" | Claude Code's own memory |

This came up for real during packaging acceptance; it isn't a guess.

## Installing the skills

```bash
cp -R skills/fledge-tasks skills/resume-note ~/.claude/skills/
```

With multiple accounts (multiple config directories), point the other accounts' `skills/` at the same directory so every skill only has to be installed once:

```bash
ln -s ~/.claude/skills ~/.claude-other/skills
```

The onboarding wizard's "shared setup" step does exactly this (plus settings and plugins) — if you went through the wizard, there's nothing to do by hand.

## What it deliberately leaves alone

- **It doesn't decide what's worth keeping.** The AI never opens a task on its own — if you didn't ask, it doesn't. Deciding what's worth recording is your job.
- **It doesn't delete tasks.** Done means `status: done`; the file stays. Analysis that vanishes the moment it's finished is exactly what this is designed to prevent.
- **It doesn't edit `.gitignore`.** `.fledge/` is local working state and usually shouldn't be versioned. To exclude it, add a `.fledge/` line yourself.
- **It doesn't back up `.fledge/`.** The backup feature collects the Claude ecosystem (account config directories, `~/.agents`), not each project's `.fledge/`. Change machines or delete it by mistake and it's gone. Known trade-off.
- **It doesn't install skills from inside the app.** Copy them yourself.

## Appendix: `handoff`

`resume-note` is for wrapping up; `handoff` is for "context is running out, continue in a new conversation". It calls `resume-note` for the full form, then records a test baseline, checks the branch state, lists memory candidates, and finally hands you three sentences to paste into the new conversation.

It's tied to the author's own workflow (spec → plan → task-by-task execution, a progress ledger, Codex adversarial review) and may not fit yours as-is. It ships in `skills/handoff/` as a reference.
