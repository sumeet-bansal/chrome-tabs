# chrome-tabs

A command that lets agents and scheduled jobs read and arrange the tabs of a running Chrome:
list windows, tabs and groups, put tabs into titled and colored groups, move them, lay out a
whole window from a file, open and close tabs, and bring a tab to the front when asked. Changes
happen live, in the background, while the browser is in use, and the last 20 can be undone.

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

$ chrome-tabs open https://essays.example.com/third --group Reading
opened:
  1754820940  https://essays.example.com/third  window 1754820911, position 3, group 1754820930

$ chrome-tabs close 1754820913
closed:
  1754820913  A long essay  https://essays.example.com/long

$ chrome-tabs undo
reopened in the background (history and form input are not restored):
  1754820941  https://essays.example.com/long  window 1754820911, position 1, group 1754820930  (was 1754820913)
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

The commands fall into three kinds. Arranging and opening happen in the background; `close`
takes tabs away but can be undone; `focus` is the only command that raises a window. `open
--active` and `close --force` change what a window shows, and only when asked.

- **Arranging never changes what is on screen.** `list`, `group`, `ungroup`, `move`,
  `edit-group`, `apply` and undo of an arrangement never change which tab is active, focus or
  raise a window, or reload, navigate, discard, close or open a tab.
- **`open` loads pages in the background.** A new tab never becomes the active tab and no window
  is raised. With `--active` the new tab becomes its window's active tab, and the window is still
  neither focused nor raised. It opens only http and https pages and the new-tab page, refusing
  browser pages, files, scripts and inline data, and it opens tabs only in a window that is
  already open. Undo closes the tabs it opened.

  Placement: tabs go at the end of the window used last unless `--window`, `--index` or `--after`
  says otherwise, and never among pinned tabs. `--group` joins the window's group with that
  title, at its end, or creates the group where the tabs opened; `--color` colors only a group
  `open` creates. `--active` takes one URL.
- **`close` can be undone.** It refuses pinned tabs, tabs showing a page undo could not open
  again, and the active tab of any window unless given `--force`. Before closing it
  records each tab's page, window, position, group and pinning; undo reopens each in the
  background where it was, in its group. `--dry-run` lists what would close.
- **`focus` is the only command that raises a window.** It makes a tab active and raises its
  window, and is meant for a person who asked to be shown something. It cannot be undone.
- **Changes Chrome would carry out with a side effect are refused,** with a message and nothing
  changed: grouping or moving a pinned tab (Chrome would unpin it), moving a window's active tab
  to another window, and collapsing the group that holds a window's active tab (both would make
  Chrome activate another tab).
- **Incognito windows are invisible.** The extension cannot run in incognito, and nothing reports
  or touches an incognito window.
- **One undo history.** Arrangements, `open` and `close` enter a single history of the last 20
  changes, shared by every caller, scheduled jobs included; `undo` reverts the newest entry,
  whoever made it.
- **Every change is checked.** Before a change, what undo needs is recorded. Afterwards the
  windows are read back and compared with the plan, including which tab each window shows and
  which window is focused, and any difference is reported. Tabs closed during a change are
  skipped and reported.
- **It fails closed.** When Chrome is closed, the extension is not running, the extension or host
  Chrome runs is from another build than the command, or Chrome does not answer within 5 seconds,
  the command exits non-zero with a plain message. A failure before the first step changes
  nothing; one partway through says that part of the change may have applied, and undo reverts it.
- **One change at a time.** Concurrent commands queue for up to 10 seconds instead of
  interleaving.

## Limits

- Chrome only, one profile at a time: the first profile with the extension serves the command.
- A layout arranges one window, and the tabs it names by id must already be in that window.
- A change applies step by step, so a person rearranging tabs during it can leave a difference
  from the plan. The command reports it and exits with status 2, and undo still works. A tab moved
  to another window during a change stays there and is reported.
- Chrome keeps the extension running while the command's host is connected. If Chrome stops the
  extension anyway (as its developer tools can), the next browser event (a tab opening, closing,
  switching or loading) restarts it. Until then commands fail closed.
- Undo of an arrangement restores tabs that still show the page they showed. A tab that navigated,
  changed pinning or closed since is skipped and reported; skipped tabs still open, and tabs
  opened since, go after the restored ones.
- A reopened tab loads its page fresh: its back and forward history, form input and scroll
  position are gone, and it gets a new id. Closing every tab of a window (one of them is its
  active tab, so this takes `--force`) closes the window; undo then reopens its tabs at the end
  of the window used last, recreating each group by title and color, and says so.
- Undo of `open` closes the opened tabs that still show the page they opened on; a tab that
  navigated since is left open and reported. It refuses while any of them is the active tab of
  its window, so no window's view changes.

## How it works

```mermaid
%%{init: {"theme": "base", "fontFamily": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", "themeVariables": {"darkMode": false, "background": "#F8F7F2", "primaryColor": "#FFFEFB", "mainBkg": "#FFFEFB", "primaryBorderColor": "#08105E", "nodeBorder": "#08105E", "primaryTextColor": "#08105E", "textColor": "#08105E", "titleColor": "#08105E", "lineColor": "#2C69AA", "secondaryColor": "#F1EFE7", "tertiaryColor": "#F1EFE7", "clusterBkg": "#F1EFE7", "clusterBorder": "#D9D4C4", "edgeLabelBackground": "#F8F7F2", "fontFamily": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", "fontSize": "15px"}}}%%
flowchart LR
  A[agent or job] -->|runs| C[chrome-tabs]
  C <-->|Unix socket| H[native host]
  H <-->|native messaging| E[extension]
  E <-->|chrome.tabs, chrome.tabGroups, chrome.windows| B[Chrome]
```

- **The command** holds the logic. It reads every normal window, plans the change as a desired
  order and grouping, refuses what would disturb the screen, and carries the plan out through the
  extension one step at a time. It then reads the windows back and checks them.
- **The native host** is a small program Chrome starts when the extension connects, and stops
  when Chrome closes. It relays the command's requests to the extension over a socket readable by
  the current user only.
- **The extension** keeps its connection to the host open, which keeps it running, and exposes
  nine operations: read, group, ungroup, move tabs, move a group, edit a group, open a tab, close
  tabs, and focus a tab. Each one checks the refusals again against live state just before
  calling Chrome, and only focusing a tab raises a window.

The design takes several ideas from [agent-tabs](https://github.com/fabiofeichtinger/agent-tabs)
(MIT): keeping the extension alive through its open native port, reconnecting with backoff,
waking on browser events, a private socket directory, and opening web pages only. The reasons
for building separately are in `decisions/`.
