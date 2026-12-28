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

export { normalizeHost, parsePage } from "./apiInternal";
import { normalizeHost, parsePage } from "./apiInternal";

function allowedUrl(provider: IssueProvider, host: string | undefined, path: string): string {
  const normalized = normalizeHost(host, provider);
  const publicHost = provider === "github" ? "github.com" : provider === "gitlab" ? "gitlab.com" : provider === "forgejo" ? "codeberg.org" : provider === "azure" ? "dev.azure.com" : provider === "linear" ? "linear.app" : provider === "jira" ? "atlassian.net" : provider === "tanstack" ? "source.tanstack.com" : provider === "gitcafe" ? "git.cafe" : "";
  const allowed = normalized === publicHost
    || (provider === "jira" && normalized.endsWith(".atlassian.net"))
    || (provider === "gitcafe" && ["git.cafe", "staging.git.cafe", ""].includes(normalized))
    || (provider === "tanstack" && ["source.tanstack.com", ""].includes(normalized));
  if (!allowed) {
    throw new Error(`${provider} is not connected to this host`);
  }
  return `https://${normalized || publicHost}${path.startsWith("/") ? path : `/${path}`}`;
}

async function request(url: string, options: { method?: string; token?: string; body?: unknown; contentType?: string; rawToken?: boolean; basic?: string } = {}): Promise<unknown> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "KAI" };
  if (options.basic) headers.Authorization = `Basic ${options.basic}`;
  else if (options.token) headers.Authorization = options.rawToken ? options.token : `Bearer ${options.token}`;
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

/** Basic-auth header value from user:password. */
function basicOf(user: string, password: string): string {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Jira stores a JSON credential {token, email} in the keychain account. */
async function jiraCredential(site: string): Promise<string | undefined> {
  const normalized = normalizeHost(site, "jira");
  const raw = await invoke<string | null>("secrets_get", { service: "kai", account: `issue-tracker-jira${normalized ? `-${normalized}` : ""}` });
  if (!raw) return undefined;
  const parsed = z.object({ token: z.string(), email: z.string() }).safeParse(JSON.parse(raw));
  return parsed.success ? basicOf(parsed.data.email, parsed.data.token) : undefined;
}

export async function saveIssueToken(provider: IssueProvider, value: string, host?: string, email?: string) {
  const normalized = normalizeHost(host, provider);
  const account = `issue-tracker-${provider}${normalized ? `-${normalized}` : ""}`;
  if (!value.trim()) return invoke("secrets_delete", { service: "kai", account });
  const password = provider === "jira" ? JSON.stringify({ token: value.trim(), email: (email ?? "").trim() }) : value.trim();
  return invoke("secrets_set", { service: "kai", account, password });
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
  const key = input.key.trim().replace(/^#/, "");
  if (!key) throw new Error("Issue key is required");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(key)) throw new Error("Invalid issue key");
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
  const perPage = Math.min(input.limit ?? 50, 100);
  const page = parsePage(input.cursor);
  const query = input.query?.trim();
  let raw: z.infer<typeof issueSchema>[];
  if (query) {
    const [owner, name] = repo(input, 2);
    const host = normalizeHost(input.host, "github");
    const base = host === "github.com" ? "https://api.github.com" : allowedUrl("github", host, "/api/v3");
    const q = `repo:${owner}/${name} is:issue${input.state && input.state !== "all" ? ` is:${input.state}` : ""} ${query}`;
    const data = await request(`${base}/search/issues?q=${encodeURIComponent(q)}&per_page=${perPage}&page=${page}`, { token: await token("github", host) });
    raw = z.object({ items: z.array(issueSchema) }).parse(data).items;
  } else {
    const data = await githubRequest(input, `/issues?per_page=${perPage}&page=${page}&sort=updated&${state}`);
    raw = z.array(issueSchema).parse(data);
  }
  const items = raw.filter((issue) => issue.pull_request === undefined).map(normalizeIssue);
  return { items, nextCursor: raw.length === perPage ? String(page + 1) : null };
}

async function listGitLab(input: IssueListInput): Promise<IssueListPage> {
  const host = normalizeHost(input.host, "gitlab");
  const state = input.state && input.state !== "all" ? `&state=${input.state === "open" ? "opened" : input.state}` : "";
  const query = input.query ? `&search=${encodeURIComponent(input.query)}` : "";
  const perPage = Math.min(input.limit ?? 50, 100);
  const page = parsePage(input.cursor);
  const data = await request(`${allowedUrl("gitlab", host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues?per_page=${perPage}&page=${page}&order_by=updated_at${state}${query}`, { token: await token("gitlab", host) });
  const items = z.array(issueSchema).parse(data).map(normalizeIssue);
  return { items, nextCursor: items.length === perPage ? String(page + 1) : null };
}

async function listForgejo(input: IssueListInput): Promise<IssueListPage> {
  const host = normalizeHost(input.host, "forgejo");
  const limit = Math.min(input.limit ?? 50, 50);
  const page = parsePage(input.cursor);
  const data = await request(`${allowedUrl("forgejo", host, "/api/v1")}/repos/${input.repo}/issues?type=issues&limit=${limit}&page=${page}&state=${input.state ?? "open"}`, { token: await token("forgejo", host) });
  const raw = z.array(issueSchema).parse(data);
  const items = raw.filter((issue) => issue.pull_request === undefined).map(normalizeIssue);
  return { items, nextCursor: raw.length === limit ? String(page + 1) : null };
}

/** ── Azure DevOps (work items). Scope is `organization/project`. PAT auth is Basic. ── */

const AZURE_STATES = ["New", "Approved", "Committed", "Active", "Resolved", "Closed", "Removed", "Done", "Cut"];

function azureScope(input: IssueListInput): { organization: string; project: string } {
  const parts = repo(input, 2);
  if (parts.some((part) => !/^[\w.-]+(?: [ \w.-]+)?$/.test(part))) throw new Error("Invalid Azure DevOps organization/project scope");
  return { organization: parts[0], project: parts[1] };
}

function azureDate(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d+([Zz+].*)$/, "$1$2");
}

