import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import type {
  IssueCandidates,
  IssueCommentInput,
  IssueCreateInput,
  IssueDetail,
  IssueListInput,
  IssueListPage,
  IssueProvider,
  IssueReactionInput,
  IssueStateInput,
  IssueSummary,
  IssueTemplatePage,
  IssueUpdateInput,
} from "./types";

const userSchema = z.looseObject({ login: z.string().optional(), username: z.string().optional(), displayName: z.string().optional(), display_name: z.string().optional(), name: z.string().optional() }).nullable().optional();
const issueSchema = z.looseObject({ id: z.union([z.string(), z.number()]).optional(), number: z.number().optional(), iid: z.number().optional(), identifier: z.string().optional(), title: z.string().optional(), name: z.string().optional(), html_url: z.string().optional(), web_url: z.string().optional(), url: z.string().optional(), state: z.string().optional(), stateCategory: z.string().optional(), body: z.string().optional().nullable(), description: z.string().optional().nullable(), updated_at: z.string().optional(), updatedAt: z.string().optional(), created_at: z.string().optional(), createdAt: z.string().optional(), creator: z.unknown().optional(), author: userSchema, assignee: userSchema, assignees: z.array(userSchema).optional(), labels: z.unknown().optional() });
const commentSchema = z.looseObject({ id: z.union([z.string(), z.number()]).optional(), body: z.string().optional(), description: z.string().optional(), created_at: z.string().optional(), user: userSchema, author: userSchema });

function actor(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const parsed = userSchema.safeParse(value);
  if (!parsed.success || !parsed.data) return undefined;
  return parsed.data.displayName || parsed.data.display_name || parsed.data.login || parsed.data.username || parsed.data.name || undefined;
}

function normalizeIssue(value: unknown): IssueSummary {
  const raw = issueSchema.parse(value);
  const id = String(raw.identifier ?? raw.id ?? raw.iid ?? raw.number ?? raw.title ?? "");
  const state = raw.stateCategory === "closed" || ["closed", "completed", "canceled", "duplicate", "resolved", "done"].includes(raw.state ?? "") ? "closed" : "open";
  const labels = Array.isArray(raw.labels) ? raw.labels.map((label) => typeof label === "string" ? label : actor(label) ?? "").filter(Boolean) : [];
  const assignees = Array.isArray(raw.assignees) ? raw.assignees.map(actor).filter((name): name is string => Boolean(name)) : [];
  return { id, key: raw.number || raw.iid ? `#${raw.number ?? raw.iid}` : id, title: raw.title ?? raw.name ?? "Untitled issue", url: raw.html_url ?? raw.web_url ?? "", state, author: actor(raw.author ?? raw.creator), assignees: [actor(raw.assignee), ...assignees].filter((name): name is string => Boolean(name)), labels, createdAt: raw.created_at ?? raw.createdAt ?? "", updatedAt: raw.updated_at ?? raw.updatedAt ?? "" };
}

function normalizeHost(host: string | undefined, provider: IssueProvider): string {
  const value = (host || "").trim().toLowerCase().replace(/\/$/, "");
  if (value && /[\r\n\0/@]/.test(value)) throw new Error("Invalid issue tracker host");
  if (!value) return provider === "forgejo" ? "codeberg.org" : provider === "gitlab" ? "gitlab.com" : provider === "github" ? "github.com" : "";
  return value;
}

function allowedUrl(provider: IssueProvider, host: string | undefined, path: string): string {
  const normalized = normalizeHost(host, provider);
  const publicHost = provider === "github" ? "github.com" : provider === "gitlab" ? "gitlab.com" : provider === "azure" ? "dev.azure.com" : provider === "linear" ? "linear.app" : provider === "jira" ? "atlassian.net" : provider === "tanstack" ? "source.tanstack.com" : provider === "gitcafe" ? "git.cafe" : "";
  if (normalized !== publicHost && !(provider === "jira" && normalized.endsWith(".atlassian.net")) && !(provider === "gitcafe" && ["git.cafe", "staging.git.cafe"].includes(normalized))) {
    throw new Error(`${provider} is not connected to this host`);
  }
  return `https://${normalized}${path.startsWith("/") ? path : `/${path}`}`;
}

