# Local Reflex fine-tune (Minico M2 / LFM3.1-1.7B)

Fine-tunes the on-device reflex classifier. **Minico M2 is an LFM3 model, not
a Qwen model**: `Mincofficial/Minico-M2-1.7B` is a fine-tune of
`LiquidAI/LFM3-1.7B`. The training base here is `LiquidAI/LFM3.1-1.7B`
(the current LFM3.1 instruct release); the merged GGUF replaces the stock
`Minico-M2-1.7B-Q4_K_M.gguf` pinned in `src-tauri/src/modules/reflex.rs`.

## Why fine-tune

The stock model was trained for general reasoning. The reflex runtime runs
with `--reasoning-budget 0` and expects one-shot JSON
(`{"function_calls": [...], "confidence": N}`) against a ~3.4k-token system
prompt. A classifier fine-tune on the runtime format teaches:

- answer immediately, no think block (latency);
- pick the exact narrow tool name, abstain on anything else;
- copy argument values verbatim from the prompt (grounding);
- compute `schedule_reminder.due_at` from the `[local datetime: ...]` fact.

The safety layers do NOT depend on the model: `localReflex.ts` gates on
confidence >= 0.75, prompt length, code-shape, and grounding, and
`localReflexExecute.ts` re-checks the allowlist + Zod schema +
`needsApproval === false` before anything runs. The fine-tune improves
recall and latency; it cannot weaken those gates.

## Data

- `data/train.jsonl`, `validation.jsonl`, `test.jsonl` — synthetic corpus
  (preserved from the deleted Cactus harness; 1,026 / 128 / 128 rows over
  the 25-tool Needle schema). Converted by `build_sft.py` to the runtime
  format: only tools in `src-tauri/src/modules/reflex_tools.json` survive,
  multi-call rows are dropped, `due_at` is recomputed as naive local ISO
  from the row's date fact, `reasoning_content` is discarded.
- `data/real.jsonl` — mined from real Kai transcripts by `extract_real.py`.
  As of 2026-12-21 this is **0 rows**: real sessions contain ~20
  reflex-relevant tool calls, almost all agent-initiated after "ok" / "go
  on" (pairing them would teach hallucination), and `reminder_create`
  stores UTC while the model resolves local time. The extractor is kept
  conservative on purpose; as real reflex usage grows it becomes a
  correction signal, upweighted x3 in `train_lora.py`.

## Run

```powershell
python scripts/reflex-finetune/extract_real.py   # -> data/real.jsonl
python scripts/reflex-finetune/build_sft.py      # -> out/*.jsonl
python scripts/reflex-finetune/train_lora.py --smoke   # 20 rows, 1 step
python scripts/reflex-finetune/train_lora.py     # 3 epochs, LoRA r=16
```

Requires CUDA (tested: RTX 3060 12 GB, torch 2.5.1, transformers 5.14,
peft 0.20, trl 0.24, bf16 + gradient checkpointing). Output: `out/adapter/`
and `out/merged/` (bf16 safetensors).

## Quantize and eval

```powershell
# with a llama.cpp build that has the lfm3 arch (check: llama-server --help | findstr lfm)
llama-cli -hf LiquidAI/LFM3.1-1.7B --convert-lora-to-llama ...   # if needed
llama-quantize out/merged Q4_K_M out/kai-reflex-lfm31-Q4_K_M.gguf
python scripts/reflex-finetune/eval_model.py --gguf out/kai-reflex-lfm31-Q4_K_M.gguf
```

Ship only if `eval` accuracy beats the stock Minico GGUF on the same
`out/eval.jsonl` (held out; never trained on). Then bump the pin in
`reflex.rs` (`DEFAULT_VERSION`, `MINICO_URL`, `MINICO_SHA256`) and
`reflex-manifest.json` together.

## Deleted Cactus history

`scripts/cactus/` (Needle 3 / cactus.cpp harness, `kai-reflex-v1-12L.cact`,
its bench/platform scripts, and the 19-tool Run-4 variants) was removed
2026-12-21. Its synthetic corpus was preserved above; everything else was
dead code since the 2026-12-15 Minico swap (`da8ce9b`).
