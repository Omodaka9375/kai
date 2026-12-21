#!/usr/bin/env python3
"""LoRA fine-tune LiquidAI/LFM3-1.7B for the Local Reflex classifier.

The runtime model (Mincoofficial/Minico-M2-1.7B) is itself a fine-tune of
LiquidAI/LFM3-1.7B. Training from the LFM3-1.7B instruct model with the
exact runtime system prompt + assistant JSON target teaches the classifier
to answer in one shot (the server runs with --reasoning-budget 0), instead
of spending the budget on a think block.

Pipeline:
  1. build_sft.py  -> out/train.jsonl, out/validation.jsonl, out/eval.jsonl
  2. extract_real.py -> data/real.jsonl (re-stamped by build_sft.py)
  3. this script   -> LoRA adapter in out/adapter/, merged model in
     out/merged/ (bf16 safetensors + chat template copied from the base).

The merged model is then quantized to GGUF with llama.cpp `llama-quantize`
(see README.md) and pinned in src-tauri/src/modules/reflex.rs, replacing
the stock Minico-M2 GGUF. LFM3 loads in llama.cpp only via the `lfm3` /
`lfm3-moe` arch; confirm with `llama-server --help | grep -i lfm` before
quantizing.

Loss is computed on the ASSISTANT turn only (completion-only): prompt
tokens are masked. Sequences are truncated to 2048 tokens - the runtime
system prompt is ~3.4k tokens with the full schema, so training uses the
same prompt and a 4096-token window; the longest rows are under 6k tokens
with the schema, so cap at 6144 and drop longer rows.

Usage (RTX 3060 12 GB, bf16 + gradient checkpointing + LoRA r=16):
  python scripts/reflex-finetune/train_lora.py --base LiquidAI/LFM3-1.7B
  python scripts/reflex-finetune/train_lora.py --smoke   # 20 rows, 1 step
"""

from __future__ import annotations

import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
# Works both in the KAI repo (scripts/reflex-finetune/) and in the standalone
# Sparky checkout (~/projects/kai-reflex/reflex-finetune/).
DEFAULT_DATA = os.path.join(HERE, "out")
DEFAULT_OUT = os.path.join(HERE, "out")
MAX_LEN = 6144


def load_rows(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def build_texts(rows: list[dict], tokenizer) -> tuple[list[str], list[int]]:
    """Render chat rows with the model chat template; return prompt+answer
    text and the prompt-token length (used for completion-only masking)."""
    texts: list[str] = []
    prompt_lens: list[int] = []
    for row in rows:
        messages = row["messages"]
        prompt = tokenizer.apply_chat_template(
            messages[:2], tokenize=False, add_generation_prompt=True
        )
        answer = messages[2]["content"]
        texts.append(prompt + answer)
        prompt_lens.append(len(tokenizer(prompt, add_special_tokens=False)["input_ids"]))
    return texts, prompt_lens


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="LiquidAI/LFM3-1.7B")
    ap.add_argument("--data", default=DEFAULT_DATA)
    ap.add_argument("--out", default=DEFAULT_OUT)
    ap.add_argument("--epochs", type=float, default=3.0)
    ap.add_argument("--lr", type=float, default=1e-4)
    ap.add_argument("--batch", type=int, default=2)
    ap.add_argument("--grad-accum", type=int, default=8)
    ap.add_argument("--lora-r", type=int, default=16)
    ap.add_argument("--smoke", action="store_true", help="20 rows, 1 step, adapter only")
    args = ap.parse_args()

    import torch
    from datasets import Dataset
    from peft import LoraConfig, get_peft_model
    from transformers import AutoModelForCausalLM, AutoTokenizer

    if not torch.cuda.is_available():
        print("ERROR: CUDA is required (bf16 LoRA on a 12 GB card).", file=sys.stderr)
        return 1

    train_rows = load_rows(os.path.join(args.data, "train.jsonl"))
    real_path = os.path.join(args.data, "real.jsonl")
    if os.path.exists(real_path):
        real_rows = load_rows(real_path)
        # Real rows are the ground truth; upweight x3.
        train_rows = train_rows + real_rows * 3
        print(f"real rows upweighted x3: +{len(real_rows) * 3}")
    val_rows = load_rows(os.path.join(args.data, "validation.jsonl"))
    print(f"train={len(train_rows)} val={len(val_rows)}")

    tokenizer = AutoTokenizer.from_pretrained(args.base)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token

    texts, prompt_lens = build_texts(train_rows, tokenizer)
    val_texts, val_lens = build_texts(val_rows, tokenizer)

    def collate(features: list[dict]) -> dict:
        enc = tokenizer(
            [f["text"] for f in features], truncation=True, max_length=MAX_LEN,
            padding=True, return_tensors="pt",
        )
        labels = enc["input_ids"].clone()
        for i, f in enumerate(features):
            labels[i, : min(f["prompt_len"], labels.shape[1])] = -100
        # Mask padding too.
        labels[enc["attention_mask"] == 0] = -100
        enc["labels"] = labels
        return enc

    ds = Dataset.from_dict({"text": texts, "prompt_len": prompt_lens})
    val_ds = Dataset.from_dict({"text": val_texts, "prompt_len": val_lens})

    model = AutoModelForCausalLM.from_pretrained(
        args.base, torch_dtype=torch.bfloat16, attn_implementation="sdpa"
    )
    model.config.use_cache = False
    model.gradient_checkpointing_enable()

    lora = LoraConfig(
        r=args.lora_r,
        lora_alpha=args.lora_r * 2,
        lora_dropout=0.0,
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
        task_type="CAUSAL_LM",
    )
    model = get_peft_model(model, lora)
    model.print_trainable_parameters()

    from transformers import TrainingArguments, Trainer

    adapter_dir = os.path.join(args.out, "adapter")
    targs = TrainingArguments(
        output_dir=args.out,
        num_train_epochs=1 if args.smoke else args.epochs,
        max_steps=1 if args.smoke else -1,
        per_device_train_batch_size=args.batch,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.lr,
        lr_scheduler_type="cosine",
        warmup_steps=10,
        bf16=True,
        logging_steps=10,
        eval_strategy="epoch",
        eval_steps=None,
        save_strategy="no",
        report_to=[],
        seed=42,
        dataloader_num_workers=0,
        remove_unused_columns=False,
    )
    trainer = Trainer(
        model=model,
        args=targs,
        train_dataset=ds.select(range(min(20, len(ds)))) if args.smoke else ds,
        eval_dataset=val_ds.select(range(min(20, len(val_ds)))) if args.smoke else val_ds,
        data_collator=collate,
    )
    trainer.train()

    model.save_pretrained(adapter_dir)
    tokenizer.save_pretrained(adapter_dir)
    print(f"adapter saved: {adapter_dir}")
    if args.smoke:
        return 0

    merged = model.merge_and_unload()
    merged_dir = os.path.join(args.out, "merged")
    merged.save_pretrained(merged_dir, safe_serialization=True)
    tokenizer.save_pretrained(merged_dir)
    print(f"merged model saved: {merged_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
