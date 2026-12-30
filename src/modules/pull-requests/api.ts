import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import {
  detectIssueQuery,
  parseGitRemote,
  saveIssueToken,
} from "@/modules/issues/api";
import { normalizeHost, parsePage } from "@/modules/issues/apiInternal";
import {
  PULL_REQUEST_PROVIDERS,
  type PullRequestActionInput,
  type PullRequestChecks,
  type PullRequestCommentInput,
  type PullRequestCreateInput,
  type PullRequestDetail,
  type PullRequestListInput,
  type PullRequestListPage,
  type PullRequestMergeInput,
  type PullRequestProvider,
  type PullRequestRef,
  type PullRequestSummary,
} from "./types";

export { saveIssueToken, parseGitRemote, detectIssueQuery };
export { PULL_REQUEST_PROVIDERS };

const userSchema = z
  .looseObject({
    login: z.string().optional(),
    username: z.string().optional(),
    displayName: z.string().optional(),
    display_name: z.string().optional(),
    name: z.string().optional(),
  })
  .nullable()
  .optional();

const linksSchema = z.looseObject({ url: z.string().optional(), html_url: z.string().optional(), web_url: z.string().optional() });

const prSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  number: z.number().optional(),
  iid: z.number().optional(),
  pullRequestId: z.number().optional(),
  title: z.string().optional(),
  description: z.string().optional().nullable(),
  body: z.string().optional().nullable(),
  state: z.string().optional(),
  merged: z.boolean().optional(),
  draft: z.boolean().optional(),
  created_at: z.string().optional(),
  createdAt: z.string().optional(),
  updated_at: z.string().optional(),
  updatedAt: z.string().optional(),
  author: userSchema,
  creator: userSchema,
  user: userSchema,
  source: z.looseObject({ branch: z.string().optional() }).optional(),
  target: z.looseObject({ branch: z.string().optional() }).optional(),
  head: z.looseObject({ ref: z.string().optional(), sha: z.string().optional() }).optional(),
  base: z.looseObject({ ref: z.string().optional() }).optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().optional(),
  links: linksSchema.optional(),
});

function actor(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const parsed = userSchema.safeParse(value);
  if (!parsed.success || !parsed.data) return undefined;
  return (
    parsed.data.displayName ||
    parsed.data.display_name ||
    parsed.data.login ||
    parsed.data.username ||
    parsed.data.name ||
    undefined
  );
}

function stateOf(raw: z.infer<typeof prSchema>): "open" | "closed" | "merged" {
  if (raw.merged) return "merged";
  if (["closed", "merged", "declined", "superseded", "completed", "abandoned"].includes(raw.state ?? "")) return "closed";
  return "open";
}

function normalizePullRequest(value: unknown): PullRequestSummary {
  const raw = prSchema.parse(value);
  const number = raw.number ?? raw.iid ?? raw.pullRequestId ?? 0;
  const state = stateOf(raw);
  return {
    id: String(raw.id ?? number),
    key: `#${number}`,
    number,
    title: raw.title ?? "Untitled pull request",
    url: raw.links?.url ?? raw.links?.html_url ?? raw.links?.web_url ?? "",
    state,
    isDraft: Boolean(raw.draft),
    author: actor(raw.author ?? raw.creator ?? raw.user),
    sourceBranch: raw.source?.branch ?? raw.head?.ref ?? "",
    targetBranch: raw.target?.branch ?? raw.base?.ref ?? "",
    createdAt: raw.created_at ?? raw.createdAt ?? "",
    updatedAt: raw.updated_at ?? raw.updatedAt ?? "",
  };
}

/** Host allowlist gate — a token saved for github.com must never be sent to
 *  an attacker-controlled host. Mirrors the issues module rule. */
const PUBLIC_HOSTS: Record<PullRequestProvider, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
  forgejo: "codeberg.org",
  azure: "dev.azure.com",
  gitcafe: "git.cafe",
  tanstack: "source.tanstack.com",
};

