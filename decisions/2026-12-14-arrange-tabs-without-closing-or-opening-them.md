# Arrange tabs without closing or opening them

## Status

**Superseded** by `2026-12-16-open-close-and-focus-tabs.md`, which adds opening, closing and
focusing tabs.

## Context

Agents and scheduled jobs need to manage the tabs of a browser that is in use, in the background,
without disturbing the person using it. Some changes are recoverable and invisible on screen:
order and grouping. Others take something away or move attention: closing a tab loses its page
state and history, opening or activating one moves focus, and reloading or discarding one loses
form input and scroll position.

## Decision

The command arranges tabs and nothing else. It lists windows, tabs and groups; groups, ungroups
and moves tabs; edits groups; applies a layout to a window; and undoes its last 20 changes. It
never changes which tab is active, focuses a window, or reloads, navigates, discards, closes or
opens a tab or window. The extension has no operation that could, so no request can.

Changes Chrome would carry out with one of those side effects are refused rather than worked
around: grouping or moving a pinned tab, moving a window's active tab to another window, and
collapsing the group that holds a window's active tab.

## Alternatives

- **Include closing tabs.** The most common cleanup, and the one change undo cannot reverse
  without reopening the page and losing its state. It waits until a recoverable form is designed.
- **Activate tabs on request.** Useful for an agent that wants to show something, and exactly the
  disturbance the tool exists to avoid.

## Consequences

- Every change can be undone, because order and grouping are fully recorded before each one.
- Cleanup that needs closing tabs stays a manual step.
- A refused request names the tab and the reason, so the caller can change the request.
