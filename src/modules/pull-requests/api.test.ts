import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { commentOnPullRequest, createPullRequest, getPullRequest, listPullRequests, mergePullRequest } from "./api";

type InvokeArgs = { url?: string; body?: number[]; method?: string; headers?: Record<string, string> };
type MockInvoke = (command: string, args?: InvokeArgs) => Promise<unknown>;

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
const mockedInvoke = invokeMock as unknown as MockInvoke;
void invoke;

function response(body: unknown) {
  return { status: 200, body: Array.from(new TextEncoder().encode(JSON.stringify(body))) };
}

function requestBody(args: InvokeArgs | undefined): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(new Uint8Array(args?.body ?? []))) as Record<string, unknown>;
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (...args: unknown[]) => {
    const [command, options] = args as [string, InvokeArgs?];
    if (command === "secrets_get") return "token";
    return mockedInvoke(command, options);
  });
});

describe("pull request API", () => {
  it("lists GitHub pulls with state filter and pagination cursor", async () => {
    let requestUrl = "";
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        requestUrl = String(options?.url);
        return response([
          { id: 1, number: 7, title: "Fix", state: "open", draft: true, head: { ref: "feat/x", sha: "abc" }, base: { ref: "main" } },
        ]);
      }
      throw new Error(`unexpected command ${command}`);
    });
    const page = await listPullRequests({ provider: "github", repo: "owner/repo", state: "open", limit: 1 });
    expect(requestUrl).toContain("https://api.github.com/repos/owner/repo/pulls?");
    expect(requestUrl).toContain("state=open");
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ key: "#7", isDraft: true, sourceBranch: "feat/x", targetBranch: "main" });
    expect(page.nextCursor).toBe("2");
    await listPullRequests({ provider: "github", repo: "owner/repo", cursor: page.nextCursor! });
    expect(requestUrl).toContain("page=2");
  });

  it("lists GitLab merge_requests on the opened state", async () => {
    let requestUrl = "";
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        requestUrl = String(options?.url);
        return response({ data: [] });
      }
      throw new Error(`unexpected command ${command}`);
    });
    await listPullRequests({ provider: "gitlab", repo: "owner/repo" });
    expect(requestUrl).toContain("https://gitlab.com/api/v4/projects/owner%2Frepo/merge_requests?per_page=30&page=1&state=opened");
  });

  it("creates a GitHub pull request with head/base and draft flag", async () => {
    let sent: Record<string, unknown> | undefined;
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        sent = requestBody(options);
        return response({ id: 9, number: 42, title: "New", state: "open", head: { ref: "feat/y" }, base: { ref: "main" } });
      }
      throw new Error(`unexpected command ${command}`);
    });
    const created = await createPullRequest({
      provider: "github",
      repo: "owner/repo",
      title: "New",
      body: "desc",
      sourceBranch: "feat/y",
      targetBranch: "main",
      draft: true,
    });
    expect(sent).toMatchObject({ head: "feat/y", base: "main", draft: true });
    expect(created.key).toBe("#42");
  });

  it("reads a pull request with files, reviews and comments", async () => {
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        const url = String(options?.url);
        if (url.endsWith("/pulls/7")) {
          return response({
            id: 1,
            number: 7,
            title: "Fix",
            state: "open",
            body: "the body",
            mergeable: true,
            mergeable_state: "clean",
            head: { ref: "feat/x", sha: "deadbeef" },
            base: { ref: "main" },
          });
        }
        if (url.endsWith("/files?per_page=100")) {
          return response([{ filename: "src/a.ts", additions: 3, deletions: 1, status: "modified" }]);
        }
        if (url.endsWith("/reviews?per_page=100")) {
          return response([{ id: 5, state: "APPROVED", body: "lgtm", submitted_at: "2026-12-28", user: { login: "rev" } }]);
        }
        if (url.endsWith("/comments?per_page=100")) {
          return response([{ id: 6, body: "note", created_at: "2026-12-28", user: { login: "someone" } }]);
        }
        if (url.endsWith("/status")) {
          return response({ state: "success", statuses: [{ context: "ci", state: "success", target_url: "https://ci" }] });
        }
        return response([]);
      }
      throw new Error(`unexpected command ${command}`);
    });
    const detail = await getPullRequest({ provider: "github", repo: "owner/repo", key: "#7" });
    expect(detail.body).toBe("the body");
    expect(detail.mergeable).toBe(true);
    expect(detail.headSha).toBe("deadbeef");
    expect(detail.files).toEqual([{ path: "src/a.ts", additions: 3, deletions: 1, status: "modified" }]);
    expect(detail.reviews[0]).toMatchObject({ author: "rev", state: "APPROVED" });
    expect(detail.comments[0]).toMatchObject({ author: "someone", body: "note" });
    expect(detail.checks).toEqual({ status: "pass", runs: [{ name: "ci", status: "pass", url: "https://ci" }] });
  });

  it("merges via PUT with the merge method and refuses a moved head", async () => {
    let calls = 0;
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        const url = String(options?.url);
        if (url.endsWith("/merge")) {
          calls++;
          expect(options?.method).toBe("PUT");
          expect(requestBody(options)).toMatchObject({ merge_method: "squash" });
          return response({ merged: true });
        }
        if (url.endsWith("/pulls/7")) {
          return response({ number: 7, state: "open", head: { ref: "feat/x", sha: "moved" } });
        }
        return response([]);
      }
      throw new Error(`unexpected command ${command}`);
    });
    await expect(
      mergePullRequest({ provider: "github", repo: "owner/repo", key: "#7", method: "squash", expectedHeadSha: "oldsha" }),
    ).rejects.toThrow("head moved");
    expect(calls).toBe(0);
  });

  it("comments on a GitHub pull request through the issues endpoint", async () => {
    let requestUrl = "";
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        requestUrl = String(options?.url);
        expect(requestBody(options)).toEqual({ body: "hi" });
        return response({ id: 1 });
      }
      throw new Error(`unexpected command ${command}`);
    });
    await commentOnPullRequest({ provider: "github", repo: "owner/repo", key: "#3", body: "hi" });
    expect(requestUrl).toContain("https://api.github.com/repos/owner/repo/issues/3/comments");
  });

  it("surfaces host HTTP errors with the host message", async () => {
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        return { status: 422, body: Array.from(new TextEncoder().encode(JSON.stringify({ message: "Validation Failed" }))) };
      }
      throw new Error(`unexpected command ${command}`);
    });
    await expect(createPullRequest({ provider: "github", repo: "owner/repo", title: "t", sourceBranch: "a", targetBranch: "b" })).rejects.toThrow(
      "422: Validation Failed",
    );
  });

  it("rejects malformed keys and repo scopes", async () => {
    await expect(getPullRequest({ provider: "github", repo: "owner/repo", key: "nope" })).rejects.toThrow("Invalid pull request key");
    await expect(listPullRequests({ provider: "github", repo: "solo" })).rejects.toThrow("Invalid github repository scope");
  });
});
