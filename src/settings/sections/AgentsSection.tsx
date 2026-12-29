import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { AGENT_ICONS } from "@/modules/ai/components/AgentSwitcher";
import {
  BUILTIN_AGENTS,
  type Agent,
  type AgentIconId,
} from "@/modules/ai/lib/agents";
import { newAgentId, useAgentsStore } from "@/modules/ai/store/agentsStore";
import { getModel } from "@/modules/ai/config";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { SearchableModelPicker } from "../components/SearchableModelPicker";
import { SettingRow } from "../components/SettingRow";
import { setCustomInstructions, setMainMaxSteps, setReplyStyle, setSubagentMaxSteps } from "@/modules/settings/store";
import Add01Icon from "@hugeicons/core-free-icons/Add01Icon";
import AiBrain02Icon from "@hugeicons/core-free-icons/AiBrain02Icon";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import CheckmarkCircle02Icon from "@hugeicons/core-free-icons/CheckmarkCircle02Icon";
import Delete02Icon from "@hugeicons/core-free-icons/Delete02Icon";
import Edit02Icon from "@hugeicons/core-free-icons/Edit02Icon";
import SparklesIcon from "@hugeicons/core-free-icons/SparklesIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { Switch } from "@/components/ui/switch";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReplyStyle } from "@/modules/ai/lib/replyStyle";
import { SectionHeader } from "../components/SectionHeader";

import { useT } from "@/modules/theme/locales";
const ICON_OPTIONS: AgentIconId[] = [
  "coder",
  "architect",
  "reviewer",
  "security",
  "designer",
  "spark",
];