function azureIssue(raw: Record<string, unknown>, input: IssueListInput): IssueSummary {
  const fields = z.record(z.string(), z.unknown()).catch({}).parse(raw.fields);
  const id = z.union([z.string(), z.number()]).catch("").parse(raw.id);
  const identity = (value: unknown): { displayName?: string } | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const parsed = z.object({ displayName: z.string().optional() }).safeParse(value);
    return parsed.success ? parsed.data : undefined;
  };
  const state = z.string().catch("New").parse(fields["System.State"] ?? "New");
  const closed = ["Resolved", "Closed", "Removed", "Done", "Cut"].includes(state);
  const tags = z.string().catch("").parse(fields["System.Tags"] ?? "");
  const assignee = identity(fields["System.AssignedTo"])?.displayName;
  const author = identity(fields["System.CreatedBy"])?.displayName;
  const project = z.string().catch("").parse(fields["System.TeamProject"] ?? "");
  const organization = azureScope(input).organization;
  return {
    id: String(id),
    key: String(id),
    title: z.string().catch("Untitled work item").parse(fields["System.Title"] ?? ""),
    url: `https://dev.azure.com/${organization}/${project}/_workitems/edit/${id}`,
    state: closed ? "closed" : "open",
    author,
    assignees: assignee ? [assignee] : [],
    labels: tags.split("; ").filter(Boolean),
    createdAt: azureDate(fields["System.CreatedDate"]),
    updatedAt: azureDate(fields["System.ChangedDate"]),
  };
}

async function azureRequest(input: IssueListInput, path: string, method = "GET", body?: unknown, contentType?: string): Promise<unknown> {
  const { organization, project } = azureScope(input);
  const pat = await token("azure", "dev.azure.com");
  if (!pat) throw new Error("Connect an Azure DevOps personal access token first");
  return request(`https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/_apis/wit/${path}${path.includes("?") ? "&" : "?"}api-version=7.1`, { method, body, contentType, basic: basicOf("", pat) });
}

  const azureQuoted = (value: string): string => `'${value.replace(/'/g, "''")}'`;

