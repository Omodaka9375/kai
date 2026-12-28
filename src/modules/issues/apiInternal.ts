/** Internal helpers shared between the issues and pull-requests modules.
 *  Extracted verbatim from issues/api.ts (2026-12-28) so the PR module reuses
 *  the SAME host normalization + pagination cursor rules instead of forking
 *  them. Keep semantics byte-identical — issues tests pin behavior. */
import type { IssueProvider } from "@/modules/issues/types";

export function normalizeHost(host: string | undefined, provider: IssueProvider): string {
  const value = (host || "").trim().toLowerCase().replace(/\/$/, "");
  if (value && /[\r\n\0/@]/.test(value)) throw new Error("Invalid issue tracker host");
  if (!value)
    return provider === "forgejo"
      ? "codeberg.org"
      : provider === "gitlab"
        ? "gitlab.com"
        : provider === "github"
          ? "github.com"
          : "";
  return value;
}

/** Offset-paged hosts (GitHub/GitLab/Forgejo REST) hand the page number back as the cursor. */
export function parsePage(cursor: string | undefined): number {
  if (cursor === undefined || cursor === "") return 1;
  const page = Number(cursor);
  if (!Number.isInteger(page) || page < 1) throw new Error("Invalid pagination cursor");
  return page;
}