async function request(url: string, options: { method?: string; token?: string; body?: unknown; contentType?: string; rawToken?: boolean } = {}): Promise<unknown> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "KAI" };
  if (options.token) headers.Authorization = options.rawToken ? options.token : `Bearer ${options.token}`;
  const encoded = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (encoded) headers["Content-Type"] = options.contentType ?? "application/json";
  const response = await invoke<{ status: number; body: number[] }>("ai_http_request", { url, method: options.method ?? "GET", headers, body: encoded ? Array.from(new TextEncoder().encode(encoded)) : undefined, allowPrivateNetwork: false });
  const text = new TextDecoder().decode(new Uint8Array(response.body));
  if (response.status < 200 || response.status >= 300) throw new Error(`Issue API returned HTTP ${response.status}`);
  return text ? JSON.parse(text) as unknown : null;
}

async function token(provider: IssueProvider, host?: string): Promise<string | undefined> {
  const normalized = normalizeHost(host, provider);
  return await invoke<string | null>("secrets_get", { service: "kai", account: `issue-tracker-${provider}${normalized ? `-${normalized}` : ""}` }) ?? undefined;
}

export async function saveIssueToken(provider: IssueProvider, value: string, host?: string) {
  const normalized = normalizeHost(host, provider);
  const account = `issue-tracker-${provider}${normalized ? `-${normalized}` : ""}`;
  if (!value.trim()) return invoke("secrets_delete", { service: "kai", account });
  return invoke("secrets_set", { service: "kai", account, password: value.trim() });
}

export function parseGitRemote(raw: string): { provider: IssueProvider; repo: string; host: string } | null {
  const value = raw.trim();
  const azure = value.match(/^https?:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)$/i);
  if (azure) return { provider: "azure", host: "dev.azure.com", repo: `${azure[1]}/${azure[2]}` };
  const match = value.match(/(?:git@|https?:\/\/|ssh:\/\/git@)(?:[^/@]+@)?([^/:]+)[:/]([^/]+\/.+?)(?:\.git)?\/?$/);
  if (!match) return null;
  const host = match[1].toLowerCase();
  const provider: IssueProvider = host === "github.com" ? "github" : host === "gitlab.com" || host.includes("gitlab") ? "gitlab" : host === "git.cafe" || host === "staging.git.cafe" ? "gitcafe" : host === "source.tanstack.com" ? "tanstack" : "forgejo";
  return { provider, repo: match[2].replace(/\.git$/, ""), host };
}

export async function detectIssueQuery(repoRoot: string): Promise<IssueListInput | null> {
  const remote = await invoke<string | null>("git_remote_url", { repoRoot, name: null, workspace: null });
  if (!remote) return null;
  const parsed = parseGitRemote(remote);
  return parsed ? { provider: parsed.provider, repo: parsed.repo, host: parsed.host } : null;
}

function repo(input: IssueListInput, expected: 2 | 3): string[] {
  const parts = input.repo.split("/").filter((part) => part && part !== "." && part !== "..");
  if (parts.length !== expected) throw new Error(`Invalid ${input.provider} repository scope`);
  return parts;
}

