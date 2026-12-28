import { tool } from "ai";
import { z } from "zod";
import { commentOnPullRequest, createPullRequest, getPullRequest, listPullRequests, mergePullRequest, pullRequestAction } from "@/modules/pull-requests/api";
import type { PullRequestProvider } from "@/modules/pull-requests/types";

const provider = z.enum(["github", "gitlab", "forgejo", "azure", "gitcafe", "tanstack"]);
const input = z.object({ provider, repo: z.string(), host: z.string().optional() });

/** Pull request agent tools (T3 parity, 2026-12-28). Mirrors the issues tool
 *  set: reads are auto-execute, every write (create/comment/merge/close) is
 *  approval-gated — merging someone's PR is the most destructive remote
 *  write KAI can do, so it never runs without a card. The merge tool carries
 *  the T3-style head-moved guard: pass the expectedHeadSha from a prior
 *  get_pull_request read, and the merge is refused if the PR advanced. */
export function buildPullRequestTools() {
  return {
    list_pull_requests: tool({
      needsApproval: false,
      description:
        "List pull requests from a Git host. GitHub/GitLab/Forgejo/GitCafe/TanStack use owner/name (or full path for GitLab); Azure uses `organization/project`. Optional state filter (open/closed/all) and text query. Paginate by passing the `nextCursor` from a previous page back as `cursor`.",
      inputSchema: input.extend({
        state: z.enum(["open", "closed", "all"]).optional(),
        query: z.string().optional(),
        limit: z.number().optional(),
        cursor: z.string().optional(),
      }),
      execute: async (args) => {
        try {
          return await listPullRequests({ ...args, provider: args.provider as PullRequestProvider });
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    get_pull_request: tool({
      needsApproval: false,
      description:
        "Read one pull request: body, mergeability, head SHA, changed files, reviews, comments, and checks. `key` is `#number` on Git hosts, an Azure pull request id.",
      inputSchema: input.extend({ key: z.string() }),
      execute: async (args) => {
        try {
          return await getPullRequest({ ...args, key: String(args.key) });
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    create_pull_request: tool({
      needsApproval: true,
      description:
        "Create a pull request. The source branch must already be pushed. GitHub supports draft PRs; Azure uses `organization/project`.",
      inputSchema: input.extend({
        title: z.string(),
        body: z.string().optional(),
        sourceBranch: z.string(),
        targetBranch: z.string(),
        draft: z.boolean().optional(),
      }),
      execute: async (args) => {
        try {
          return await createPullRequest({ ...args, title: args.title, body: args.body ?? "" });
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    comment_pull_request: tool({
      needsApproval: true,
      description: "Add a comment to a pull request.",
      inputSchema: input.extend({ key: z.string(), body: z.string() }),
      execute: async (args) => {
        try {
          await commentOnPullRequest({ ...args, key: String(args.key) });
          return { ok: true };
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    merge_pull_request: tool({
      needsApproval: true,
      description:
        "Merge a pull request (methods: merge/squash/rebase where the host supports them). Safety guard: pass `expectedHeadSha` from a prior get_pull_request — if the PR head moved since that read, the merge is refused. Optionally deletes the source branch.",
      inputSchema: input.extend({
        method: z.enum(["merge", "squash", "rebase"]).optional(),
        expectedHeadSha: z.string().optional(),
        deleteSourceBranch: z.boolean().optional(),
        key: z.string(),
      }),
      execute: async (args) => {
        try {
          await mergePullRequest({ ...args, key: String(args.key) });
          return { ok: true };
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    set_pull_request_state: tool({
      needsApproval: true,
      description: "Close, reopen, or mark a draft pull request ready for review.",
      inputSchema: input.extend({ key: z.string(), action: z.enum(["close", "reopen", "ready"]) }),
      execute: async (args) => {
        try {
          await pullRequestAction({ ...args, key: String(args.key) });
          return { ok: true };
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
  };
}