async function listAzure(input: IssueListInput): Promise<IssueListPage> {
  const stateClause = input.state === "open" ? ` AND [System.State] NOT IN (${AZURE_STATES.filter((state) => ["Resolved", "Closed", "Removed", "Done", "Cut"].includes(state)).map(azureQuoted).join(", ")})` : input.state === "closed" ? ` AND [System.State] IN (${["Resolved", "Closed", "Removed", "Done", "Cut"].map(azureQuoted).join(", ")})` : "";
  const typeClause = " AND [System.WorkItemType] IN ('Issue', 'Bug', 'Task')";
  const textClause = input.query?.trim() ? ` AND ([System.Title] CONTAINS ${azureQuoted(input.query.trim())} OR [System.Description] CONTAINS ${azureQuoted(input.query.trim())})` : "";
  // Keyset cursor: `<changedDate>|<id>` of the last row handed over, from the previous page.
  let cursorClause = "";
  if (input.cursor) {
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\|(\d+)$/.exec(input.cursor);
    if (!match) throw new Error("Invalid pagination cursor");
    cursorClause = ` AND ([System.ChangedDate] < ${azureQuoted(match[1]!)} OR ([System.ChangedDate] = ${azureQuoted(match[1]!)} AND [System.Id] < ${match[2]!}))`;
  }
  const query = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = ${azureQuoted(azureScope(input).project)}${stateClause}${typeClause}${textClause}${cursorClause} ORDER BY [System.ChangedDate] DESC, [System.Id] DESC`;
  const limit = Math.min(input.limit ?? 50, 100);
  const wiql = z.object({ workItems: z.array(z.object({ id: z.union([z.string(), z.number()]) })) }).parse(await azureRequest(input, `wiql?$top=${limit + 1}`, "POST", { query }));
  const ids = wiql.workItems.map((item) => Number(item.id)).slice(0, limit);
  if (ids.length === 0) return { items: [], nextCursor: null };
  const fields = ["System.Id", "System.Title", "System.State", "System.CreatedDate", "System.ChangedDate", "System.CreatedBy", "System.AssignedTo", "System.Tags", "System.TeamProject"];
  const hydrated = z.array(z.record(z.string(), z.unknown())).parse(await azureRequest(input, "workitemsbatch", "POST", { ids, fields }));
  const byId = new Map(hydrated.map((raw) => [String(raw.id), raw]));
  const ordered = ids.map((id) => byId.get(String(id))).filter((raw): raw is Record<string, unknown> => raw !== undefined);
  const items = ordered.map((raw) => azureIssue(raw, input));
  const more = wiql.workItems.length > limit;
  const lastRaw = ordered[ordered.length - 1];
  const last = items[items.length - 1];
  const rawDate = (lastRaw?.fields as Record<string, unknown> | undefined)?.["System.ChangedDate"];
  const lastDate = typeof rawDate === "string" ? rawDate.trim() : "";
  return { items, nextCursor: more && last && lastDate ? `${lastDate}|${last.id}` : null };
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
  const result = await linearRequest<{ issues: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }>(apiToken, `query Issues($team: String!, $state: WorkflowStateFilter, $first: Int!, $after: String) { issues(first: $first, after: $after, filter: { team: { key: { eq: $team } }, state: $state }, orderBy: updatedAt) { nodes { id identifier title url createdAt updatedAt state { name type } creator { displayName name } assignee { displayName name } labels { nodes { name } } } pageInfo { hasNextPage endCursor } } }`, { team, state, first: Math.min(input.limit ?? 50, 100), after: input.cursor ?? null });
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
  if (input.provider === "azure") return listAzure(input);
  if (input.provider === "jira") return listJira(input);
  if (input.provider === "gitcafe") return listGitCafe(input);
  if (input.provider === "tanstack") return listTanStack(input);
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
    const encoded = encodeURIComponent(number);
    const [raw, comments] = await Promise.all([githubRequest(input, `/issues/${encoded}`), githubRequest(input, `/issues/${encoded}/comments`)]);
    const issue = issueSchema.parse(raw);
    return { ...normalizeIssue(issue), body: issue.body ?? "", comments: z.array(commentSchema).parse(comments).map((comment) => ({ id: String(comment.id), body: comment.body ?? "", createdAt: comment.created_at ?? "", author: actor(comment.user ?? comment.author) })), states: [], events: [], linkedPullRequests: [] };
  }
  if (input.provider === "gitlab" || input.provider === "forgejo") {
    const number = keyOf(input);
    const base = input.provider === "gitlab" ? `${allowedUrl("gitlab", input.host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues/${encodeURIComponent(number)}` : `${allowedUrl("forgejo", input.host, "/api/v1")}/repos/${input.repo}/issues/${encodeURIComponent(number)}`;
    const apiToken = await token(input.provider, input.host);
    const raw = issueSchema.parse(await request(base, { token: apiToken }));
    const comments = z.array(commentSchema).parse(await request(`${base}/comments`, { token: apiToken })).map((comment) => ({ id: String(comment.id), body: comment.body ?? comment.description ?? "", createdAt: comment.created_at ?? "", author: actor(comment.user ?? comment.author) }));
    return { ...normalizeIssue(raw), body: raw.body ?? raw.description ?? "", comments, states: [], events: [], linkedPullRequests: [] };
  }
  if (input.provider === "azure") return getAzureIssue(input);
  if (input.provider === "jira") return getJiraIssue(input);
  if (input.provider === "gitcafe") return getGitCafeIssue(input);
  if (input.provider === "tanstack") return getTanStackIssue(input);
  throw new Error(`${input.provider} issue details are not available yet`);
}

async function getAzureIssue(input: IssueListInput & { key: string }): Promise<IssueDetail> {
  const key = keyOf(input);
  const raw = z.record(z.string(), z.unknown()).parse(await azureRequest(input, `workitems/${encodeURIComponent(key)}?$expand=fields`));
  const comments = z.object({ comments: z.array(z.record(z.string(), z.unknown())) }).catch({ comments: [] }).parse(await azureRequest(input, `workitems/${encodeURIComponent(key)}/comments?$top=100`).catch(() => ({ comments: [] })));
  const mapped = comments.comments.map((entry) => ({ id: String(z.union([z.string(), z.number()]).catch("").parse(entry.id)), body: z.string().catch("").parse(entry.text), createdAt: azureDate(entry.createdDate), author: z.record(z.string(), z.unknown()).catch({}).parse(entry.createdBy).displayName as string | undefined }));
  return { ...azureIssue(raw, input), body: z.string().catch("").parse(z.record(z.string(), z.unknown()).catch({}).parse(z.record(z.string(), z.unknown()).catch({}).parse(raw.fields)["System.Description"] ?? "")), comments: mapped, states: AZURE_STATES.map((name) => ({ name, category: ["Resolved", "Closed", "Removed", "Done", "Cut"].includes(name) ? "closed" as const : "open" as const })), events: [], linkedPullRequests: [] };
}

/** ── Jira (Cloud REST v3). Scope is a project key; Basic auth with email+token. ── */

function jiraSite(input: IssueListInput): string {
  const site = normalizeHost(input.site ?? input.host, "jira");
  if (!site.endsWith(".atlassian.net")) throw new Error("A Jira site is `<name>.atlassian.net`");
  return site;
}

function jiraBase(input: IssueListInput): string {
  return `https://${jiraSite(input)}/rest/api/3`;
}

async function jiraRequest(input: IssueListInput, path: string, method = "GET", body?: unknown): Promise<unknown> {
  const basic = await jiraCredential(jiraSite(input));
  if (!basic) throw new Error("Connect a Jira API token (site + account email) first");
  return request(`${jiraBase(input)}${path}`, { method, body, basic });
}

function jiraFields(raw: Record<string, unknown>, input: IssueListInput): IssueSummary {
  const fields = z.record(z.string(), z.unknown()).catch({}).parse(raw.fields);
  const status = z.object({ name: z.string(), statusCategory: z.object({ key: z.string() }).optional() }).catch({ name: "Open" }).parse(fields.status);
  const identity = (value: unknown): { displayName?: string; accountId?: string } | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const parsed = z.object({ displayName: z.string().optional(), accountId: z.string().optional() }).safeParse(value);
    return parsed.success ? parsed.data : undefined;
  };
  const closed = status.statusCategory?.key === "done";
  return {
    id: z.string().catch("").parse(raw.key),
    key: z.string().catch("").parse(raw.key),
    title: z.string().catch("Untitled issue").parse(fields.summary),
    url: `https://${jiraSiteOf(input)}/browse/${z.string().catch("").parse(raw.key)}`,
    state: closed ? "closed" : "open",
    author: identity(fields.reporter)?.displayName,
    assignees: identity(fields.assignee)?.displayName ? [identity(fields.assignee)!.displayName!] : [],
    labels: z.array(z.string()).catch([]).parse(fields.labels),
    createdAt: z.string().catch("").parse(fields.created),
    updatedAt: z.string().catch("").parse(fields.updated),
  };
}

function jiraSiteOf(input: IssueListInput): string {
  return jiraSite(input);
}

async function listJira(input: IssueListInput): Promise<IssueListPage> {
  const project = input.team ?? input.repo;
  if (!project.trim()) throw new Error("A Jira project key is required");
  const stateClause = input.state === "open" ? ' AND statusCategory != Done' : input.state === "closed" ? ' AND statusCategory = Done' : "";
  const queryClause = input.query?.trim() ? ` AND text ~ ${JSON.stringify(input.query.trim())}` : "";
  const jql = `project = ${JSON.stringify(project.trim())}${stateClause}${queryClause} ORDER BY updated DESC`;
  const result = z.object({ issues: z.array(z.record(z.string(), z.unknown())), nextPageToken: z.string().nullish() }).parse(await jiraRequest(input, "/search/jql", "POST", { jql, maxResults: Math.min(input.limit ?? 50, 100), ...(input.cursor ? { nextPageToken: input.cursor } : {}), fields: ["summary", "status", "reporter", "assignee", "labels", "created", "updated"] }));
  return { items: result.issues.map((entry) => jiraFields(entry, input)), nextCursor: result.nextPageToken ?? null };
}

async function getJiraIssue(input: IssueListInput & { key: string }): Promise<IssueDetail> {
  const key = keyOf(input);
  const raw = z.record(z.string(), z.unknown()).parse(await jiraRequest(input, `/issue/${encodeURIComponent(key)}?fields=summary,description,status,reporter,assignee,labels,created,updated,comment&expand=transitions`));
  const fields = z.record(z.string(), z.unknown()).catch({}).parse(raw.fields);
  const commentPage = z.object({ comments: z.array(z.record(z.string(), z.unknown())) }).catch({ comments: [] }).parse(fields.comment);
  const comments = commentPage.comments.map((entry) => {
    const body = z.object({ content: z.array(z.record(z.string(), z.unknown())) }).catch({ content: [] }).parse(entry.body);
    const text = body.content.map((block) => {
      const inner = z.array(z.record(z.string(), z.unknown())).catch([]).parse(block.content);
      return inner.map((node) => z.string().catch("").parse(node.text)).join("");
    }).join("\n");
    return { id: String(z.union([z.string(), z.number()]).catch("").parse(entry.id)), body: text, createdAt: z.string().catch("").parse(entry.created), author: z.string().catch("").parse(z.record(z.string(), z.unknown()).catch({}).parse(entry.author).displayName ?? "") || undefined };
  });
  const summary = jiraFields(raw, input);
  const description = fields.description ? z.object({ content: z.array(z.record(z.string(), z.unknown())) }).catch({ content: [] }).parse(fields.description).content.map((block) => {
    const inner = z.array(z.record(z.string(), z.unknown())).catch([]).parse(block.content);
    return inner.map((node) => z.string().catch("").parse(node.text)).join("");
  }).join("\n") : "";
  return { ...summary, body: description, comments, states: [], events: [], linkedPullRequests: [] };
}

/** ── GitCafe (read-only issues). ── */

async function listGitCafe(input: IssueListInput): Promise<IssueListPage> {
  const host = normalizeHost(input.host, "gitcafe");
  const params = new URLSearchParams({ limit: String(Math.min(input.limit ?? 50, 100)), sort: input.sort === "created" ? "created" : "updated", direction: "desc" });
  if (input.state !== "all") params.set("statuses", input.state ?? "open");
  if (input.query?.trim()) params.set("q", input.query.trim());
  const data = z.object({ items: z.array(z.unknown()), next: z.string().nullable() }).parse(await request(`${allowedUrl("gitcafe", host, "/api")}/repos/${input.repo}/issues/?${params}`, { token: await token("gitcafe", host) }));
  return { items: data.items.map(normalizeIssue), nextCursor: data.next };
}

async function getGitCafeIssue(input: IssueListInput & { key: string }): Promise<IssueDetail> {
  const host = normalizeHost(input.host, "gitcafe");
  const key = keyOf(input);
  const raw = issueSchema.parse(await request(`${allowedUrl("gitcafe", host, "/api")}/repos/${input.repo}/issues/${encodeURIComponent(key)}`, { token: await token("gitcafe", host) }));
  const comments = z.array(commentSchema).parse(await request(`${allowedUrl("gitcafe", host, "/api")}/repos/${input.repo}/issues/${encodeURIComponent(key)}/comments/?limit=100`, { token: await token("gitcafe", host) })).map((comment) => ({ id: String(comment.id), body: comment.body ?? "", createdAt: comment.created_at ?? "", author: actor(comment.user ?? comment.author) }));
  return { ...normalizeIssue(raw), body: raw.body ?? raw.description ?? "", comments, states: [], events: [], linkedPullRequests: [] };
}

/** ── TanStack Source. ── */

async function listTanStack(input: IssueListInput): Promise<IssueListPage> {
  const params = new URLSearchParams();
  if (input.state && input.state !== "all") params.set("state", input.state);
  if (input.query?.trim()) params.set("query", input.query.trim());
  if (input.labels?.length) params.set("label", input.labels[0]);
  if (input.assignee) params.set("assignee", input.assignee);
  const data = z.object({ items: z.array(z.unknown()), next: z.string().nullable() }).parse(await request(`${allowedUrl("tanstack", input.host, "/api/v1")}/repos/${input.repo}/issues?${params}`, { token: await token("tanstack") }));
  return { items: data.items.map(normalizeIssue), nextCursor: data.next };
}

async function getTanStackIssue(input: IssueListInput & { key: string }): Promise<IssueDetail> {
  const key = keyOf(input);
  const raw = issueSchema.parse(await request(`${allowedUrl("tanstack", input.host, "/api/v1")}/repos/${input.repo}/issues/${encodeURIComponent(key)}`, { token: await token("tanstack") }));
  return { ...normalizeIssue(raw), body: raw.body ?? raw.description ?? "", comments: [], states: [], events: [], linkedPullRequests: [] };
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
  if (input.provider === "azure") {
    const patch = [{ op: "add", path: "/fields/System.Title", value: input.title }, ...(input.body?.trim() ? [{ op: "add", path: "/fields/System.Description", value: input.body }] : []), ...(input.labels?.length ? [{ op: "add", path: "/fields/System.Tags", value: input.labels.join("; ") }] : [])];
    const created = z.object({ id: z.union([z.string(), z.number()]) }).parse(await azureRequest(input, "workitems/$Issue", "POST", patch, "application/json-patch+json"));
    return getIssue({ ...input, key: String(created.id) });
  }
  if (input.provider === "jira") {
    const project = (input.team ?? input.repo).trim();    if (!project) throw new Error("A Jira project key is required");
    const created = z.object({ key: z.string() }).parse(await jiraRequest(input, "/issue", "POST", { fields: { project: { key: project }, issuetype: { name: "Task" }, summary: input.title, ...(input.body?.trim() ? { description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: input.body }] }] } } : {}), ...(input.labels?.length ? { labels: input.labels } : {}) } }));
    return getIssue({ ...input, key: created.key });
  }
  if (input.provider === "tanstack") {
    const created = z.object({ number: z.union([z.string(), z.number()]) }).parse(await request(`${allowedUrl("tanstack", input.host, "/api/v1")}/repos/${input.repo}/issues`, { method: "POST", token: await token("tanstack"), body: { title: input.title, ...(input.body?.trim() ? { body: input.body } : {}) } }));
    const key = String(created.number);
    if (input.labels?.length) await request(`${allowedUrl("tanstack", input.host, "/api/v1")}/repos/${input.repo}/issues/${encodeURIComponent(key)}/labels`, { method: "PUT", token: await token("tanstack"), body: { labels: input.labels } });
    if (input.assignees?.length) await request(`${allowedUrl("tanstack", input.host, "/api/v1")}/repos/${input.repo}/issues/${encodeURIComponent(key)}/assignees`, { method: "PUT", token: await token("tanstack"), body: { assignees: input.assignees } });
    return getIssue({ ...input, key });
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
  if (input.provider === "azure") {
    await azureRequest(input, `workitems/${keyOf(input)}/comments`, "POST", { text: input.body });
    return;
  }
  if (input.provider === "jira") {
    await jiraRequest(input, `/issue/${encodeURIComponent(keyOf(input))}/comment`, "POST", { body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: input.body }] }] }, ...(input.internal ? { properties: [{ key: "sd.public.comment", value: { internal: true } }] } : {}) });
    return;
  }
  if (input.provider === "tanstack") {
    await request(`${allowedUrl("tanstack", input.host, "/api/v1")}/repos/${input.repo}/issues/${keyOf(input)}/comments`, { method: "POST", token: await token("tanstack"), body: { body: input.body } });
    return;
  }
  throw new Error(`Comments are not available for ${input.provider}`);
}