function allowedHost(provider: PullRequestProvider, host: string | undefined): string {
  const normalized = normalizeHost(host, provider);
  const publicHost = provider === "github" ? "github.com" : provider === "gitlab" ? "gitlab.com" : provider === "forgejo" ? "codeberg.org" : provider === "azure" ? "dev.azure.com" : provider === "gitcafe" ? "git.cafe" : provider === "tanstack" ? "source.tanstack.com" : "";
  const allowed =
    normalized === "" ||
    normalized === publicHost ||
    (provider === "gitcafe" && normalized === "staging.git.cafe");
  if (!allowed) throw new Error(`${provider} is not connected to this host`);
  return normalized || publicHost;
}

async function tokenOf(provider: PullRequestProvider, host?: string): Promise<string | undefined> {
  const normalized = normalizeHost(host, provider);
  const tok =
    (await invoke<string | null>("secrets_get", {
      service: "kai",
      account: `issue-tracker-${provider}${normalized ? `-${normalized}` : ""}`,
    })) ?? undefined;
  // Azure DevOps PATs authenticate with Basic `:` + PAT (issues module
  // contract). The `Basic:` prefix is unwrapped in request() so every call
  // site can keep passing `token: tok` unchanged.
  if (tok && provider === "azure") {
    const bytes = new TextEncoder().encode(`:${tok}`);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return `Basic:${btoa(binary)}`;
  }
  return tok;
}

async function request(
  url: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<unknown> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.token?.startsWith("Basic:")) headers.Authorization = options.token.slice("Basic:".length);
  else if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const encoded = options.body === undefined ? null : Array.from(new TextEncoder().encode(JSON.stringify(options.body)));
  // net::ai_http_request has no contentType param - the header must ride
  // `headers` or POST/PUT bodies arrive without a media type.
  if (encoded) headers["Content-Type"] = "application/json";
  const response = await invoke<{ status: number; body: number[] }>("ai_http_request", {
    url,
    method: options.method ?? "GET",
    headers,
    body: encoded,
    allowPrivateNetwork: false,
  });
  if (response.status >= 400) {
    let detail = "";
    try {
      const text = new TextDecoder().decode(new Uint8Array(response.body));
      const parsed = JSON.parse(text) as { message?: string; error?: string };
      detail = parsed.message ?? parsed.error ?? text.slice(0, 200);
    } catch {
      /* non-JSON body */
    }
    throw new Error(`Host returned ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  const text = new TextDecoder().decode(new Uint8Array(response.body));
  return text ? JSON.parse(text) : null;
}

function apiBase(provider: PullRequestProvider, host?: string): string {
  const normalized = normalizeHost(host, provider);
  switch (provider) {
    case "github":
      return normalized === "github.com" ? "https://api.github.com" : `https://${normalized}/api/v3`;
    case "gitlab":
      return `https://${normalized || PUBLIC_HOSTS.gitlab}/api/v4`;
    case "forgejo":
      return `https://${normalized || PUBLIC_HOSTS.forgejo}/api/v1`;
    case "azure":
      return `https://${normalized || PUBLIC_HOSTS.azure}`;
    case "gitcafe":
      return `https://${normalized || PUBLIC_HOSTS.gitcafe}/api`;
    case "tanstack":
      return `https://${normalized || PUBLIC_HOSTS.tanstack}/api/v1`;
  }
}

function repoScope(input: { provider: PullRequestProvider; repo: string }): string {
  const parts = input.repo.split("/").filter((p) => p && p !== "." && p !== "..");
  if (parts.length < 2) throw new Error(`Invalid ${input.provider} repository scope`);
  return parts.join("/");
}

