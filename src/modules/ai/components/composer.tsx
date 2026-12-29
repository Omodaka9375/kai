import { invoke } from "@tauri-apps/api/core";
import type { UIMessagePart } from "ai";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { listen } from "@tauri-apps/api/event";

/** Loose part type for steering-message payloads (text + image file parts). */
type LoosePart = UIMessagePart<Record<string, never>, Record<string, never>>;

import { useWhisperRecording } from "../hooks/useWhisperRecording";
import {
  EMPTY_DOCUMENT_TEXT,
  pdfTextFromBytes,
  spreadsheetToText,
} from "../lib/documentParser";
import type { SpreadsheetData } from "../lib/native";
import { native } from "../lib/native";
import { persistUploadedMedia } from "../lib/media/persist";
import { expandSkillTokens, type Skill } from "../lib/skills";
import { tryRunSlashCommand, type SlashCommandMeta } from "../lib/slashCommands";
import { buildQuoteBlock } from "../lib/chatText";
import {
  downscaleOversizeImage,
  isProviderImageType,
  transcodeToProviderImage,
} from "../extraction";
import {
  mergeDraftTranscript,
  routeVoiceTranscript,
} from "../lib/voiceTranscript";
import {
  getOrCreateChat,
  stopSession,
  setSessionSteeringMessage,
  getSessionSteeringMessage,
  getSessionAgentMeta,
  hasPendingApprovals,
  useChatStore,
} from "../store/chatStore";
import { skillsForProject, useSkillsStore } from "../store/skillsStore";
import {
  getGroup,
  getGroupStoreVersion,
  sendGroupMessage,
  subscribeGroupChats,
  type GroupParticipant,
} from "../store/groupChatStore";
import { getOpenGroupUiId, subscribeOpenGroupUi } from "../lib/openGroupUi";
import { resolveGroupMentionTarget } from "../lib/groupMention";
import {
  getSessionPreferences,
  hydrateSessionPreferences,
  setSessionPreferences,
} from "../store/sessionPreferences";
import { currentWorkspaceEnv, useProjectRuntime } from "@/modules/workspace";

export type FileAttachment = {
  id: string;
  name: string;
  kind: "image" | "text" | "selection";
  mediaType: string;
  url?: string;
  text?: string;
  size: number;
  /** For kind === "selection": which surface it came from. */
  source?: "terminal" | "editor";
};

type MessagePart =
  | { type: "text"; text: string }
  | { type: "file"; mediaType: string; url: string; filename?: string };

export const MAX_TEXT_INLINE = 200_000;
export const ACCEPTED_FILES =
  "image/*,.pdf,.txt,.md,.json,.yaml,.yml,.toml,.sh,.zsh,.bash,.py,.js,.jsx,.ts,.tsx,.rs,.go,.java,.c,.cpp,.h,.hpp,.html,.css,.csv,.log,.env,.config,.conf,.ini,Dockerfile,.dockerfile,.xlsx,.xlsm,.xlsb,.xls,.ods,.docx";

type Voice = ReturnType<typeof useWhisperRecording>;

export type PendingQuote = {
  /** Who said the quoted text ("You" or an agent/participant name). */
  author: string;
  /** The quoted text (full, untruncated). */
  text: string;
};