function keyOf(input: { key: string }): string {
  const key = input.key.replace(/^#/, "");
  if (!key) throw new Error("Issue key is required");
  return key;
}

async function githubRequest(input: IssueListInput, path: string, method = "GET", body?: unknown): Promise<unknown> {
  const [owner, name] = repo(input, 2);
  const host = normalizeHost(input.host, "github");
  const base = host === "github.com" ? "https://api.github.com" : allowedUrl("github", host, "/api/v3");
  const parsed = new URL(`${base}/repos/${owner}/${name}${path.startsWith("/") ? path : `/${path}`}`);
  return request(parsed.toString(), { method, body, token: await token("github", host) });
}

async function listGitHub(input: IssueListInput): Promise<IssueListPage> {
  const state = input.state && input.state !== "all" ? `state=${input.state}` : "";
  const data = await githubRequest(input, `/issues?per_page=${Math.min(input.limit ?? 50, 100)}&sort=updated&${state}`);
  return { items: z.array(issueSchema).parse(data).filter((issue) => issue.pull_request === undefined).map(normalizeIssue), nextCursor: null };
}

async function listGitLab(input: IssueListInput): Promise<IssueListPage> {
  const host = normalizeHost(input.host, "gitlab");
  const state = input.state && input.state !== "all" ? `&state=${input.state === "open" ? "opened" : input.state}` : "";
  const query = input.query ? `&search=${encodeURIComponent(input.query)}` : "";
  const data = await request(`${allowedUrl("gitlab", host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues?per_page=${Math.min(input.limit ?? 50, 100)}&order_by=updated_at${state}${query}`, { token: await token("gitlab", host) });
  const items = z.array(issueSchema).parse(data).map(normalizeIssue);
  return { items, nextCursor: items.length === Math.min(input.limit ?? 50, 100) ? "1" : null };
}

async function listForgejo(input: IssueListInput): Promise<IssueListPage> {
  const host = normalizeHost(input.host, "forgejo");
  const data = await request(`${allowedUrl("forgejo", host, "/api/v1")}/repos/${input.repo}/issues?type=issues&limit=${Math.min(input.limit ?? 50, 50)}&state=${input.state ?? "open"}`, { token: await token("forgejo", host) });
  const items = z.array(issueSchema).parse(data).filter((issue) => issue.pull_request === undefined).map(normalizeIssue);
  return { items, nextCursor: items.length === Math.min(input.limit ?? 50, 50) ? "1" : null };
}

async function linearRequest<T>(apiToken: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const response = z.object({ data: z.record(z.string(), z.unknown()).optional(), errors: z.array(z.object({ message: z.string() })).optional() }).parse(await request("https://api.linear.app/graphql", { method: "POST", token: apiToken, body: { query, variables }, rawToken: true }));
  if (response.errors?.length) throw new Error(response.errors[0]?.message ?? "Linear request failed");
  if (!response.data) throw new Error("Linear returned an invalid response");
  return response.data as T;
}

async function listLinear(input: IssueListInput): Promise<IssueListPage> {
  const apiToken = await token("linear");
  if (!apiToken) throw new Error("Connect a Linear API key first");
  const team = (input.team ?? input.repo).toUpperCase();
  const state = input.state === "open" ? { type: { nin: ["completed", "canceled", "duplicate"] } } : input.state === "closed" ? { type: { in: ["completed", "canceled", "duplicate"] } } : {};
  const result = await linearRequest<{ issues: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }>(apiToken, `query Issues($team: String!, $state: WorkflowStateFilter) { issues(first: 50, filter: { team: { key: { eq: $team } }, state: $state }, orderBy: updatedAt) { nodes { id identifier title url createdAt updatedAt state { name type } creator { displayName name } assignee { displayName name } labels { nodes { name } } } pageInfo { hasNextPage endCursor } } }`, { team, state });
  return { items: result.issues.nodes.map((node) => {
    const issue = issueSchema.extend({ state: z.object({ type: z.string().optional(), name: z.string().optional() }).nullable().optional() }).parse(node);
    const summary = normalizeIssue({ ...issue, state: issue.state?.type });
    const labels = issue.labels && typeof issue.labels === "object" ? z.object({ nodes: z.array(z.object({ name: z.string() })) }).parse(issue.labels).nodes.map((label) => label.name) : [];
    return { ...summary, labels };
  }), nextCursor: result.issues.pageInfo.hasNextPage ? result.issues.pageInfo.endCursor : null };
}

export async function listIssues(input: IssueListInput): Promise<IssueListPage> {
  if (input.provider === "linear") return listLinear(input);
  if (input.provider === "github") return listGitHub(input);
  if (input.provider === "gitlab") return listGitLab(input);
  if (input.provider === "forgejo") return listForgejo(input);
  throw new Error(`${input.provider} issue tracking is not available yet`);
}

export async function getIssue(input: IssueListInput & { key: string }): Promise<IssueDetail> {
  if (input.provider === "linear") {
    const apiToken = await token("linear");
    if (!apiToken) throw new Error("Connect a Linear API key first");
    const result = await linearRequest<{ issue: Record<string, unknown> }>(apiToken, `query Issue($key: String!) { issue(id: $key) { id identifier title url description createdAt updatedAt state { type } creator { displayName } labels { nodes { name } } comments(first: 50) { nodes { id body createdAt user { displayName } } } } }`, { key: keyOf(input) });
    const raw = result.issue;
    const state = z.object({ type: z.string() }).nullable().parse(raw.state);
    const comments = z.array(commentSchema).parse(z.object({ nodes: z.unknown() }).parse(raw.comments).nodes).map((comment) => ({ id: String(comment.id), body: comment.body ?? comment.description ?? "", createdAt: comment.created_at ?? "", author: actor(comment.user ?? comment.author) }));
    return { ...normalizeIssue({ ...raw, state: state?.type }), key: String(raw.identifier), body: String(raw.description ?? ""), comments, states: [], events: [], linkedPullRequests: [] };
  }
  if (input.provider === "github") {
    const number = keyOf(input);
    const [raw, comments] = await Promise.all([githubRequest(input, `/issues/${number}`), githubRequest(input, `/issues/${number}/comments`)]);
    const issue = issueSchema.parse(raw);
    return { ...normalizeIssue(issue), body: issue.body ?? "", comments: z.array(commentSchema).parse(comments).map((comment) => ({ id: String(comment.id), body: comment.body ?? "", createdAt: comment.created_at ?? "", author: actor(comment.user ?? comment.author) })), states: [], events: [], linkedPullRequests: [] };
  }
  if (input.provider === "gitlab" || input.provider === "forgejo") {
    const number = keyOf(input);
    const base = input.provider === "gitlab" ? `${allowedUrl("gitlab", input.host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues/${number}` : `${allowedUrl("forgejo", input.host, "/api/v1")}/repos/${input.repo}/issues/${number}`;
    const apiToken = await token(input.provider, input.host);
    const raw = issueSchema.parse(await request(base, { token: apiToken }));
    const comments = z.array(commentSchema).parse(await request(`${base}/comments`, { token: apiToken })).map((comment) => ({ id: String(comment.id), body: comment.body ?? comment.description ?? "", createdAt: comment.created_at ?? "", author: actor(comment.user ?? comment.author) }));
    return { ...normalizeIssue(raw), body: raw.body ?? raw.description ?? "", comments, states: [], events: [], linkedPullRequests: [] };
  }
  throw new Error(`${input.provider} issue details are not available yet`);
}

export async function createIssue(input: IssueCreateInput): Promise<IssueDetail> {
  if (input.provider === "github") {
    const created = issueSchema.parse(await githubRequest(input, "/issues", "POST", { title: input.title, body: input.body ?? "", ...(input.labels?.length ? { labels: input.labels } : {}), ...(input.assignees?.length ? { assignees: input.assignees } : {}) }));
    return getIssue({ ...input, key: String(created.number) });
  }
  if (input.provider === "linear") {
    const apiToken = await token("linear");
    if (!apiToken) throw new Error("Connect a Linear API key first");
    const team = (input.team ?? input.repo).toUpperCase();
    const teams = await linearRequest<{ teams: { nodes: { id: string }[] } }>(apiToken, `query Team($key: String!) { teams(filter: { key: { eq: $key } }, first: 1) { nodes { id } } }`, { key: team });
    const teamId = teams.teams.nodes[0]?.id;
    if (!teamId) throw new Error(`Linear team ${team} not found`);
    const created = await linearRequest<{ issueCreate: { issue: { identifier: string } } }>(apiToken, `mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { issue { identifier } } }`, { input: { teamId, title: input.title, description: input.body ?? "" } });
    return getIssue({ ...input, key: created.issueCreate.issue.identifier });
  }
  if (input.provider === "gitlab" || input.provider === "forgejo") {
    const base = input.provider === "gitlab" ? `${allowedUrl("gitlab", input.host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues` : `${allowedUrl("forgejo", input.host, "/api/v1")}/repos/${input.repo}/issues`;
    const created = issueSchema.parse(await request(base, { method: "POST", token: await token(input.provider, input.host), body: { title: input.title, ...(input.provider === "gitlab" ? { description: input.body ?? "" } : { body: input.body ?? "", labels: input.labels ?? [], assignees: input.assignees ?? [] }) } }));
    return getIssue({ ...input, key: String(created.iid ?? created.number ?? "") });
  }
  throw new Error(`Issue creation is not available for ${input.provider}`);
}

export async function updateIssue(input: IssueUpdateInput): Promise<IssueDetail> {
  if (input.provider === "github") return getIssue({ ...input, key: keyOf(input) });
  if (input.provider === "gitlab" || input.provider === "forgejo") {
    const base = input.provider === "gitlab" ? `${allowedUrl("gitlab", input.host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues/${keyOf(input)}` : `${allowedUrl("forgejo", input.host, "/api/v1")}/repos/${input.repo}/issues/${keyOf(input)}`;
    await request(base, { method: "PATCH", token: await token(input.provider, input.host), body: { ...(input.title !== undefined ? { title: input.title } : {}), ...(input.body !== undefined ? { ...(input.provider === "gitlab" ? { description: input.body } : { body: input.body }) } : {}), ...(input.assignees !== undefined ? { assignees: input.assignees } : {}) } });
    return getIssue({ ...input, key: keyOf(input) });
  }
  if (input.provider === "linear") {
    const apiToken = await token("linear");
    if (!apiToken) throw new Error("Connect a Linear API key first");
    await linearRequest(apiToken, `mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`, { id: keyOf(input), input: { ...(input.title !== undefined ? { title: input.title } : {}), ...(input.body !== undefined ? { description: input.body } : {}), ...(input.assignees !== undefined ? { assigneeId: input.assignees[0] ?? null } : {}) } });
    return getIssue({ ...input, key: keyOf(input) });
  }
  throw new Error(`Issue updates are not available for ${input.provider}`);
}

export async function commentOnIssue(input: IssueCommentInput): Promise<void> {
  if (input.provider === "github") {
    await githubRequest(input, `/issues/${keyOf(input)}/comments`, "POST", { body: input.body });
    return;
  }
  if (input.provider === "linear") {
    const apiToken = await token("linear");
    if (!apiToken) throw new Error("Connect a Linear API key first");
    const found = await linearRequest<{ issue: { id: string } | null }>(apiToken, `query Issue($key: String!) { issue(id: $key) { id } }`, { key: keyOf(input) });
    if (!found.issue) throw new Error("Linear issue not found");
    await linearRequest(apiToken, `mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id } } }`, { input: { issueId: found.issue.id, body: input.body } });
    return;
  }
  if (input.provider === "gitlab" || input.provider === "forgejo") {
    const base = input.provider === "gitlab" ? `${allowedUrl("gitlab", input.host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues/${keyOf(input)}` : `${allowedUrl("forgejo", input.host, "/api/v1")}/repos/${input.repo}/issues/${keyOf(input)}`;
    await request(`${base}/comments`, { method: "POST", token: await token(input.provider, input.host), body: { body: input.body } });
    return;
  }
  throw new Error(`Comments are not available for ${input.provider}`);
}

export async function setIssueState(input: IssueStateInput): Promise<IssueDetail> {
  const key = keyOf(input);
  if (input.provider === "github") {
    await githubRequest(input, `/issues/${key}`, "PATCH", { state: input.state === "open" ? "open" : "closed" });
    return getIssue({ ...input, key });
  }
  if (input.provider === "linear") {
    const apiToken = await token("linear");
    if (!apiToken) throw new Error("Connect a Linear API key first");
    const found = await linearRequest<{ issue: { id: string; identifier: string; team: { states: { nodes: Array<{ id: string; type: string; position: number }> } } } | null }>(apiToken, `query Issue($key: String!) { issue(id: $key) { id identifier team { id states(first: 100) { nodes { id type position } } } } }`, { key });
    if (!found.issue) throw new Error("Linear issue not found");
    const wanted = input.state === "closed" ? ["completed", "canceled"] : ["unstarted", "started"];
    const selected = [...found.issue.team.states.nodes].filter((state) => wanted.includes(state.type)).sort((a, b) => a.position - b.position)[0];
    if (!selected) throw new Error(`Linear team has no ${input.state} state`);
    await linearRequest(apiToken, `mutation State($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`, { id: found.issue.identifier, stateId: selected.id });
    return getIssue({ ...input, key });
  }
  if (input.provider === "gitlab" || input.provider === "forgejo") {
    const base = input.provider === "gitlab" ? `${allowedUrl("gitlab", input.host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues/${key}` : `${allowedUrl("forgejo", input.host, "/api/v1")}/repos/${input.repo}/issues/${key}`;
    await request(base, { method: "PATCH", token: await token(input.provider, input.host), body: input.provider === "gitlab" ? { state_event: input.state === "closed" ? "close" : "reopen" } : { state: input.state } });
    return getIssue({ ...input, key });
  }
  throw new Error(`State changes are not available for ${input.provider}`);
}

export async function setIssueReaction(input: IssueReactionInput): Promise<void> {
  const key = keyOf(input);
  if (input.provider === "github") {
    const content = input.content === "thumbs-up" ? "+1" : input.content === "thumbs-down" ? "-1" : input.content;
    await githubRequest(input, `/issues/${key}/reactions`, "POST", { content });
    return;
  }
  if (input.provider === "linear") {
    const apiToken = await token("linear");
    if (!apiToken) throw new Error("Connect a Linear API key first");
    const found = await linearRequest<{ issue: { id: string } | null }>(apiToken, `query Issue($key: String!) { issue(id: $key) { id } }`, { key });
    if (!found.issue) throw new Error("Linear issue not found");
    await linearRequest(apiToken, `mutation Reaction($input: ReactionCreateInput!) { reactionCreate(input: $input) { commentReactionCreate { success } } }`, { input: { issueId: found.issue.id, emoji: input.content } });
    return;
  }
  throw new Error(`Reactions are not available for ${input.provider}`);
}

export async function listTemplates(input: IssueListInput): Promise<IssueTemplatePage> {
  if (input.provider === "linear") {
    const apiToken = await token("linear");
    if (!apiToken) throw new Error("Connect a Linear API key first");
    const team = (input.team ?? input.repo).toUpperCase();
    const result = await linearRequest<{ teams: { nodes: Array<{ templates: { nodes: Array<Record<string, unknown>> } }> } }>(apiToken, `query Team($key: String!) { teams(filter: { key: { eq: $key } }, first: 1) { nodes { templates { nodes { id name description content type hasFormFields templateData } } } } }`, { key: team });
    return { templates: result.teams.nodes.flatMap((team) => team.templates.nodes).map((template) => ({ key: String(template.id), name: String(template.name ?? "Template"), externalUrl: `https://linear.app/team/${team}/new?template=${String(template.id)}` })), blankIssuesEnabled: true };
  }
  throw new Error(`Issue templates are not available for ${input.provider}`);
}

export async function listCandidates(input: IssueListInput): Promise<IssueCandidates> {
  if (input.provider === "linear") {
    const apiToken = await token("linear");
    if (!apiToken) throw new Error("Connect a Linear API key first");
    const team = (input.team ?? input.repo).toUpperCase();
    const result = await linearRequest<{ teams: { nodes: Array<{ labels: { nodes: Array<{ name: string; color?: string; description?: string }> }; issueLabels: { nodes: Array<{ name: string; color?: string; description?: string }> }; members: { nodes: Array<{ id: string; displayName?: string; name?: string; email?: string }> } }> } }>(apiToken, `query Team($key: String!) { teams(filter: { key: { eq: $key } }, first: 1) { nodes { labels(first: 250) { nodes { name color description } } issueLabels(first: 250) { nodes { name color description } } members(first: 250) { nodes { id displayName name email } } } } }`, { key: team });
    const labels = [...result.teams.nodes[0].labels.nodes, ...result.teams.nodes[0].issueLabels.nodes];
    return { labels, assignees: result.teams.nodes[0].members.nodes.map((member) => ({ id: member.id, login: member.displayName ?? member.name ?? member.email ?? "" })), truncated: false };
  }
  throw new Error(`Issue candidates are not available for ${input.provider}`);
}

export type { IssueDetail, IssueListInput, IssueProvider, IssueSummary };