function keyOf(input: { key: string }): number {
  const key = Number(input.key.replace(/^#/, ""));
  if (!Number.isInteger(key) || key < 1) throw new Error("Invalid pull request key");
  return key;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export async function listPullRequests(input: PullRequestListInput): Promise<PullRequestListPage> {
  const host = allowedHost(input.provider, input.host);
  const tok = await tokenOf(input.provider, host);
  // parsePage AFTER the provider switch would still run for opaque-cursor
  // providers - only the offset-paged arms below may run it. gitcafe/tanstack
  // page numerically but hand back an opaque `next` cursor: when the cursor
  // is not a plain integer (a `next` token), fall back to page 1 rather than
  // throwing - the `next` cursor cannot be reconstructed as an offset.
  const page =
    OFFSET_PAGED.has(input.provider) || ((input.provider === "gitcafe" || input.provider === "tanstack") && /^\d+$/.test(input.cursor ?? ""))
      ? parsePage(input.cursor)
      : 1;
  const limit = input.limit ?? 30;
  const scope = repoScope(input);
  const state = input.state === "all" ? "all" : input.state === "closed" ? "closed" : "open";
  const base = apiBase(input.provider, host);

  let rawItems: unknown[] = [];
  let nextCursor: string | null = null;

  switch (input.provider) {
    case "github": {
      const q = new URLSearchParams({ state, per_page: String(limit), page: String(page), sort: "updated" });
      if (input.query) q.set("q", input.query);
      rawItems = z.array(z.unknown()).parse(await request(`${base}/repos/${scope}/pulls?${q}`, { token: tok }));
      if (rawItems.length === limit) nextCursor = String(page + 1);
      break;
    }
    case "gitlab": {
      const stateQ = state === "open" ? "opened" : state;
      const raw = z
        .looseObject({ data: z.array(z.unknown()).optional() })
        .parse(
          await request(`${base}/projects/${encodeURIComponent(scope)}/merge_requests?per_page=${limit}&page=${page}&state=${stateQ}&order_by=updated_at`, { token: tok }),
        );
      rawItems = raw.data ?? [];
      if (rawItems.length === limit) nextCursor = String(page + 1);
      break;
    }
    case "forgejo": {
      rawItems = z.array(z.unknown()).parse(
        await request(`${base}/repos/${scope}/pulls?state=${state === "closed" ? "closed" : state}&limit=${limit}&page=${page}&type=pulls`, { token: tok }),
      );
      if (rawItems.length === limit) nextCursor = String(page + 1);
      break;
    }
    case "azure": {
      // Azure PR API lives under the project collection, scope = org/project.
      const [org, project] = scope.split("/");
      const continuation = input.cursor && !Number.isNaN(Number(input.cursor)) ? `&continuationToken=${encodeURIComponent(input.cursor)}` : "";
      const raw = z
        .looseObject({ value: z.array(z.unknown()).optional(), continuationToken: z.string().optional() })
        .parse(
          await request(`https://dev.azure.com/${org}/${project}/_apis/git/pullrequests?searchCriteria.status=${state === "all" ? "all" : state === "open" ? "active" : "completed"}&api-version=7.1${continuation}`, {
            token: tok,
          }),
        );
      rawItems = raw.value ?? [];
      nextCursor = raw.continuationToken ?? null;
      break;
    }
    case "gitcafe": {
      const raw = z
        .looseObject({ items: z.array(z.unknown()).optional(), next: z.string().nullable().optional() })
        .parse(await request(`${base}/repos/${scope}/pulls?state=${state}&limit=${limit}&page=${page}`, { token: tok }));
      rawItems = raw.items ?? [];
      nextCursor = raw.next ?? null;
      break;
    }
    case "tanstack": {
      const raw = z
        .looseObject({ items: z.array(z.unknown()).optional(), next: z.string().nullable().optional() })
        .parse(await request(`${base}/repos/${scope}/pulls?state=${state}&limit=${limit}&page=${page}`, { token: tok }));
      rawItems = raw.items ?? [];
      nextCursor = raw.next ?? null;
      break;
    }
  }

  const items = rawItems
    .map((raw) => {
      try {
        return normalizePullRequest(raw);
      } catch {
        return null;
      }
    })
    .filter((item): item is PullRequestSummary => item !== null);
  return { items, nextCursor };
}

// ---------------------------------------------------------------------------
// Detail (with files, reviews, comments, checks)
// ---------------------------------------------------------------------------

const fileSchema = z.looseObject({
  filename: z.string().optional(),
  path: z.string().optional(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  status: z.string().optional(),
});

const reviewSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  state: z.string().optional(),
  body: z.string().optional().nullable(),
  submitted_at: z.string().optional(),
  user: userSchema,
  html_url: z.string().optional(),
});

const commentSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  body: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  created_at: z.string().optional(),
  user: userSchema,
});