export async function setIssueState(input: IssueStateInput): Promise<IssueDetail> {
  const key = keyOf(input);
  if (input.provider === "github") {
    await githubRequest(input, `/issues/${encodeURIComponent(key)}`, "PATCH", { state: input.state === "open" ? "open" : "closed" });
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
    const base = input.provider === "gitlab" ? `${allowedUrl("gitlab", input.host, "/api/v4")}/projects/${encodeURIComponent(input.repo)}/issues/${encodeURIComponent(key)}` : `${allowedUrl("forgejo", input.host, "/api/v1")}/repos/${input.repo}/issues/${encodeURIComponent(key)}`;
    await request(base, { method: "PATCH", token: await token(input.provider, input.host), body: input.provider === "gitlab" ? { state_event: input.state === "closed" ? "close" : "reopen" } : { state: input.state } });
    return getIssue({ ...input, key });
  }
  if (input.provider === "azure") {
    const state = input.state === "closed" ? "Closed" : "Active";
    await azureRequest(input, `workitems/${key}`, "PATCH", [{ op: "replace", path: "/fields/System.State", value: state }], "application/json-patch+json");
    return getIssue({ ...input, key });
  }
  if (input.provider === "jira") {
    const transitions = z.object({ transitions: z.array(z.object({ id: z.string(), name: z.string(), to: z.object({ statusCategory: z.object({ key: z.string() }) }).optional() })) }).catch({ transitions: [] }).parse(await jiraRequest(input, `/issue/${encodeURIComponent(key)}/transitions`));
    const wanted = transitions.transitions.find((transition) => (input.state === "closed" ? transition.to?.statusCategory?.key === "done" : transition.to?.statusCategory?.key !== "done" && transition.to?.statusCategory?.key !== undefined));
    if (!wanted) throw new Error(`Jira has no transition to ${input.state}`);
    await jiraRequest(input, `/issue/${encodeURIComponent(key)}/transitions`, "POST", { transition: { id: wanted.id } });
    return getIssue({ ...input, key });
  }
  if (input.provider === "tanstack") {
    await request(`${allowedUrl("tanstack", input.host, "/api/v1")}/repos/${input.repo}/issues/${encodeURIComponent(key)}`, { method: "PATCH", token: await token("tanstack"), body: { state: input.state } });
    return getIssue({ ...input, key });
  }
  throw new Error(`State changes are not available for ${input.provider}`);
}

export async function setIssueReaction(input: IssueReactionInput): Promise<void> {
  const key = keyOf(input);
  if (input.provider === "github") {
    const content = input.content === "thumbs-up" ? "+1" : input.content === "thumbs-down" ? "-1" : input.content;
    await githubRequest(input, `/issues/${encodeURIComponent(key)}/reactions`, "POST", { content });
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
