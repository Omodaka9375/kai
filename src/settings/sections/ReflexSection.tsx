import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  reflexEngineStatus,
  removeReflexEngine,
  setupReflexEngine,
  type ReflexSetupEvent,
  type ReflexStatus,
} from "@/modules/ai/lib/reflexBridge";
import {
  resetReflexAvailability,
  setReflexDisabled,
} from "@/modules/ai/lib/localReflex";
import { useEffect, useState } from "react";
import { SectionHeader } from "../components/SectionHeader";
import { SettingRow } from "../components/SettingRow";

import { useT } from "@/modules/theme/locales";
/**
 * Local Reflexes — the on-device `kai-reflex-1.7b` classifier that answers
 * short desktop-control prompts without a cloud round-trip. Downloaded on
 * demand into app local data and served by Rust on localhost.
 */

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function Progress({ ev }: { ev: ReflexSetupEvent }) {
  const phaseLabel =
    ev.phase === "weights"
      ? "Downloading kai-reflex (1.1 GB)"
      : ev.phase === "engine"
        ? "Downloading runtime engine"
        : ev.phase === "tools"
          ? "Writing tool schema"
          : (ev.message ?? ev.phase);
  if (ev.total > 0) {
    const pct = Math.min(100, Math.round((ev.downloaded / ev.total) * 100));
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>{phaseLabel}</span>
          <span className="font-mono">
            {formatBytes(ev.downloaded)} / {formatBytes(ev.total)} ({pct}%)
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
          <div
            className="h-full bg-primary transition-[width]"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>
    );
  }
  return (
    <span className="text-[11.5px] text-muted-foreground">{phaseLabel}</span>
  );
}

const DISABLE_KEY = "kai.localReflex";

function isReflexDisabled(): boolean {
  try {
    return localStorage.getItem(DISABLE_KEY) === "off";
  } catch {
    return false;
  }
}

/** One action the reflex may run locally, with an example prompt. */
type ReflexCapability = { label: string; tool: string; example: string };
type ReflexCapabilityGroup = {
  title: string;
  blurb: string;
  items: ReflexCapability[];
};

/**
 * The full catalogue of actions kai-reflex is allowed to run. This mirrors
 * REFLEX_ALLOWED_NARROW_TOOLS in localReflex.ts exactly (one row per tool,
 * pinned by ReflexSection.test.ts) — if the allowlist grows, add the row
 * here too so the panel never under-promises or over-promises.
 */
const CAPABILITY_GROUPS: ReflexCapabilityGroup[] = [
  {
    title: "Appearance & editor",
    blurb: "Cosmetic switches, applied instantly and safely reversible.",
    items: [
      { label: "App theme", tool: "set_ui_theme", example: "switch to tokyo night" },
      { label: "Light / dark mode", tool: "set_color_mode", example: "go dark" },
      { label: "Editor theme", tool: "set_editor_theme", example: "editor theme to nord" },
      { label: "Vim mode", tool: "set_vim_mode", example: "turn vim mode on" },
      { label: "Word wrap", tool: "set_word_wrap", example: "wrap long lines" },
      { label: "Hidden files", tool: "set_show_hidden_files", example: "show hidden files" },
      { label: "Terminal GPU rendering", tool: "set_terminal_webgl", example: "disable terminal webgl" },
      { label: "Terminal font size", tool: "set_terminal_font_size", example: "terminal font size 14" },
      { label: "Terminal scrollback", tool: "set_terminal_scrollback", example: "keep 20000 lines of scrollback" },
      { label: "Zoom level", tool: "set_zoom_level", example: "zoom to 125%" },
      { label: "Show current settings", tool: "get_settings", example: "what are my settings?" },
    ],
  },
  {
    title: "Radio",
    blurb: "SomaFM streams, started and stopped from the chat.",
    items: [
      { label: "Play a station", tool: "play_radio", example: "play groove salad" },
      { label: "Stop the radio", tool: "stop_radio", example: "stop the music" },
      { label: "List stations", tool: "radio_list_stations", example: "what stations are there?" },
      { label: "What's playing", tool: "radio_now_playing", example: "what's playing?" },
    ],
  },
  {
    title: "Voice",
    blurb: "Spoken replies, without asking the cloud model first.",
    items: [
      { label: "Voice & engine", tool: "set_voice_settings", example: "use the nova voice" },
    ],
  },
  {
    title: "Reminders & time",
    blurb: "Timers and reminders that fire while KAI is running.",
    items: [
      { label: "Timer reminder", tool: "set_timer_reminder", example: "remind me in 15 minutes to stretch" },
      { label: "Scheduled reminder", tool: "schedule_reminder", example: "remind me tomorrow at 9 to call mom" },
      { label: "List reminders", tool: "reminder_list", example: "show my reminders" },
      { label: "Cancel a reminder", tool: "reminder_cancel", example: "cancel reminder rmd_abc123" },
      { label: "Current time", tool: "get_time", example: "what time is it?" },
    ],
  },
  {
    title: "Chat & workspace",
    blurb: "Small, self-contained actions that need no file or shell access.",
    items: [
      { label: "Switch persona", tool: "set_persona", example: "be the code reviewer" },
      { label: "Open a local preview", tool: "open_preview", example: "open http://localhost:5173" },
      { label: "Stop the current run", tool: "stop_agent", example: "stop" },
      { label: "Start a new chat", tool: "new_session", example: "new chat" },
      { label: "List skills", tool: "list_skills", example: "what skills do I have?" },
      { label: "List personas", tool: "list_personas", example: "list personas" },
      { label: "List chats", tool: "list_sessions", example: "show my chats" },
    ],
  },
];