export function AgentsSection() {
  const tr = useT();
  const customInstructions = usePreferencesStore((s) => s.customInstructions);
  const subagentMaxSteps = usePreferencesStore((s) => s.subagentMaxSteps);
  const mainMaxSteps = usePreferencesStore((s) => s.mainMaxSteps);
  const replyStyle = usePreferencesStore((s) => s.replyStyle);
  const customAgents = useAgentsStore((s) => s.customAgents);
  const activeAgentId = useAgentsStore((s) => s.activeId);
  const setActiveAgentId = useAgentsStore((s) => s.setActiveId);
  const defaultAgentId = useAgentsStore((s) => s.defaultAgentId);
  const setDefaultAgentId = useAgentsStore((s) => s.setDefaultAgentId);
  const upsertAgent = useAgentsStore((s) => s.upsert);
  const removeAgent = useAgentsStore((s) => s.remove);
  const hydrateAgents = useAgentsStore((s) => s.hydrate);

  const allAgents = useMemo(() => {
    return BUILTIN_AGENTS.map((b) => {
      const overridden = customAgents.find((c) => c.id === b.id);
      return overridden ? { ...overridden, builtIn: true } : b;
    }).concat(customAgents.filter((c) => !BUILTIN_AGENTS.some((b) => b.id === c.id)));
  }, [customAgents]);

  useEffect(() => {
    void hydrateAgents();
  }, [hydrateAgents]);

  const [editingAgent, setEditingAgent] = useState<Agent | null>(null);

  return (
    <div className="flex flex-col gap-7">
      <SectionHeader
        title={tr("Agents")}
        description={tr("Personas the AI uses. Switch agents from the input bar.")}
      />

      <CustomInstructionsBlock value={customInstructions} />

      <ReplyStyleBlock value={replyStyle} />

      <MainStepsBlock value={mainMaxSteps} />

      <SubagentStepsBlock value={subagentMaxSteps} />

      {/* DEFAULT PERSONA (2026-12-10): the persona NEW projects start under
          when they never picked one of their own. Seeded to Assistant; a
          per-project pick always wins and never changes this default. */}
      <SettingRow
        title={tr("Default persona")}
        description={tr("Applies to projects that never picked a persona of their own. Per-project picks always win.")}
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2 text-[11px]"
            >
              <span>
                {allAgents.find((a) => a.id === defaultAgentId)?.name ?? "Assistant"}
              </span>
              <HugeiconsIcon icon={ArrowDown01Icon} size={12} strokeWidth={2} className="opacity-70" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-72 min-w-40 overflow-y-auto">
            {allAgents.map((a) => (
              <DropdownMenuItem
                key={a.id}
                onSelect={() => setDefaultAgentId(a.id)}
                className={cn("text-[12px]", a.id === defaultAgentId && "bg-accent/50")}
              >
                {a.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </SettingRow>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <Label>{tr("Agents")}</Label>
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 px-2 text-[11px]"
            onClick={() =>
              setEditingAgent({
                id: newAgentId(),
                name: "New agent",
                description: "",
                instructions: "",
                icon: "spark",
                builtIn: false,
              })
            }
          >
            <HugeiconsIcon icon={Add01Icon} size={12} strokeWidth={1.75} />
            {tr("New agent")}{" "}</Button>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {allAgents.map((a) => {
            const isOverridden = a.builtIn && customAgents.some((c) => c.id === a.id);
            return (
              <AgentCard
                key={a.id}
                agent={a}
                active={a.id === activeAgentId}
                onActivate={() => setActiveAgentId(a.id)}
                onEdit={() => setEditingAgent(a)}
                onDelete={a.builtIn ? (isOverridden ? () => removeAgent(a.id) : null) : () => removeAgent(a.id)}
                isReset={a.builtIn && isOverridden}
              />
            );
          })}
        </div>
      </section>

      <AgentEditorDialog
        agent={editingAgent}
        existing={customAgents}
        onClose={() => setEditingAgent(null)}
        onSave={(a) => {
          upsertAgent(a);
          setEditingAgent(null);
        }}
      />
    </div>
  );
}

function AgentCard({
  agent,
  active,
  onActivate,
  onEdit,
  onDelete,
  isReset,
}: {
  agent: Agent;
  active: boolean;
  onActivate: () => void;
  onEdit: (() => void) | null;
  onDelete: (() => void) | null;
  isReset?: boolean;
}) {
  const tr = useT();
  const Icon = AGENT_ICONS[agent.icon] ?? SparklesIcon;
  return (
    <div
      className={cn(
        "group relative flex flex-col gap-1.5 rounded-lg border bg-card/60 px-3 py-2.5 transition-colors",
        active
          ? "border-foreground/30 ring-1 ring-foreground/10"
          : "border-border/60 hover:border-border",
      )}
    >
      <div className="flex items-start gap-2">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted/40">
          <HugeiconsIcon icon={Icon} size={14} strokeWidth={1.5} />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="flex items-center gap-1.5 text-[12.5px] font-medium">
            {agent.name}
            {agent.builtIn ? (
              <span className="rounded bg-muted/50 px-1 py-0.5 text-[9px] tracking-wide text-muted-foreground uppercase">
                {isReset ? "Customized" : "Built-in"}
              </span>
            ) : null}
          </span>
          <span className="line-clamp-2 text-[10.5px] leading-relaxed text-muted-foreground">
            {agent.description}
          </span>
          {/* Route-to-model badge: a pinned persona names its model so the
              card shows the routing at a glance. Absent = follows the
              app's selected model (no badge — the default needs no
              label). */}
          {agent.modelId ? (
            <span className="mt-0.5 inline-flex w-fit items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[9.5px] font-medium text-primary">
              <HugeiconsIcon icon={AiBrain02Icon} size={9} strokeWidth={2} className="shrink-0" />
              {getModel(agent.modelId).label}
            </span>
          ) : null}
        </div>
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-1">
        <Button
          size="sm"
          variant={active ? "default" : "outline"}
          onClick={onActivate}
          className="h-6 gap-1 px-2 text-[10.5px]"
        >
          {active ? (
            <>
              <HugeiconsIcon
                icon={CheckmarkCircle02Icon}
                size={10}
                strokeWidth={2}
              />
              {tr("Active")}{" "}</>
          ) : (
            "Use agent"
          )}
        </Button>
        {/* Always visible (2026-11-03): the hover-only reveal hid the
            delete control entirely — the user couldn't find any way to
            remove a persona from Settings. SkillsSection shows its actions
            outright; match that. */}
        <div className="flex gap-0.5">
          {onEdit ? (
            <Button
              size="icon"
              variant="ghost"
              className="size-6"
              onClick={onEdit}
              title={tr("Edit")}
            >
              <HugeiconsIcon icon={Edit02Icon} size={11} strokeWidth={1.75} />
            </Button>
          ) : null}
          {onDelete ? (
            <Button
              size="icon"
              variant="ghost"
              className="size-6 text-muted-foreground hover:text-destructive"
              onClick={onDelete}
              title={isReset ? "Reset to default" : "Delete"}
            >
              <HugeiconsIcon icon={Delete02Icon} size={11} strokeWidth={1.75} />
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function AgentEditorDialog({
  agent,
  existing,
  onClose,
  onSave,
}: {
  agent: Agent | null;
  existing: Agent[];
  onClose: () => void;
  onSave: (a: Agent) => void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState<Agent | null>(agent);
  useEffect(() => setDraft(agent), [agent]);
  if (!draft) return null;

  const isNew = !existing.some((a) => a.id === draft.id);
  const canSave =
    draft.name.trim().length > 0 && draft.instructions.trim().length > 0;

  return (
    <Dialog open={!!agent} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-[14px]">
            {isNew ? "New agent" : "Edit agent"}
          </DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-3 max-h-[60vh] overflow-y-auto pr-1 scrollbar-thin">
          <div className="flex gap-2">
            <div className="flex flex-col gap-1">
              <Label>{tr("Icon")}</Label>
              <div className="flex flex-wrap gap-1">
                {ICON_OPTIONS.map((id) => {
                  const Icon = AGENT_ICONS[id] ?? SparklesIcon;
                  const active = draft.icon === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setDraft({ ...draft, icon: id })}
                      className={cn(
                        "flex size-7 items-center justify-center rounded-md border transition-colors",
                        active
                          ? "border-foreground/40 bg-accent"
                          : "border-border/60 hover:bg-accent/40",
                      )}
                    >
                      <HugeiconsIcon icon={Icon} size={13} strokeWidth={1.75} />
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-1 flex-col gap-1">
              <Label>{tr("Name")}</Label>
              <Input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                className="h-8 text-[12px]"
                placeholder={tr("e.g. Test Engineer")}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label>{tr("Description")}</Label>
            <Input
              value={draft.description}
              onChange={(e) =>
                setDraft({ ...draft, description: e.target.value })
              }
              placeholder={tr("One line — shown in the agent picker")}
              className="h-8 text-[12px]"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label>{tr("Route to model")}</Label>
            {/* Route-to-model (2026-11-16): "Follow app default" rides
                whatever the status-bar picker has selected (pre-existing
                behavior); picking a model pins THIS persona's group-chat
                runs to it. Saved with the agent — upsert persists and
                broadcasts, so a running group's next persona reply uses
                the new pick (runPersonaReply reads the store fresh). */}
            <SearchableModelPicker
              value={draft.modelId ?? null}
              onChange={(id) =>
                setDraft(id ? { ...draft, modelId: id as Agent["modelId"] } : { ...draft, modelId: undefined })
              }
            />
            <span className="text-[10px] leading-relaxed text-muted-foreground">
              {tr("Used when this persona runs as an agent (group chats). Follow app default keeps the model the status-bar picker selects.")}{" "}</span>
          </div>
          <div className="flex flex-col gap-1">
            <Label>{tr("Instructions")}</Label>
            <Textarea
              value={draft.instructions}
              onChange={(e) =>
                setDraft({ ...draft, instructions: e.target.value })
              }
              placeholder={tr("Persona & rules. Appended to Kai's core system prompt.")}
              className="min-h-40 resize-y text-[12px] leading-relaxed"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={onClose}>
            {tr("Cancel")}{" "}</Button>
          <Button
            size="sm"
            disabled={!canSave}
            onClick={() => onSave({ ...draft, builtIn: false })}
          >
            {tr("Save")}{" "}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CustomInstructionsBlock({ value }: { value: string }) {
  const tr = useT();
  const hydrated = usePreferencesStore((s) => s.hydrated);
  const [draft, setDraft] = useState(value);
  const [savedTick, setSavedTick] = useState(0);
  const [errorTick, setErrorTick] = useState(0);
  // TRUE only when the USER typed in the textarea since the last successful
  // save. This is the sync gate — NOT `isDirty` (draft !== value): the
  // section renders BEFORE hydration, so the mount sees value="" and
  // draft=""; when the real value lands, draft("") !== value(real) made
  // isDirty spuriously TRUE, the sync was skipped, and the textarea showed
  // BLANK after every restart even though the instructions were safely on
  // disk ("custom instructions disappear on reset") — worse, the phantom
  // Save button would overwrite the stored value with the empty draft.
  // A ref (not state): it must not re-render, only gate the effect.
  const touchedRef = useRef(false);

  const isDirty = draft !== value;

  // Store→draft sync: follow every external value change UNLESS the user
  // has unsaved edits of their own (touched since last save). Hydration
  // landing late is just an external change — sync it.
  useEffect(() => {
    if (!touchedRef.current) setDraft(value);
  }, [value]);

  const handleSave = async () => {
    try {
      await setCustomInstructions(draft);
      // Saved: re-arm the external sync so a LATER change from another
      // window (or a future re-hydrate) flows into the textarea again.
      touchedRef.current = false;
      setErrorTick(0);
      setSavedTick((n) => n + 1);
    } catch (err) {
      // A failed store write must never look like success — the old code
      // had no handler, so a rejected save silently dropped the edit and
      // the user only found out after a restart.
      console.error("[kai] custom instructions save failed:", err);
      setErrorTick((n) => n + 1);
    }
  };

  const chars = draft.length;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <div className="flex flex-col gap-0.5">
          <Label>{tr("Custom instructions")}</Label>
          <p className="text-[10.5px] text-muted-foreground">
            {tr("Appended to the system prompt of every agent run — followed unless it conflicts with safety rules.")}{" "}</p>
        </div>
        <div className="flex items-center gap-1.5">
          {errorTick > 0 ? (
            <span
              key={`err-${errorTick}`}
              className="animate-in fade-in text-[10px] text-destructive"
            >
              {tr("Save failed — try again")}{" "}</span>
          ) : savedTick > 0 ? (
            <span
              key={savedTick}
              className="animate-in fade-in text-[10px] text-emerald-600 dark:text-emerald-400"
            >
              {tr("Saved")}{" "}</span>
          ) : null}
          {/* isDirty alone (not isDirty && draft): emptying the field is a
              real edit — clearing instructions must be saveable. */}
          {isDirty ? (
            <Button size="xs" onClick={handleSave}>
              {tr("Save")}{" "}</Button>
          ) : null}
        </div>
      </div>
      <Textarea
        value={draft}
        onChange={(e) => {
          // USER edit: arm the sync gate so late external values (hydrate,
          // cross-window changes) never clobber what they're typing.
          touchedRef.current = true;
          setDraft(e.target.value);
        }}
        disabled={!hydrated}
        placeholder={
          hydrated
            ? "e.g. Always reply in concise bullet points. Prefer pnpm over npm. My machine is an M-series Mac."
            : "Loading settings…"
        }
        className="min-h-[120px] h-[200px] max-h-[400px] resize-y overflow-y-auto bg-card/60 font-sans text-[12px] leading-relaxed border border-border [field-sizing:content]"
      />
      <span className="self-end text-[10px] tabular-nums text-muted-foreground/60">
        {chars.toLocaleString()} {tr("characters")}{" "}</span>
    </div>
  );
}

/** REPLY STYLE (2026-11-19): structured "how to write to me" fields,
 *  HUMANS.md-inspired. Live writes (no save button - each change persists
 *  immediately via writePref, same as the theme/vim toggles) and render
 *  deterministically into the USER REPLY STYLE prompt block. */
function ReplyStyleBlock({ value }: { value: ReplyStyle }) {
  const tr = useT();
  const patch = (p: Partial<ReplyStyle>) =>
    void setReplyStyle({ ...value, ...p });

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <Label>{tr("Reply style")}</Label>
        <span className="text-[10.5px] text-muted-foreground/70">
          {tr("How agents write to you. Preferences only - they shape replies, never permissions or approval gates.")}{" "}</span>
      </div>
      <div className="flex flex-col gap-1 rounded-lg border border-border/60 bg-card/40 px-3 py-2">
        <SettingRow
          title={tr("Lead with a TL;DR")}
          description={tr("Every reply opens with a one-line summary of the outcome.")}
        >
          <Switch
            checked={value.leadWithTldr}
            onCheckedChange={(v) => patch({ leadWithTldr: v })}
          />
        </SettingRow>
        <div className="flex items-center justify-between gap-3 py-1">
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px]">{tr("Word cap")}</span>
            <span className="text-[10.5px] text-muted-foreground/70">
              {tr("Keep the whole reply under this many words. 0 = no cap.")}{" "}</span>
          </div>
          <input
            type="number"
            min={0}
            max={2000}
            value={value.maxWords || ""}
            placeholder="0"
            onChange={(e) => {
              const n = parseInt(e.target.value, 10);
              patch({
                maxWords: Number.isFinite(n) && n > 0
                  ? Math.min(2000, n)
                  : 0,
              });
            }}
            className="h-7 w-16 shrink-0 rounded-md border border-border bg-card/60 px-2 text-center text-[12px] tabular-nums focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
        <SettingRow
          title={tr("Batch questions at the end")}
          description={tr("Never stop mid-task to ask. Questions wait for the end, each with a recommended pick so a plain yes approves it. Reversible choices are made and reported.")}
        >
          <Switch
            checked={value.questionStyle === "end_of_task"}
            onCheckedChange={(v) =>
              patch({ questionStyle: v ? "end_of_task" : "as_they_come" })
            }
          />
        </SettingRow>
        <SettingRow
          title={tr("Interrupt only when blocked")}
          description={tr("Reach me mid-task only when work cannot continue. Everything else waits.")}
        >
          <Switch
            checked={value.interruptOnlyWhenBlocked}
            onCheckedChange={(v) => patch({ interruptOnlyWhenBlocked: v })}
          />
        </SettingRow>
      </div>
    </div>
  );
}

function MainStepsBlock({ value }: { value: number }) {
  const tr = useT();
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = () => {
    const n = parseInt(draft, 10);
    if (Number.isFinite(n) && n >= 10) void setMainMaxSteps(n);
    else setDraft(String(value));
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <div className="flex flex-col gap-0.5">
          <Label>{tr("Max steps per reply")}</Label>
          <span className="text-[10.5px] text-muted-foreground/70">
            {tr("How many tool-call steps a single reply may take before it stops with the Continue row. Raise it for long coding runs; 100 is the default.")}{" "}</span>
        </div>
        <input
          type="number"
          min={10}
          max={1000}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && commit()}
          className="h-7 w-16 rounded-md border border-border bg-card/60 px-2 text-center text-[12px] tabular-nums focus:outline-none focus:ring-1 focus:ring-ring"
        />
      </div>
    </div>
  );
}

function SubagentStepsBlock({ value }: { value: number }) {
  const tr = useT();
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = () => {
    const n = parseInt(draft, 10);
    if (Number.isFinite(n) && n >= 1) void setSubagentMaxSteps(n);
    else setDraft(String(value));
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <div className="flex flex-col gap-0.5">
          <Label>{tr("Subagent step limit")}</Label>
          <span className="text-[10.5px] text-muted-foreground/70">
            {tr("Max tool calls a subagent may make per run. Increase if subagents hit the step cap on large codebases.")}{" "}</span>
        </div>
        <input
          type="number"
          min={1}
          max={200}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && commit()}
          className="h-7 w-16 rounded-md border border-border bg-card/60 px-2 text-center text-[12px] tabular-nums focus:outline-none focus:ring-1 focus:ring-ring"
        />
      </div>
    </div>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[11px] font-medium tracking-tight text-muted-foreground">
      {children}
    </span>
  );
}