type ComposerCtx = {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  setValue: React.Dispatch<React.SetStateAction<string>>;
  files: FileAttachment[];
  addFiles: (list: FileList | null) => Promise<void>;
  /** Attach pasted text as a chip - used for large/formatted pastes that would swamp the input. */
  attachPastedText: (text: string) => void;
  /** Attach a file by absolute path - used by the file explorer's "Attach to Agent". */
  attachFileByPath: (path: string) => Promise<void>;
  removeFile: (id: string) => void;
  /** Reply-quote bar: set by Quote actions (transcript selections), sent as
   *  a <quote author="..."> block ahead of the message body, cleared on
   *  submit or dismiss. */
  pendingQuote: PendingQuote | null;
  setPendingQuote: (q: PendingQuote | null) => void;
  pickedSnippets: Skill[];
  addSnippet: (s: Skill) => void;
  removeSnippet: (name: string) => void;
  pickedCommands: SlashCommandMeta[];
  addCommand: (c: SlashCommandMeta) => void;
  removeCommand: (name: string) => void;
  isBusy: boolean;
  /** GROUP MODE (2026-11-26 group-input unification): true while a group
   *  owns the right-gutter slot - the main bar submits to the GROUP, the
   *  single-agent affordances (attach, slash/skill pickers, auto-approve)
   *  hide, and the placeholder switches to group addressing. */
  groupMode: boolean;
  /** Group participants in group mode (mention targeting); null outside. */
  groupParticipants: GroupParticipant[] | null;
  /** Group id while in group mode (ParticipantDot status lookup); null outside. */
  groupId: string | null;
  /** True when the open group has ended (input bar disables send and shows ended hint). */
  groupEnded: boolean;
  /** Transient group send error (draft preserved on failure). */
  groupSendError: string | null;
  clearGroupSendError: () => void;
  /** Alt+Enter / background start leaves the current surface untouched.
   *  `followUp` (T3 parity, 2026-12-28): force the OPPOSITE follow-up action
   *  for this send while the agent is busy (mod+Enter) - steer vs queue. */
  submit: (options?: {
    text?: string;
    background?: boolean;
    followUp?: "steer" | "queue";
  }) => void;
  stop: () => void;
  voice: Voice;
  /** Voice-start wrapper: snapshots the capture session (2026-11-02
   *  cross-project paste guard). Entry points call this instead of
   *  voice.start() so a transcript finishing after a project switch
   *  routes to the CAPTURED session's draft, not the visible one. */
  startVoiceCapture: () => void;
  canSend: boolean;
  /** Transient slash-command outcome (e.g. "/compact" result), shown under the input. */
  notice: string | null;
  /** True while voice capture is active or transcribing — the input
   *  placeholder switches to "Listening…"/"Transcribing…". */
  voiceBusy: boolean;
};

const Ctx = createContext<ComposerCtx | null>(null);

export function useComposer(): ComposerCtx {
  const ctx = useContext(Ctx);
  if (!ctx)
    throw new Error("useComposer must be used inside <AiComposerProvider>");
  return ctx;
}

type ProviderProps = {
  children: React.ReactNode;
};

