import { Button } from "@/components/ui/button";
import { IS_MAC, IS_MAC_INTEL } from "@/lib/platform";
import {
  native,
  type VoiceStatus,
  type VoiceSetupEvent,
} from "@/modules/ai/lib/native";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  setVoiceSttMode,
  setVoiceSttModel,
  setVoiceSttApiModel,
  setVoiceSttEndMode,
  setVoiceTtsMode,
  setVoiceTtsApiVoice,
  setVoiceTtsApiModel,
  setVoiceTtsAssemblyVoice,
  setVoiceTtsLocalVoice,
} from "@/modules/settings/store";
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { SectionHeader } from "../components/SectionHeader";
import {
  VoiceEnginePanel,
  VoicePanelRow,
  VoiceTestRow,
} from "../components/VoiceEnginePanel";
import { useVoiceMicTest } from "../components/useVoiceMicTest";
/** Local STT models (whisper.cpp quantized ggml — mirrors Rust STT_MODELS). */
const STT_MODELS = [
  { id: "tiny.en", label: "Tiny (English)", size: "31 MB", note: "fastest" },
  { id: "base.en", label: "Base (English)", size: "57 MB", note: "balanced" },
  { id: "small.en", label: "Small (English)", size: "181 MB", note: "most accurate" },
];

/** Local TTS voices (Piper — mirrors Rust TTS_VOICES). */
const TTS_VOICES = [
  { id: "en_US-lessac-medium", label: "Lessac (medium)", size: "60 MB" },
  { id: "en_US-amy-low", label: "Amy (low)", size: "60 MB" },
];

/** OpenAI STT models. */
const STT_API_MODELS = [
  { id: "whisper-1", label: "whisper-1" },
  { id: "gpt-4o-mini-transcribe", label: "gpt-4o-mini-transcribe" },
];

import { ASSEMBLY_VOICES } from "@/modules/ai/lib/assemblyai";
import { getKey } from "@/modules/ai/lib/keyring";
import { openSettingsWindow } from "@/modules/settings/openSettingsWindow";
import { useT } from "@/modules/theme/locales";
/** OpenAI TTS models + voices. */
const TTS_API_MODELS = [
  { id: "gpt-4o-mini-tts", label: "gpt-4o-mini-tts" },
  { id: "tts-1", label: "tts-1" },
  { id: "tts-1-hd", label: "tts-1-hd" },
];
const TTS_API_VOICES = [
  "alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer",
];

type SttMode = "api" | "assemblyai" | "local" | "browser";
type TtsMode = "off" | "api" | "assemblyai" | "local";