function normalizeFile(raw: unknown): { path: string; additions: number; deletions: number; status: string } {
  const parsed = fileSchema.parse(raw);
  return {
    path: parsed.filename ?? parsed.path ?? "",
    additions: parsed.additions ?? 0,
    deletions: parsed.deletions ?? 0,
    status: parsed.status ?? "modified",
  };
}

async function githubChecks(base: string, scope: string, headSha: string | undefined, tok?: string): Promise<PullRequestChecks> {
  if (!headSha) return { status: "none", runs: [] };
  const raw = z
    .looseObject({
      state: z.string().optional(),
      statuses: z
        .array(
          z.looseObject({ context: z.string().optional(), state: z.string().optional(), target_url: z.string().optional() }),
        )
        .optional(),
    })
    .parse(await request(`${base}/repos/${scope}/commits/${headSha}/status`, { token: tok }).catch(() => ({})));
  const runs = (raw.statuses ?? []).map((run) => ({
    name: run.context ?? "check",
    status: run.state === "success" ? ("pass" as const) : run.state === "failure" || run.state === "error" ? ("fail" as const) : ("pending" as const),
    url: run.target_url,
  }));
  const overall = runs.some((run) => run.status === "fail")
    ? "fail"
    : runs.some((run) => run.status === "pending")
      ? "pending"
      : runs.length
        ? "pass"
        : "none";
  return { status: overall, runs };
}

