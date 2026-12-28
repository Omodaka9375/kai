# Driving KAI from an external agent via the control socket

This guide is for a brand-new agent (you) that wants to drive the KAI
terminal emulator from outside: run commands, observe KAI's agent runs,
answer approval cards, spawn chats. It assumes you can execute shell
commands on the same machine where KAI is running.

## What the control socket is

KAI exposes a small TCP server on loopback only (127.0.0.1). One JSON
line per request in, one JSON line out. Every KAI "action" the in-app
agent tool `kai_control` can do is available to you here too - it is the
same submission pipeline (the socket and the in-app tool both funnel
into `control_call_inner` in Rust).

The socket starts with the app (no toggle). The auth token is created on
first boot and REUSED across restarts (regenerated only if the file is
missing or shorter than 32 chars) - deleting it does NOT disable the
socket, KAI just generates a new one. The socket is off only when the
data directory cannot be written at all (fail closed).

## Where the port and token live

Windows (PowerShell):

```powershell
$dir  = "$env:APPDATA\..\Local\app.kai.terminal"   # usually %LOCALAPPDATA%\app.kai.terminal
$port = Get-Content "$dir\kai-control-port"        # e.g. 49xxx
$token= Get-Content "$dir\kai-control-token"       # 64-hex auth token
```

Linux/macOS: the same two files sit in the app-local-data directory
(`~/.local/share/app.kai.terminal` or `~/Library/Application
Support/app.kai.terminal`).

Both files are small text files: the port number, then the token string.
The token is 64 hex chars (32 random bytes) and persists across
restarts. On Unix it is written with 0600 permissions (owner-only); on
Windows the token file gets a PROTECTED owner-only DACL (current user +
SYSTEM), so no other local principal can read it. (A token file written
before that hardening receives the DACL on the next read.)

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

Input budget: 1 MiB TOTAL per connection across all request lines -
the server disconnects a connection that exceeds it (long-lived
connections that push many requests will hit this eventually). Idle
connections are dropped after 30 seconds without input. Auth failures return
`{"ok":false,"error":"unauthorized"}` and are audited (audit kind
`control.external`; ONE entry per connection, not per refused line, so a
refusal flood cannot rotate the audit trail). Requests are audited too:
every socket call logs an audit entry (action + peer address) even on
success.

## Connecting

The listener is a plain TCP server, not HTTP. Use any TCP client. In
PowerShell, netcat-style is awkward; the friendliest option on Windows is
Python:

```powershell
@'
import socket, json, os
base = os.path.join(os.environ["LOCALAPPDATA"], "app.kai.terminal")
port = int(open(os.path.join(base, "kai-control-port")).read().strip())
token = open(os.path.join(base, "kai-control-token")).read().strip()
s = socket.create_connection(("127.0.0.1", port))
s.sendall((json.dumps({"action": "project.list", "args": {}, "token": token}) + "\n").encode())
print(s.recv(65536).decode())
'@ | python -
```

Or keep one connection open and send several requests, one line each:
the server processes them in order on that connection.

## Quick reference: actions (26)

Read-only: `project.list`, `session.list`, `session.read_transcript`,
`tab.list`, `settings.get`, `chat.status`, `approval.list`, `group.list`,
`usage.summary` (optional `sinceDays` window), `app.version` (running
app version + platform), `catalog`.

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
List pending cards then answer one. `approval.list` returns
`{ pending: [{ sessionId, approvalId, toolName, summary }] }` (optionally
filtered by `sessionId`); pass `approvalId` back to respond:

```json
{"action": "approval.list", "args": {}, "token": "..."}
{"action": "approval.respond", "args": {"approvalId": "aitxt-...", "approved": true}, "token": "..."}
```

`approved: false` denies. Denials are monotonic: a once-denied approval
can never be re-approved. `approvalId` is the card's `approval.id`
(NOT the toolCallId); CLI-turn cards use ids like `cli-appr-...`.

### Groups
```json
{"action": "group.list", "args": {}, "token": "..."}
{"action": "group.send", "args": {"groupId": "g-...", "text": "status report"}, "token": "..."}
{"action": "group.end", "args": {"groupId": "g-..."}, "token": "..."}
```

## Safety rules you must follow

1. The token is the ONLY auth. Never log it, echo it, or paste it into
   prompts, files, or code committed to a repo. The token persists
   across KAI restarts and reinstalls (it lives in app-local-data);
   re-read it after the data dir was cleared or a different OS user
   account is in use.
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
  from source. A token file shorter than 32 chars is NOT refused - it is
  replaced with a fresh token on the next start (same as a missing file).
  The socket is disabled only when the token cannot be created/written.
- The reference client `docs/control-client.py` fails with a clear
  message in exactly that case. The `kai` CLI (`cli/kai.py`, see
  `cli/README.md`) - `kai status`, `kai update`, `kai <action>` - rides
  the same socket and fails the same way.
- If the connection is refused: KAI is not running, or the port file
  points at a stale port from a crashed run. Start KAI, check the port
  file, try again.
- `group.send` caps the message at 200,000 characters (same cap as `chat.send`).
- The socket is request/response only: event subscriptions (`control_subscribe` /
  `control_emit_event`) are a Tauri Channel surface that only the in-app webview
  can use (and nothing subscribes in the current build) - poll `chat.status` /
  `approval.list` instead of waiting for events.
- One request per line; keep the connection alive, don't half-open a
  second one for every call unless your client needs to.
- Unknown action names return an error; use `catalog` for the live list.
