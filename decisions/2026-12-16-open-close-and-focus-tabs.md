# Open, close and focus tabs

## Status

**Accepted**

## Context

The first version arranged tabs and nothing else (`2026-12-14-arrange-tabs-without-closing-or-opening-them.md`).
Agents working for the person still had to ask them to open a page, close what a task left
behind, or bring a tab to the front. agent-tabs offers all three, and the operator asked for them
once each had a form that keeps the tool's promise not to disturb the person.

## Decision

The command gains three commands, each with the narrowest effect that does the job:

- `open` creates tabs in the background in a window that is already open. It never makes the new
  tab active unless `--active` is given, and even then never focuses or raises the window. It
  opens only http and https pages and the new-tab page. Undo closes the tabs it opened.
- `close` records each tab's page, window, position, group and pinning before closing it, and
  undo reopens each in the background where it was, recreating a closed window's tabs in the
  window used last and a vanished group by title and color. It refuses pinned tabs, the active
  tab of any window without `--force`, and tabs whose page undo could not open again, so a close
  can be undone while it remains in the history.
- `focus` activates a tab and raises its window. It is the only command that raises a window, is
  not recorded for undo, and is for a person who asked to be shown something. `open --active` and
  `close --force` also change what a window shows, and only when asked.

Arranging keeps every guarantee it had. All three run on the existing `tabs` permission.

## Alternatives

- **Restore closed tabs with the `sessions` permission.** `chrome.sessions.restore` reopens tabs
  from Chrome's own recently-closed list, which may bring back more of a tab than its URL. It
  needs a permission the extension lacks, whose warning alongside `tabs` reads "Read your
  browsing history on all your signed-in devices", and Chrome's documentation promises neither
  where the tab reopens nor what it keeps. Reopening by URL loses history, but it works for every
  recorded tab and puts it where it was.
- **Close any tab, including browser pages and pinned tabs.** Undo could not reopen a browser
  page by URL, and a pinned tab is one the person chose to keep; both stay a manual close.
- **Let `open` activate by default, as agent-tabs does.** That moves attention on every call, the
  disturbance the tool exists to avoid.
- **Close only after a separate confirmation step, as agent-tabs does.** Undo makes a close
  recoverable, and `--dry-run` previews it, so the confirmation belongs to the agent's
  conversation with the person. The command's `--help` states when an agent needs that yes, so
  agents that only run the command see the rule too.
- **Refuse closing the active tab of the window used last only.** That left the tab on screen in
  every other window closable without `--force`. An agent or scheduled job can't tell which of
  those windows the person is reading, so every window's active tab is refused.

## Consequences

- Arrangements, `open` and `close` enter one undo history of 20 changes, shared by every caller.
  Undo restores what still qualifies: a reopened tab gets its page and place back (in another
  window if its window closed), but loads fresh, without its history, form input or scroll
  position, and gets a new id. `focus` is never recorded.
- An agent can finish a task end to end: open what it needs, close what it opened, and show the
  person the result when asked.
- The extension now has primitives that create, close and focus, so the refusals in
  `src/guards.ts` and the version check carry more of the safety than they did.
