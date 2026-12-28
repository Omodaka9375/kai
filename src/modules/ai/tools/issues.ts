import { tool } from "ai";
import { z } from "zod";
import { createIssue, getIssue, listIssues } from "@/modules/issues/api";
import type { IssueProvider } from "@/modules/issues/types";

const provider = z.enum(["github", "gitlab", "forgejo", "azure", "gitcafe", "tanstack", "linear", "jira"]);
const input = z.object({ provider, repo: z.string(), team: z.string().optional(), site: z.string().optional() });

export function buildIssueTools() {
  return {
    list_issues: tool({
      needsApproval: false,
      description: "List issues from a Git host or standalone tracker. GitHub/GitLab/Forgejo/GitCafe/TanStack use owner/name (or full path for GitLab); Azure uses `organization/project`; Linear uses a team key; Jira uses a project key plus `site` (`<name>.atlassian.net`). Optional state filter and text query. Paginate by passing the `nextCursor` from a previous page back as `cursor`.",
      inputSchema: input.extend({ state: z.enum(["open", "closed", "all"]).optional(), query: z.string().optional(), limit: z.number().optional(), cursor: z.string().optional() }),
      execute: async (args) => {
        try { return await listIssues({ ...args, provider: args.provider as IssueProvider }); }
        catch (error) { return { error: String(error) }; }
      },
    }),
    get_issue: tool({
      needsApproval: false,
      description: "Read one issue and its comments. `key` is `#number` on Git hosts, a Linear identifier (`ENG-123`), an Azure work item id, or a Jira issue key.",
      inputSchema: input.extend({ key: z.string() }),
      execute: async (args) => {
        try { return await getIssue({ ...args, key: String(args.key) }); }
        catch (error) { return { error: String(error) }; }
      },
    }),
    create_issue: tool({
      needsApproval: true,
      description: "Create an issue. GitHub/GitLab/Forgejo/TanStack accept labels/assignees; Azure creates a work item (`Issue` type); Linear uses a team key; Jira uses a project key plus `site`.",
      inputSchema: input.extend({ title: z.string(), body: z.string().optional(), labels: z.array(z.string()).optional(), assignees: z.array(z.string()).optional() }),
      execute: async (args) => {
        try { return await createIssue({ ...args, title: args.title, body: args.body ?? "" }); }
        catch (error) { return { error: String(error) }; }
      },
    }),
    comment_issue: tool({
      needsApproval: true,
      description: "Add a comment to an issue. Jira accepts `internal: true` for a service-desk internal note.",
      inputSchema: input.extend({ key: z.string(), body: z.string(), internal: z.boolean().optional() }),
      execute: async (args) => {
        try { const { commentOnIssue } = await import("@/modules/issues/api"); await commentOnIssue({ ...args }); return { ok: true }; }
        catch (error) { return { error: String(error) }; }
      },
    }),
    set_issue_state: tool({
      needsApproval: true,
      description: "Open or close an issue. Azure maps to a `Closed`/`Active` work item state; Jira picks the first workflow transition that reaches (or leaves) Done.",
      inputSchema: input.extend({ key: z.string(), state: z.enum(["open", "closed"]) }),
      execute: async (args) => {
        try { const { setIssueState } = await import("@/modules/issues/api"); await setIssueState({ ...args }); return { ok: true }; }
        catch (error) { return { error: String(error) }; }
      },
    }),
  };
}