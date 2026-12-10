# GitTree · detail guide

GitTree is for people who run long DSH (DeepSeek Harness) desktop sessions with several subagents: it turns **one session** into a multi-lane event tree, so you can see who did what, in which order, and where each subagent merged back — instead of scrolling one flat log. It generates no model traffic of its own: the panel renders state the session already holds.

![GitTree panel: lane cards, fork beams and event glyphs](shots/hero.png)

## Panel tour

Top to bottom, every part of the tab:

- **Header** — the `GitTree` label, the live counter (`N events · N lanes`; while searching it becomes `matched N / M events`), the search box, the language toggle (`EN` / `中`), four view buttons and the export menu.
- **View buttons** — `Focus` narrows to the lane currently focused (it reads `All` when a lane is focused, and clicking clears the focus), `Overview` compresses row height into a dot matrix, `Demo` swaps in static sample data, `Follow` keeps the canvas pinned to the newest row. All four are toggles; focus, overview and follow are remembered across reloads, demo is not.
- **Search** — case-insensitive substring match over a row's title, detail, tool name and call id. It filters only the rows already loaded, pauses `Follow` while active, and shows a "no events match" message with a clear button on zero hits.
- **Export** — a small menu under the button: `Copy Markdown`, `Download Markdown`, `Download SVG`.

![Real panel close-up: lane cards and the event tree](shots/panel-real.png)

- **Launcher bar** — one icon per entry from the plugin's `apps.json` (see below). Clicking starts that program/link on your machine, adds a `Launch <name>` row to the tree and flies a beam from the icon to the row.
- **Lane cards** — one card per lane (main session + each subagent), with the lane color as left border and a running/ended state. Click a card to focus that lane (the rest dims); click again to return to all.
- **Event canvas** — an SVG layer draws lane lines plus dashed fork and merge curves; the rows themselves are absolutely positioned DOM, hovering a row opens a tooltip (glyph name, lane, time, title, detail, error), clicking a row tries to scroll the conversation to that event.
- **Footer** — `events · lanes · time span · errors · top-5 tools`, the glyph legend, and a `Load earlier subagents` button when only the tail page is loaded.

![Demo mode: static sample data with a parallel dispatch](shots/demo.png)

![Search hits highlighted in the tree](shots/search.png)

![Export menu: Markdown and standalone SVG](shots/export.png)

![English UI: the language toggle is remembered](shots/lang-en.png)

## Trimming lanes: Recent 6

The header's `Recent 6` toggle (`最近 6 个` in Chinese) is off by default. Turn it on and the panel keeps the main session plus the 6 subagents that worked most recently; every other lane folds away, and a footer line says how many subagents are hidden.

"Most recently working" is decided in three steps:

1. subagents that are still running come first — what is happening now matters most;
2. then by end time, newest first — one that just finished matters more than one that ended long ago;
3. ties keep their original order, so nothing jumps around.

The main session lane is always kept and never takes one of the six slots.

This is a post-build filter: the tree is assembled in full first, so forks and merges are computed on the complete set, and only then are lanes chosen for display — picking lanes therefore cannot change the structure's meaning. The lanes that stay are renumbered (the main session is still 0, the rest 1..6) and every row's lane index is remapped with them, so horizontal positions stay contiguous with no gaps. Exports (Markdown / SVG / JSON) follow the filtered data, and the Markdown header notes that only the N most recent subagents are shown. With the toggle off, everything behaves exactly as before.

Why it exists: a single session can spawn dozens of subagents, and past a handful the lanes squeeze into one line and the interesting part disappears. In a retrospective, what you actually want is who was doing what during the most recent stretch.

## Glyph dictionary

Shape carries the meaning, not color. These are the 15 entries in the plugin's glyph table; the trigger column is the real classification rule in `client.js`.

