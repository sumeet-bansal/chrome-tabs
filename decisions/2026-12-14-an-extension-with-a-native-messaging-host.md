# An extension with a native messaging host

## Status

**Accepted**

Its count of extension operations and the open, focus and close part of its comparison with
agent-tabs are superseded by `2026-12-16-open-close-and-focus-tabs.md`. The planning, refusals,
verification and undo that agent-tabs lacks still hold.

## Context

The tabs belong to a Chrome already running with its user's profile. Only an extension can read
and change tab groups there, and a local program can reach an extension only through a channel
Chrome provides.

## Decision

A Manifest V3 extension keeps a native messaging port open to a host program that Chrome starts.
The host serves a Unix socket in a directory only the current user can read, and the command
sends requests through it. The extension's open port also keeps its service worker running.

The command holds the logic: it plans each change against a snapshot, refuses what would disturb
the screen, carries the plan out through six small extension operations, and verifies the result.
The extension checks the same refusals against live state before each call.

The project is built separately from agent-tabs, an MIT command with the same architecture,
whose ideas it credits: keeping the worker alive through the native port, reconnecting with
backoff, waking on browser events, and a private socket directory. Adopting agent-tabs would mean
removing its operations that open, focus and close tabs, and adding planning, refusals,
verification and undo, which it lacks: most of the code.

## Alternatives

- **The DevTools protocol.** Needs Chrome started with a debugging port, which means restarting
  it, and exposes full control of every page to any local process that finds the port. It also
  has no API for tab groups.
- **AppleScript.** Chrome's scripting dictionary reaches windows and tabs, not tab groups.
- **Logic in the extension.** Fewer round trips, but every change to planning would need the
  extension reloaded, and the planners could not be tested without a browser.
- **Adopt agent-tabs.** Covered above.

## Consequences

- Installing takes two steps: register the host with Chrome, and load the extension unpacked.
- The extension's id is fixed by a public key in the repository, so the host's allowed origin
  stays the same wherever the extension is loaded from.
- One Chrome profile serves the socket at a time; a second profile's host finds it taken and
  exits.
- The host is a compiled binary, because Chrome started from the Dock or Finder runs it with a
  minimal PATH.