export async function getPullRequest(input: PullRequestRef): Promise<PullRequestDetail> {
  const host = allowedHost(input.provider, input.host);
  const tok = await tokenOf(input.provider, host);
  const number = keyOf(input);
  const scope = repoScope(input);
  const base = apiBase(input.provider, host);

  switch (input.provider) {
    case "github": {
      const [raw, filesRaw, reviewsRaw, commentsRaw] = await Promise.all([
        request(`${base}/repos/${scope}/pulls/${number}`, { token: tok }),
        request(`${base}/repos/${scope}/pulls/${number}/files?per_page=100`, { token: tok }).catch(() => []),
        request(`${base}/repos/${scope}/pulls/${number}/reviews?per_page=100`, { token: tok }).catch(() => []),
        request(`${base}/repos/${scope}/issues/${number}/comments?per_page=100`, { token: tok }).catch(() => []),
      ]);
      const rawPr = prSchema.parse(raw);
      const summary = normalizePullRequest(raw);
      const checks = await githubChecks(base, scope, rawPr.head?.sha, tok);
      return {
        ...summary,
        body: rawPr.body ?? rawPr.description ?? "",
        mergeable: rawPr.mergeable ?? false,
        mergeState: rawPr.mergeable_state ?? "unknown",
        headSha: rawPr.head?.sha,
        files: z.array(z.unknown()).parse(filesRaw).map(normalizeFile),
        reviews: z
          .array(z.unknown())
          .parse(reviewsRaw)
          .map((rawReview) => {
            const parsed = reviewSchema.parse(rawReview);
            return {
              id: String(parsed.id ?? ""),
              author: actor(parsed.user),
              state: parsed.state ?? "",
              body: parsed.body ?? "",
              submittedAt: parsed.submitted_at ?? "",
              url: parsed.html_url,
            };
          }),
        comments: z
          .array(z.unknown())
          .parse(commentsRaw)
          .map((rawComment) => {
            const parsed = commentSchema.parse(rawComment);
            return {
              id: String(parsed.id ?? ""),
              author: actor(parsed.user),
              body: parsed.body ?? parsed.description ?? "",
              createdAt: parsed.created_at ?? "",
            };
          }),
        checks,
      };
    }
    case "gitlab":
    case "forgejo":
    case "gitcafe":
    case "tanstack":
    case "azure":
      // Detail beyond the summary is only wired for GitHub in this first cut.
      throw new Error(`${input.provider} pull request detail is not supported yet`);
  }
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export async function createPullRequest(input: PullRequestCreateInput): Promise<PullRequestSummary> {
  const host = allowedHost(input.provider, input.host);
  const tok = await tokenOf(input.provider, host);
  const scope = repoScope(input);
  const base = apiBase(input.provider, host);
  if (!input.sourceBranch.trim() || !input.targetBranch.trim()) throw new Error("Source and target branches are required");

  switch (input.provider) {
    case "github": {
      const raw = await request(`${base}/repos/${scope}/pulls`, {
        method: "POST",
        token: tok,
        body: {
          title: input.title,
          body: input.body ?? "",
          head: input.sourceBranch,
          base: input.targetBranch,
          draft: input.draft ?? false,
        },
      });
      return normalizePullRequest(raw);
    }
    case "gitlab": {
      const raw = await request(`${base}/projects/${encodeURIComponent(scope)}/merge_requests`, {
        method: "POST",
        token: tok,
        body: {
          title: input.title,
          description: input.body ?? "",
          source_branch: input.sourceBranch,
          target_branch: input.targetBranch,
        },
      });
      return normalizePullRequest(raw);
    }
    case "forgejo": {
      const raw = await request(`${base}/repos/${scope}/pulls`, {
        method: "POST",
        token: tok,
        body: {
          title: input.title,
          body: input.body ?? "",
          base: input.targetBranch,
          head: input.sourceBranch,
        },
      });
      return normalizePullRequest(raw);
    }
    case "azure": {
      const [org, project] = scope.split("/");
      const created = z
        .looseObject({ pullRequestId: z.number().optional() })
        .parse(
          await request(`https://dev.azure.com/${org}/${project}/_apis/git/pullrequests?api-version=7.1`, {
            method: "POST",
            token: tok,
            body: {
              title: input.title,
              description: input.body ?? "",
              sourceRefName: `refs/heads/${input.sourceBranch}`,
              targetRefName: `refs/heads/${input.targetBranch}`,
            },
          }),
        );
      return {
        id: String(created.pullRequestId ?? ""),
        key: `#${created.pullRequestId ?? ""}`,
        number: created.pullRequestId ?? 0,
        title: input.title,
        url: "",
        state: "open",
        isDraft: false,
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch,
        createdAt: "",
        updatedAt: "",
      };
    }
    case "gitcafe":
    case "tanstack":
      throw new Error(`${input.provider} pull request creation is not supported yet`);
  }
}

// ---------------------------------------------------------------------------
// Comment
// ---------------------------------------------------------------------------

export async function commentOnPullRequest(input: PullRequestCommentInput): Promise<void> {
  const host = allowedHost(input.provider, input.host);
  const tok = await tokenOf(input.provider, host);
  const number = keyOf(input);
  const scope = repoScope(input);
  const base = apiBase(input.provider, host);

  switch (input.provider) {
    case "github":
      await request(`${base}/repos/${scope}/issues/${number}/comments`, { method: "POST", token: tok, body: { body: input.body } });
      return;
    case "gitlab":
      await request(`${base}/projects/${encodeURIComponent(scope)}/merge_requests/${number}/notes`, {
        method: "POST",
        token: tok,
        body: { body: input.body },
      });
      return;
    case "forgejo":
      await request(`${base}/repos/${scope}/issues/${number}/comments`, { method: "POST", token: tok, body: { body: input.body } });
      return;
    case "azure":
    case "gitcafe":
    case "tanstack":
      throw new Error(`${input.provider} pull request comments are not supported yet`);
  }
}

// ---------------------------------------------------------------------------
// Merge / actions
// ---------------------------------------------------------------------------

/** Providers whose PR detail endpoint is `/repos/{scope}/pulls/{n}` and
 *  reports `head.sha`/`head.ref` - the head-moved guard reads that shape. */
const GITHUB_STYLE_PROVIDERS: PullRequestProvider[] = ["github", "forgejo", "gitcafe", "tanstack"];

/** Providers whose list cursor is a plain integer page offset. */
const OFFSET_PAGED = new Set<PullRequestProvider>(["github", "gitlab", "forgejo"]);

export async function mergePullRequest(input: PullRequestMergeInput): Promise<void> {
  const host = allowedHost(input.provider, input.host);
  const tok = await tokenOf(input.provider, host);
  const number = keyOf(input);
  const scope = repoScope(input);
  const base = apiBase(input.provider, host);

  // Head-moved guard (T3 parity: refuse merges if the PR changed since read).
  // GitHub-style detail endpoints only (detail beyond the summary is not
  // wired for the other providers yet); the merge arms below keep their own
  // provider-specific behavior.
  if (input.expectedHeadSha && GITHUB_STYLE_PROVIDERS.includes(input.provider)) {
    const raw = prSchema.parse(await request(`${base}/repos/${scope}/pulls/${number}`, { token: tok }));
    if (raw.head?.sha && raw.head.sha !== input.expectedHeadSha) {
      throw new Error("Pull request head moved since it was last read — re-read it before merging");
    }
  }

  switch (input.provider) {
    case "github": {
      const body: Record<string, unknown> = { merge_method: input.method ?? "merge" };
      await request(`${base}/repos/${scope}/pulls/${number}/merge`, { method: "PUT", token: tok, body });
      if (input.deleteSourceBranch) {
        const raw = prSchema.parse(await request(`${base}/repos/${scope}/pulls/${number}`, { token: tok }));
        // Fork-safe: only delete when the head ref lives in the SAME repo as
        // the PR (`owner:branch` in head.ref means the fork's repo) and the
        // branch is not a base-like name. Deleting `main` on the base repo
        // after a same-repo PR is never what the user means.
        const headRef = raw.head?.ref ?? "";
        if (
          headRef &&
          !headRef.includes(":") &&
          !["main", "master", "develop", "development", "trunk"].includes(headRef)
        ) {
          await request(`${base}/repos/${scope}/git/refs/heads/${encodeURIComponent(headRef)}`, {
            method: "DELETE",
            token: tok,
          }).catch(() => undefined);
        }
      }
      return;
    }
    case "gitlab": {
      const methodMap = { merge: "merge", squash: "squash", rebase: "rebase" } as const;
      const chosen = input.method ?? "merge";
      await request(`${base}/projects/${encodeURIComponent(scope)}/merge_requests/${number}/${methodMap[chosen]}`, {
        method: "PUT",
        token: tok,
        body: { should_remove_source_branch: input.deleteSourceBranch ?? false },
      });
      return;
    }
    case "azure": {
      const [org, project] = scope.split("/");
      const body: Record<string, unknown> = {};
      if (input.method === "squash") body.completionOptions = { mergeStrategy: "squash", deleteSourceBranch: input.deleteSourceBranch ?? false };
      if (input.method === "rebase") body.completionOptions = { mergeStrategy: "rebase", deleteSourceBranch: input.deleteSourceBranch ?? false };
      await request(`https://dev.azure.com/${org}/${project}/_apis/git/pullrequests/${number}?api-version=7.1`, {
        method: "PATCH",
        token: tok,
        body: { status: "completed", ...body },
      });
      return;
    }
    case "forgejo":
      await request(`${base}/repos/${scope}/pulls/${number}/merge`, {
        method: "POST",
        token: tok,
        body: { Do: input.method === "squash" ? "squash" : input.method === "rebase" ? "rebase" : "merge", delete_branch_after_merge: input.deleteSourceBranch ?? false },
      });
      return;
    case "gitcafe":
    case "tanstack":
      throw new Error(`${input.provider} pull request merging is not supported yet`);
  }
}

export async function pullRequestAction(input: PullRequestActionInput): Promise<void> {
  const host = allowedHost(input.provider, input.host);
  const tok = await tokenOf(input.provider, host);
  const number = keyOf(input);
  const scope = repoScope(input);
  const base = apiBase(input.provider, host);

  switch (input.provider) {
    case "github": {
      if (input.action === "ready") {
        await request(`${base}/repos/${scope}/pulls/${number}`, { method: "PATCH", token: tok, body: { draft: false } });
        return;
      }
      await request(`${base}/repos/${scope}/pulls/${number}`, {
        method: "PATCH",
        token: tok,
        body: { state: input.action === "close" ? "closed" : "open" },
      });
      return;
    }
    case "gitlab": {
      await request(`${base}/projects/${encodeURIComponent(scope)}/merge_requests/${number}`, {
        method: "PUT",
        token: tok,
        body: {
          state_event: input.action === "close" ? "close" : input.action === "reopen" ? "reopen" : undefined,
        },
      });
      return;
    }
    case "forgejo":
    case "azure":
    case "gitcafe":
    case "tanstack":
      throw new Error(`${input.provider} pull request actions are not supported yet`);
  }
}
