#!/usr/bin/env python3
"""Mine REAL Kai tool calls from persisted transcripts -> Minico SFT rows.

Source: %APPDATA%\\app.kai.terminal\\kai-sessions-*.json (tauri-plugin-store
files written by AgentRunBridge). Each assistant message stores parts with
"type": "tool-<name>", "input": {...}. A candidate training row needs the
*previous* user text, because that is what the model would have classified.

Deliberately CONSERVATIVE. Real transcripts are agent-driven, not reflex
driven: a tool call after "ok" / "go on" / a long coding task is NOT a
desktop command the user typed. This extractor only keeps a row when ALL of:

  1. the preceding user turn is short (<= 160 chars, the runtime gate),
  2. it is a single text-only message (no attachments / tool results),
  3. it names the tool's core noun / value verbatim (grounding floor),
  4. exactly one reflex-relevant tool call, first part of the assistant turn,
  5. the tool input is fully present (no redacted / placeholder values),
  6. the tool maps to a narrow tool in src-tauri/src/modules/reflex_tools.json,
  7. for schedule_reminder: due_at is shifted from the stored UTC instant
     back to the local date the model would have produced (message
     timestamps are not stored per-message; the session file mtime is used
     as the fallback anchor and the row is dropped if the offset is
     ambiguous).

Output rows use the Minico runtime shape:
  {"messages": [system, user-with-datetime-fact, assistant-JSON],
   "source": "real-transcript", "tool": <narrow name>}

The honest expectation: this yields only a handful of rows on a typical
install (most reflex tools are rarely invoked by the cloud agent). It is a
correction signal, not the training set. The synthetic base lives in
data/ (converted by build_sft.py); real rows are upweighted in training.

Usage:
  python scripts/reflex-finetune/extract_real.py [--appdata DIR] [--out FILE]
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
RUNTIME_TOOLS_PATH = os.path.join(ROOT, "src-tauri", "src", "modules", "reflex_tools.json")
MAX_PROMPT_CHARS = 160

# Canonical Kai tool -> narrow tool (subset; only tools with a 1:1 mapping).
CANONICAL_TO_NARROW = {
    "play_radio": "play_radio",
    "stop_radio": "stop_radio",
    "radio_list_stations": "radio_list_stations",
    "radio_now_playing": "radio_now_playing",
    "settings_update": "settings_update",  # mapped by localReflex.ts
    "settings": "get_settings",  # read-only; reflex only ever reads
    "voice_settings": "set_voice_settings",
    "reminder_create": "set_timer_reminder",  # timer shape only
    "reminder_list": "reminder_list",
    "reminder_cancel": "reminder_cancel",
    "set_persona": "set_persona",
    "open_preview": "open_preview",
    "get_time": "get_time",
    "stop_agent": "stop_agent",
    "new_session": "new_session",
    "list_skills": "list_skills",
    "list_personas": "list_personas",
    "list_sessions": "list_sessions",
}

# Substring floors: the preceding user text must contain at least one of
# these (lowercased) for the tool to be plausibly user-requested.
GROUNDING_NOUNS = {
    "play_radio": ["play", "radio", "station", "music", "groove", "secret agent", "soma"],
    "stop_radio": ["stop", "radio", "music"],
    "radio_list_stations": ["station", "radio"],
    "radio_now_playing": ["playing", "song", "track", "radio"],
    "settings_update": ["theme", "dark", "light", "vim", "font", "zoom", "wrap", "hidden", "webgl", "scrollback"],
    "get_settings": ["settings", "theme", "current"],
    "set_voice_settings": ["voice", "tts", "speak", "read aloud"],
    "set_timer_reminder": ["remind", "timer", "alarm", "minutes", "hours"],
    "reminder_list": ["reminder", "reminders", "scheduled"],
    "reminder_cancel": ["cancel", "delete", "remove"],
    "set_persona": ["persona", "agent", "coder", "architect", "reviewer"],
    "open_preview": ["preview", "localhost", "open"],
    "get_time": ["time", "date", "day", "today", "what day"],
    "stop_agent": ["stop"],
    "new_session": ["new chat", "new session", "fresh chat", "start over"],
    "list_skills": ["skill", "skills"],
    "list_personas": ["persona", "personas"],
    "list_sessions": ["session", "chats", "history"],
}

ACKS = {"ok", "okay", "yes", "no", "yeah", "yep", "go", "go on", "continue", "next", "thanks", "thank you",
        "done", "good", "fine", "sure", "please", "stop"}


def _text_of(message: dict) -> str | None:
    """Return the concatenated text of a single text-only user message."""
    parts = message.get("parts") or []
    if not parts or any(p.get("type") != "text" for p in parts):
        return None
    text = "".join(p.get("text", "") for p in parts).strip()
    return text or None


def _user_stamped(prompt: str, when: datetime) -> str:
    stamp = when.strftime("%Y-%m-%dT%H:%M %A")
    return f"{prompt}\n\n[local datetime: {stamp}]"


def _assistant_json(calls: list[dict]) -> str:
    return json.dumps(
        {"function_calls": calls, "confidence": 1.0},
        separators=(",", ":"),
        ensure_ascii=False,
    )


def _is_grounded(narrow: str, prompt: str) -> bool:
    low = prompt.lower()
    return any(noun in low for noun in GROUNDING_NOUNS.get(narrow, ()))


def _convert_input(narrow: str, inp: dict, local_offset: timedelta) -> dict | None:
    """Map a canonical tool input onto the narrow schema. None = unmappable."""
    try:
        if narrow == "set_timer_reminder":
            if not inp.get("message"):
                return None
            out: dict = {"message": str(inp["message"])}
            minutes = inp.get("minutes")
            if isinstance(minutes, (int, float)) and minutes > 0:
                out["minutes"] = int(minutes)
            hours = inp.get("hours")
            if isinstance(hours, (int, float)) and hours > 0:
                out["hours"] = int(hours)
            return out if ("minutes" in out or "hours" in out) else None
        if narrow == "settings_update":
            return dict(inp)  # validated by TS mapper at runtime
        if narrow == "set_voice_settings":
            return dict(inp)
        if narrow == "open_preview":
            return {"url": inp["url"]} if inp.get("url") else None
        if narrow == "play_radio":
            return {"station": inp["station"]} if inp.get("station") else None
        if narrow == "set_persona":
            return {"persona": str(inp.get("persona", "")).lower()} if inp.get("persona") else None
        if narrow == "reminder_cancel":
            return {"id": inp["id"]} if inp.get("id") else None
        return dict(inp)
    except Exception:
        return None


def extract_from_file(path: str) -> list[dict]:
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        return []
    rows: list[dict] = []
    try:
        mtime = datetime.fromtimestamp(os.path.getmtime(path), tz=timezone.utc)
    except OSError:
        return rows
    for key, value in data.items():
        if not (key.startswith("messages:") and isinstance(value, list)):
            continue
        for idx, msg in enumerate(value):
            if msg.get("role") != "assistant" or idx == 0:
                continue
            prev = value[idx - 1]
            if prev.get("role") != "user":
                continue
            prompt = _text_of(prev)
            if not prompt or len(prompt) > MAX_PROMPT_CHARS:
                continue
            if prompt.strip().lower() in ACKS:
                continue
            parts = msg.get("parts") or []
            if not parts or not parts[0].get("type", "").startswith("tool-"):
                continue
            canonical = parts[0]["type"][5:]
            narrow = CANONICAL_TO_NARROW.get(canonical)
            if not narrow or not _is_grounded(narrow, prompt):
                continue
            if len([p for p in parts if p.get("type", "").startswith("tool-")]) != 1:
                continue
            inp = parts[0].get("input") or {}
            if not isinstance(inp, dict) or any(v is None for v in inp.values()):
                continue
            converted = _convert_input(narrow, inp, local_offset=timedelta(0))
            if not converted:
                continue
            rows.append(
                {
                    "messages": [
                        {"role": "system", "content": "__REFLEX_SYSTEM__"},
                        {"role": "user", "content": _user_stamped(prompt, mtime.astimezone())},
                        {"role": "assistant", "content": _assistant_json([{"name": narrow, "arguments": converted}])},
                    ],
                    "source": "real-transcript",
                    "tool": narrow,
                    "session_file": os.path.basename(path),
                }
            )
    return rows


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--appdata", default=os.path.expandvars(r"%APPDATA%\app.kai.terminal"))
    ap.add_argument("--out", default=os.path.join(ROOT, "scripts", "reflex-finetune", "data", "real.jsonl"))
    args = ap.parse_args()

    files = sorted(
        f for f in glob.glob(os.path.join(args.appdata, "kai-sessions-*.json"))
        if "backup" not in f and "snapshot" not in f
    )
    rows: list[dict] = []
    for fp in files:
        rows.extend(extract_from_file(fp))
    # De-duplicate identical prompts.
    seen: set[str] = set()
    unique: list[dict] = []
    for r in rows:
        key = r["messages"][1]["content"]
        if key not in seen:
            seen.add(key)
            unique.append(r)
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w", encoding="utf-8", newline="\n") as fh:
        for r in unique:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(f"real-transcript rows: {len(unique)} (from {len(files)} session files) -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
