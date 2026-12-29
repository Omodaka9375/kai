import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import Add01Icon from "@hugeicons/core-free-icons/Add01Icon";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import ClipboardIcon from "@hugeicons/core-free-icons/ClipboardIcon";
import NextIcon from "@hugeicons/core-free-icons/NextIcon";
import PauseIcon from "@hugeicons/core-free-icons/PauseIcon";
import PlayCircleIcon from "@hugeicons/core-free-icons/PlayCircleIcon";
import SentIcon from "@hugeicons/core-free-icons/SentIcon";
import Timer01Icon from "@hugeicons/core-free-icons/Timer01Icon";
import CodeIcon from "@hugeicons/core-free-icons/CodeIcon";
import Copy01Icon from "@hugeicons/core-free-icons/Copy01Icon";
import HashtagIcon from "@hugeicons/core-free-icons/HashtagIcon";
import Key01Icon from "@hugeicons/core-free-icons/Key01Icon";
import LeftToRightBlockQuoteIcon from "@hugeicons/core-free-icons/LeftToRightBlockQuoteIcon";
import Mic01Icon from "@hugeicons/core-free-icons/Mic01Icon";
import RedoIcon from "@hugeicons/core-free-icons/RedoIcon";
import Scissor01Icon from "@hugeicons/core-free-icons/Scissor01Icon";
import TerminalIcon from "@hugeicons/core-free-icons/TerminalIcon";
import VolumeHighIcon from "@hugeicons/core-free-icons/VolumeHighIcon";
import TextSelectIcon from "@hugeicons/core-free-icons/TextSelectIcon";
import UndoIcon from "@hugeicons/core-free-icons/UndoIcon";
import UserWarning01Icon from "@hugeicons/core-free-icons/UserWarning01Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { IS_MAC } from "@/lib/platform";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ACCEPTED_FILES, useComposer, type FileAttachment } from "./composer";
import { quoteExcerpt } from "../lib/chatText";
import {
  addToUserDictionary,
  replaceRange,
  spellTargetAt,
  type SpellTarget,
} from "../lib/spellcheck";
import {
  getSpellUserWords,
  setSpellUserWords,
} from "@/modules/settings/store";
import { modelTextOnly } from "../extraction";
import { useWorkspaceFiles } from "../hooks/useWorkspaceFiles";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { SLASH_COMMANDS } from "../lib/slashCommands";
import type { Skill } from "../lib/skills";
import {
  detectSnippetTrigger,
  detectFileTrigger,
  type SnippetTrigger,
  type FileTrigger,
} from "../lib/inputTriggers";
import { useChatStore } from "../store/chatStore";
import { skillsForProject, useSkillsStore } from "../store/skillsStore";
import {
  subscribeTtsPlaying,
  ttsPause,
  ttsPaused,
  ttsResume,
  ttsSetRate,
  ttsSkip,
  ttsStop,
} from "../lib/voiceTts";
import { AutoApproveToggle } from "./AutoApproveToggle";
import { FilePickerContent } from "./FilePicker";
import { SnippetPickerContent, type PickerItem } from "./SnippetPicker";
import { ParticipantDot } from "./GroupChatPanelView";