const HOW_IT_WORKS = [
  {
    step: "1",
    title: "You type a short command",
    body: "One clear, single-purpose request — like “play groove salad” or “zoom to 125%”. Longer or multi-part prompts skip the reflex entirely.",
  },
  {
    step: "2",
    title: "kai-reflex checks the safe-action list",
    body: "A small 1.7B model that runs entirely on this machine matches the prompt against 28 pre-approved actions. It copies values from your message verbatim and never invents them.",
  },
  {
    step: "3",
    title: "Confident? It runs locally. Not sure? Cloud handles it.",
    body: "A confident match executes instantly — no cloud round-trip, no tokens, works offline. Anything uncertain, out of scope, or file/shell work goes to your selected model exactly as before.",
  },
];

export function ReflexSection() {
  const tr = useT();
  const [status, setStatus] = useState<ReflexStatus | null>(null);
  const [busy, setBusy] = useState<"" | "setup" | "remove">("");
  const [progress, setProgress] = useState<ReflexSetupEvent | null>(null);
  const [error, setError] = useState("");
  const [disabled, setDisabled] = useState(isReflexDisabled());

  const refreshStatus = () => {
    void reflexEngineStatus().then(setStatus);
  };
  useEffect(() => {
    refreshStatus();
  }, []);

  const onSetup = async () => {
    if (busy) return;
    setBusy("setup");
    setError("");
    setProgress(null);
    try {
      await setupReflexEngine((e) => setProgress(e));
      resetReflexAvailability();
      refreshStatus();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  const onRemove = async () => {
    if (busy) return;
    setBusy("remove");
    setError("");
    try {
      await removeReflexEngine();
      resetReflexAvailability();
      refreshStatus();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  const onToggle = (enabled: boolean) => {
    // The transport reads reflexDisabled() on every send; flipping it needs
    // no reload. setReflexDisabled updates the cache so the next send sees it.
    setReflexDisabled(!enabled);
    setDisabled(!enabled);
  };

  const running = status?.running ?? false;
  const installed = status?.installed ?? false;
  const modelName = status?.modelName ?? "kai-reflex-1.7b";

  return (
    <div className="flex flex-col gap-5">
      <SectionHeader
        title={tr("Local Reflexes")}
        description={tr("A small model that lives on this machine and answers short, obvious desktop commands — themes, radio, reminders, voice — before anything reaches the cloud. No tokens, no latency, works offline. Everything else is handled by your selected model, exactly as usual.")}
      />

      {error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
          {error}
        </div>
      ) : null}

      <SettingRow
        title={tr("Enable Local Reflexes")}
        description={
          installed
            ? "On: short commands are tried locally first. Off: every prompt goes straight to your selected model."
            : "On: short commands are tried locally first, once the model is installed. Off: every prompt goes straight to your selected model."
        }
      >
        <Switch checked={!disabled} onCheckedChange={onToggle} />
      </SettingRow>

      <div className="rounded-2xl border border-border bg-card/50 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span
            aria-hidden
            className={
              installed && running
                ? "size-2 shrink-0 animate-pulse rounded-full bg-emerald-500"
                : installed
                  ? "size-2 shrink-0 rounded-full bg-amber-500/80"
                  : "size-2 shrink-0 rounded-full bg-muted-foreground/30"
            }
          />
          <span className="text-sm font-medium">
            {!installed
              ? `${modelName} not installed`
              : running
                ? `${modelName} running`
                : `${modelName} installed — idle`}
          </span>
          <span className="flex-1" />
          {installed ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== ""}
              onClick={onRemove}
            >
              {busy === "remove" ? "Removing…" : "Remove"}
            </Button>
          ) : (
            <Button size="sm" disabled={busy !== ""} onClick={onSetup}>
              {busy === "setup" ? "Installing…" : "Install kai-reflex"}
            </Button>
          )}
        </div>
        <div className="mt-2 flex flex-col gap-0.5 text-[11px] leading-relaxed text-muted-foreground">
          <span className="font-mono">
            {installed
              ? `${modelName} (1.7B) · v${status?.version ?? "1.0.0"}`
              : `${modelName} (1.7B) · ~1.1 GB one-time download`}
          </span>
          <span>
            {!installed
              ? "Install kai-reflex to run short desktop commands locally with zero cloud latency. The download happens once; after that the model never leaves this machine."
              : running
                ? "The local engine is running; eligible commands resolve on-device."
                : "Installed on disk — it starts automatically on demand when you send a command, and exits when idle."}
          </span>
        </div>
        {progress && busy === "setup" ? (
          <div className="mt-3 rounded-lg border border-border/60 bg-card/60 px-3 py-2">
            <Progress ev={progress} />
          </div>
        ) : null}
      </div>

      {installed && status?.updateAvailable && status.latestVersion ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-primary/40 bg-primary/5 px-3 py-2 text-[12px]">
          <span>
            {tr("A newer model version (")}{status.latestVersion}{tr(") is available.")}{" "}</span>
          <Button size="sm" disabled={busy !== ""} onClick={onSetup}>
            {busy === "setup" ? "Updating…" : "Update"}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <h2 className="text-[13px] font-semibold tracking-tight">
          {tr("How it works")}{" "}</h2>
        <ol className="flex flex-col gap-2">
          {HOW_IT_WORKS.map((s) => (
            <li
              key={s.step}
              className="flex gap-3 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5"
            >
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                {s.step}
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[12.5px] font-medium">{s.title}</span>
                <span className="text-[11px] leading-relaxed text-muted-foreground">
                  {s.body}
                </span>
              </span>
            </li>
          ))}
        </ol>
      </div>

      <div className="flex flex-col gap-2">
        <h2 className="text-[13px] font-semibold tracking-tight">
          {tr("What it can do")}{" "}</h2>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {tr("Only these 28 actions. Each one is reversible, needs no approval card, and never touches files, shells, git, or the network beyond localhost previews and the radio stream.")}{" "}</p>
        <div className="grid gap-2 sm:grid-cols-2">
          {CAPABILITY_GROUPS.map((group) => (
            <section
              key={group.title}
              className="rounded-xl border border-border/60 bg-card/50 p-3"
            >
              <h3 className="text-[12.5px] font-medium">{group.title}</h3>
              <p className="mb-2 mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                {group.blurb}
              </p>
              <ul className="flex flex-col gap-1.5">
                {group.items.map((item) => (
                  <li key={item.tool} className="flex flex-col gap-0.5">
                    <span className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-[12px]">{item.label}</span>
                      <code className="font-mono text-[10px] text-muted-foreground/70">
                        {item.tool}
                      </code>
                    </span>
                    <span className="font-mono text-[10.5px] text-muted-foreground">
                      “{item.example}”
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h2 className="text-[13px] font-semibold tracking-tight">
          {tr("What it never does")}{" "}</h2>
        <ul className="flex flex-col gap-1.5 rounded-xl border border-border/60 bg-card/50 p-3 text-[11px] leading-relaxed text-muted-foreground">
          <li>
            <span className="text-foreground">{tr("No files or commands.")}</span>{" "}
            {tr("Editing, building, running scripts, and git stay with your selected model.")}{" "}</li>
          <li>
            <span className="text-foreground">{tr("No guessing.")}</span> {tr("Values are copied from your message; if a theme, station, or date cannot be resolved confidently, the prompt falls through to the cloud model instead of acting on a guess.")}{" "}</li>
          <li>
            <span className="text-foreground">{tr("No network.")}</span> {tr("The model, the engine, and your command text stay on this machine. Turning it off restores the previous behaviour completely.")}{" "}</li>
        </ul>
      </div>

      <SettingRow
        title={tr("Privacy")}
        description={tr("The classifier runs entirely on this machine. Only your command text is processed locally; nothing is sent anywhere.")}
      >
        <span className="text-[11px] text-muted-foreground">{tr("on-device only")}</span>
      </SettingRow>
    </div>
  );
}
