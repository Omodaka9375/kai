/** Multi-host pull request support (2026-12-28, T3 parity).
 *  Reuses the issues module's credential + transport plumbing: same token
 *  accounts (issue-tracker-<provider>[-<host>]), same SSRF-hardened
 *  ai_http_request proxy, same host normalization. PRs are a different
 *  resource on the same hosts, so the provider set is the Git-host subset. */
import type { IssueListInput, IssueProvider } from "@/modules/issues/types";

export type PullRequestProvider = Extract<
  IssueProvider,
  "github" | "gitlab" | "forgejo" | "azure" | "gitcafe" | "tanstack"
>;

export const PULL_REQUEST_PROVIDERS: readonly PullRequestProvider[] = [
  "github",
  "gitlab",
  "forgejo",
  "azure",
  "gitcafe",
  "tanstack",
];

export type PullRequestState = "open" | "closed" | "merged";
export type PullRequestListState = "open" | "closed" | "all";
export type MergeMethod = "merge" | "squash" | "rebase";

export interface PullRequestRef {
  provider: PullRequestProvider;
  repo: string;
  host?: string;
  /** `#123` on Git hosts, Azure pull request id. */
  key: string;
}

export interface PullRequestSummary {
  id: string;
  key: string;
  number: number;
  title: string;
  url: string;
  state: PullRequestState;
  isDraft: boolean;
  author?: string;
  sourceBranch: string;
  targetBranch: string;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestFile {
  path: string;
  additions: number;
  deletions: number;
  status: string;
}

export interface PullRequestReview {
  id: string;
  author?: string;
  state: string;
  body: string;
  submittedAt: string;
  url?: string;
}

export interface PullRequestComment {
  id: string;
  author?: string;
  body: string;
  createdAt: string;
}

export interface PullRequestChecks {
  /** Overall verdict: pass / fail / pending / none. */
  status: "pass" | "fail" | "pending" | "none";
  runs: Array<{ name: string; status: "pass" | "fail" | "pending"; url?: string }>;
}

export interface PullRequestDetail extends PullRequestSummary {
  body: string;
  mergeable: boolean;
  mergeState: string;
  headSha?: string;
  files: PullRequestFile[];
  reviews: PullRequestReview[];
  comments: PullRequestComment[];
  checks: PullRequestChecks;
}

export interface PullRequestListInput extends Omit<IssueListInput, "provider"> {
  provider: PullRequestProvider;
}

export interface PullRequestListPage {
  items: PullRequestSummary[];
  nextCursor: string | null;
}

export interface PullRequestCreateInput {
  provider: PullRequestProvider;
  repo: string;
  host?: string;
  title: string;
  body?: string;
  sourceBranch: string;
  targetBranch: string;
  draft?: boolean;
}

export interface PullRequestCommentInput extends PullRequestRef {
  body: string;
}

export interface PullRequestMergeInput extends PullRequestRef {
  /** Squash/rebase where supported; default merge. */
  method?: MergeMethod;
  /** Refuse the merge if the PR changed since last read (T3 parity guard). */
  expectedHeadSha?: string;
  /** Delete the source branch after merge where supported. */
  deleteSourceBranch?: boolean;
}

export interface PullRequestActionInput extends PullRequestRef {
  action: "close" | "reopen" | "ready";
}
