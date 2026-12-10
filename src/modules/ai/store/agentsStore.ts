import { emit, listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import {
  BUILTIN_AGENTS,
  DEFAULT_AGENT_ID,
  loadAgents,
  newAgentId,
  NONE_AGENT_ID,
  saveActiveAgentId,
  saveActiveAgentIdFor,
  saveCustomAgents,
  saveDefaultAgentId,
  type Agent,
} from "../lib/agents";
import { setProjectModel, getActiveProjectRuntime, useChatStore } from "./chatStore";
import { allSessionPreferences, setSessionPreferences } from "./sessionPreferences";

const CHANGED_EVENT = "Kai://ai-agents-changed";

type AgentsState = {
  hydrated: boolean;
  customAgents: Agent[];
  activeId: string;
  /** User-chosen DEFAULT for projects with no own entry (Assistant-seeded). */
  defaultAgentId: string;
  /** Current workspace root (normalized, forward-slash) for per-project selection. */
  root: string | null;
  /** All agents, builtin first. */
  all: () => Agent[];
  hydrate: () => Promise<void>;
  /** Track the open project; applies its saved agent (default as fallback). */
  setRoot: (root: string | null) => void;
  setActiveId: (id: string) => void;
  /** Set the default persona for projects with no own entry (Settings → Agents). */
  setDefaultAgentId: (id: string) => void;
  upsert: (agent: Agent) => void;
  remove: (id: string) => void;
};

let initialized = false;

function broadcast(): void {
  void emit(CHANGED_EVENT);
}

export const useAgentsStore = create<AgentsState>((set, get) => ({
  hydrated: false,
  customAgents: [],
  activeId: NONE_AGENT_ID,
  defaultAgentId: DEFAULT_AGENT_ID,
  root: null,
  all: () => [...BUILTIN_AGENTS, ...get().customAgents],
  hydrate: async () => {
    if (initialized) return;
    initialized = true;
    try {
      const { custom, activeId, activeAgentIds, defaultAgentId } = await loadAgents();
      // Apply the current project's saved agent on hydrate (root may already
      // be set). Rootless windows (Settings) keep the legacy global; a
      // project with no own entry hydrates to the DEFAULT persona.
      const root = get().root;
      const perProject = root ? activeAgentIds[root] : undefined;
      set({
        customAgents: custom,
        activeId: perProject ?? (root ? defaultAgentId : activeId),
        defaultAgentId,
        hydrated: true,
      });
    } catch (err) {
      // POISON PILL: `initialized = true` used to latch BEFORE the await, so a
      // single failed hydrate (store IPC race at startup) permanently froze
      // customAgents at [] AND the CHANGED_EVENT re-sync below never
      // registered - Settings renames stopped propagating for the whole
      // session, silently. Unlatch and surface; the next hydrate call retries.
      initialized = false;
      console.error("[agentsStore] hydrate failed (will retry on next call):", err);
      return;
    }

    void listen(CHANGED_EVENT, async () => {
      const fresh = await loadAgents();
      // Remote change (e.g. another window): prefer this window's per-project
      // entry. Rootless windows take the legacy global; a project with no
      // own entry takes the DEFAULT persona (never another project's pick).
      const r = get().root;
      const saved = r ? fresh.activeAgentIds[r] : undefined;
      set({
        customAgents: fresh.custom,
        activeId: saved ?? (r ? fresh.defaultAgentId : fresh.activeId),
        defaultAgentId: fresh.defaultAgentId,
      });
    });
  },
  setRoot: (root) => {
    if (get().root === root) return;
    set({ root });
    // Re-apply the new project's saved agent. A project with NO entry of
    // its own starts at the DEFAULT persona (2026-12-10): the legacy global
    // key is the most-recent-pick mirror, and falling back to it made a
    // persona created/activated in ONE project the default for every NEW
    // project. The global now serves only rootless windows (Settings
    // display); projects read their own entry or the explicit default.
    void loadAgents().then(({ activeAgentIds, defaultAgentId }) => {
      if (get().root !== root) return; // switched again while loading
      const saved = root ? activeAgentIds[root] : undefined;
      set({ activeId: saved ?? defaultAgentId, defaultAgentId });
    });
  },
  setDefaultAgentId: (id) => {
    set({ defaultAgentId: id });
    void saveDefaultAgentId(id).then(broadcast);
  },
  setActiveId: (id) => {
    const sessionId = useChatStore.getState().activeSessionId;
    if (sessionId) setSessionPreferences(sessionId, { personaId: id });
    set({ activeId: id });
    const project = getActiveProjectRuntime();
    if (project) {
      setProjectModel(project.id, useChatStore.getState().selectedModelId, id);
    }
    const root = get().root;
    if (root) {
      void saveActiveAgentIdFor(root, id).then(broadcast);
    } else {
      void saveActiveAgentId(id).then(broadcast);
    }
  },
  upsert: (agent) => {
    if (agent.builtIn) return;
    const list = get().customAgents;
    const idx = list.findIndex((a) => a.id === agent.id);
    const next =
      idx === -1 ? [...list, agent] : list.map((a) => (a.id === agent.id ? agent : a));
    set({ customAgents: next });
    void saveCustomAgents(next).then(broadcast);
  },
  remove: (id) => {
    const list = get().customAgents.filter((a) => a.id !== id);
    set({ customAgents: list });
    let active = get().activeId;
    if (active === id) {
      active = NONE_AGENT_ID;
      set({ activeId: active });
      const root = get().root;
      if (root) void saveActiveAgentIdFor(root, active);
      else void saveActiveAgentId(active);
    }
    // Clear stale persona pins: any SESSION whose personaId pointed at the
    // deleted agent would silently degrade to BUILTIN_AGENTS[0] ("Coder") on
    // its next turn in chatRuntime - impersonating a persona the user never
    // chose. Reset to the none-sentinel; the next turn runs with no persona
    // block, matching a fresh session.
    for (const [sessionId, prefs] of allSessionPreferences()) {
      if (prefs.personaId === id) setSessionPreferences(sessionId, { personaId: NONE_AGENT_ID });
    }
    void saveCustomAgents(list).then(broadcast);
  },
}));

export { newAgentId };