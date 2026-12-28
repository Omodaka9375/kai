#!/usr/bin/env python3
"""`kai` - command-line client for a running KAI desktop app.

Drives KAI over its loopback control socket (see docs/control-socket.md):
read projects/sessions/tabs, prompt any session's agent, respond to
approval cards, check run status, and check for app updates.

Usage:
    kai <action> [args-json]
    kai catalog
    kai project.list
    kai session.list '{"projectId":"..."}'
    kai chat.send '{"sessionId":"s-...","text":"run the tests"}'
    kai status
    kai update

No action -> interactive REPL. Actions match the control-socket catalog
(25 actions + catalog); run `kai catalog` for the live list this build
supports.

Update checking mirrors the in-app updater: it queries GitHub releases
and compares against the running app version (`app.version` action), so
"update" NEVER downloads anything itself - it reports the available
release and opens the release page. The desktop app self-updates via
tauri-plugin-updater.
"""

import json
import socket
import sys
import webbrowser
from pathlib import Path

GITHUB_LATEST_RELEASE = "https://api.github.com/repos/Omodaka9375/kai/releases/latest"


def app_data_dir() -> Path:
    home = Path.home()
    if sys.platform == "win32":
        return home / "AppData" / "Local" / "app.kai.terminal"
    if sys.platform == "darwin":
        return home / "Library" / "Application Support" / "app.kai.terminal"
    return home / ".local" / "share" / "app.kai.terminal"


def read_credentials():
    base = app_data_dir()
    port_file = base / "kai-control-port"
    token_file = base / "kai-control-token"
    if not port_file.exists() or not token_file.exists():
        sys.exit("KAI control socket is not available - is KAI running (and a recent build)?")
    return int(port_file.read_text().strip()), token_file.read_text().strip()


def call(action, args, port, token):
    s = socket.create_connection(("127.0.0.1", port), timeout=10)
    try:
        s.sendall((json.dumps({"action": action, "args": args, "token": token}) + "\n").encode())
        chunks = []
        while True:
            data = s.recv(65536)
            if not data:
                break
            chunks.append(data)
            try:
                payload = json.loads(b"".join(chunks).decode())
            except json.JSONDecodeError:
                continue
            if not isinstance(payload, dict):
                raise RuntimeError(f"{action} returned an invalid response")
            if not payload.get("ok", False):
                raise RuntimeError(str(payload.get("error") or f"{action} failed"))
            return payload.get("data")
    finally:
        s.close()
    raise RuntimeError("KAI control socket closed without a response")


def parse_version(v):
    return [int(p) if p.isdigit() else 0 for p in v.lstrip("v").split("-")[0].split(".")]


def is_newer(remote, current):
    a, b = parse_version(remote), parse_version(current)
    for i in range(max(len(a), len(b))):
        x = a[i] if i < len(a) else 0
        y = b[i] if i < len(b) else 0
        if x != y:
            return x > y
    return False


def cmd_status(port, token):
    try:
        version_info = call("app.version", {}, port, token) or {}
    except RuntimeError as error:
        if "unknown action" not in str(error).lower():
            raise
        # Older KAI build without app.version; still show counts.
        version_info = {"version": "(older build)", "platform": "?"}
    projects = call("project.list", {}, port, token)
    sessions = call("session.list", {}, port, token)
    version = version_info.get("version", "?")
    platform = version_info.get("platform", "?")
    print(f"KAI {version} ({platform})")
    projects_list = projects.get("projects", projects) if isinstance(projects, dict) else projects
    if isinstance(projects_list, list):
        print(f"projects: {len(projects_list)}")
    sessions_list = sessions.get("sessions", sessions) if isinstance(sessions, dict) else sessions
    if isinstance(sessions_list, list):
        active = sum(1 for s in sessions_list if isinstance(s, dict) and s.get("updatedAt"))
        print(f"sessions: {len(sessions_list)} ({active} with activity)")


def cmd_update(port, token):
    import urllib.request

    try:
        version_info = call("app.version", {}, port, token) or {}
    except RuntimeError as error:
        if "unknown action" in str(error).lower():
            sys.exit("This KAI build predates the app.version action - update from Settings -> About in the app.")
        raise
    current = version_info.get("version", "")
    if not current:
        sys.exit("KAI did not report its version - update from Settings -> About in the app.")
    with urllib.request.urlopen(GITHUB_LATEST_RELEASE, timeout=10) as res:
        release = json.loads(res.read().decode())
    remote = release.get("tag_name", "")
    url = release.get("html_url", "")
    if not remote or not is_newer(remote, current):
        print(f"KAI {current} is up to date.")
        return
    print(f"Update available: {remote} (current: {current})")
    print(f"Release: {url}")
    if "--open" in sys.argv:
        webbrowser.open(url)
    else:
        print("Re-run with --open to launch the release page, or update from Settings -> About in the app.")


def main():
    args = [a for a in sys.argv[1:] if a != "--open"]
    port, token = read_credentials()

    if not args:
        # REPL
        print("kai> type an action (catalog for the list, empty line to quit)")
        while True:
            try:
                line = input("kai> ").strip()
            except EOFError:
                break
            if not line:
                break
            parts = line.split(" ", 1)
            action = parts[0]
            cli_args = json.loads(parts[1]) if len(parts) > 1 else {}
            print(json.dumps(call(action, cli_args, port, token), indent=2)[:4000])
        return

    if args[0] == "status":
        cmd_status(port, token)
        return
    if args[0] == "update":
        cmd_update(port, token)
        return

    action = args[0]
    cli_args = json.loads(args[1]) if len(args) > 1 else {}
    result = call(action, cli_args, port, token)
    print(json.dumps(result, indent=2)[:8000])


if __name__ == "__main__":
    main()