import { useT } from "@/modules/theme/locales";
export function AiInputBar() {
  const tr = useT();
  const c = useComposer();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const snippets = useSkillsStore((s) => s.globalSkills);
  const workspaceRoot = useChatStore((s) => s.live.getWorkspaceRoot());
  // Merged view (global + this project) — project skills shadow globals.
  const mergedSkills = useMemo(
    () => skillsForProject(workspaceRoot),
    [snippets, workspaceRoot],
  );
  const slashCommands = useMemo(() => Object.values(SLASH_COMMANDS), []);

  const [trigger, setTrigger] = useState<SnippetTrigger | null>(null);
  const [fileTrigger, setFileTrigger] = useState<FileTrigger | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  // Live TTS playing state — drives the stop button in the mic slot while
  // the AI's voice response is speaking. Subscribes to transitions only.
  const [ttsPlaying, setTtsPlaying] = useState(false);
  useEffect(() => subscribeTtsPlaying(setTtsPlaying), []);
  // Playback rate for the pacing control (persisted across utterances by
  // voiceTts's module state; this local copy only re-renders the label).
  const [ttsRate, setTtsRate] = useState(1);
  const adjustRate = (delta: number) => {
    const next = Math.min(
      2,
      Math.max(0.5, Math.round((ttsRate + delta) * 10) / 10),
    );
    setTtsRate(next);
    ttsSetRate(next);
  };
  const workspaceFiles = useWorkspaceFiles(
    workspaceRoot,
    !c.groupMode && fileTrigger !== null,
  );

  const [fileQuery, setFileQuery] = useState("");
  useEffect(() => {
    if (!fileTrigger) {
      setFileQuery("");
      return;
    }
    const q = fileTrigger.query;
    const t = window.setTimeout(() => setFileQuery(q), 50);
    return () => window.clearTimeout(t);
  }, [fileTrigger]);

  // LAYOUT effect (2026-12-18 "text moves and jumps" report): the textarea
  // height must settle BEFORE the browser paints the new line. As a passive
  // effect it ran one frame late: the wrapped line painted at the old
  // height, then the box grew and everything below (transcript, window)
  // shifted - a visible jump on every wrap. useLayoutEffect matches the
  // Workspaces card input (ProjectChatGrid resizeCardTextarea).
  useLayoutEffect(() => {
    autoresize(c.textareaRef.current);
  }, [c.value, c.textareaRef]);

  const updateTrigger = () => {
    const el = c.textareaRef.current;
    if (!el) {
      setTrigger(null);
      setFileTrigger(null);
      return;
    }
    const caret = el.selectionStart ?? 0;
    // Group mode has no slash/skill pickers; `@` targets group participants
    // instead of workspace files.
    setTrigger(c.groupMode ? null : detectSnippetTrigger(c.value, caret));
    setFileTrigger(detectFileTrigger(c.value, caret));
  };

  useEffect(updateTrigger, [c.value, c.textareaRef, c.groupMode]);

  const filteredItems = useMemo<PickerItem[]>(() => {
    if (!trigger) return [];
    const q = trigger.query;
    const cmdItems: PickerItem[] = slashCommands
      .filter(
        (c) => !q || c.name.includes(q) || c.label.toLowerCase().includes(q),
      )
      .map((command) => ({ kind: "command", command }));
    // `/` is the canonical command prefix — showing skills there is noise.
    // Skills stay on `#` where the snippets always lived.
    const snipItems: PickerItem[] =
      trigger.char === "/"
        ? []
        : mergedSkills
            .filter(
              (s) =>
                !q ||
                s.handle.includes(q) ||
                s.name.toLowerCase().includes(q) ||
                s.description.toLowerCase().includes(q),
            )
            .map((snippet) => ({ kind: "snippet", snippet }));
    return [...cmdItems, ...snipItems];
  }, [trigger, mergedSkills, slashCommands]);

  const FILE_PICKER_CAP = 30;
  const filteredFiles = useMemo<string[]>(() => {
    if (!fileTrigger || c.groupMode) return [];
    const q = fileQuery.toLowerCase();
    if (!q) return workspaceFiles.files.slice(0, FILE_PICKER_CAP);
    const out: string[] = [];
    for (const f of workspaceFiles.files) {
      if (f.toLowerCase().includes(q)) {
        out.push(f);
        if (out.length >= FILE_PICKER_CAP) break;
      }
    }
    return out;
  }, [fileTrigger, c.groupMode, fileQuery, workspaceFiles.files]);

  // GROUP @-MENTION PICKER (2026-11-26 group-input unification): while a
  // group owns the slot, typing `@` opens the participant picker (plus "All"
  // to clear targeting), using the same fileTrigger caret detection.
  const mentionList = useMemo(() => {
    if (!c.groupMode || !fileTrigger || !c.groupParticipants) return [];
    const q = fileTrigger.query.toLowerCase();
    const hits = c.groupParticipants.filter((p) =>
      !q ? true : p.name.toLowerCase().includes(q),
    );
    return hits.length > 0 || q
      ? [{ id: "all" as const, name: "All" }, ...hits]
      : [];
  }, [c.groupMode, fileTrigger, c.groupParticipants]);

  const fileTriggerOpen = fileTrigger !== null;
  const snippetTriggerOpen = trigger !== null;
  useEffect(() => {
    setActiveIndex(0);
  }, [snippetTriggerOpen, fileTriggerOpen, fileQuery, fileTrigger?.query]);

  const pickerOpen = c.groupMode
    ? fileTrigger !== null && mentionList.length > 0
    : trigger !== null || fileTrigger !== null;

  const pickMention = (name: string) => {
    if (!fileTrigger) return;
    const before = c.value.slice(0, fileTrigger.start);
    const insertion = name === "All" ? "" : `@${name} `;
    const next = before + insertion + c.value.slice(fileTrigger.end);
    c.setValue(next);
    setFileTrigger(null);
    setActiveIndex(0);
    queueMicrotask(() => {
      const el = c.textareaRef.current;
      if (!el) return;
      el.focus();
      const at = (before + insertion).length;
      el.setSelectionRange(at, at);
    });
  };

  const onPickItem = (item: PickerItem) => {
    if (!trigger) return;
    const before = c.value.slice(0, trigger.start);
    const afterRaw = c.value.slice(trigger.end);
    if (item.kind === "snippet") {
      c.addSnippet(item.snippet);
    } else {
      c.addCommand(item.command);
    }
    const after = afterRaw.replace(/^\s+/, "");
    c.setValue(`${before}${after}`);
    setTrigger(null);
    setActiveIndex(0);
    requestAnimationFrame(() => {
      const el = c.textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(before.length, before.length);
    });
  };

  const onPickFile = async (filePath: string) => {
    if (!fileTrigger || !workspaceRoot) return;
    const before = c.value.slice(0, fileTrigger.start);
    const after = c.value.slice(fileTrigger.end);
    c.setValue(`${before}${after}`);
    setFileTrigger(null);
    setActiveIndex(0);
    const fullPath = workspaceRoot.endsWith("/")
      ? `${workspaceRoot}${filePath}`
      : `${workspaceRoot}/${filePath}`;
    await c.attachFileByPath(fullPath);
    requestAnimationFrame(() => {
      const el = c.textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(before.length, before.length);
    });
  };

  const pickActive = () => {
    if (c.groupMode) {
      const item = mentionList[activeIndex];
      if (item) pickMention(item.name);
      return;
    }
    if (fileTrigger) {
      const file = filteredFiles[activeIndex];
      if (file) void onPickFile(file);
      return;
    }
    const it = filteredItems[activeIndex];
    if (it) onPickItem(it);
  };

  const hasChips =
    !c.groupMode &&
    (c.files.length > 0 ||
      c.pickedSnippets.length > 0 ||
      c.pickedCommands.length > 0);
  const hasTopRows =
    hasChips || c.pendingQuote !== null || (c.groupMode && c.groupSendError !== null);
  // Warn when an image is attached but the selected model can't see it —
  // the agent will send extracted text instead of the picture itself.
  const selectedModelId = useChatStore((s) => s.selectedModelId);
  const hasImageAttachment = c.files.some((f) => f.kind === "image");
  // Custom endpoints (OpenAI-compatible) run a user-supplied
  // model — the registry entry is a placeholder with no vision tag, so consult
  // the RUNTIME model name: a local qwen2-vl / llava actually sees images.
  // The Settings → Models → Vision override (on/off) wins over the name guess.
  const compatModelId = usePreferencesStore((s) => s.openaiCompatibleModelId);
  const compatVision = usePreferencesStore((s) => s.openaiCompatibleVision);
  const followUpBehavior = usePreferencesStore((s) => s.followUpBehavior);
  const isCustom = selectedModelId === "openai-compatible-custom";
  const runtimeModelName = isCustom ? compatModelId : null;
  const visionOverride = isCustom ? compatVision : null;
  const imageBlindModel =
    hasImageAttachment &&
    modelTextOnly(selectedModelId, runtimeModelName, visionOverride);

  return (
    <div
      className={cn(
        "shrink-0 border-t border-border/60 bg-card/40 px-3 flex flex-col justify-center",
        hasTopRows ? "py-2 min-h-[42px]" : "min-h-[42px] py-0",
      )}
    >
      <div
        className={cn(
          "flex flex-col gap-1.5 rounded-lg px-1 py-1",
          "transition-colors focus-within:border-border",
        )}
      >
        {!c.groupMode && (
          <ChipsRow
            files={c.files}
            onRemoveFile={c.removeFile}
            snippets={c.pickedSnippets}
            onRemoveSnippet={(name) => {
              const snip = c.pickedSnippets.find((s) => s.name === name);
              c.removeSnippet(name);
              if (!snip) return;
              const re = new RegExp(`(^|\\s)#${snip.handle}\\b ?`);
              c.setValue((v) => v.replace(re, (_m, lead: string) => lead));
            }}
            commands={c.pickedCommands}
            onRemoveCommand={(name) => c.removeCommand(name)}
          />
        )}

        {c.groupMode && c.groupSendError ? (
          <div className="flex items-center gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-[10.5px] text-destructive">
            <span className="min-w-0 flex-1 truncate">{c.groupSendError}</span>
            <button
              type="button"
              aria-label={tr("Dismiss")}
              onClick={c.clearGroupSendError}
              className="shrink-0 rounded p-0.5 hover:text-foreground"
            >
              <HugeiconsIcon icon={Cancel01Icon} size={9} strokeWidth={2} />
            </button>
          </div>
        ) : null}

        {c.pendingQuote && (
          <div className="flex items-center gap-1.5 rounded-lg border-l-2 border-primary/70 bg-muted/50 px-2 py-1">
            <HugeiconsIcon
              icon={LeftToRightBlockQuoteIcon}
              size={12}
              strokeWidth={1.75}
              className="shrink-0 text-primary/80"
            />
            <div className="min-w-0 flex-1">
              <span className="text-[10px] font-semibold text-primary/90">
                {c.pendingQuote.author}
              </span>
              <span className="ml-1.5 text-[10.5px] text-muted-foreground line-clamp-1">
                {quoteExcerpt(c.pendingQuote.text)}
              </span>
            </div>
            <button
              type="button"
              aria-label={tr("Remove quote")}
              title={tr("Remove quote")}
              onClick={() => c.setPendingQuote(null)}
              className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={2} />
            </button>
          </div>
        )}

        {!c.groupMode && imageBlindModel && (
          <div className="flex items-center gap-1.5 px-1 text-[10.5px] text-amber-600 dark:text-amber-400">
            <HugeiconsIcon
              icon={UserWarning01Icon}
              size={12}
              strokeWidth={2}
              className="shrink-0"
            />
            <span className="truncate">
              {isCustom
                ? `${runtimeModelName || selectedModelId} doesn't look like a vision model — it will receive extracted text (OCR). Set Settings → Models → Vision to On, or rename the model to include "vl"/"vision".`
                : `${selectedModelId} can't see images — it will receive extracted
              text (OCR) instead. Switch to a vision model to send the picture.`}
            </span>
          </div>
        )}

        <Popover open={pickerOpen}>
          <PopoverAnchor asChild>
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={ACCEPTED_FILES}
                className="hidden"
                onChange={(e) => {
                  void c.addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              {/* ALLOW LEFT (2026-11-26 ask): the Ask/Allow pill sits alone
                  on the LEFT, then the textarea; stop-agent, mic, and + sit
                  on the RIGHT - matching the Workspaces card input layout.
                  In group mode the send button takes the Allow slot's place
                  (the group Allow lives in the panel header). */}
              {c.groupMode ? (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-7 shrink-0 rounded-lg"
                  aria-label={tr("Send to group")}
                  disabled={!c.canSend}
                  onClick={() => c.submit()}
                >
                  <HugeiconsIcon icon={SentIcon} size={14} strokeWidth={1.75} />
                </Button>
              ) : (
                <AutoApproveToggle />
              )}

              <textarea
                ref={c.textareaRef}
                value={c.value}
                onChange={(e) => c.setValue(e.target.value)}
                onKeyUp={updateTrigger}
                onClick={updateTrigger}
                onSelect={updateTrigger}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCtxMenu({ x: e.clientX, y: e.clientY });
                }}
                onPaste={(e) => {
                  if (c.groupMode) return;
                  const items = e.clipboardData?.items;
                  if (!items) return;
                  const pastedFiles: File[] = [];
                  for (let i = 0; i < items.length; i++) {
                    const item = items[i];
                    if (item.type.startsWith("image/")) {
                      const file = item.getAsFile();
                      if (file) pastedFiles.push(file);
                    }
                  }
                  if (pastedFiles.length > 0) {
                    e.preventDefault();
                    void c.addFiles(pastedFiles as any);
                    return;
                  }
                  // Large or markdown-structured pastes become an attachment
                  // chip instead of flooding the (narrow) input.
                  const text = e.clipboardData?.getData("text/plain") ?? "";
                  if (shouldAttachPaste(text)) {
                    e.preventDefault();
                    c.attachPastedText(text);
                  }
                }}
                onKeyDown={(e) => {
                  if (pickerOpen) {
                    const items = c.groupMode
                      ? mentionList
                      : fileTrigger
                        ? filteredFiles
                        : filteredItems;
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setActiveIndex((i) =>
                        items.length === 0 ? 0 : (i + 1) % items.length,
                      );
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setActiveIndex((i) =>
                        items.length === 0
                          ? 0
                          : (i - 1 + items.length) % items.length,
                      );
                      return;
                    }
                    if (e.key === "Tab" || e.key === "Enter") {
                      if (items.length > 0) {
                        e.preventDefault();
                        pickActive();
                        return;
                      }
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      if (c.groupMode) {
                        setFileTrigger(null);
                      } else if (fileTrigger) {
                        const before = c.value.slice(0, fileTrigger.start);
                        const after = c.value.slice(fileTrigger.end);
                        c.setValue(`${before}${after}`);
                        setFileTrigger(null);
                      } else {
                        setTrigger(null);
                      }
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    // OPPOSITE FOLLOW-UP ACTION (T3 parity, 2026-12-28):
                    // mod+Enter while the agent is busy forces the non-default
                    // action - steer when the preference is queue, queue when
                    // it is steer.
                    const mod = e.metaKey || e.ctrlKey;
                    const followUp = mod && c.isBusy
                      ? followUpBehavior === "queue"
                        ? ("steer" as const)
                        : ("queue" as const)
                      : undefined;
                    c.submit({ background: e.altKey, followUp });
                  }
                }}
                placeholder={
                  c.groupMode
                    ? c.groupEnded
                      ? "Group ended - resume from the header to keep chatting"
                      : c.voiceBusy
                        ? c.voice.recording
                          ? "Listening…"
                          : "Transcribing…"
                        : "Coordinate your project agents… use @ to address one"
                    : c.voiceBusy
                      ? c.voice.recording
                        ? "Listening…"
                        : "Transcribing…"
                      : c.isBusy
                        ? "Redirect agent…"
                        : "Ask anything / for commands, # for skills, @ for files"
                }
                rows={1}
                disabled={c.groupMode && c.groupEnded}
                wrap="soft"
                className={cn(
                  "flex-1 resize-none bg-transparent text-[13px] leading-relaxed outline-none overflow-x-hidden",
                  "whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
                  "placeholder:text-muted-foreground/60",
                  c.groupMode && c.groupEnded && "opacity-60",
                )}
              />
              {/* MIC + ATTACH on the RIGHT (2026-11-26 ask): mirrors the
                  Workspaces card input arrangement. TTS pacing controls
                  ride the same right side while narration plays. */}
              {ttsPlaying && !c.voice.recording ? (
                <div className="flex shrink-0 items-center">
                  {/* Pacing controls (2026-11-01, research pass): pause/
                      resume, skip-chunk, rate -, rate label, rate + —
                      Safari Listen-to-Page parity for a narrator of agent
                      prose. Stop (discard the rest) stays the loudest. */}
                  <button
                    type="button"
                    title={tr("Pause voice response")}
                    onClick={() => ttsPause()}
                    className="size-6 flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                  >
                    <HugeiconsIcon
                      icon={PauseIcon}
                      size={14}
                      strokeWidth={1.75}
                    />
                  </button>
                  <button
                    type="button"
                    title={tr("Skip to next part")}
                    onClick={() => ttsSkip()}
                    className="size-6 flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                  >
                    <HugeiconsIcon
                      icon={NextIcon}
                      size={14}
                      strokeWidth={1.75}
                    />
                  </button>
                  <button
                    type="button"
                    title={tr("Slower narration")}
                    onClick={() => adjustRate(-0.25)}
                    className="size-6 flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                  >
                    <HugeiconsIcon
                      icon={Timer01Icon}
                      size={14}
                      strokeWidth={1.75}
                      className="rotate-180"
                    />
                  </button>
                  <span
                    className="w-8 text-center text-[10px] tabular-nums text-muted-foreground"
                    title={tr("Narration speed")}
                  >
                    {ttsRate.toFixed(2).replace(/0$/, "")}{tr("×")}{" "}</span>
                  <button
                    type="button"
                    title={tr("Faster narration")}
                    onClick={() => adjustRate(0.25)}
                    className="size-6 flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                  >
                    <HugeiconsIcon
                      icon={Timer01Icon}
                      size={14}
                      strokeWidth={1.75}
                    />
                  </button>
                  <button
                    type="button"
                    title={tr("Stop voice response")}
                    onClick={() => ttsStop()}
                    className="size-6 flex items-center justify-center rounded-md bg-amber-500/15 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25 hover:text-amber-600 dark:hover:text-amber-400 transition-colors"
                  >
                    <HugeiconsIcon
                      icon={VolumeHighIcon}
                      size={14}
                      strokeWidth={1.75}
                    />
                  </button>
                </div>
              ) : ttsPaused() && !c.voice.recording ? (
                <button
                  type="button"
                  title={tr("Resume voice response")}
                  onClick={() => ttsResume()}
                  className="shrink-0 size-6 flex items-center justify-center rounded-md bg-amber-500/15 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25 hover:text-amber-600 dark:hover:text-amber-400 transition-colors"
                >
                  <HugeiconsIcon
                    icon={PlayCircleIcon}
                    size={14}
                    strokeWidth={1.75}
                  />
                </button>
              ) : null}
              {c.isBusy && !c.groupMode ? (
                <button
                  type="button"
                  title={tr("Stop agent")}
                  aria-label={tr("Stop agent")}
                  onClick={c.stop}
                  className="flex shrink-0 cursor-pointer items-center justify-center rounded p-1.5"
                >
                  <span className="size-2 rounded-[2px] bg-red-500 shadow-[0_0_0_2px] shadow-red-500/20 animate-pulse transition-transform hover:scale-125 hover:animate-none" />
                </button>
              ) : null}
              {c.voice.supported ? (
                <button
                  type="button"
                  title={
                    c.voice.recording
                      ? "Stop & transcribe"
                      : c.voice.transcribing
                        ? "Transcribing…"
                        : c.voice.error
                          ? c.voice.error
                          : "Voice input"
                  }
                  onClick={() => {
                    if (c.voice.recording) {
                      c.voice.stop();
                    } else {
                      if (c.voice.error) c.voice.clearError();
                      // startVoiceCapture snapshots the capture session —
                      // the cross-project paste guard (2026-11-02).
                      c.startVoiceCapture();
                    }
                  }}
                  disabled={c.voice.transcribing}
                  className={cn(
                    "shrink-0 size-6 flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors disabled:opacity-50",
                    c.voice.recording &&
                      "bg-destructive/15 text-destructive hover:bg-destructive/20 hover:text-destructive animate-pulse",
                    c.voice.error && "text-amber-600 dark:text-amber-400",
                  )}
                >
                  {c.voice.recording ? (
                    <span className="size-1.5 rounded-full bg-destructive" />
                  ) : c.voice.transcribing ? (
                    <Spinner className="size-3" />
                  ) : c.voice.error ? (
                    <HugeiconsIcon
                      icon={UserWarning01Icon}
                      size={14}
                      strokeWidth={1.75}
                    />
                  ) : (
                    <HugeiconsIcon
                      icon={Mic01Icon}
                      size={14}
                      strokeWidth={1.75}
                    />
                  )}
                </button>
              ) : null}

              {!c.groupMode && (
                <button
                  type="button"
                  title={tr("Attach file or image")}
                  disabled={c.isBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className="shrink-0 size-6 flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors disabled:opacity-50"
                >
                  <HugeiconsIcon icon={Add01Icon} size={14} strokeWidth={2} />
                </button>
              )}
            </div>
          </PopoverAnchor>
          {c.groupMode ? (
            <PopoverContent
              side="top"
              align="start"
              sideOffset={6}
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              role="listbox"
              aria-label={tr("Mention picker")}
              className="w-56 overflow-hidden rounded-lg border border-border/70 bg-popover p-1 text-xs shadow-lg"
            >
              {mentionList.map((item, i) => (
                <button
                  key={"projectId" in item ? item.projectId : item.id}
                  type="button"
                  role="option"
                  aria-selected={i === activeIndex}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickMention(item.name);
                  }}
                  onMouseEnter={() => setActiveIndex(i)}
                  className={cn(
                    "flex w-full items-center justify-between rounded px-2 py-1.5 text-left hover:bg-accent",
                    i === activeIndex && "bg-accent",
                  )}
                >
                  <span className="truncate">
                    {"projectId" in item
                      ? `@${item.name}`
                      : "All - send to everyone"}
                  </span>
                  {"projectId" in item && c.groupId ? (
                    <ParticipantDot participant={item} groupId={c.groupId} />
                  ) : null}
                </button>
              ))}
            </PopoverContent>
          ) : fileTrigger ? (
            <FilePickerContent
              files={filteredFiles}
              activeIndex={activeIndex}
              indexing={workspaceFiles.indexing}
              truncated={workspaceFiles.truncated}
              hasWorkspace={workspaceRoot !== null}
              onPick={(f) => void onPickFile(f)}
              onHover={setActiveIndex}
            />
          ) : (
            <SnippetPickerContent
              items={filteredItems}
              activeIndex={activeIndex}
              onPick={onPickItem}
              onHover={setActiveIndex}
            />
          )}
        </Popover>

        <AnimatePresence initial={false}>
          {c.notice && (
            <motion.div
              key="slash-notice"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.12 }}
              className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground"
            >
              <span className="size-1.5 shrink-0 rounded-full bg-blue-500/80" />
              <span className="min-w-0 flex-1 truncate">{c.notice}</span>
            </motion.div>
          )}
          {c.voice.error && (
            <motion.div
              key="voice-error"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.12 }}
              className="flex items-center gap-1.5 px-1 text-[10.5px] text-amber-600 dark:text-amber-400"
            >
              <HugeiconsIcon
                icon={UserWarning01Icon}
                size={12}
                strokeWidth={2}
                className="shrink-0"
              />
              {/* min-w-0 lets the long provider error text truncate inside
                  its own box — without it the flex item refuses to shrink,
                  overflows the row, and clips the Dismiss button out of view.
                  NO flex-1 on the span and NO ml-auto on the button: with
                  them the X was pinned to the panel's far-right edge even
                  for a short sentence — the eye reads the amber text on the
                  left and never finds the button (user report 2026-10-31).
                  Left-packed: the X sits right after the sentence, and only
                  reaches the right edge when a long message actually
                  truncates (min-w-0 + shrink-0 keep it visible then). */}
              <span className="min-w-0 truncate">{c.voice.error}</span>
              <button
                type="button"
                title={tr("Dismiss")}
                onClick={c.voice.clearError}
                className="shrink-0 rounded p-0.5 text-amber-600/70 hover:bg-accent hover:text-amber-600 dark:text-amber-400/70 dark:hover:text-amber-400"
              >
                <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={2} />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {ctxMenu && (
        <InputContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          textareaRef={c.textareaRef}
          hasSelection={
            c.textareaRef.current
              ? c.textareaRef.current.selectionStart !==
                c.textareaRef.current.selectionEnd
              : false
          }
          onSpellTarget={async () => {
            const el = c.textareaRef.current;
            if (!el) return null;
            // Right-click moved the caret to the click point (Chromium
            // textarea behavior - the same trick native spell menus rely
            // on), so the word at selectionStart IS the word under the
            // mouse. The dictionary chunk loads lazily on this first hit.
            return spellTargetAt(el.value, el.selectionStart);
          }}
          onApplySpellFix={(replacement, start, end) => {
            const el = c.textareaRef.current;
            if (!el) return;
            // Composer state is the source of truth: write through setValue
            // so the textarea, chips, and submit all see the fixed text.
            c.setValue(replaceRange(el.value, start, end, replacement));
            el.focus();
            // Restore the caret after the replacement (React re-renders
            // with the new value; put it right after the fixed word).
            requestAnimationFrame(() => {
              el.setSelectionRange(start + replacement.length, start + replacement.length);
            });
          }}
          onAddToDictionary={async (word) => {
            await addToUserDictionary(word, setSpellUserWords, getSpellUserWords);
          }}
          onDismiss={() => setCtxMenu(null)}
        />
      )}
    </div>
  );
}

