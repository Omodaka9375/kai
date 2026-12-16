#!/usr/bin/env python3
"""Reference client for KAI's control socket.

Reads the port + auth token from KAI's app-local-data dir and drives the
app over the loopback control socket. See docs/control-socket.md.

Usage:
    python control-client.py <action> [args-json]
    python control-client.py catalog
    python control-client.py project.list
    python control-client.py chat.send '{"sessionId":"s-...","text":"hi"}'

The interactive REPL runs when no action is given:
    python control-client.py
"""

import json
import socket
import sys
from pathlib import Path


def app_data_dir() -> Path:
    """KAI's app-local-data dir on this machine."""
    home = Path.home()
    if sys.platform == "win32":
        return home / "AppData" / "Local" / "app.kai.terminal"
    if sys.platform == "darwin":
        return home / "Library" / "Application Support" / "app.kai.terminal"
    return home / ".local" / "share" / "app.kai.terminal"


def load_port_and_token() -> tuple[int, str]:
    d = app_data_dir()
    try:
        port = int((d / "kai-control-port").read_text().strip())
        token = (d / "kai-control-token").read_text().strip()
    except FileNotFoundError:
        sys.exit(
            f"KAI control files not found in {d}. Either KAI is not "
            "running, or your installed build predates the control "
            "socket - rebuild/reinstall KAI from the current source."
        )
    return port, token


class KaiControl:
    """One persistent connection; one JSON line per request."""

    def __init__(self) -> None:
        port, self.token = load_port_and_token()
        self.sock = socket.create_connection(("127.0.0.1", port))
        self.buf = b""

    def call(self, action: str, args: dict | None = None) -> dict:
        req = {"action": action, "args": args or {}, "token": self.token}
        self.sock.sendall((json.dumps(req) + "\n").encode())
        # Response is one line; read until we have it.
        while b"\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("socket closed by KAI")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line)


def main() -> None:
    if len(sys.argv) >= 2:
        action = sys.argv[1]
        args = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
        out = KaiControl().call(action, args)
        print(json.dumps(out, indent=2))
        return

    # Interactive REPL.
    kai = KaiControl()
    print("connected - enter '<action> <args-json>' (e.g. project.list, or 'catalog').")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        if line in ("quit", "exit"):
            break
        action, _, argstr = line.partition(" ")
        try:
            args = json.loads(argstr) if argstr else {}
            out = kai.call(action, args)
            print(json.dumps(out, indent=2))
        except (json.JSONDecodeError, ConnectionError, OSError) as e:
            print(f"error: {e}", file=sys.stderr)


if __name__ == "__main__":
    main()
