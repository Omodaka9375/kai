# Driving KAI from an external agent via the control socket

This guide is for a brand-new agent (you) that wants to drive the KAI
terminal emulator from outside: run commands, observe KAI's agent runs,
answer approval cards, spawn chats. It assumes you can execute shell
commands on the same machine where KAI is running.

## What the control socket is

KAI exposes a small TCP server on loopback only (127.0.0.1). One JSON
line per request in, one JSON line out. Every KAI "action" the in-app
agent tool `kai_control` can do is available to you here too - it is the
same submission pipeline (the socket and the in-app tool funnel through
one `submit_control` path in Rust).

The socket starts with the app (no toggle) and only when an auth token
exists. If the token file is missing or malformed the socket is OFF
(fail closed).

## Where the port and token live

Windows (PowerShell):

```powershell
$dir  = "$env:APPDATA\..\Local\app.kai.terminal"   # usually %LOCALAPPDATA%\app.kai.terminal
$port = Get-Content "$dir\kai-control-port"        # e.g. 49xxx
$token= Get-Content "$dir\kai-control-token"       # 48-hex auth token
```

Linux/macOS: the same two files sit in the app-local-data directory
(`~/.local/share/app.kai.terminal` or `~/Library/Application
Support/app.kai.terminal`).

Both files are small text files: the port number, then the token string.
The token is generated fresh by KAI each run and written with 0600
permissions (owner-only).

## The wire protocol

One request per line, exactly this shape:

```json
{"action": "<action-name>", "args": { ... }, "token": "<the token>"}
```

Response (one line):

```json
{"ok": true, "data": { ... }}
{"ok": false, "error": "human-readable message"}
```

Line-length limit: 1 MiB per request line. Auth failures return
`{"ok":false,"error":"unauthorized"}` and are audited (audit kind
`control.external`). Requests are audited too: every socket call logs an
audit entry (action + peer address) even on success.

## Connecting

The listener is a plain TCP server, not HTTP. Use any TCP client. In
PowerShell, netcat-style is awkward; the friendliest option on Windows is
Python:

```powershell
python - <<'PY'
import socket, json
port = int(open(r"$env:LOCALAPPDATA\app.kai.terminal\kai-control-port").read().strip())
token = open(r"$env:LOCALAPPDATA\app.kai.terminal\kai-control-token").read().strip()
s = socket.create_connection(("127.0.0.1", port))
s.sendall((json.dumps({"action": "project.list", "args": {}, "token": token}) + "\n").encode())
print(s.recv(65536).decode())
PY
```

Or keep one connection open and send several requests, one line each:
the server processes them in order on that connection.

## Quick reference: actions (24)

Read-only: `project.list`, `session.list`, `session.read_transcript`,
`tab.list`, `settings.get`, `chat.status`, `approval.list`, `group.list`,
`catalog`.

Mutating: `project.open`, `project.close`, `project.activate`,
`session.create`, `session.activate`, `session.delete`, `session.rename`,
`tab.close`, `tab.activate`, `settings.set`, `chat.send`, `chat.stop`,
`approval.respond`, `group.send`, `group.end`.

Call `catalog` first on every fresh boot: it returns the live lists
(`actions`, `mutating`, `agentPower`) so you never drift from what this
build actually supports.

## Recipes

### Discover
```json
{"action": "catalog", "args": {}, "token": "..."}
{"action": "project.list", "args": {}, "token": "..."}
{"action": "session.list", "args": {"projectId": "..."}, "token": "..."}
```

### Read a transcript
```json
{"action": "session.read_transcript", "args": {"sessionId": "s-..."}, "token": "..."}
```

### Make a chat send a message and run
```json
{"action": "chat.send", "args": {"sessionId": "s-...", "text": "run the tests and report failures"}, "token": "..."}
```

If the target chat is busy, `chat.send` queues the message as a
"ride-along" and reports `wasBusy: true`; if idle, it wakes the run
(`wasBusy: false`).

### Check run status and stop
```json
{"action": "chat.status", "args": {"sessionId": "s-..."}, "token": "..."}
{"action": "chat.stop", "args": {"sessionId": "s-..."}, "token": "..."}
```

### Approvals
List pending cards then answer one. Card shape is SDK-style:
`state: "approval-requested"` with `approval.id` (NOT toolCallId):

```json
{"action": "approval.list", "args": {}, "token": "..."}
{"action": "approval.respond", "args": {"approvalId": "aitxt-...", "approved": true}, "token": "..."}
```

`approved: false` denies. Denials are monotonic: a once-denied approval
can never be re-approved.

### Groups
```json
{"action": "group.list", "args": {}, "token": "..."}
{"action": "group.send", "args": {"groupId": "g-...", "text": "status report"}, "token": "..."}
{"action": "group.end", "args": {"groupId": "g-..."}, "token": "..."}
```

## Safety rules you must follow

1. The token is the ONLY auth. Never log it, echo it, or paste it into
   prompts, files, or code committed to a repo. Read it fresh each run -
   it changes when KAI restarts.
2. Never expose the socket beyond loopback. Do not port-forward it, do
   not run a proxy on it. It binds 127.0.0.1 by design; keep it that way.
3. `approval.respond` and `chat.send` are "agent power" actions: you can
   answer permission cards and drive other agents' runs. Only do so when
   the human owner has explicitly instructed you to act on that session.
   A denial (`approved: false`) is final - never re-submit a denied id as
   approved; it will be rejected by the monotonic deny latch.
4. All calls are audited (kind `control.external`). Act accordingly:
   every action you take is attributable.

## Typical agent loop

1. Read port + token files.
2. `catalog` → confirm the action list.
3. `project.list` → find the project you care about.
4. `session.list` → pick or `session.create` a session.
5. `chat.send` your task.
6. Poll `chat.status` (or better, just poll `session.read_transcript`)
   until the run finishes.
7. If `approval.list` shows a pending card the run is waiting on, and
   the human owner told you to handle approvals, respond; otherwise wait
   for the human.
8. Read the transcript for the result.

## Gotchas

- If `kai-control-port` / `kai-control-token` are missing from the data
  dir, your installed KAI build predates the control socket - rebuild
  from source. The socket also refuses to start with a malformed token.
- The reference client `docs/control-client.py` fails with a clear
  message in exactly that case.
- If the connection is refused: KAI is not running, or the port file
  points at a stale port from a crashed run. Start KAI, check the port
  file, try again.
- `group.send` caps the message at 200 KB.
- One request per line; keep the connection alive, don't half-open a
  second one for every call unless your client needs to.
- Unknown action names return an error; use `catalog` for the live list.
