export const ISSUE_PROVIDERS = ["github", "gitlab", "forgejo", "azure", "linear", "jira", "gitcafe", "tanstack"] as const;
export type IssueProvider = (typeof ISSUE_PROVIDERS)[number];
export type IssueState = "open" | "closed";
export type IssueListState = "open" | "closed" | "all";

export interface IssueSummary {
  id: string;
  key: string;
  title: string;
  url: string;
  state: IssueState;
  author?: string;
  assignees: string[];
  labels: string[];
  createdAt: string;
  updatedAt: string;
}

export interface IssueComment {
  id: string;
  author?: string;
  body: string;
  createdAt: string;
  url?: string;
}

export interface IssueDetail extends IssueSummary {
  body: string;
  comments: IssueComment[];
  states: Array<{ name: string; category: IssueState }>;
  events: Array<{ id: string; kind: string; actor?: string; createdAt: string; detail?: string }>;
  linkedPullRequests: Array<{ repository: string; number: number; title: string; url: string; state: "open" | "closed" | "merged"; isDraft: boolean; closesIssue: boolean }>;
}

export interface IssueListInput {
  provider: IssueProvider;
  repo: string;
  host?: string;
  team?: string;
  site?: string;
  state?: IssueListState;
  query?: string;
  involvement?: "all" | "assigned" | "authored" | "mentioned";
  assignee?: string;
  labels?: string[];
  sort?: "updated" | "created";
  cursor?: string;
  limit?: number;
}

export interface IssueListPage {
  items: IssueSummary[];
  nextCursor: string | null;
}

export interface IssueWriteInput {
  provider: IssueProvider;
  repo: string;
  host?: string;
  team?: string;
  site?: string;
  key: string;
}

export interface IssueCommentInput extends IssueWriteInput {
  body: string;
  internal?: boolean;
}

export interface IssueStateInput extends IssueWriteInput {
  state: IssueState;
}

export interface IssueReactionInput extends IssueWriteInput {
  content: "thumbs-up" | "thumbs-down" | "laugh" | "hooray" | "confused" | "heart" | "rocket" | "eyes";
  reacted: boolean;
  commentId?: string;
}

export interface IssueUpdateInput extends IssueWriteInput {
  title?: string;
  body?: string;
  labels?: string[];
  assignees?: string[];
}

export interface IssueCreateInput {
  provider: IssueProvider;
  repo: string;
  host?: string;
  team?: string;
  site?: string;
  title: string;
  body: string;
  labels?: string[];
  assignees?: string[];
}

export interface IssueCommentPage {
  comments: IssueComment[];
  nextCursor: string | null;
}

export interface IssueCandidates {
  labels: Array<{ name: string; color?: string; description?: string }>;
  assignees: Array<{ id: string; login: string; name?: string }>;
  truncated: boolean;
}

export interface IssueTemplatePage {
  templates: Array<{ key: string; name: string; about?: string; title?: string; body?: string; labels?: string[]; assignees?: string[]; externalUrl?: string }>;
  blankIssuesEnabled: boolean;
}
