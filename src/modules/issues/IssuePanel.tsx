import { useCallback, useEffect, useState } from "react";
import { commentOnIssue, createIssue, detectIssueQuery, getIssue, listIssues, saveIssueToken, setIssueState } from "./api";
import { ISSUE_PROVIDERS, type IssueListInput, type IssueDetail, type IssueProvider, type IssueSummary } from "./types";

import { useT } from "@/modules/theme/locales";
export function IssuePanel({ repoRoot, onClose }: { repoRoot: string; onClose: () => void }) {
  const tr = useT();
  const [query, setQuery] = useState<IssueListInput | null>(null);
  const [issues, setIssues] = useState<IssueSummary[]>([]);
  const [selected, setSelected] = useState<IssueDetail | null>(null);
  const [state, setState] = useState<"open" | "closed" | "all">("open");
  const [team, setTeam] = useState("");
  const [credential, setCredential] = useState("");
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [comment, setComment] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (input: IssueListInput) => {
    setBusy(true);
    setError("");
    try { setIssues((await listIssues({ ...input, state, team: team || input.team })).items); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }, [state, team]);

  useEffect(() => {
    void detectIssueQuery(repoRoot).then((input) => {
      setQuery(input);
      if (input?.provider === "linear") setTeam(input.team ?? input.repo);
    });
  }, [repoRoot]);

  useEffect(() => { if (query) void refresh(query); }, [query, refresh]);

  const openIssue = async (issue: IssueSummary) => {
    if (!query) return;
    try { setSelected(await getIssue({ ...query, team: team || query.team, key: issue.key })); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };

  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  return (
    <div className="flex h-full flex-col gap-2 overflow-y-auto p-3 text-xs">
      <div className="flex items-center justify-between"><strong className="text-sm">{tr("Issues")}</strong><button type="button" onClick={onClose}>{tr("Close")}</button></div>
      {!query ? <p className="text-muted-foreground">{tr("No Git hosting remote detected.")}</p> : <>
        <label className="flex flex-col gap-1">{tr("Tracker")}{" "}<select value={query.provider} onChange={(event) => { const provider = event.target.value as IssueProvider; setQuery({ ...query, provider }); setSelected(null); }} className="rounded border bg-background p-1">
            {ISSUE_PROVIDERS.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
          </select>
        </label>
        {query.provider === "linear" && <label>{tr("Team")}{" "}<input value={team} onChange={(event) => setTeam(event.target.value)} placeholder={tr("ENG")} className="w-full rounded border bg-background p-1" /></label>}
        <label className="flex items-center gap-2">{tr("API key")}{" "}<input type="password" value={credential} onChange={(event) => setCredential(event.target.value)} placeholder={tr("Stored in keychain")} className="min-w-0 flex-1 rounded border bg-background p-1" /></label>
        <button type="button" disabled={busy} onClick={() => void run(() => saveIssueToken(query.provider, credential, query.host).then(() => { setCredential(""); return refresh({ ...query, team: team || query.team }); }))} className="rounded border px-2 py-1">{tr("Save credential")}</button>
        <div className="flex gap-1">{(["open", "closed", "all"] as const).map((value) => <button key={value} type="button" onClick={() => setState(value)} className={state === value ? "font-bold underline" : ""}>{value}</button>)}</div>
        <button type="button" onClick={() => setCreating((value) => !value)} className="rounded border p-1">{tr("New issue")}</button>
        {creating && <div className="flex flex-col gap-1 rounded border p-2"><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder={tr("Title")} className="rounded border bg-background p-1" /><textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder={tr("Description")} className="rounded border bg-background p-1" /><button type="button" disabled={busy || !title.trim()} onClick={() => void run(async () => { await createIssue({ ...query, team: team || query.team, title, body }); setTitle(""); setBody(""); setCreating(false); await refresh(query); })} className="rounded border p-1">{tr("Create")}</button></div>}
        <div className="min-h-0 flex-1 overflow-y-auto">{busy && <p>{tr("Loading…")}</p>}{issues.map((issue) => <button key={issue.id} type="button" onClick={() => void openIssue(issue)} className="block w-full border-b py-2 text-left"><span className="font-medium">{issue.key} {issue.title}</span><span className="block text-muted-foreground">{issue.state} · {issue.updatedAt}</span></button>)}</div>
        {selected && <div className="rounded border p-2"><h3 className="font-bold">{selected.key} {selected.title}</h3><p className="whitespace-pre-wrap">{selected.body}</p><button type="button" onClick={() => void run(() => setIssueState({ ...query, team: team || query.team, key: selected.key, state: selected.state === "open" ? "closed" : "open" }).then(() => openIssue(selected)))} className="my-1 rounded border px-2 py-1">{tr("Toggle state")}</button>{selected.comments.map((item) => <p key={item.id} className="border-t py-1">{item.author}: {item.body}</p>)}<textarea value={comment} onChange={(event) => setComment(event.target.value)} placeholder={tr("Add comment")} className="w-full rounded border bg-background p-1" /><button type="button" disabled={busy || !comment.trim()} onClick={() => void run(() => commentOnIssue({ ...query, team: team || query.team, key: selected.key, body: comment }).then(() => { setComment(""); void openIssue(selected); }))} className="rounded border px-2 py-1">{tr("Comment")}</button></div>}
      </>}
      {error && <p role="alert" className="text-red-500">{error}</p>}
    </div>
  );
}
