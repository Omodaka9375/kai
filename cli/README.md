# `kai` CLI

A small command-line client for a running KAI desktop app. It speaks
KAI's loopback control socket (see [control-socket.md](./control-socket.md)),
so it can do everything an external agent can: read projects, sessions,
tabs and settings, prompt any session's agent, respond to approval
cards, and check for updates.

## Install

The CLI is a single Python file with no dependencies:

```powershell
# Windows (PowerShell) - copies to a dir on PATH
Copy-Item cli/kai.py "$env:LOCALAPPDATA\kai-cli\kai.py"
# add %LOCALAPPDATA%\kai-cli to PATH if needed
```

```sh
# macOS / Linux
install -m 755 cli/kai.py ~/.local/bin/kai
```

Requires KAI running (the CLI reads the port + token from KAI's
app-local-data dir; both are created at app boot).

## Commands

```text
kai status                       running version, platform, project/session counts
kai update [--open]              compare running version to the latest GitHub release
kai catalog                      live action list this build supports
kai <action> [args-json]         any control-socket action
kai chat.send '{"sessionId":"s-...","text":"run the tests"}'
kai approval.list
kai approval.respond '{"approvalId":"aitxt-...","approved":true}'
kai session.read_transcript '{"sessionId":"s-..."}'
kai                              no args = interactive REPL
```

## Updating

`kai update` only *reports*: it compares the running app version
(read via the `app.version` control action) against the latest GitHub
release and prints the link. The desktop app self-updates through
Settings -> About (tauri-plugin-updater); the CLI deliberately has no
download path - a CLI downloading and replacing a running desktop app
is the wrong trust boundary. `--open` launches the release page in
your browser.

The CLI file itself is versioned with the repo - `git pull` updates it.

## Safety

Same rules as the control socket: the token is the only auth, it never
leaves the machine, and every call is audited in KAI. `approval.respond`
is agent power - only answer cards when the human owner asked you to.
