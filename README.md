# chrome-tabs

A command that lets agents and scheduled jobs read and arrange the tabs of a running Chrome:
list windows, tabs and groups, put tabs into titled and colored groups, move them, and lay out a
whole window from a file. Changes happen live, in the background, while the browser is in use,
and the last 20 can be undone.

`chrome-tabs` is a placeholder name.

## What using it looks like

```
$ chrome-tabs list
window 1754820911 (focused)
  1754820912  Release checklist  https://docs.example.com/release  [pinned]
  group 1754820930 "Reading" blue
    1754820913  A long essay  https://essays.example.com/long
    1754820915  Another essay  https://essays.example.com/another
  1754820914  Inbox  https://mail.example.com/  [active]

$ chrome-tabs group 1754820914 --title Mail --color green
applied

$ chrome-tabs apply morning.json --dry-run
dry run, nothing changed. Planned result:
...

$ chrome-tabs undo
applied
```

Every command takes `--json` for machine-readable output. A layout file names groups in order,
and each group's tabs by id or by URL pattern:

```json
{
  "groups": [
    { "title": "Docs", "color": "blue", "urls": ["https://docs.example.com/*"] },
    { "title": "Reading", "collapsed": true, "urls": ["https://essays.example.com/*"] }
  ]
}
```

Applying it puts pinned tabs first, then the named groups in order, then every other tab in its
current order and group.

## Guarantees

- **Nothing on screen changes but the arrangement.** No command changes which tab is active,
  focuses or raises a window, or reloads, navigates, discards, closes or opens a tab or window.
  The extension has no operation that does any of these: it can only read, group, ungroup, move,
  and edit groups.
- **Changes Chrome would carry out with a side effect are refused,** with a message and nothing
  changed: grouping or moving a pinned tab (Chrome would unpin it), moving a window's active tab
  to another window, and collapsing the group that holds a window's active tab (both would make
  Chrome activate another tab).
- **Incognito windows are invisible.** The extension cannot run in incognito, and nothing reports
  or touches an incognito window.
- **Every change is checked.** Before a change, the affected windows' order and grouping are
  recorded for undo. Afterwards they are read back and compared with the plan, and any difference
  is reported. Tabs closed during a change are skipped and reported.
- **It fails closed.** When Chrome is closed, the extension is not running, or Chrome does not
  answer within 5 seconds, the command exits non-zero with a plain message. A failure before the
  first step changes nothing; one partway through says that part of the change may have applied,
  and undo reverts it.
- **One change at a time.** Concurrent commands queue for up to 10 seconds instead of
  interleaving.

## Limits

- Chrome only, one profile at a time: the first profile with the extension serves the command.
- Tabs are never closed or opened.
- A layout arranges one window, and the tabs it names by id must already be in that window.
- A change applies step by step, so a person rearranging tabs during it can leave a difference
  from the plan. The command reports it and exits with status 2, and undo still works. A tab moved
  to another window during a change stays there and is reported.
- Chrome keeps the extension running while the command's host is connected. If Chrome stops the
  extension anyway (as its developer tools can), the next browser event (a tab opening, closing,
  switching or loading) restarts it. Until then commands fail closed.
- Undo restores tabs that still show the page they showed. A tab that navigated, changed pinning
  or closed since is skipped and reported; skipped tabs still open, and tabs opened since, go
  after the restored ones.

## How it works

```mermaid
flowchart LR
  A[agent or job] -->|runs| C[chrome-tabs]
  C <-->|Unix socket| H[native host]
  H <-->|native messaging| E[extension]
  E <-->|chrome.tabs and chrome.tabGroups| B[Chrome]
```

- **The command** holds the logic. It reads every normal window, plans the change as a desired
  order and grouping, refuses what would disturb the screen, and carries the plan out through the
  extension one step at a time. It then reads the windows back and checks them.
- **The native host** is a small program Chrome starts when the extension connects, and stops
  when Chrome closes. It relays the command's requests to the extension over a socket readable by
  the current user only.
- **The extension** keeps its connection to the host open, which keeps it running, and exposes
  only six operations: read, group, ungroup, move tabs, move a group, and edit a group. Each one
  checks the refusals again against live state just before calling Chrome.

The design takes several ideas from [agent-tabs](https://github.com/fabiofeichtinger/agent-tabs)
(MIT): keeping the extension alive through its open native port, reconnecting with backoff,
waking on browser events, and a private socket directory. The reasons for building separately are
in `decisions/`.