// ── Themed right-click menu for the AI input textarea ─────────────────

const MOD = IS_MAC ? "⌘" : "Ctrl+";

type CtxItem = {
  label: string;
  icon: typeof Copy01Icon;
  kbd: string;
  action: (el: HTMLTextAreaElement) => void;
  enabled?: (el: HTMLTextAreaElement) => boolean;
};

const CTX_ITEMS: CtxItem[] = [
  {
    label: "Undo",
    icon: UndoIcon,
    kbd: `${MOD}Z`,
    action: () => document.execCommand("undo"),
  },
  {
    label: "Redo",
    icon: RedoIcon,
    kbd: IS_MAC ? "⇧⌘Z" : "Ctrl+Y",
    action: () => document.execCommand("redo"),
  },
  {
    label: "Cut",
    icon: Scissor01Icon,
    kbd: `${MOD}X`,
    action: () => document.execCommand("cut"),
    enabled: (el) => el.selectionStart !== el.selectionEnd,
  },
  {
    label: "Copy",
    icon: Copy01Icon,
    kbd: `${MOD}C`,
    action: () => document.execCommand("copy"),
    enabled: (el) => el.selectionStart !== el.selectionEnd,
  },
  {
    label: "Paste",
    icon: ClipboardIcon,
    kbd: `${MOD}V`,
    action: (el) => {
      void navigator.clipboard.readText().then((text) => {
        if (!text) return;
        const start = el.selectionStart;
        const end = el.selectionEnd;
        // Use execCommand so undo history is preserved.
        el.focus();
        document.execCommand("insertText", false, text);
        // If execCommand didn't work (some browsers), fall back.
        if (el.selectionStart === start && el.selectionEnd === end) {
          const before = el.value.slice(0, start);
          const after = el.value.slice(end);
          const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype,
            "value",
          )?.set;
          nativeInputValueSetter?.call(el, before + text + after);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.setSelectionRange(start + text.length, start + text.length);
        }
      });
    },
  },
  {
    label: "Select All",
    icon: TextSelectIcon,
    kbd: `${MOD}A`,
    action: (el) => el.setSelectionRange(0, el.value.length),
    enabled: (el) => el.value.length > 0,
  },
];

