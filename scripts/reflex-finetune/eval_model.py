#!/usr/bin/env python3
"""Score a reflex model against out/eval.jsonl (and test.jsonl) through
llama-server, exactly as the runtime does.

Spawns (or reuses) a llama-server on --port with the same flags as
src-tauri/src/modules/reflex.rs (--jinja, --no-reasoning-preserve,
--reasoning-budget 0, --ctx-size 8192) and POSTs each row's messages with
the runtime JSON-schema response_format. Scores exact tool name + argument
equality (order-insensitive), plus abstention accuracy on no-call rows.

Usage:
  python scripts/reflex-finetune/eval_model.py --gguf path/to/model.gguf
  python scripts/reflex-finetune/eval_model.py --gguf ... --no-spawn --port 8941
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def load_rows(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def wait_ready(port: int, timeout: float = 120.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(1.0)
    return False


def ask(port: int, messages: list[dict]) -> dict:
    body = {
        "messages": messages,
        "temperature": 0.0,
        "max_tokens": 512,
        "chat_template_kwargs": {"reasoning_effort": "low"},
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "reflex_reply",
                "schema": {
                    "type": "object",
                    "properties": {
                        "function_calls": {"type": "array", "items": {"type": "object"}},
                        "confidence": {"type": "number"},
                    },
                    "required": ["function_calls", "confidence"],
                },
            },
        },
    }
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def _norm_args(args: dict) -> dict:
    return {str(k): args[k] for k in sorted(args)}


def score(rows: list[dict], port: int) -> dict:
    correct = abstain_correct = parse_errors = 0
    misses: list[tuple] = []
    for row in rows:
        expected = json.loads(row["messages"][2]["content"])
        try:
            reply = ask(port, row["messages"][:2])
            got = json.loads(reply["choices"][0]["message"].get("content") or "")
        except Exception as exc:  # parse / transport failure = miss
            parse_errors += 1
            misses.append((row["tool"], "PARSE/TRANSPORT", str(exc)[:120]))
            continue
        exp_calls = expected.get("function_calls") or []
        got_calls = got.get("function_calls") or []
        ok = len(exp_calls) == len(got_calls) and all(
            e.get("name") == g.get("name") and _norm_args(e.get("arguments") or {}) == _norm_args(g.get("arguments") or {})
            for e, g in zip(exp_calls, got_calls)
        )
        if ok:
            correct += 1
            if not exp_calls:
                abstain_correct += 1
        else:
            misses.append((row["tool"], exp_calls, got_calls))
    return {
        "rows": len(rows),
        "exact_match": correct,
        "accuracy": round(correct / len(rows), 4) if rows else 0.0,
        "abstain_correct": abstain_correct,
        "parse_errors": parse_errors,
        "misses": misses[:20],
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--gguf", required=True)
    ap.add_argument("--llama-server", default=os.path.expandvars(r"%LOCALAPPDATA%\app.kai.terminal\reflex\llama-server.exe"))
    ap.add_argument("--port", type=int, default=8943)
    ap.add_argument("--no-spawn", action="store_true")
    ap.add_argument("--files", default="eval,test")
    args = ap.parse_args()

    proc: subprocess.Popen | None = None
    if not args.no_spawn:
        if not os.path.exists(args.llama_server):
            print(f"llama-server not found: {args.llama_server}", file=sys.stderr)
            return 1
        proc = subprocess.Popen(
            [
                args.llama_server,
                "--model", args.gguf,
                "--jinja", "--ctx-size", "8192",
                "--no-reasoning-preserve", "--reasoning-budget", "0",
                "--no-webui", "--host", "127.0.0.1", "--port", str(args.port),
            ],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if not wait_ready(args.port):
            print("llama-server did not become ready", file=sys.stderr)
            proc.kill()
            return 1
    try:
        for name in args.files.split(","):
            rows = load_rows(os.path.join(ROOT, "scripts", "reflex-finetune", "out", f"{name}.jsonl"))
            result = score(rows, args.port)
            print(f"{name}: {result['exact_match']}/{result['rows']} = {result['accuracy']:.1%} "
                  f"(abstain-correct {result['abstain_correct']}, parse errors {result['parse_errors']})")
            for m in result["misses"]:
                print("  miss:", m)
    finally:
        if proc:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
    return 0


if __name__ == "__main__":
    sys.exit(main())
