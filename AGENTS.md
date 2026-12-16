# chrome-tabs

A command for reading, arranging, opening, closing and focusing the tabs of a running Chrome: a
Manifest V3 extension, a native messaging host, and the command, which talks to the host over a
Unix socket. Code, tests and docs follow the `side-project-guidelines` skill: load it before
changing any of them.

## Commands

- `bun run build`: writes `dist/extension/` (the unpacked extension) and the compiled binaries
  `dist/chrome-tabs` and `dist/chrome-tabs-host`.
- `bun run check`: types, lint, format, the build, then every test.
- `bun test test/unit`: the pure planners, guards and framing, in under a second.
- `bun test test/browser`: the headless Chromium tests, a little over a minute, against the files
  already in `dist/`. Rebuild first after a source change.
- `bun run install-local`: builds, registers the native host with the user's Chrome, links the
  command into `~/.local/bin`, and prints the folder to load in `chrome://extensions` (Developer
  mode, Load unpacked). It writes outside the repo, so run it only when the operator asks. After a
  rebuild, press the reload icon on the extension's card.

## Using the command

`chrome-tabs --help` gives the syntax, and the README's Guarantees and Limits sections state what
each command changes and what undo restores. What neither says:

- `status` succeeds only when a read round-trips through the extension.
- Add `--json` for structured output. Errors then print `{"error": ...}` on stdout as well.
- Exit status: 0 done; 1 an error, a refusal or no connection; 2 the change applied but the
  windows differ from the plan or could not be read back to check it. After a lost connection or a failed read, run `list` before
  retrying: part of the change may have applied.
- Ids come from `list`; they last until the browser restarts.
- `group` adds to the window's group with that exact title, or creates one where the first named
  tab is. `move --index` is the tab's final position; a tab moved strictly inside a group joins it,
  anywhere else it leaves its group.
- A layout is `{ "window"?, "groups": [{ "title", "color"?, "collapsed"?, "tabIds"?, "urls"? }] }`.
  `urls` are whole-URL patterns where `*` matches anything. Ids win over patterns, the first group
  to name a tab claims it, pinned tabs are never claimed, and a group with the same title already
  in the window is reused. With no `window`, it arranges the only window, or else the focused one.
## When an agent may close or focus

`--help` carries the short form of these rules for agents that only run the command.

- `close` tab ids the person gave you, or tabs your task opened that still show the address they
  opened on. For any other choice (a title, an address, a description), show the
  `close --dry-run` list and get a yes for those ids. Use `--force` only when the person asked to
  close a tab they are looking at.
- `focus` only when the person asked to be shown something, never from a scheduled job: it
  interrupts whatever is on screen and cannot be undone.
- `open` stays in the background. Add `--active` only when the person asked to see the page.
- Undo is one history shared by every caller, scheduled jobs included, and `undo` reverts its
  newest entry. To clean up after your own task, close the tab ids you opened; run `undo` only
  when the newest change is yours.

## How it fits together

- `src/names.ts` derives every name (command, host binary, native host name, environment
  variables) from `package.json`. A rename starts there.
- `src/protocol.ts` defines the messages and the extension's primitives; `src/guards.ts` holds
  the refusals, which the planner and the extension both check.
- The planners (`src/plan.ts`, `src/layout.ts`) turn a snapshot and a request into a
  `WindowTarget`, the desired order and grouping of a window. `src/converge.ts` carries
  arrangement targets out and verifies them, including grouping newly opened tabs.
- `src/cli/change.ts` is the one sequence every arrangement runs: plan, refuse or preview, record
  for undo, converge, report. `src/cli/open-close.ts` runs `open`, `close`, `focus`, and undo of
  `open` and `close`, with its pure planning in `src/open-close.ts`. `focus` records no undo entry.
- State lives in `~/Library/Application Support/chrome-tabs/` (0700): the socket, `undo.json`,
  `change.lock` (one change at a time), `host.lock` (one host, so one Chrome profile, at a time),
  and weekly JSONL logs in `logs/`.
- Environment: `CHROME_TABS_HOME` moves that directory, `CHROME_TABS_LOGS` the logs alone, and
  `CHROME_TABS_STEP_DELAY_MS` pauses between change steps so a test can act mid-change.

## Rules

- Only three primitives go beyond order and grouping: `open-tab` (active only when asked),
  `close-tabs`, and `focus-tab`, the one that raises a window. No primitive reloads, navigates or
  discards a tab or creates a window; a new primitive that changes what is on screen is the
  operator's decision. Permissions stay `tabs`, `tabGroups` and `nativeMessaging`; ask the
  operator before adding one, since it changes what Chrome warns the extension can do.
- The command refuses an extension or host whose version differs from its own: bump the version
  in `package.json` with every protocol change.
- A new refusal goes in `src/guards.ts` and is checked by both the planner and the primitive.
- The extension's id comes from the public key in `src/extension/public-key.ts`. Changing the key
  changes the id, and installed hosts stop accepting the extension until reinstalled.
- Tests run in headless Chromium with a throwaway profile, and the native host is registered
  inside that profile. Never point a test at a real Chrome profile, and use invented page content.
- This repository is public: no personal data, real tab titles or URLs, or local paths in commits.
