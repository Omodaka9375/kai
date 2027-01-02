const fs = require("fs");
const p = "src/settings/sections/ModelsSection.tsx";
let s = fs.readFileSync(p, "utf8");
const startMarker = "/** Additional OpenAI-compatible endpoints (the \"+\" list). Each row is a";
const endMarker = "function OpenAICompatibleBlock({";
const a = s.indexOf(startMarker);
const b = s.indexOf(endMarker);
if (a < 0 || b < 0 || b <= a) throw new Error("markers: " + a + "," + b);
const replacement = `/** Additional OpenAI-compatible endpoints (the "+" list). Each row is a
 *  separate picker entry, so several local/LAN servers can run side by side.
 *  Full card like the main Local/LAN block above: Test button, model-id
 *  fetch, per-endpoint context / reasoning / vision overrides (absent =
 *  fall back to the shared compat preferences). */
function LocalCompatEndpointsBlock() {
  const tr = useT();
  const endpoints = usePreferencesStore((s) => s.localCompatEndpoints);
  const [draft, setDraft] = useState<LocalCompatEndpoint | null>(null);

  const nextId = () => {
    let i = endpoints.length + 1;
    while (endpoints.some((ep) => ep.id === \`ep\${i}\`)) i += 1;
    return \`ep\${i}\`;
  };

  const startAdd = () => {
    setDraft({ id: nextId(), name: "", baseURL: "", modelId: "" });
  };

  const saveDraft = async () => {
    if (!draft) return;
    const name = draft.name.trim() || \`Endpoint \${draft.id}\`;
    const next = [...endpoints, { ...draft, name }];
    setDraft(null);
    await setLocalCompatEndpoints(next);
  };

  const saveRow = async (
    id: string,
    patch: Partial<LocalCompatEndpoint>,
  ) => {
    await setLocalCompatEndpoints(
      endpoints.map((ep) => (ep.id === id ? { ...ep, ...patch } : ep)),
    );
  };

  const removeRow = async (id: string) => {
    await setLocalCompatEndpoints(endpoints.filter((ep) => ep.id !== id));
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <Label>{tr("More endpoints")}</Label>
        <Button type="button" variant="outline" size="sm" onClick={startAdd}>
          {tr("+ Endpoint")}{" "}
        </Button>
      </div>

      {endpoints.length === 0 && !draft && (
        <p className="text-xs text-muted-foreground">
          {tr("Run more than one local or LAN server? Add each as its own endpoint; every entry shows up as its own model in the picker.")}{" "}
        </p>
      )}

      {endpoints.map((ep) => (
        <EndpointCard key={ep.id} ep={ep} onPatch={saveRow} onRemove={removeRow} />
      ))}

      {draft && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
          <FieldRow label={tr("Name")}>
            <Input
              aria-label={tr("Name")}
              value={draft.name}
              placeholder={tr("Name (e.g. LM Studio)")}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              className="h-8 flex-1 font-mono text-[11.5px]"
            />
          </FieldRow>
          <FieldRow label={tr("Base URL")}>
            <div className="flex flex-1 gap-1.5">
              <Input
                aria-label={tr("Base URL")}
                value={draft.baseURL}
                placeholder="http://host:port/v1"
                onChange={(e) => setDraft({ ...draft, baseURL: e.target.value })}
                spellCheck={false}
                className="h-8 flex-1 font-mono text-[11.5px]"
              />
              <Button type="button" size="sm" onClick={() => void saveDraft()} className="h-8 px-3 text-[11px]">
                {tr("Add")}{" "}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setDraft(null)}
                className="h-8 px-3 text-[11px]"
              >
                {tr("Cancel")}{" "}
              </Button>
            </div>
          </FieldRow>
          <FieldRow label={tr("Model ID")}>
            <Input
              aria-label={tr("Model ID")}
              value={draft.modelId}
              placeholder={tr("model id")}
              onChange={(e) => setDraft({ ...draft, modelId: e.target.value })}
              spellCheck={false}
              className="h-8 flex-1 font-mono text-[11.5px]"
            />
          </FieldRow>
        </div>
      )}
    </div>
  );
}

/** One saved endpoint rendered as the full card (same fields as the main
 *  Local/LAN block). Patches persist immediately per field. */
function EndpointCard({
  ep,
  onPatch,
  onRemove,
}: {
  ep: LocalCompatEndpoint;
  onPatch: (id: string, patch: Partial<LocalCompatEndpoint>) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
}) {
  const tr = useT();
  const [testStatus, setTestStatus] = useState<"idle" | "testing" | "ok" | "fail">("idle");

  const test = async () => {
    setTestStatus("testing");
    try {
      const status = await invoke<number>("lm_ping", { baseUrl: ep.baseURL });
      setTestStatus(status > 0 ? "ok" : "fail");
    } catch {
      setTestStatus("fail");
    }
  };

  const patch = (p: Partial<LocalCompatEndpoint>) => void onPatch(ep.id, p);

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <Input
          aria-label={tr("Name")}
          value={ep.name}
          placeholder={tr("Name")}
          onChange={(e) => patch({ name: e.target.value })}
          className="h-8 w-56 max-w-full font-mono text-[11.5px]"
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void onRemove(ep.id)}
          className="h-8 px-3 text-[11px] text-muted-foreground hover:text-destructive"
        >
          {tr("Remove")}{" "}
        </Button>
      </div>

      <FieldRow label={tr("Base URL")}>
        <div className="flex flex-1 gap-1.5">
          <Input
            aria-label={tr("Base URL")}
            value={ep.baseURL}
            placeholder="http://host:port/v1"
            onChange={(e) => patch({ baseURL: e.target.value })}
            spellCheck={false}
            className="h-8 flex-1 font-mono text-[11.5px]"
          />
          <Button
            size="sm"
            variant="outline"
            onClick={() => void test()}
            disabled={!ep.baseURL.trim()}
            className="h-8 px-3 text-[11px]"
          >
            {tr("Test")}{" "}
          </Button>
        </div>
      </FieldRow>

      <FieldRow label={tr("Model ID")}>
        <ModelIdWithFetch
          value={ep.modelId}
          onChange={(v) => patch({ modelId: v })}
          baseUrl={ep.baseURL}
          placeholder={tr("model id")}
        />
      </FieldRow>

      <FieldRow label={tr("Context (tokens)")}>
        <ContextSizeRow
          value={ep.contextSize ?? 0}
          onCommit={(v) => patch({ contextSize: v })}
        />
      </FieldRow>

      <FieldRow label={tr("Reasoning")}>
        <div className="flex items-center gap-0.5">
          {(["off", "low", "medium", "high", "xhigh"] as ThinkingMode[]).map(
            (mode) => (
              <Button
                key={mode}
                size="sm"
                variant={ep.thinkingMode === mode ? "default" : "outline"}
                onClick={() =>
                  patch({ thinkingMode: mode === "off" ? undefined : mode })
                }
                className="h-7 px-2 text-[11px]"
              >
                {mode}
              </Button>
            ),
          )}
        </div>
        <span className="text-[10px] text-muted-foreground">
          {tr("Sends reasoning_effort - vLLM, Ollama, Z.AI, Fireworks, etc.")}{" "}
        </span>
      </FieldRow>

      <FieldRow label={tr("Vision")}>
        <div className="flex items-center gap-0.5">
          {(["auto", "on", "off"] as VisionOverride[]).map((mode) => (
            <Button
              key={mode}
              size="sm"
              variant={
                (ep.vision ?? "auto") === mode ? "default" : "outline"
              }
              onClick={() =>
                patch({ vision: mode === "auto" ? undefined : mode })
              }
              className="h-7 px-2 text-[11px]"
            >
              {mode}
            </Button>
          ))}
        </div>
      </FieldRow>

      <StatusLine status={testStatus} />
    </div>
  );
}

`;
s = s.slice(0, a) + replacement + s.slice(b);
fs.writeFileSync(p, s);
console.log("endpoints block replaced");
