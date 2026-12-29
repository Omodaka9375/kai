import { useCallback, useEffect, useState } from "react";
import { commentOnPullRequest, createPullRequest, detectIssueQuery, getPullRequest, listPullRequests, mergePullRequest, pullRequestAction } from "./api";
import {
  PULL_REQUEST_PROVIDERS,
  type PullRequestDetail,
  type PullRequestListInput,
  type PullRequestProvider,
  type PullRequestSummary,
} from "./types";

import { useT } from "@/modules/theme/locales";
type ListState = "open" | "closed" | "all";

/** Pull requests pane in the Source Control panel (T3 parity, 2026-12-28).
 *  Lists, inspects, creates, comments, and merges PRs across the Git hosts
 *  the issues module already authenticates against. */
export function PullRequestPanel({ repoRoot, onClose }: { repoRoot: string; onClose: () => void }) {
  const tr = useT();
  const [query, setQuery] = useState<PullRequestListInput | null>(null);
  const [prs, setPrs] = useState<PullRequestSummary[]>([]);
  const [selected, setSelected] = useState<PullRequestDetail | null>(null);
  const [state, setState] = useState<ListState>("open");
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [sourceBranch, setSourceBranch] = useState("");
  const [targetBranch, setTargetBranch] = useState("");
  const [comment, setComment] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(
    async (input: PullRequestListInput) => {
      setBusy(true);
      setError("");
      try {
        setPrs((await listPullRequests({ ...input, state })) .items);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setBusy(false);
      }
    },
    [state],
  );

  useEffect(() => {
    void detectIssueQuery(repoRoot).then((input) => {
      if (!input) return;
      if (!PULL_REQUEST_PROVIDERS.includes(input.provider as PullRequestProvider)) return;
      setQuery(input as PullRequestListInput);
    });
  }, [repoRoot]);

  useEffect(() => {
    if (query) void refresh(query);
  }, [query, refresh]);

  const openPr = async (pr: PullRequestSummary) => {
    if (!query) return;
    try {
      setSelected(await getPullRequest({ ...query, key: pr.key }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-2 overflow-y-auto p-3 text-xs">
      <div className="flex items-center justify-between">
        <strong className="text-sm">{tr("Pull requests")}</strong>
        <button type="button" onClick={onClose}>
          {tr("Close")}{" "}</button>
      </div>
      {!query ? (
        <p className="text-muted-foreground">{tr("No supported Git hosting remote detected.")}</p>
      ) : (
        <>
          <div className="flex gap-1">
            {(["open", "closed", "all"] as const).map((value) => (
              <button key={value} type="button" onClick={() => setState(value)} className={state === value ? "font-bold underline" : ""}>
                {value}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => setCreating((value) => !value)} className="w-fit rounded border p-1">
            {tr("New pull request")}{" "}</button>
          {creating && (
            <div className="flex flex-col gap-1 rounded border p-2">
              <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder={tr("Title")} className="rounded border bg-background p-1" />
              <input value={sourceBranch} onChange={(event) => setSourceBranch(event.target.value)} placeholder={tr("Source branch (e.g. feat/x)")} className="rounded border bg-background p-1" />
              <input value={targetBranch} onChange={(event) => setTargetBranch(event.target.value)} placeholder={tr("Target branch (e.g. main)")} className="rounded border bg-background p-1" />
              <textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder={tr("Description")} className="rounded border bg-background p-1" />
              <button
                type="button"
                disabled={busy || !title.trim() || !sourceBranch.trim() || !targetBranch.trim()}
                onClick={() =>
                  void run(async () => {
                    await createPullRequest({ ...query, title, body, sourceBranch, targetBranch });
                    setTitle("");
                    setBody("");
                    setCreating(false);
                    await refresh(query);
                  })
                }
                className="w-fit rounded border p-1"
              >
                {tr("Create")}{" "}</button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {busy && <p>{tr("Loading…")}</p>}
            {prs.map((pr) => (
              <button key={pr.id} type="button" onClick={() => void openPr(pr)} className="block w-full border-b py-2 text-left">
                <span className="font-medium">
                  {pr.key} {pr.title}
                </span>
                <span className="block text-muted-foreground">
                  {pr.state}
                  {pr.isDraft ? " · draft" : ""} · {pr.sourceBranch} → {pr.targetBranch}
                </span>
              </button>
            ))}
          </div>
          {selected && (
            <div className="rounded border p-2">
              <h3 className="font-bold">
                {selected.key} {selected.title}
              </h3>
              <p className="whitespace-pre-wrap">{selected.body}</p>
              <p className="text-muted-foreground">
                {selected.sourceBranch} → {selected.targetBranch} {tr("· mergeable:")}{" "}{String(selected.mergeable)} ({selected.mergeState})
              </p>
              <p className="text-muted-foreground">
                {selected.files.length} {tr("files ·")}{" "}{selected.reviews.length} {tr("reviews ·")}{" "}{selected.comments.length} {tr("comments")}{" "}</p>
              {selected.files.map((file) => (
                <p key={file.path} className="border-t py-0.5">
                  {file.status} {file.path} (+{file.additions} -{file.deletions})
                </p>
              ))}
              {selected.reviews.map((review) => (
                <p key={review.id} className="border-t py-1">
                  {review.author}: [{review.state}] {review.body}
                </p>
              ))}
              {selected.comments.map((item) => (
                <p key={item.id} className="border-t py-1">
                  {item.author}: {item.body}
                </p>
              ))}
              <div className="mt-2 flex flex-wrap gap-1">
                {selected.state === "open" && (
                  <>
                    <button
                      type="button"
                      disabled={busy || !selected.mergeable}
                      onClick={() =>
                        void run(async () => {
                          await mergePullRequest({ ...query, key: selected.key, expectedHeadSha: selected.headSha });
                          setSelected(null);
                          await refresh(query);
                        })
                      }
                      className="rounded border px-2 py-1"
                    >
                      {tr("Merge")}{" "}</button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await mergePullRequest({ ...query, key: selected.key, method: "squash", expectedHeadSha: selected.headSha });
                          setSelected(null);
                          await refresh(query);
                        })
                      }
                      className="rounded border px-2 py-1"
                    >
                      {tr("Squash & merge")}{" "}</button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await pullRequestAction({ ...query, key: selected.key, action: "close" });
                          setSelected(null);
                          await refresh(query);
                        })
                      }
                      className="rounded border px-2 py-1"
                    >
                      {tr("Close")}{" "}</button>
                  </>
                )}
                {selected.state === "closed" && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await pullRequestAction({ ...query, key: selected.key, action: "reopen" });
                        setSelected(null);
                        await refresh(query);
                      })
                    }
                    className="rounded border px-2 py-1"
                  >
                    {tr("Reopen")}{" "}</button>
                )}
                {selected.isDraft && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await pullRequestAction({ ...query, key: selected.key, action: "ready" });
                        setSelected(null);
                        await refresh(query);
                      })
                    }
                    className="rounded border px-2 py-1"
                  >
                    {tr("Mark ready")}{" "}</button>
                )}
              </div>
              <textarea value={comment} onChange={(event) => setComment(event.target.value)} placeholder={tr("Add comment")} className="mt-1 w-full rounded border bg-background p-1" />
              <button
                type="button"
                disabled={busy || !comment.trim()}
                onClick={() =>
                  void run(async () => {
                    await commentOnPullRequest({ ...query, key: selected.key, body: comment });
                    setComment("");
                    await openPr(selected);
                  })
                }
                className="rounded border px-2 py-1"
              >
                {tr("Comment")}{" "}</button>
            </div>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-red-500">
          {error}
        </p>
      )}
    </div>
  );
}