function ModeCard({
  active,
  title,
  description,
  onClick,
  disabled,
}: {
  active: boolean;
  title: string;
  description: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors ${
        active
          ? "border-primary bg-primary/10"
          : "border-border hover:bg-accent"
      } ${disabled ? "opacity-60" : ""}`}
    >
      <span className="text-[12.5px] font-medium">{title}</span>
      <span className="text-[11.5px] text-muted-foreground">{description}</span>
    </button>
  );
}

function Select({
  value,
  onChange,
  options,
  ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { id: string; label: string }[];
  ariaLabel: string;
}) {
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-7 rounded-md border border-border bg-background px-2 text-[12px] outline-none focus:border-primary"
    >
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

function Progress({ ev }: { ev: VoiceSetupEvent }) {
  if (!ev) return null;
  if (ev.total > 0) {
    return (
      <div className="flex flex-col gap-1">
        <div className="h-1 w-56 overflow-hidden rounded-full bg-border">
          <div
            className="h-full bg-primary transition-[width]"
            style={{ width: `${Math.round((ev.downloaded / ev.total) * 100)}%` }}
          />
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">
          {formatBytes(ev.downloaded)} / {formatBytes(ev.total)}
        </span>
      </div>
    );
  }
  return (
    <span className="text-[11.5px] text-muted-foreground">
      {ev.message ?? ev.phase}
    </span>
  );
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

export function VoiceSection() {
  const tr = useT();
  const prefs = usePreferencesStore();
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [busy, setBusy] = useState<"" | "stt" | "tts" | "remove">("");
  const [progress, setProgress] = useState<VoiceSetupEvent | null>(null);
  const [error, setError] = useState("");
  const [hasOpenaiKey, setHasOpenaiKey] = useState<boolean | null>(null);
  const [hasAssemblyKey, setHasAssemblyKey] = useState<boolean | null>(null);
  const micTest = useVoiceMicTest();

  const refreshStatus = () => {
    void native.voiceStatus().then(setStatus).catch(() => setStatus(null));
  };
  useEffect(() => {
    refreshStatus();
  }, []);

  // API-mode availability: surface "no key set" up front instead of letting
  // the user discover it as a mic/TTS error later.
  useEffect(() => {
    void getKey("openai").then((k) => setHasOpenaiKey(!!k));
    void getKey("assemblyai").then((k) => setHasAssemblyKey(!!k));
  }, []);

  // The install button reflects the SELECTED voice, not "any" voice — with
  // both voices on disk, a first-in-list-only status kept showing "Install"
  // for the second one (and the runtime played the first voice regardless).
  const installedVoices = status?.ttsVoices ?? [];
  const selectedVoiceInstalled =
    !!prefs.voiceTtsLocalVoice &&
    installedVoices.includes(prefs.voiceTtsLocalVoice);
  const installedVoicesSummary = installedVoices.length
    ? ` — ${installedVoices.length} voice${installedVoices.length === 1 ? "" : "s"}: ${installedVoices.join(", ")}`
    : " — no voice yet";

  const onSetupStt = async (model: string) => {
    if (busy) return;
    setBusy("stt");
    setError("");
    setProgress(null);
    const onEvent = new Channel<VoiceSetupEvent>();
    onEvent.onmessage = (e) => setProgress(e);
    try {
      await native.voiceSetupStt(model, onEvent);
      refreshStatus();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  const onSetupTts = async (voice: string) => {
    if (busy) return;
    setBusy("tts");
    setError("");
    setProgress(null);
    const onEvent = new Channel<VoiceSetupEvent>();
    onEvent.onmessage = (e) => setProgress(e);
    try {
      await native.voiceSetupTts(voice, onEvent);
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
      await native.voiceRemoveLocal();
      refreshStatus();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  // Voice selection only SAVES the preference - the spoken preview belongs
  // to the explicit "Test voice" button (selecting a voice must not speak).
  const onTestVoice = async () => {
    setError("");
    const m = await import("@/modules/ai/lib/voiceTts");
    await m.speakText(
      "This is how agent replies will sound.",
      (msg) => setError(msg),
    );
  };

  const sttMode = prefs.voiceSttMode;
  const ttsMode = prefs.voiceTtsMode;
  const setSttMode = (m: SttMode) => void setVoiceSttMode(m);
  const setTtsMode = (m: TtsMode) => void setVoiceTtsMode(m);

  const missingKeyWarning = (label: string) => (
    <div className="flex items-center gap-2 text-[11.5px] text-amber-500">
      <span>{tr("No")}{" "}{label} {tr("API key set - add it in Settings › Models.")}</span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-6 px-2 text-[11px] text-amber-500 hover:text-amber-600"
        onClick={() => void openSettingsWindow("models")}
      >
        {tr("Open Models")}{" "}</Button>
    </div>
  );

  // ── Shared test-row elements (the unification core) ─────────────────────
  // Every engine card renders the SAME test affordance: identical button
  // style, identical caption, identical result/error rendering. One element
  // per engine family; only the active mode's card is in the tree at a time.

  const micTestRow = (
    <VoiceTestRow
      onTest={micTest.toggle}
      busy={micTest.state === "transcribing" ? "Transcribing…" : null}
      disabled={busy !== "" || (sttMode === "local" && !status?.sttInstalled)}
      disabledReason={
        sttMode === "local" && !status?.sttInstalled
          ? "Install the local engine first — mic input falls back to Browser mode until installed."
          : undefined
      }
      testLabel={micTest.state === "recording" ? "Stop & transcribe" : "Test mic"}
      hint="Record a short clip - the transcript shows what the engine heard."
      statusText={
        micTest.transcript != null
          ? micTest.transcript
            ? `Heard: “${micTest.transcript}”`
            : "(nothing heard)"
          : undefined
      }
      error={micTest.error}
    />
  );

  const testVoiceRow = (
    <VoiceTestRow
      onTest={() => void onTestVoice()}
      busy={busy === "tts" ? "Downloading…" : null}
      disabled={busy !== "" || (ttsMode === "local" && !status?.ttsInstalled)}
      disabledReason={
        ttsMode === "local" && !status?.ttsInstalled
          ? "Piper isn't installed - TTS stays off until installed."
          : undefined
      }
      testLabel="Test voice"
      hint="Test voice speaks a short sample."
    />
  );

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        title={tr("Voice")}
        description={tr("Speech-to-text for the composer mic, and text-to-speech for agent replies. Local engines run fully offline on your machine.")}
      />

      {/* ── Speech-to-text ── */}
      <div className="flex flex-col gap-2">
        <span className="text-[12.5px] font-semibold">{tr("Speech to text (mic input)")}</span>
        <div className="flex flex-col gap-1.5">
          <ModeCard
            active={sttMode === "api"}
            title={tr("API (OpenAI)")}
            description={tr("Transcribes via your OpenAI key. Works everywhere, sends audio to OpenAI.")}
            onClick={() => setSttMode("api")}
          />
          <ModeCard
            active={sttMode === "assemblyai"}
            title={tr("API (AssemblyAI)")}
            description={tr("Universal-3.5 Pro - state-of-the-art accuracy on names, numbers, and code. Sends audio to AssemblyAI.")}
            onClick={() => setSttMode("assemblyai")}
          />
          <ModeCard
            active={sttMode === "local"}
            title={tr("Local (whisper.cpp)")}
            description={
              IS_MAC
                ? "Runs whisper.cpp in-process with Metal on macOS. Fully offline. Click install below — model only."
                : "Runs whisper.cpp on your CPU. Fully offline. Click install below — engine (~9 MB) + model."
            }
            onClick={() => setSttMode("local")}
          />
          <ModeCard
            active={sttMode === "browser"}
            title={tr("Browser (WebView)")}
            description={tr("The WebView's built-in speech recognition. No key, no download — simplest.")}
            onClick={() => setSttMode("browser")}
          />
        </div>

        {sttMode === "api" ? (
          <VoiceEnginePanel label={tr("API (OpenAI) setup")}>
            <VoicePanelRow label={tr("STT model")} last>
              <Select
                ariaLabel="API STT model"
                value={prefs.voiceSttApiModel}
                onChange={(v) => void setVoiceSttApiModel(v)}
                options={STT_API_MODELS}
              />
            </VoicePanelRow>
            {hasOpenaiKey === false ? missingKeyWarning("OpenAI") : null}
            {micTestRow}
          </VoiceEnginePanel>
        ) : null}

        {sttMode === "assemblyai" ? (
          <VoiceEnginePanel label={tr("API (AssemblyAI) setup")}>
            {hasAssemblyKey === false ? missingKeyWarning("AssemblyAI") : null}
            {micTestRow}
          </VoiceEnginePanel>
        ) : null}

        {sttMode === "local" ? (
          <VoiceEnginePanel label={tr("Local (whisper.cpp) setup")}>
            <VoicePanelRow label={tr("Model")} last>
              <Select
                ariaLabel="Local STT model"
                value={prefs.voiceSttModel}
                onChange={(v) => void setVoiceSttModel(v)}
                options={STT_MODELS.map((m) => ({ id: m.id, label: `${m.label} — ${m.size} (${m.note})` }))}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== ""}
                onClick={() => void onSetupStt(prefs.voiceSttModel)}
              >
                {busy === "stt"
                  ? "Downloading…"
                  : status?.sttInstalled && status.sttModel === prefs.voiceSttModel
                    ? "Reinstall"
                    : "Install local STT"}
              </Button>
            </VoicePanelRow>
            {status?.sttInstalled ? (
              <span className="text-[11.5px] text-emerald-500">
                {tr("Engine installed")}{status.sttModel ? ` — model: ${status.sttModel}` : " — no model yet"}
              </span>
            ) : (
              <span className="text-[11.5px] text-muted-foreground/70">
                {tr("Engine not installed — mic input falls back to Browser mode until installed.")}{" "}</span>
            )}
            {busy === "stt" && progress ? <Progress ev={progress} /> : null}
            {micTestRow}
          </VoiceEnginePanel>
        ) : null}

        {sttMode === "browser" ? (
          <VoiceEnginePanel label={tr("Browser (WebView) setup")}>
            {micTestRow}
          </VoiceEnginePanel>
        ) : null}
      </div>

      {/* ── Recording end mode ── */}
      <div className="flex flex-col gap-2">
        <span className="text-[12.5px] font-semibold">{tr("How recording ends")}</span>
        <div className="flex flex-col gap-1.5">
          <ModeCard
            active={prefs.voiceSttEndMode !== "auto"}
            title={tr("Turn-based")}
            description={tr("Click the mic to start, click again to stop. You control exactly when the recording ends.")}
            onClick={() => void setVoiceSttEndMode("manual")}
          />
          <ModeCard
            active={prefs.voiceSttEndMode === "auto"}
            title={tr("Auto (silence detection)")}
            description={tr("One click — the recording ends by itself after you stop speaking (~1.6s of silence). Needs a local or API STT engine; the Browser engine has no audio access, so it stays turn-based.")}
            onClick={() => void setVoiceSttEndMode("auto")}
          />
        </div>
        {sttMode === "browser" && prefs.voiceSttEndMode === "auto" ? (
          <span className="text-[11.5px] text-amber-500">
            {tr("Auto end needs audio levels — switch STT to Local or API, or use Turn-based.")}{" "}</span>
        ) : null}
      </div>

      {/* ── Text-to-speech ── */}
      <div className="flex flex-col gap-2">
        <span className="text-[12.5px] font-semibold">{tr("Text to speech (agent replies)")}</span>
        <div className="flex flex-col gap-1.5">
          <ModeCard
            active={ttsMode === "off"}
            title={tr("Off")}
            description={tr("No spoken output.")}
            onClick={() => setTtsMode("off")}
          />
          <ModeCard
            active={ttsMode === "api"}
            title={tr("API (OpenAI TTS)")}
            description={tr("Natural voices via your OpenAI key. Sends text to OpenAI.")}
            onClick={() => setTtsMode("api")}
          />
          <ModeCard
            active={ttsMode === "assemblyai"}
            title={tr("API (AssemblyAI TTS)")}
            description={tr("AssemblyAI-TTS-1 voices via your AssemblyAI key. Sends text to AssemblyAI.")}
            onClick={() => setTtsMode("assemblyai")}
          />
          <ModeCard
            active={ttsMode === "local"}
            title={tr("Local (Piper)")}
            description={
              IS_MAC_INTEL
                ? "Not available on Intel Macs (no ONNX Runtime build for x86_64 macOS). Use API TTS or Apple Silicon."
                : IS_MAC
                  ? "Piper neural TTS runs in-process with ONNX Runtime on macOS. Fully offline. Voice only (~60 MB)."
                  : "Piper neural TTS on your CPU. Fully offline. Engine (~22 MB) + voice (~60 MB)."
            }
            disabled={IS_MAC_INTEL}
            onClick={() => setTtsMode("local")}
          />
        </div>

        {ttsMode === "api" ? (
          <VoiceEnginePanel label={tr("API (OpenAI) setup")}>
            <VoicePanelRow label={tr("TTS model / voice")} last>
              <Select
                ariaLabel="API TTS model"
                value={prefs.voiceTtsApiModel}
                onChange={(v) => void setVoiceTtsApiModel(v)}
                options={TTS_API_MODELS}
              />
              <Select
                ariaLabel="API TTS voice"
                value={prefs.voiceTtsApiVoice}
                onChange={(v) => void setVoiceTtsApiVoice(v)}
                options={TTS_API_VOICES.map((v) => ({ id: v, label: v }))}
              />
            </VoicePanelRow>
            {testVoiceRow}
            {hasOpenaiKey === false ? missingKeyWarning("OpenAI") : null}
          </VoiceEnginePanel>
        ) : null}

        {ttsMode === "assemblyai" ? (
          <VoiceEnginePanel label={tr("API (AssemblyAI) setup")}>
            <VoicePanelRow label={tr("Voice")} last>
              <Select
                ariaLabel="AssemblyAI TTS voice"
                value={prefs.voiceTtsAssemblyVoice || "aai-jane"}
                onChange={(v) => void setVoiceTtsAssemblyVoice(v)}
                options={ASSEMBLY_VOICES.map((v) => ({
                  id: v.id,
                  label: `${v.label} - ${v.note}`,
                }))}
              />
            </VoicePanelRow>
            {testVoiceRow}
            {hasAssemblyKey === false ? missingKeyWarning("AssemblyAI") : null}
          </VoiceEnginePanel>
        ) : null}

        {ttsMode === "local" ? (
          <VoiceEnginePanel label={tr("Local (Piper) setup")}>
            <VoicePanelRow label={tr("Voice")} last>
              <Select
                ariaLabel="Local TTS voice"
                value={prefs.voiceTtsLocalVoice}
                onChange={(v) => void setVoiceTtsLocalVoice(v)}
                options={TTS_VOICES.map((v) => ({ id: v.id, label: `${v.label} — ${v.size}` }))}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== ""}
                onClick={() => void onSetupTts(prefs.voiceTtsLocalVoice)}
              >
                {busy === "tts"
                  ? "Downloading…"
                  : selectedVoiceInstalled
                    ? "Reinstall"
                    : "Install local TTS"}
              </Button>
            </VoicePanelRow>
            {status?.ttsInstalled ? (
              <span className="text-[11.5px] text-emerald-500">
                {tr("Piper installed")}{installedVoicesSummary}
              </span>
            ) : (
              <span className="text-[11.5px] text-muted-foreground/70">
                {tr("Piper not installed — TTS stays off until installed.")}{" "}</span>
            )}
            {busy === "tts" && progress ? <Progress ev={progress} /> : null}
            {testVoiceRow}
          </VoiceEnginePanel>
        ) : null}
      </div>

      {ttsMode !== "off" ? (
        <div className="flex items-center justify-between text-[12px]">
          <span className="text-muted-foreground/80">
            {tr("Agent replies are spoken automatically when they finish. Set TTS mode to Off to silence.")}{" "}</span>
        </div>
      ) : null}

      {(status?.sttInstalled || status?.ttsInstalled) ? (
        <div className="flex items-center justify-between text-[12px]">
          <span className="text-muted-foreground">
            {tr("Remove local engines and models (~80–260 MB)")}{" "}</span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy !== ""}
            onClick={() => void onRemove()}
          >
            {busy === "remove" ? "Removing…" : "Remove local voice data"}
          </Button>
        </div>
      ) : null}

      {error ? <span className="text-[11.5px] text-red-500">{error}</span> : null}
    </div>
  );
}