export function AiComposerProvider({ children }: ProviderProps) {
  const runtime = useProjectRuntime();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const status = useChatStore((s) => s.agentMeta.status);
  useChatStore(() => (sessionId ? getSessionAgentMeta(sessionId).status : undefined));
  const statusForSession = sessionId ? getSessionAgentMeta(sessionId).status : status;
  const isBusy =
    statusForSession === "thinking" ||
    statusForSession === "streaming" ||
    statusForSession === "awaiting-approval" ||
    (sessionId ? hasPendingApprovals(getOrCreateChat(sessionId)) : false);

  // GROUP MODE (2026-11-26 group-input unification): while a group owns the
  // right-gutter slot, the MAIN input bar becomes the group composer - its
  // submit routes through sendGroupMessage (with @-mention targeting),
  // single-agent affordances hide, and group quotes seed this bar.
  const stackSurface = useChatStore((s) => s.stackRail.surface);
  const openGroupUiId = useSyncExternalStore(
    subscribeOpenGroupUi,
    getOpenGroupUiId,
    getOpenGroupUiId,
  );
  const groupStoreVersion = useSyncExternalStore(
    subscribeGroupChats,
    getGroupStoreVersion,
    getGroupStoreVersion,
  );
  const activeGroup = useMemo(
    () =>
      stackSurface === "group" && openGroupUiId
        ? getGroup(openGroupUiId)
        : null,
    [stackSurface, openGroupUiId, groupStoreVersion],
  );
  const groupMode = activeGroup !== null;
  const groupEnded = activeGroup !== null && activeGroup.endedAt !== null;
  const groupId = activeGroup?.id ?? null;
  const groupParticipants = activeGroup?.participants ?? null;
  const [groupSending, setGroupSending] = useState(false);
  const [groupSendError, setGroupSendError] = useState<string | null>(null);
  const clearGroupSendError = useCallback(() => setGroupSendError(null), []);

  // Separate draft text for group mode so switching between AI chat and group
  // chat never overwrites or leaks the user's unsent AI session draft.
  const [groupDraft, setGroupDraft] = useState("");
  const prevGroupIdRef = useRef<string | null>(groupId);
  useEffect(() => {
    if (prevGroupIdRef.current !== groupId) {
      prevGroupIdRef.current = groupId;
      setGroupDraft("");
      setGroupSendError(null);
      setPendingQuote(null);
    }
  }, [groupId]);

  const [sessionValue, setSessionValue] = useState(() =>
    sessionId ? getSessionPreferences(sessionId).draft ?? "" : "",
  );
  const value = groupMode ? groupDraft : sessionValue;
  const setValue: React.Dispatch<React.SetStateAction<string>> = useCallback(
    (next) => {
      if (groupMode) {
        setGroupDraft(next);
      } else {
        setSessionValue(next);
      }
    },
    [groupMode],
  );
  const draftSessionRef = useRef(sessionId);
  useEffect(() => {
    void hydrateSessionPreferences();
    // Skills hydrate: migrate legacy snippets once + scan the global scope.
    // Project scopes refresh on activation (App.tsx calls refreshProjectSkills).
    void useSkillsStore.getState().hydrate(runtime?.root);
  }, []);
  useEffect(() => {
    if (draftSessionRef.current !== sessionId) {
      draftSessionRef.current = sessionId;
      setSessionValue(
        sessionId ? getSessionPreferences(sessionId).draft ?? "" : "",
      );
      // Only the text draft is session-scoped today. Do not let pending
      // attachments from chat A become a message in chat B on the next send.
      setFiles([]);
      return;
    }
    if (!sessionId) return;
    const timer = setTimeout(() => {
      // Hydration is app-owned; the composer must not replace a persisted
      // draft with its initial empty value before the store has loaded.
      void hydrateSessionPreferences().then(() => {
        if (draftSessionRef.current === sessionId) {
          setSessionPreferences(sessionId, { draft: sessionValue || undefined });
        }
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [sessionId, sessionValue]);
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const [pickedSnippets, setPickedSnippets] = useState<Skill[]>([]);
  const [pickedCommands, setPickedCommands] = useState<SlashCommandMeta[]>([]);
  const [pendingQuote, setPendingQuote] = useState<PendingQuote | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // CROSS-PROJECT QUOTE GUARD (2026-11-14): ONE provider serves every
  // project's input bar, so a quote picked from project A's transcript
  // rendered in EVERY project's input bar (and would have posted to
  // whichever agent the user sent from next). The draft reset above clears
  // value/files on the session flip; the quote - and snippet/slash picks,
  // the same leak class - belongs to the session it was picked in, so it
  // clears on the same trigger. Submit already consumes the quote one-shot;
  // this covers the switch-away case.
  useEffect(() => {
    setPendingQuote(null);
    setPickedSnippets([]);
    setPickedCommands([]);
  }, [sessionId]);

  // Transient slash-command outcome. The main window has no transcript
  // (AgentRunBridge is headless; the transcript lives in the mini window),
  // so without this a refused /compact ("wait for the run…", "already
  // minimal") was completely invisible — the input just cleared.
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showNotice = useCallback((text: string) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice(text);
    noticeTimer.current = setTimeout(() => setNotice(null), 4_000);
  }, []);
  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  const focusSignal = useChatStore((s) => s.focusSignal);
  const pendingPrefill = useChatStore((s) => s.pendingPrefill);
  const consumePrefill = useChatStore((s) => s.consumePrefill);
  const pendingSelections = useChatStore((s) => s.pendingSelections);
  const consumeSelections = useChatStore((s) => s.consumeSelections);

  useEffect(() => {
    if (focusSignal === 0) return;
    textareaRef.current?.focus();
    if (pendingPrefill != null) {
      const text = consumePrefill();
      if (text) setValue((v) => (v ? `${text}${v}` : text));
    }
  }, [focusSignal, pendingPrefill, consumePrefill, setValue]);

  // Agent-driven in-place rewrite (composer_set_text Rust command): replace
  // the draft text WITHOUT submitting — sending stays user-only. Appends do
  // not exist deliberately: full replacement is the auditable contract.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<string>("composer-set-text", (event) => {
      const next = typeof event.payload === "string" ? event.payload : "";
      // setValue respects the active mode (group draft vs session draft).
      setValue(next);
      queueMicrotask(() => textareaRef.current?.focus());
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [setValue]);

  // Listen for explorer's "Attach to Agent" event.
  useEffect(() => {
    const onAttach = (e: Event) => {
      const detail = (e as CustomEvent<{ path: string; projectId?: string }>).detail;
      if (runtime && detail.projectId !== runtime.id) return;
      if (detail.path) void attachFileByPath(detail.path);
    };
    window.addEventListener("Kai:ai-attach-file", onAttach);
    return () => window.removeEventListener("Kai:ai-attach-file", onAttach);
  }, [runtime]);

  // MEDIA SETTLEMENT (2026-11-14): generation jobs are detached from the
  // agent run, so the turn usually ends BEFORE the image/video arrives -
  // the user is left unsure whether it is still rendering, done, or
  // failed (the card update is easy to miss). task.ts dispatches
  // Kai:media-settled when a job settles; surface it in the notice bar
  // under the input. Session-scoped: a background project's generation
  // must not pop a notice into the visible composer.
  useEffect(() => {
    const onMediaSettled = (e: Event) => {
      const detail = (
        e as CustomEvent<{ sessionId: string | null; message: string }>
      ).detail;
      if (!detail?.message) return;
      if (detail.sessionId && detail.sessionId !== sessionId) return;
      showNotice(detail.message);
    };
    window.addEventListener("Kai:media-settled", onMediaSettled);
    return () =>
      window.removeEventListener("Kai:media-settled", onMediaSettled);
  }, [sessionId, showNotice]);

  // Quote-from-transcript (right-click Quote on a chat message). Replaces
  // any pending quote - one quote per message, like every chat app.
  // GROUP QUOTES (2026-11-26): the group panel no longer mounts its own
  // composer; group quotes seed THIS input bar (scoped to the open group id).
  useEffect(() => {
    const onQuote = (e: Event) => {
      const detail = (
        e as CustomEvent<{ groupId?: string; author: string; text: string }>
      ).detail;
      if (!detail?.text) return;
      if (detail.groupId && detail.groupId !== getOpenGroupUiId()) return;
      setPendingQuote({ author: detail.author, text: detail.text });
      textareaRef.current?.focus();
    };
    window.addEventListener("Kai:ai-quote", onQuote);
    window.addEventListener("Kai:group-quote", onQuote);
    return () => {
      window.removeEventListener("Kai:ai-quote", onQuote);
      window.removeEventListener("Kai:group-quote", onQuote);
    };
  }, []);

  useEffect(() => {
    if (pendingSelections.length === 0) return;
    const drained = consumeSelections();
    if (drained.length === 0) return;
    setFiles((prev) => {
      const existing = new Set(prev.map((f) => f.id));
      const next: FileAttachment[] = [];
      for (const sel of drained) {
        if (existing.has(sel.id)) continue;
        next.push({
          id: sel.id,
          name:
            sel.source === "editor"
              ? "Editor selection"
              : "Terminal selection",
          kind: "selection",
          mediaType: "text/plain",
          text: sel.text,
          size: sel.text.length,
          source: sel.source,
        });
      }
      return next.length ? [...prev, ...next] : prev;
    });
  }, [pendingSelections, consumeSelections]);

  // Hands-free voice: with auto-approve active, a finished transcription
  // submits immediately — a true Enter-equivalent (busy agent → steering,
  // same as pressing Enter manually). With approvals on (Ask mode), the
  // transcript lands in the field for review as before.
  const autoApprove = useChatStore((s) => s.autoApprove);
  // CROSS-PROJECT PASTE GUARD (2026-11-02): snapshot the session the capture
  // STARTED in. A transcript that finishes while the user has switched to
  // another project/chat routes into the CAPTURED session's persisted draft
  // (switching back shows it waiting in the original input) — never into the
  // now-visible project's field, and never auto-submitted to its agent.
  const voiceCaptureSidRef = useRef<string | null>(null);
  const voice = useWhisperRecording({
    onResult: (transcript: string) => {
      if (groupMode) {
        setGroupDraft((t) => (t ? `${t} ${transcript}` : transcript));
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      const routing = routeVoiceTranscript(
        voiceCaptureSidRef.current,
        sessionId,
      );
      if (routing.route === "draft") {
        const prev = getSessionPreferences(routing.sessionId).draft;
        setSessionPreferences(routing.sessionId, {
          draft: mergeDraftTranscript(prev, transcript),
        });
        showNotice(
          "Voice transcript saved to the chat you were dictating in",
        );
        return;
      }
      setSessionValue((v) => (v ? `${v} ${transcript}` : transcript));
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    // In group mode, auto-submit only when the group's own Allow toggle is on.
    autoSubmit: groupMode
      ? activeGroup?.autoApprove === true
      : autoApprove !== "off",
    onAutoSubmit: (transcript: string) => {
      if (groupMode) {
        const pre = groupDraft.trim();
        void submit({ text: pre ? `${pre} ${transcript}` : transcript });
        return;
      }
      // Routed-away captures never auto-submit: sending the user's words to
      // the WRONG project's agent (from a session they switched away from)
      // is worse than a one-click resend from the saved draft.
      const routing = routeVoiceTranscript(
        voiceCaptureSidRef.current,
        sessionId,
      );
      if (routing.route === "draft") return;
      // Merge with pre-typed text: `sessionValue` in this closure is fresh as of
      // the last render (the hook keeps the callback current via ref), so
      // it holds whatever the user typed BEFORE capture started — the
      // transcript itself has not flushed into state yet.
      const pre = sessionValue.trim();
      void submit({ text: pre ? `${pre} ${transcript}` : transcript });
    },
  });
  // Wrap the hook's start so BOTH entry points (input-bar mic and the
  // Kai:ai-voice-toggle shortcut) snapshot the session at capture start.
  // Starting a capture while routed-away from the previous one is a no-op
  // guard: the mic button is disabled while transcribing, so this only
  // fires on odd interleavings (e.g. a stale window event).
  const startVoiceCapture = useCallback(() => {
    if (voice.transcribing || voice.recording) return;
    voiceCaptureSidRef.current = sessionId;
    voice.start();
  }, [voice, sessionId]);

  // Global shortcut (ai.voice, Cmd/Ctrl+M) dispatches this event — the
  // composer owns the recording state, so the toggle logic lives here.
  // Same decoupling pattern as the Kai:ai-attach-file listener above.
  // startVoiceCapture (not voice.start) snapshots the session — the
  // cross-project paste guard (2026-11-02).
  useEffect(() => {
    const onVoiceToggle = () => {
      if (voice.transcribing) return; // a click now would abandon the transcript
      if (voice.recording) {
        voice.stop();
      } else {
        if (voice.error) voice.clearError();
        startVoiceCapture();
      }
    };
    window.addEventListener("Kai:ai-voice-toggle", onVoiceToggle);
    return () =>
      window.removeEventListener("Kai:ai-voice-toggle", onVoiceToggle);
  }, [voice, startVoiceCapture]);

  const addFiles = async (list: FileList | null) => {
    if (!list) return;
    const next: FileAttachment[] = [];
    for (const f of Array.from(list)) {
      const att = await readAttachment(f);
      if (att) next.push(att);
    }
    if (next.length) {
      setFiles((prev) => {
        const ids = new Set(prev.map((f) => f.id));
        return [...prev, ...next.filter((f) => !ids.has(f.id))];
      });
    }
  };

  const removeFile = (id: string) =>
    setFiles((prev) => prev.filter((f) => f.id !== id));

  const attachPastedText = (text: string) => {
    const trimmed = text;
    if (!trimmed) return;
    const firstLine =
      trimmed.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "text";
    const name =
      firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
    const id = `paste-${Date.now()}-${Math.round(Math.random() * 1e6)}`;
    setFiles((prev) => [
      ...prev,
      {
        id,
        name: `Pasted: ${name}`,
        kind: "text",
        mediaType: "text/plain",
        text: trimmed,
        size: trimmed.length,
      },
    ]);
  };

  const addSnippet = (s: Skill) =>
    setPickedSnippets((prev) =>
      prev.some((p) => p.name === s.name) ? prev : [...prev, s],
    );
  const removeSnippet = (name: string) =>
    setPickedSnippets((prev) => prev.filter((s) => s.name !== name));

  const addCommand = (cmd: SlashCommandMeta) =>
    setPickedCommands((prev) =>
      prev.some((p) => p.name === cmd.name) ? prev : [...prev, cmd],
    );
  const removeCommand = (name: string) =>
    setPickedCommands((prev) => prev.filter((c) => c.name !== name));

  const attachFileByPath = async (path: string) => {
    try {
      type ReadResult =
        | { kind: "text"; content: string; size: number }
        | { kind: "binary"; size: number }
        | { kind: "toolarge"; size: number; limit: number };
      const result = await invoke<ReadResult>("fs_read_file", {
        path,
        workspace: runtime?.env ?? currentWorkspaceEnv(),
      });
      if (result.kind !== "text") {
        // Binary/oversize files: skip (could surface a toast in future).
        console.warn("attachFileByPath: skipped non-text file", path, result);
        return;
      }
      const name = path.split(/[\\/]/).pop() || path;
      const id = `path-${path}`;
      setFiles((prev) => {
        if (prev.some((f) => f.id === id)) return prev;
        const att: FileAttachment = {
          id,
          name,
          kind: "text",
          mediaType: "text/plain",
          text: result.content,
          size: result.size,
        };
        return [...prev, att];
      });
      // Open the AI panel & focus the input so the user sees the chip.
      useChatStore.getState().focusInput();
    } catch (e) {
      console.error("attachFileByPath failed:", e);
    }
  };

  const submit = async (options?: {
    text?: string;
    background?: boolean;
    followUp?: "steer" | "queue";
  }) => {
    // `text` overrides the field value — used by hands-free voice: the
    // transcript arrives via callback before the field's setState flushes,
    // so reading `value` there would miss it.
    const trimmed = (options?.text ?? value).trim();

    // GROUP SUBMIT ROUTE (2026-11-26): while a group owns the right-gutter
    // slot, the main input bar sends straight to that group (with @-mention
    // targeting and reply-quote support). Draft is preserved on send error.
    if (activeGroup) {
      if (
        (!trimmed && !pendingQuote) ||
        activeGroup.endedAt !== null ||
        groupSending
      ) {
        return;
      }
      setGroupSending(true);
      try {
        const quoteBlock = pendingQuote
          ? buildQuoteBlock(pendingQuote.author, pendingQuote.text)
          : null;
        const composed = [quoteBlock, trimmed].filter(Boolean).join("\n\n");
        const target = resolveGroupMentionTarget(
          trimmed,
          activeGroup.participants,
        );
        try {
          await sendGroupMessage(activeGroup.id, composed, target);
        } catch (e) {
          console.error("[Kai-groups] send failed:", e);
          setGroupSendError(
            e instanceof Error ? `Send failed: ${e.message}` : "Send failed",
          );
          return;
        }
        setGroupDraft("");
        setPendingQuote(null);
        setGroupSendError(null);
      } finally {
        setGroupSending(false);
      }
      return;
    }

    if (
      !trimmed &&
      files.length === 0 &&
      pickedSnippets.length === 0 &&
      pickedCommands.length === 0
    )
      return;

    // Slash-command interception. `/plan` toggles plan mode; `/init` rewrites
    // the prompt to the Kai.md scan template before sending.
    let effectiveText = trimmed;
    let commandMarker: string | null = null;
    let commandSource = trimmed;
    if (pickedCommands.length > 0 && !trimmed.startsWith("/") && !trimmed.startsWith("#")) {
      // Commands are slash-invoked (`/plan`, `/compact`) — the `#` form is
      // reserved for snippets. tryRunSlashCommand accepts both, but the
      // canonical prefix here is `/`.
      commandSource = `/${pickedCommands[0].name} ${trimmed}`.trim();
    }
    if (commandSource.startsWith("/") || commandSource.startsWith("#")) {
      const outcome = await tryRunSlashCommand(commandSource);
      if (outcome.kind === "handled") {
        // #rewrite returns the new input text: apply instead of clearing.
        // setValue respects the active mode (group vs session draft), so a
        // failed rewrite restores the command into the right draft too.
        setValue(outcome.inputText ?? "");
        setFiles([]);
        setPickedSnippets([]);
        setPickedCommands([]);
        if (outcome.toast) showNotice(outcome.toast);
        return;
      }
      if (outcome.kind === "send-prompt") {
        effectiveText = outcome.prompt;
        if (outcome.commandName) {
          commandMarker = `<Kai-command name="${outcome.commandName}" />`;
        }
      }
    }

    const parts: MessagePart[] = [];
    const fileBlocks = files
      .filter((f) => f.kind === "text")
      .map(
        (f) =>
          `<file name="${f.name}" mediaType="${f.mediaType}">\n${f.text ?? ""}\n</file>`,
      );
    // UPLOADED-IMAGE PATH BLOCKS (2026-11-16): picker attachments have no
    // file path, so tools that read images from disk (generate_image /
    // generate_video `imagePath`, media save) had nothing to reference —
    // "user uploads an image and the agent can't see it". Persist each
    // image attachment to ~/.kai/media/ at send time (best-effort) and
    // tell the model the durable path alongside the inline image part.
    const attachmentPathBlocks: string[] = [];
    for (const f of files) {
      if (f.kind !== "image" || !f.url) continue;
      try {
        const b64 = f.url.split(",")[1] ?? "";
        const path = await persistUploadedMedia(native, {
          name: f.name,
          mimeType: f.mediaType,
          base64: b64,
        });
        if (path) {
          attachmentPathBlocks.push(
            `<attachment name="${f.name}" savedAt="${path}">The attached image ${f.name} is also saved at the file path above — pass that path to tools that need a file (e.g. generate_image / generate_video imagePath). Do not ask the user to re-provide the image.</attachment>`,
          );
        }
      } catch {
        // Best-effort: the image still rides inline as a file part.
      }
    }
    const selectionBlocks = files
      .filter((f) => f.kind === "selection")
      .map(
        (f) =>
          `<selection source="${f.source ?? "terminal"}">\n${f.text ?? ""}\n</selection>`,
      );
    // SKILL EXPANSION (2026-11-02): `#handle` tokens expand into <skill>
    // blocks — the same contract the legacy snippets had, now over the
    // folder-based skills system (global + project scopes). Matched skills'
    // MCP servers activate non-interactively on submit.
    const { body: bodyAfterTokens, blocks: skillBlocks, mcpServers: skillMcpIds } =
      expandSkillTokens(
        effectiveText,
        skillsForProject(runtime?.root),
      );
    const seenHandles = new Set<string>();
    const allSnippetBlocks: string[] = [];
    for (const s of pickedSnippets) {
      if (seenHandles.has(s.handle)) continue;
      seenHandles.add(s.handle);
      allSnippetBlocks.push(
        `<skill name="${s.handle}">\n${s.content}\n</skill>`,
      );
      for (const id of s.mcpServers) skillMcpIds.push(id);
    }
    for (const block of skillBlocks) {
      const m = block.match(/^<skill name="([^"]+)"/);
      if (m && seenHandles.has(m[1])) continue;
      if (m) seenHandles.add(m[1]);
      allSnippetBlocks.push(block);
    }
    // Activate any MCP servers a matched skill declares (non-interactive;
    // the user's explicit #handle is the consent). Fire-and-forget.
    if (skillMcpIds.length > 0) {
      void (async () => {
        const { useMcpStore } = await import("../store/mcpStore");
        const { mcpManager } = await import("../lib/mcpManager");
        const servers = useMcpStore.getState().servers;
        for (const id of skillMcpIds) {
          const cfg = servers.find((s) => s.id === id || s.name === id);
          if (!cfg?.enabled) continue;
          const status = useMcpStore.getState().statuses[cfg.id]?.status;
          if (status !== "connected") {
            try {
              await mcpManager.connect(cfg, false);
            } catch {
              // best-effort: the run proceeds without that server's tools
            }
          }
        }
      })();
    }
    const quoteBlock = pendingQuote
      ? buildQuoteBlock(pendingQuote.author, pendingQuote.text)
      : null;
    const composed = [
      commandMarker ?? "",
      allSnippetBlocks.join("\n\n"),
      quoteBlock ?? "",
      selectionBlocks.join("\n\n"),
      fileBlocks.join("\n\n"),
      attachmentPathBlocks.join("\n\n"),
      bodyAfterTokens,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (composed) parts.push({ type: "text", text: composed });
    // The quote is one-shot: consumed by the send, like files and snippets.
    setPendingQuote(null);

    for (const f of files) {
      if (f.kind === "image" && f.url) {
        parts.push({
          type: "file",
          mediaType: f.mediaType,
          url: f.url,
          filename: f.name,
        });
      }
    }

    // NOTE: text-only models are handled in the agent transport
    // (agent.ts swaps image file parts for extracted text at request time).
    // The message sent to the Chat — and therefore the transcript — keeps
    // the image part so the user sees their attachment.

    // When the agent is busy, queue the FULL composed message (text blocks
    // AND image file parts) as a steering signal — the bridge stops the
    // current run and sends it as-is once idle. Anything sent here must
    // match the normal path exactly: attachments included.
    if (isBusy) {
      const pending = sessionId ? getSessionSteeringMessage(sessionId) : null;
      // Follow-up override (T3 parity): options.followUp forces the opposite of
      // the configured behavior for this one send (mod+Enter).
      const mode =
        options?.followUp ??
        undefined;
      if (sessionId) {
        setSessionSteeringMessage(sessionId, (pending ?? []).concat(parts as LoosePart[]), mode);
      }
      setSessionValue("");
      setFiles([]);
      setPickedSnippets([]);
      setPickedCommands([]);
      setPendingQuote(null);
      return;
    }

    if (!sessionId) return;
    const chat = getOrCreateChat(sessionId);
    void chat.sendMessage({ role: "user", parts } as Parameters<
      typeof chat.sendMessage
    >[0]);
    const store = useChatStore.getState();
    store.patchAgentMeta({
      hitStepCap: false,
      finishReason: "",
      compactionNotice: null,
      // A new run clears any end-of-run notice from the previous one (the
      // stall-recovery breadcrumb, the loop-stopped reason) so a stale banner
      // never sits above a fresh reply.
      summaryNotice: null,
    });
    if (!options?.background && !store.mini.open) store.openMini();
    if (options?.background) showNotice("Agent started in background");
    setSessionValue("");
    setFiles([]);
    setPickedSnippets([]);
    setPickedCommands([]);
    setPendingQuote(null);
  };

  const stop = () => {
    if (!sessionId) return;
    stopSession(sessionId);
  };

  const canSend = groupMode
    ? !groupEnded && !groupSending && (value.trim().length > 0 || pendingQuote !== null)
    : value.trim().length > 0 ||
      (!isBusy &&
        (files.length > 0 ||
          pickedSnippets.length > 0 ||
          pickedCommands.length > 0 ||
          pendingQuote !== null));

  const ctx: ComposerCtx = {
    textareaRef,
    value,
    setValue,
    files,
    addFiles,
    attachPastedText,
    attachFileByPath,
    removeFile,
    pendingQuote,
    setPendingQuote,
    pickedSnippets,
    addSnippet,
    removeSnippet,
    pickedCommands,
    addCommand,
    removeCommand,
    isBusy,
    groupMode,
    groupParticipants,
    groupId,
    groupEnded,
    groupSendError,
    clearGroupSendError,
    submit,
    stop,
    voice,
    /** Start-voice wrapper that snapshots the capture session (cross-project
     *  paste guard). Mic buttons and the toggle shortcut must call THIS. */
    startVoiceCapture,
    canSend,
    notice,
    voiceBusy: voice.recording || voice.transcribing,
  };

  return <Ctx.Provider value={ctx}>{children}</Ctx.Provider>;
}

async function readAttachment(file: File): Promise<FileAttachment | null> {
  const id = `${file.name}-${file.size}-${file.lastModified}`;
  if (file.type.startsWith("image/")) {
    // PROVIDER GATE (2026-11-06, from the AVIF report): an image type the
    // providers don't accept (avif/heic/bmp/tiff...) must NEVER ride into
    // the session as an image part - the part PERSISTS and one such upload
    // 400s every later request on replay, bricking the conversation (the
    // re-upload of a good file could not recover it). Transcode to PNG via
    // the browser codec; a failed transcode degrades to a text attachment
    // instead of attaching poison.
    const rawUrl = await readAsDataURL(file);
    if (isProviderImageType(file.type)) {
      // SIZE GATE (2026-11-09, from the "images fill the context" report):
      // provider-safe formats used to ride in RAW - a 4K screenshot is 10+
      // MB of base64 that persists in history and re-sends on EVERY request.
      // Anything over the provider's token-counting long edge (~1568px for
      // Claude) is downscaled to JPEG; already-small images keep their exact
      // original bytes.
      const downscaled = await downscaleOversizeImage(rawUrl);
      if (downscaled) {
        return {
          id,
          name: file.name,
          kind: "image",
          mediaType: "image/jpeg",
          url: downscaled,
          size: Math.round((downscaled.length * 3) / 4),
        };
      }
      return {
        id,
        name: file.name,
        kind: "image",
        mediaType: file.type,
        url: rawUrl,
        size: file.size,
      };
    }
    const pngUrl = await transcodeToProviderImage(rawUrl);
    if (pngUrl) {
      return {
        id,
        name: file.name,
        kind: "image",
        mediaType: "image/png",
        url: pngUrl,
        size: file.size,
      };
    }
    return {
      id,
      name: file.name,
      kind: "text",
      mediaType: "text/plain",
      text: `[image attachment "${file.name}" (${file.type || "unknown type"}) could not be converted to a provider-supported format (png/jpeg/webp/gif) - the browser could not decode it. Ask the user to re-save it as png or jpg.]`,
      size: file.size,
    };
  }
  // Structured documents (PDF/DOCX) — extract the text layer with the same
  // pdfjs/mammoth parsers the read_file tool uses. Works for every model; no
  // provider PDF support needed.
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".pdf")) {
    const text = await pdfTextFromBytes(new Uint8Array(await file.arrayBuffer()));
    return {
      id,
      name: file.name,
      kind: "text",
      mediaType: "text/plain",
      text: text.trim() ? text : EMPTY_DOCUMENT_TEXT,
      size: file.size,
    };
  }
  if (lower.endsWith(".docx")) {
    const mammoth = await import("mammoth");
    const result = await mammoth.extractRawText({
      arrayBuffer: await file.arrayBuffer(),
    });
    const text = result.value;
    return {
      id,
      name: file.name,
      kind: "text",
      mediaType: "text/plain",
      text: text.trim() ? text : EMPTY_DOCUMENT_TEXT,
      size: file.size,
    };
  }
  // Spreadsheets: the parser lives in Rust (calamine). The picker only
  // hands us a File, so use the bytes-in command — no temp file needed.
  if (
    lower.endsWith(".xlsx") ||
    lower.endsWith(".xlsm") ||
    lower.endsWith(".xlsb") ||
    lower.endsWith(".xls") ||
    lower.endsWith(".ods")
  ) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const data = await invoke<SpreadsheetData>(
      "fs_parse_spreadsheet_bytes",
      { bytes: Array.from(bytes) },
    );
    const text = spreadsheetToText(data);
    return {
      id,
      name: file.name,
      kind: "text",
      mediaType: "text/plain",
      text: text.trim() ? text : EMPTY_DOCUMENT_TEXT,
      size: file.size,
    };
  }
  if (file.size > MAX_TEXT_INLINE) return null;
  const text = await file.text();
  return {
    id,
    name: file.name,
    kind: "text",
    mediaType: file.type || "text/plain",
    text,
    size: file.size,
  };
}

function readAsDataURL(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