| Glyph | Meaning | When it appears |
| --- | --- | --- |
| Circle with a check | review | `team_status_check` / `team_board` / `team_task_get` / `team_task_list` / `cordis_inspect_*`, or any tool name containing `review` / `inspect` / `check` |
| Hollow circle | commit | `write` / `edit` / `apply_patch` / `str_replace` / `multi_edit` / `office_*`, or a command containing `git commit` |
| Filled circle | push / delivery | `present` / `matrix_publish` / `video_ship` / `plugin_manager`, a command matching `git push` / `npm publish` / `pnpm publish` / `gh release`, or the last text-bearing assistant step of a turn |
| Green ✓ / red ✕ | test | a command or tool name matching `pytest` / `vitest` / `jest` / `npm test` / `pnpm test` / `cargo test` / `tsc` / `eslint`; the same glyph turns red when that run failed |
| Red circle with `!` | error | a `turn-error` event, or any tool result flagged `isError` |
| Red outlined `↻` | retry | a `model-retry` event |
| Folded-corner square | artifact | `mcp__forma__export` / `pcb_build` / `video_from_run` / `video_idea_to_film` |
| Amber ring | waiting | `wait_agent` / `ask_user_question`; context compaction is drawn with it too |
| Dashed ring | cross-reference | `send_message` / `list_agents`, or a `command` event |
| Diamond | handoff | `team_dispatch` / `team_task_create` / `team_task_update` / `skill`, plus the `Task …` row and subagent replies inside a child lane |
| Hollow ring | fork | the row where a subagent was spawned (`subagent` / `subagent_fork` / `workflow`) |
| Double ring | merge | the `Merge …` row written when a subagent finishes |
| Small hollow ring | start | a user turn (`Turn started`) and the first row of a child lane |
| Small dot | ordinary tool | every other tool call |
| Square brand badge | launcher call | a click on the launcher bar; background is the entry's `color`, text is its `glyph` |

## Launcher bar

Entries live in **`apps.json` in the plugin directory** (next to `index.js`; the repo ships the redacted `apps.example.json`, and it is used as a fallback with `source: "example"`). Each entry has an `id`, a `kind` (`url` / `exe` / `dir` / `file` / `shell`) and a `target`; an entry with `projects[]` opens a project menu first, whose last row means "open the app only". `{cwd}` is the only placeholder and is replaced with the current session workspace.

If no `apps.json` exists, the panel says so itself: the bar falls back to `apps.example.json` and a notice right under it explains that you are on the bundled example config. A config that fails to parse shows an amber warning with the error instead (a parse error wins over the example notice). The notice's `Dismiss` button hides it only for the current page load — it is not persisted, so a reload brings it back.

![Notice under the launcher bar: the bundled example config is in use](shots/apps-notice.png)

After a session gets compacted repeatedly, DSH prunes old records from the session store and the panel can only draw the current window. A note at the bottom then says where the tree starts, how many records are missing, and **whether those gaps can be paged back**:

![Records pruned by compaction cannot be recovered](shots/compacted.png)

![When the window starts late, earlier records really can be loaded](shots/paged.png)

The browser only ever sends an entry `id` (plus an optional project id and workspace path) to `POST /git-tree/launch`; the command itself stays on disk in the Host half and never reaches the page. Full field reference, five `kind` rules and three copy-paste examples: [APPS.md](APPS.md).

## Keyboard and accessibility

- **↓ / j** — move the selection to the next visible row.
- **↑ / k** — move the selection to the previous row.
- **Enter** — activate the selected row, same as clicking it (tries to scroll the conversation to that event).
- **Esc** — clear the search, clear the lane focus and close the export menu.
- Keys typed inside the search box are not hijacked; `Esc` there only clears the query.
- The canvas is exposed as a `tree` with `treeitem` rows, `aria-selected` and a roving `tabIndex`; toggle buttons expose `aria-pressed`; `prefers-reduced-motion` disables the animated beams.

## Limits

- Only the latest **1200 events** per session are kept; older ones fold into a single hint row, and one dispatch (fork → task → result → merge) is never cut in half. Search and the footer count only the loaded window.
- **SVG export is a static snapshot** of at most 400 rows: inline styles, no animation, no hover. Markdown export is a lane-grouped digest.
- Only **Chinese and English** are available, and the UI follows `navigator.language` on first run.
- **Demo mode is static sample data**, not your session.
- The client half adds no model traffic and no outbound network access — only same-origin `/git-tree/*` requests. The Host half exposes four routes: `/git-tree/apps`, `/git-tree/health`, `/git-tree/launch`, `/git-tree/icon/<id>`.

## Troubleshooting

- **No GitTree tab** — check the DevTools Console for lines prefixed `[git-tree]` (`apply`, `tab type registered`, `autoopen installed` is the healthy order) and the DSH startup log. A missing tab is an install problem, not a panel problem.
- **Launcher bar is empty** — open `GET /git-tree/health`: `source` is `user` (your `apps.json`), `example` (fallback sample — create your own file) or `none` (no config found); a non-null `error` means the JSON failed to parse and the whole bar is empty. Entries missing `id`/`target` or with a duplicate `id` are skipped silently.
- **An icon is a 404** — `icon` must be a plain filename inside the plugin's `icons/` directory (`.svg` or `.png`); paths that escape that directory are rejected. Without a usable icon the entry falls back to its `glyph` text.
- **A click reports a launch failure** — the panel shows the Host's `code`/`message` in a message line: bad target, missing file, non-`http(s)` URL or an unknown project id.

> The old placeholder image `preview.svg` is still in this directory; the screenshots above supersede it.