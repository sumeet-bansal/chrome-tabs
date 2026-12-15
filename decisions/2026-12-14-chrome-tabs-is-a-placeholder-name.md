# chrome-tabs is a placeholder name

## Status

**Accepted**

## Context

The tool needs a name for its command, package, repository, native host and state directory.
macOS already ships a `/usr/bin/tabs`, so the obvious short name is taken. The lasting name is
still to be chosen.

## Decision

The descriptive placeholder `chrome-tabs` names the repository, the package and the command.
Every other name derives from the package name in `src/names.ts`: the host binary
`chrome-tabs-host`, the native host `local.chrome_tabs`, the extension's display name, the
environment variables `CHROME_TABS_HOME`, `CHROME_TABS_LOGS` and `CHROME_TABS_STEP_DELAY_MS`,
and the state directory `~/Library/Application Support/chrome-tabs`.

## Alternatives

- **A branded name now.** It would be chosen without the person who will use it.
- **`tabs`.** Collides with `/usr/bin/tabs`.

## Consequences

- A rename changes `package.json`, then the docs that spell out the derived names.
- A renamed install needs `install-local` again, which registers the new host name; the old host
  manifest and state directory stay until removed by hand.
