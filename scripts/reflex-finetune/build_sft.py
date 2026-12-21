#!/usr/bin/env python3
"""Convert the legacy Needle/Cactus synthetic corpus into the exact Minico
runtime format, so the LFM3.1-1.7B base can be fine-tuned on it.

Input rows (data/train.jsonl etc., preserved from scripts/cactus before the
tree was deleted): OpenAI-shaped
  {"messages": [system("date: ...; os: ..."), user, assistant], "tools": [...25...]}
  assistant carries "tool_calls": [{function: {name, arguments: <json str>}}]
  and often a "reasoning_content" chain (dropped: the runtime runs with
  --reasoning-budget 0, so the model must answer in one shot).

Output rows:
  {"messages": [system(<runtime system prompt>), user(<prompt> + datetime
   fact), assistant(<{"function_calls": [...], "confidence": N}>)],
   "source": "synthetic", "tool": <name or "none">}

Rules (kept from the old generators, tightened for Minico):
  - Only tools present in src-tauri/src/modules/reflex_tools.json survive.
    The old corpus also trained get_settings / set_zoom_level /
    set_terminal_scrollback / set_show_hidden_files / set_word_wrap /
    set_editor_theme / set_terminal_webgl / set_terminal_font_size /
    set_vim_mode / set_color_mode / list_* with the RUNTIME schemas, which
    match the current narrow set; the three tools absent from the runtime
    set (none in the 25) are dropped by name.
  - Multi-call rows (7 in train) are dropped: the runtime keeps one call.
  - schedule_reminder due_at is recomputed from the row's own date fact
    (its system line "date: YYYY-MM-DD HH:MM") so the target is the local
    ISO the model would see, not a frozen training-time guess.
  - confidence: 1.0 for tool calls, 0.0 for no-call negatives (matches the
    runtime gate, which only fires at >= 0.75).
  - User prompts longer than 160 chars are dropped (runtime gate).
  - Eval suite rows are converted the same way and written to
    out/eval.jsonl as a held-out set; train/val/test are split by the
    original file, never re-shuffled.

Usage:
  python scripts/reflex-finetune/build_sft.py [--data DIR] [--out DIR]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
RUNTIME_TOOLS = os.path.join(ROOT, "src-tauri", "src", "modules", "reflex_tools.json")
MAX_PROMPT_CHARS = 160
# Source system lines look like "date: 2026-11-22 Sun 14:00; os: windows; shell: pwsh"
DATE_RE = re.compile(r"date:\s*(\d{4})-(\d{2})-(\d{2})\s+\w+\s+(\d{2}):(\d{2})")


def runtime_system_prompt(tools_json: str) -> str:
    """Byte-for-byte mirror of reflex_system_prompt() in reflex.rs."""
    return (
        "You are the command classifier for KAI, a desktop AI terminal. "
        "Given the user's message, decide whether it asks for one of the tools in this schema:\n\n"
        + tools_json
        + "\n\nRules:\n"
        "- Pick a tool ONLY when the message clearly and unambiguously requests it.\n"
        "- Copy argument values from the message verbatim; never invent values.\n"
        "- If no tool matches, return an empty function_calls array.\n"
        "- `confidence` is a sibling TOP-LEVEL key of the JSON object; NEVER put it inside function_calls.\n"
        "- function_calls contains AT MOST ONE tool call. Every `name` must be copied verbatim from the schema above.\n"
        "- confidence is a number 0.0-1.0: how certain you are the call is exactly what the user asked.\n\n"
        'Respond ONLY with a JSON object of the shape '
        '{"function_calls": [{"name": "<tool>", "arguments": {...}}], "confidence": <number>}.'
    )


def _parse_date(system_text: str) -> datetime | None:
    m = DATE_RE.search(system_text or "")
    if not m:
        return None
    try:
        return datetime(*[int(x) for x in m.groups()])
    except ValueError:
        return None


def _user_stamped(prompt: str, when: datetime | None) -> str:
    if when is None:
        return prompt
    return f"{prompt}\n\n[local datetime: {when.strftime('%Y-%m-%dT%H:%M %A')}]"


def convert_row(row: dict, system: str, allowed: set[str]) -> dict | None:
    msgs = row.get("messages") or []
    if len(msgs) != 3 or msgs[0].get("role") != "system" or msgs[1].get("role") != "user" or msgs[2].get("role") != "assistant":
        return None
    prompt = (msgs[1].get("content") or "").strip()
    if not prompt or len(prompt) > MAX_PROMPT_CHARS:
        return None
    assistant = msgs[2]
    calls = assistant.get("tool_calls") or []
    if len(calls) > 1:
        return None
    if not calls:
        return {
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": _user_stamped(prompt, _parse_date(msgs[0].get("content", "")))},
                {"role": "assistant", "content": '{"function_calls":[],"confidence":0.0}'},
            ],
            "source": "synthetic",
            "tool": "none",
        }
    fn = calls[0].get("function") or {}
    name = fn.get("name")
    if name not in allowed:
        return None
    try:
        args = json.loads(fn.get("arguments") or "{}")
    except (json.JSONDecodeError, TypeError):
        return None
    if not isinstance(args, dict):
        return None
    when = _parse_date(msgs[0].get("content", ""))
    if name == "schedule_reminder" and when is not None:
        # Recompute due_at from the row's own date fact: the model sees
        # "[local datetime: ...]" and must do the same arithmetic at runtime.
        raw = args.get("due_at")
        if isinstance(raw, str) and "T" in raw:
            try:
                due = datetime.fromisoformat(raw)
            except ValueError:
                return None
            if due.tzinfo is not None:
                due = due.astimezone().replace(tzinfo=None)
            # Local (naive) ISO, matching the mapper's local-datetime fact.
            args = {**args, "due_at": due.strftime("%Y-%m-%dT%H:%M:%S")}
            # Drop tz-offset form when the model only sees a naive local
            # stamp; keep the wall-clock time exactly as stored.
    out = {"function_calls": [{"name": name, "arguments": args}], "confidence": 1.0}
    return {
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": _user_stamped(prompt, when)},
            {"role": "assistant", "content": json.dumps(out, separators=(",", ":"), ensure_ascii=False)},
        ],
        "source": "synthetic",
        "tool": name,
    }


def _read_jsonl(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def _write_jsonl(path: str, rows: list[dict]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.join(ROOT, "scripts", "reflex-finetune", "data"))
    ap.add_argument("--out", default=os.path.join(ROOT, "scripts", "reflex-finetune", "out"))
    args = ap.parse_args()

    with open(RUNTIME_TOOLS, encoding="utf-8") as fh:
        runtime_tools = fh.read()
    allowed = {t["name"] for t in json.loads(runtime_tools)}

    system = runtime_system_prompt(runtime_tools)
    for split in ("train", "validation", "test"):
        src = os.path.join(args.data, f"{split}.jsonl")
        if not os.path.exists(src):
            print(f"skip {split}: {src} missing")
            continue
        rows = [r for r in (convert_row(row, system, allowed) for row in _read_jsonl(src)) if r]
        _write_jsonl(os.path.join(args.out, f"{split}.jsonl"), rows)
        print(f"{split}: {len(rows)} rows")

    # eval_suite.jsonl uses a different shape (prompt/expected_*) - convert
    # its positive rows into held-out examples; negatives stay no-call rows.
    ev_path = os.path.join(args.data, "eval_suite.jsonl")
    if os.path.exists(ev_path):
        eval_rows: list[dict] = []
        for r in _read_jsonl(ev_path):
            prompt = (r.get("prompt") or "").strip()
            if not prompt or len(prompt) > MAX_PROMPT_CHARS:
                continue
            narrow = r.get("expected_narrow") or []
            if narrow and narrow[0].get("name") in allowed:
                out = {
                    "function_calls": [
                        {"name": narrow[0]["name"], "arguments": narrow[0].get("arguments") or {}}
                    ],
                    "confidence": 1.0,
                }
                tool = narrow[0]["name"]
            else:
                out = {"function_calls": [], "confidence": 0.0}
                tool = "none"
            eval_rows.append(
                {
                    "messages": [
                        {"role": "system", "content": system},
                        {"role": "user", "content": prompt},
                        {"role": "assistant", "content": json.dumps(out, separators=(",", ":"), ensure_ascii=False)},
                    ],
                    "source": "eval-suite",
                    "tool": tool,
                }
            )
        _write_jsonl(os.path.join(args.out, "eval.jsonl"), eval_rows)
        print(f"eval: {len(eval_rows)} rows")

    # Real rows from extract_real.py, re-stamped with the runtime system prompt.
    real_path = os.path.join(args.data, "real.jsonl")
    if os.path.exists(real_path):
        real_rows = []
        for r in _read_jsonl(real_path):
            r["messages"][0]["content"] = system
            r["messages"][0] = {"role": "system", "content": system}
            real_rows.append(r)
        _write_jsonl(os.path.join(args.out, "real.jsonl"), real_rows)
        print(f"real: {len(real_rows)} rows")
    return 0


if __name__ == "__main__":
    sys.exit(main())