export function InputContextMenu({
  x,
  y,
  textareaRef,
  hasSelection: _hasSelection,
  onSpellTarget,
  onApplySpellFix,
  onAddToDictionary,
  onDismiss,
}: {
  x: number;
  y: number;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  hasSelection: boolean;
  /** Resolve the misspelled word at the right-clicked caret (async: the
   *  bundled dictionary chunk loads lazily on first use). */
  onSpellTarget: () => Promise<SpellTarget | null>;
  onApplySpellFix: (replacement: string, start: number, end: number) => void;
  onAddToDictionary: (word: string) => Promise<void>;
  onDismiss: () => void;
}) {
  const tr = useT();
  const menuRef = useRef<HTMLDivElement>(null);
  // The spell target resolves ASYNC (lazy dictionary). The menu renders
  // immediately; suggestions pop in when the chunk finishes loading.
  const [spellTarget, setSpellTarget] = useState<SpellTarget | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    setSpellTarget(undefined);
    void onSpellTarget().then((t) => {
      if (!cancelled) setSpellTarget(t);
    });
    return () => {
      cancelled = true;
    };
  }, [onSpellTarget]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node))
        onDismiss();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onDismiss]);

  const w = 190;
  const left = Math.max(4, Math.min(x, window.innerWidth - w - 4));
  // UP-ONLY GROWTH (2026-11-07): the input bar lives at the window bottom,
  // so anchoring the menu by its TOP edge at the click point made it grow
  // DOWNWARD - with several suggestions it slid past the window edge behind
  // the taskbar. Anchor by the BOTTOM edge instead: top = clickY - real
  // menu height, so the menu opens upward from the click. The height is
  // MEASURED from the DOM (the layout effect re-fires when the async
  // suggestions pop in), not estimated - the old estimate clamp was exactly
  // what let the menu overflow. setState inside useLayoutEffect re-renders
  // synchronously BEFORE the first paint, so the corrected position never
  // flashes on screen.
  const [menuH, setMenuH] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const h = el.offsetHeight;
    setMenuH((prev) => (prev === h ? prev : h));
  });
  const top = menuH == null ? y : Math.max(4, y - menuH);

  const el = textareaRef.current;

  return (
    <motion.div
      ref={menuRef}
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ duration: 0.1, ease: "easeOut" }}
      style={{ top, left, width: w }}
      className="fixed z-50 flex flex-col gap-0.5 rounded-lg border border-border/70 bg-card/95 p-1 shadow-xl backdrop-blur-md"
    >
      {/* Spell suggestions section (2026-11-06): the misspelled word at the
          right-click, its top suggestions, and Add-to-dictionary. Code-like
          tokens (paths, identifiers, #/@ triggers) never get here - the
          guard lives in the spellcheck lib (isCodeLikeToken). */}
      {spellTarget ? (
        <div className="flex flex-col gap-0.5">
          {spellTarget.suggestions.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-muted-foreground">
              {tr("No suggestions for")}{" "}<span className="font-semibold text-destructive">{spellTarget.word}</span>
            </div>
          ) : (
            spellTarget.suggestions.map((s) => (
              <button
                key={s}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onApplySpellFix(s, spellTarget.start, spellTarget.end);
                  onDismiss();
                }}
                className="flex h-7 w-full cursor-pointer items-center rounded-md px-2 text-[11.5px] font-medium text-primary hover:bg-accent"
              >
                <HugeiconsIcon
                  icon={TextSelectIcon}
                  size={12}
                  strokeWidth={1.8}
                  className="mr-2 text-primary/70"
                />
                <span className="truncate">{s}</span>
              </button>
            ))
          )}
          <button
            type="button"
            onClick={async (e) => {
              e.stopPropagation();
              await onAddToDictionary(spellTarget.word);
              onDismiss();
            }}
            className="flex h-7 w-full cursor-pointer items-center rounded-md px-2 text-[11.5px] text-muted-foreground hover:bg-accent"
          >
            <HugeiconsIcon
              icon={Add01Icon}
              size={12}
              strokeWidth={1.8}
              className="mr-2 text-muted-foreground"
            />
            <span className="truncate">
              {tr("Add")}{" "}<span className="font-medium text-foreground">{spellTarget.word}</span> {tr("to dictionary")}{" "}</span>
          </button>
          <div className="my-0.5 h-px bg-border/60" />
        </div>
      ) : null}
      {CTX_ITEMS.map((item) => {
        const disabled = el ? item.enabled?.(el) === false : true;
        return (
          <button
            key={item.label}
            type="button"
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              if (el) {
                el.focus();
                item.action(el);
              }
              onDismiss();
            }}
            className={cn(
              "flex h-7 w-full cursor-pointer items-center justify-between rounded-md px-2 text-[11.5px] text-foreground hover:bg-accent",
              disabled && "pointer-events-none opacity-40",
            )}
          >
            <span className="flex items-center gap-2">
              <HugeiconsIcon
                icon={item.icon}
                size={12}
                strokeWidth={1.8}
                className="text-muted-foreground"
              />
              <span>{item.label}</span>
            </span>
            <KbdGroup>
              <Kbd className="h-4 min-w-4 px-1 text-[9px]">{item.kbd}</Kbd>
            </KbdGroup>
          </button>
        );
      })}
    </motion.div>
  );
}

