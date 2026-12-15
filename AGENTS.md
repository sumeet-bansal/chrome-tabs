# chrome-tabs

A command for reading and arranging the tabs of a running Chrome: a Manifest V3 extension, a
native messaging host, and the command, which talks to the host over a Unix socket. Code, tests
and docs follow the `side-project-guidelines` skill: load it before changing any of them.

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

```
chrome-tabs status | list
chrome-tabs group <tabId...> --title T [--color C]
chrome-tabs ungroup <tabId...>
chrome-tabs move <tabId...> (--index N | --after TAB | --to-group T) [--window W]
chrome-tabs edit-group <groupId> [--title T] [--color C] [--collapsed | --expanded]
chrome-tabs apply <layout.json> [--dry-run]
chrome-tabs undo
```

- `status` succeeds only when a read round-trips through the extension.
- Add `--json` for structured output. Errors then print `{"error": ...}` on stdout as well.
- Exit status: 0 done; 1 an error, a refusal or no connection, with nothing changed unless the
  message says so; 2 the change applied but the windows differ from the plan.
- Ids come from `list`; they last until the browser restarts.
- `group` adds to the window's group with that exact title, or creates one where the first named
  tab is. `move --index` is the tab's final position; a tab moved strictly inside a group joins it,
  anywhere else it leaves its group.
- A layout is `{ "window"?, "groups": [{ "title", "color"?, "collapsed"?, "tabIds"?, "urls"? }] }`.
  `urls` are whole-URL patterns where `*` matches anything. Ids win over patterns, the first group
  to name a tab claims it, pinned tabs are never claimed, and a group with the same title already
  in the window is reused. With no `window`, it arranges the only window, or else the focused one.
- Colors: grey, blue, red, yellow, green, pink, purple, cyan, orange.

## How it fits together

- `src/names.ts` derives every name (command, host binary, native host name, environment
  variables) from `package.json`. A rename starts there.
- `src/protocol.ts` defines the messages and the extension's primitives; `src/guards.ts` holds
  the refusals, which the planner and the extension both check.
- The planners (`src/plan.ts`, `src/layout.ts`) turn a snapshot and a request into a
  `WindowTarget`, the desired order and grouping of a window. `src/converge.ts` carries targets
  out and verifies them, for every command and for undo.
- `src/cli/change.ts` is the one sequence every change runs: plan, refuse or preview, record for
  undo, converge, report.
- State lives in `~/Library/Application Support/chrome-tabs/` (0700): the socket, `undo.json`,
  `change.lock` (one change at a time), `host.lock` (one host, so one Chrome profile, at a time),
  and weekly JSONL logs in `logs/`.
- Environment: `CHROME_TABS_HOME` moves that directory, `CHROME_TABS_LOGS` the logs alone, and
  `CHROME_TABS_STEP_DELAY_MS` pauses between change steps so a test can act mid-change.

## Rules

- The extension never gets a primitive that activates, focuses, creates, reloads, navigates,
  discards or closes anything. Its permissions stay `tabs`, `tabGroups` and `nativeMessaging`;
  ask the operator before adding one.
- A new refusal goes in `src/guards.ts` and is checked by both the planner and the primitive.
- The extension's id comes from the public key in `src/extension/public-key.ts`. Changing the key
  changes the id, and installed hosts stop accepting the extension until reinstalled.
- Tests run in headless Chromium with a throwaway profile, and the native host is registered
  inside that profile. Never point a test at a real Chrome profile, and use invented page content.
- This repository is public: no personal data, real tab titles or URLs, or local paths in commits.
