import { tool } from "ai";
import { z } from "zod";
import { createIssue, getIssue, listIssues } from "@/modules/issues/api";
import type { IssueProvider } from "@/modules/issues/types";

const provider = z.enum(["github", "gitlab", "linear"]);
const input = z.object({ provider, repo: z.string(), team: z.string().optional() });

export function buildIssueTools() {
  return {
    list_issues: tool({
      needsApproval: false,
      description: "List issues from a Git host or Linear. Requires repo owner/name for GitHub, full nested path for GitLab, or team key for Linear.",
      inputSchema: z.object({ provider, repo: z.string(), team: z.string().optional(), state: z.enum(["open", "closed", "all"]).optional() }),
      execute: async (args) => {
        try { return await listIssues({ ...args, provider: args.provider as IssueProvider }); }
        catch (error) { return { error: String(error) }; }
      },
    }),
    get_issue: tool({
      needsApproval: false,
      description: "Read one Git host or Linear issue and its comments.",
      inputSchema: input.extend({ key: z.string() }),
      execute: async (args) => {
        try { return await getIssue({ ...args, key: String(args.key) }); }
        catch (error) { return { error: String(error) }; }
      },
    }),
    create_issue: tool({
      needsApproval: true,
      description: "Create a GitHub or Linear issue. GitHub repo is owner/name; Linear uses the team key.",
      inputSchema: input.extend({ title: z.string(), body: z.string().optional() }),
      execute: async (args) => {
        try { return await createIssue({ ...args, title: args.title, body: args.body ?? "" }); }
        catch (error) { return { error: String(error) }; }
      },
    }),
    comment_issue: tool({
      needsApproval: true,
      description: "Add a comment to a GitHub, GitLab, Forgejo, or Linear issue.",
      inputSchema: input.extend({ key: z.string(), body: z.string() }),
      execute: async (args) => {
        try { const { commentOnIssue } = await import("@/modules/issues/api"); await commentOnIssue({ ...args }); return { ok: true }; }
        catch (error) { return { error: String(error) }; }
      },
    }),
    set_issue_state: tool({
      needsApproval: true,
      description: "Change a GitHub, GitLab, Forgejo, Azure DevOps, or Linear issue state.",
      inputSchema: input.extend({ key: z.string(), state: z.enum(["open", "closed"]) }),
      execute: async (args) => {
        try { const { setIssueState } = await import("@/modules/issues/api"); await setIssueState({ ...args }); return { ok: true }; }
        catch (error) { return { error: String(error) }; }
      },
    }),
  };
}