function ChipsRow({
  files,
  onRemoveFile,
  snippets,
  onRemoveSnippet,
  commands,
  onRemoveCommand,
}: {
  files: FileAttachment[];
  onRemoveFile: (id: string) => void;
  snippets: Skill[];
  onRemoveSnippet: (name: string) => void;
  commands: { name: string; label: string; icon: typeof HashtagIcon }[];
  onRemoveCommand: (name: string) => void;
}) {
  const tr = useT();
  if (files.length === 0 && snippets.length === 0 && commands.length === 0)
    return null;
  return (
    <div className="flex flex-wrap gap-1">
      <AnimatePresence initial={false}>
        {commands.map((cmd) => (
          <motion.div
            key={`cmd-${cmd.name}`}
            layout
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.92 }}
            transition={{ duration: 0.12 }}
            className="group flex items-center gap-1 rounded-md border border-border/60 bg-card px-1.5 py-0.5 text-[11px]"
            title={cmd.label}
          >
            <HugeiconsIcon
              icon={cmd.icon}
              size={11}
              strokeWidth={1.75}
              className="text-muted-foreground"
            />
            <span className="font-medium">/{cmd.name}</span>
            <button
              type="button"
              onClick={() => onRemoveCommand(cmd.name)}
              className="ml-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100"
              aria-label={tr("Remove command")}
            >
              <HugeiconsIcon icon={Cancel01Icon} size={10} strokeWidth={2} />
            </button>
          </motion.div>
        ))}
        {snippets.map((s) => (
          <motion.div
            key={`snip-${s.name}`}
            layout
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.92 }}
            transition={{ duration: 0.12 }}
            className="group flex items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary"
            title={s.description || s.name}
          >
            <HugeiconsIcon
              icon={HashtagIcon}
              size={11}
              strokeWidth={2}
              className="opacity-80"
            />
            <span className="font-medium">{s.handle}</span>
            <button
              type="button"
              onClick={() => onRemoveSnippet(s.name)}
              className="ml-0.5 opacity-0 transition-opacity group-hover:opacity-100"
              aria-label={tr("Remove skill")}
            >
              <HugeiconsIcon icon={Cancel01Icon} size={10} strokeWidth={2} />
            </button>
          </motion.div>
        ))}
        {files.map((f) => (
          <motion.div
            key={f.id}
            layout
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.92 }}
            transition={{ duration: 0.12 }}
            className="group flex items-center gap-1 rounded-md border border-border/60 bg-card px-1.5 py-0.5 text-[11px]"
          >
            {f.kind === "image" && f.url ? (
              <img src={f.url} alt="" className="size-4 rounded object-cover" />
            ) : f.kind === "selection" ? (
              <HugeiconsIcon
                icon={f.source === "editor" ? CodeIcon : TerminalIcon}
                size={11}
                strokeWidth={1.75}
                className="text-muted-foreground"
              />
            ) : (
              <span className="font-mono text-[10px] text-muted-foreground">
                {extOf(f.name)}
              </span>
            )}
            <span className="max-w-35 truncate">
              {f.name}
              {f.kind === "selection" && f.text ? (
                <span className="ml-1 text-muted-foreground">
                  · {selLineCount(f.text)}{tr("L")}{" "}</span>
              ) : null}
            </span>
            <button
              type="button"
              onClick={() => onRemoveFile(f.id)}
              className="ml-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100"
              aria-label={tr("Remove")}
            >
              <HugeiconsIcon icon={Cancel01Icon} size={10} strokeWidth={2} />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

function selLineCount(text: string): number {
  if (!text) return 0;
  const trimmed = text.replace(/\n+$/, "");
  if (!trimmed) return 0;
  return trimmed.split("\n").length;
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i === -1 ? "FILE" : name.slice(i + 1).toUpperCase();
}

function autoresize(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  // 5 visible lines (5 × line-height 1.625 × 13px ≈ 105px), scroll beyond
  const maxH = 105;
  const next = Math.min(el.scrollHeight, maxH);
  el.style.height = `${next}px`;
  el.style.overflowY = el.scrollHeight > maxH ? "auto" : "hidden";
}

/**
 * Decide whether pasted text should become an attachment chip instead of
 * landing inline in the input. Thresholds tuned so ordinary one-liners and
 * short snippets stay editable, but walls of markdown / tables / code get
 * the chip treatment (readable, removable, doesn't wreck the layout).
 */
export function shouldAttachPaste(text: string): boolean {
  if (!text) return false;
  const len = text.length;
  if (len >= 800) return true;
  const lines = text.split("\n");
  if (lines.length >= 6) return true;
  // Long unbroken lines are what actually breaks the narrow input layout.
  if (lines.some((l) => l.length >= 400)) return true;
  // Markdown structure: tables, fenced code, headings, task lists.
  if (/^\s*\|.*\|\s*$/m.test(text)) return true; // table rows
  if (/```/.test(text)) return true; // fenced code
  if (/^#{1,6}\s+\S/m.test(text)) return true; // headings
  if (/^\s*[-*]\s+\[[ xX]\]\s/m.test(text)) return true; // task lists
  return false;
}

export type AiInputBarProps = { tabId: number };

export function AiInputBarConnect({ onAdd }: { onAdd: () => void }) {
  const tr = useT();
  return (
    <div className="shrink-0 border-t border-border/60 bg-card/40 px-3 py-2">
      <div className="flex h-10 items-center justify-between gap-3 rounded-lg px-3 text-xs">
        <span className="text-muted-foreground">
          {tr("Connect any AI provider (or use local models) - your key stays in your OS keychain.")}{" "}</span>
        <Button size="xs" onClick={onAdd}>
          <HugeiconsIcon icon={Key01Icon} />
          {tr("Connect provider")}{" "}</Button>
      </div>
    </div>
  );
}
