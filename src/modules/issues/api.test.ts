import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listIssues, parseGitRemote } from "./api";

type InvokeArgs = { url?: string; body?: number[]; method?: string; cmd?: string; headers?: Record<string, string> };
type MockInvoke = (command: string, args?: InvokeArgs) => Promise<unknown>;

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
const mockedInvoke = invokeMock as unknown as MockInvoke;
void invoke;

function response(body: unknown) {
  return { status: 200, body: Array.from(new TextEncoder().encode(JSON.stringify(body))) };
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (...args: unknown[]) => {
    const [command, options] = args as [string, InvokeArgs?];
    if (command === "secrets_get") return "token";
    return mockedInvoke(command, options);
  });
});

describe("parseGitRemote", () => {
  it("detects GitHub SSH remotes", () => {
    expect(parseGitRemote("git@github.com:owner/repo.git")).toEqual({ provider: "github", host: "github.com", repo: "owner/repo" });
  });

  it("detects Azure DevOps Git remotes", () => {
    expect(parseGitRemote("https://dev.azure.com/org/project/_git/repository")).toEqual({ provider: "azure", host: "dev.azure.com", repo: "org/project" });
  });

  it("rejects non-Git URLs", () => {
    expect(parseGitRemote("not a remote")).toBeNull();
  });
});

describe("issue API", () => {
  it("uses the GitHub REST endpoint and filters pull requests", async () => {
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        expect(options?.url).toContain("https://api.github.com/repos/owner/repo/issues");
        return response([{ id: 1, number: 2, title: "Issue", state: "open" }, { id: 2, number: 3, title: "PR", state: "open", pull_request: {} }]);
      }
      throw new Error(`unexpected command ${command}`);
    });
    const issues = await listIssues({ provider: "github", repo: "owner/repo", state: "open" });
    expect(issues.items).toHaveLength(1);
    expect(issues.items[0]?.key).toBe("#2");
  });

  it("uses Linear team and state filters", async () => {
    let requestBody: { query: string; variables: Record<string, unknown> } | undefined;
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        requestBody = JSON.parse(new TextDecoder().decode(new Uint8Array(options?.body ?? []))) as { query: string; variables: Record<string, unknown> };
        return response({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } });
      }
      throw new Error(`unexpected command ${command}`);
    });
    await listIssues({ provider: "linear", repo: "engine", team: "ENG", state: "open" });
    expect(requestBody?.query).toContain("state: $state");
    expect(requestBody?.variables).toMatchObject({ team: "ENG", state: { type: { nin: ["completed", "canceled", "duplicate"] } } });
    expect(requestBody?.query).toContain("pageInfo");
  });

  it("uses Azure DevOps WIQL and Basic auth", async () => {
    let requestUrl = "";
    let requestHeaders: Record<string, string> = {};
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "pat-token";
      if (command === "ai_http_request") {
        requestUrl = String(options?.url);
        requestHeaders = (options?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(new TextDecoder().decode(new Uint8Array(options?.body ?? []))) as { query?: string };
        if (body.query) return response({ workItems: [] });
        return response([{ id: 1, fields: {} }]);
      }
      throw new Error(`unexpected command ${command}`);
    });
    const issues = await listIssues({ provider: "azure", repo: "org/project" });
    expect(issues.items).toHaveLength(0);
    expect(requestUrl).toContain("https://dev.azure.com/org/project/_apis/wit/wiql");
    expect(requestHeaders.Authorization).toContain("Basic ");
  });

  it("uses Jira search/jql with Basic auth and project key", async () => {
    let requestUrl = "";
    let requestBody: { jql?: string } | undefined;
    let requestHeaders: Record<string, string> = {};
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return JSON.stringify({ token: "t", email: "e@x.com" });
      if (command === "ai_http_request") {
        requestUrl = String(options?.url);
        requestHeaders = (options?.headers ?? {}) as Record<string, string>;
        requestBody = JSON.parse(new TextDecoder().decode(new Uint8Array(options?.body ?? []))) as { jql?: string };
        return response({ issues: [], nextPageToken: null });
      }
      throw new Error(`unexpected command ${command}`);
    });
    await listIssues({ provider: "jira", repo: "ENG", site: "team.atlassian.net" });
    expect(requestUrl).toContain("https://team.atlassian.net/rest/api/3/search/jql");
    expect(requestHeaders.Authorization).toContain("Basic ");
    expect(requestBody?.jql).toContain("project = \"ENG\"");
  });

  it("uses GitCafe read-only issues endpoint", async () => {
    let requestUrl = "";
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        requestUrl = String(options?.url);
        return response({ items: [], next: null });
      }
      throw new Error(`unexpected command ${command}`);
    });
    const issues = await listIssues({ provider: "gitcafe", repo: "owner/repo" });
    expect(issues.items).toHaveLength(0);
    expect(requestUrl).toContain("https://git.cafe/api/repos/owner/repo/issues/");
  });

  it("uses TanStack Source issues endpoint", async () => {
    let requestUrl = "";
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        requestUrl = String(options?.url);
        return response({ items: [], next: null });
      }
      throw new Error(`unexpected command ${command}`);
    });
    const issues = await listIssues({ provider: "tanstack", repo: "owner/repo" });
    expect(issues.items).toHaveLength(0);
    expect(requestUrl).toContain("https://source.tanstack.com/api/v1/repos/owner/repo/issues");
  });

  it("paginates GitHub by page cursor", async () => {
    let requestUrl = "";
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      if (command === "ai_http_request") {
        requestUrl = String(options?.url);
        return response([{ id: 1, number: 4, title: "Full page", state: "open" }]);
      }
      throw new Error(`unexpected command ${command}`);
    });
    const page = await listIssues({ provider: "github", repo: "owner/repo", limit: 1, cursor: "3" });
    expect(requestUrl).toContain("per_page=1&page=3");
    expect(page.nextCursor).toBe("4");
  });

  it("paginates Azure by keyset cursor", async () => {
    const queries: string[] = [];
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "pat";
      if (command === "ai_http_request") {
        const body = JSON.parse(new TextDecoder().decode(new Uint8Array(options?.body ?? []))) as { query?: string };
        if (body.query) {
          queries.push(body.query);
          return response({ workItems: [{ id: 9 }, { id: 8 }] });
        }
        return response([{ id: 9, fields: { "System.ChangedDate": "2026-12-28T10:00:00.000Z", "System.State": "Active", "System.Title": "A" } }, { id: 8, fields: { "System.ChangedDate": "2026-12-28T09:00:00.000Z", "System.State": "Active", "System.Title": "B" } }]);
      }
      throw new Error(`unexpected command ${command}`);
    });
    const page = await listIssues({ provider: "azure", repo: "org/project", limit: 1 });
    expect(queries[0]).not.toContain("[System.ChangedDate] <");
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe("2026-12-28T10:00:00.000Z|9");
    const next = await listIssues({ provider: "azure", repo: "org/project", limit: 1, cursor: page.nextCursor! });
    expect(queries[1]).toContain("[System.ChangedDate] < '2026-12-28T10:00:00.000Z'");
    expect(queries[1]).toContain("[System.Id] < 9");
    void next;
  });

  it("paginates Jira by nextPageToken", async () => {
    let requestBody: { nextPageToken?: string } | undefined;
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return JSON.stringify({ token: "t", email: "e@x.com" });
      if (command === "ai_http_request") {
        requestBody = JSON.parse(new TextDecoder().decode(new Uint8Array(options?.body ?? []))) as { nextPageToken?: string };
        return response({ issues: [], nextPageToken: "tok-2" });
      }
      throw new Error(`unexpected command ${command}`);
    });
    const page = await listIssues({ provider: "jira", repo: "ENG", site: "team.atlassian.net" });
    expect(requestBody?.nextPageToken).toBeUndefined();
    expect(page.nextCursor).toBe("tok-2");
    await listIssues({ provider: "jira", repo: "ENG", site: "team.atlassian.net", cursor: page.nextCursor! });
    expect(requestBody?.nextPageToken).toBe("tok-2");
  });

  it("paginates Linear by endCursor with first/after", async () => {
    let requestBody: { variables: Record<string, unknown> } | undefined;
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command, options] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "lin";
      if (command === "ai_http_request") {
        requestBody = JSON.parse(new TextDecoder().decode(new Uint8Array(options?.body ?? []))) as { variables: Record<string, unknown> };
        return response({ data: { issues: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "c1" } } } });
      }
      throw new Error(`unexpected command ${command}`);
    });
    const page = await listIssues({ provider: "linear", repo: "ENG", team: "ENG", limit: 20 });
    expect(requestBody?.variables.first).toBe(20);
    expect(requestBody?.variables.after).toBeNull();
    expect(page.nextCursor).toBe("c1");
    await listIssues({ provider: "linear", repo: "ENG", team: "ENG", cursor: "c1" });
    expect(requestBody?.variables.after).toBe("c1");
  });

  it("rejects malformed page cursors", async () => {
    await expect(listIssues({ provider: "github", repo: "owner/repo", cursor: "zero" })).rejects.toThrow("Invalid pagination cursor");
  });

  it("refuses off-host tokens", async () => {
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      throw new Error(`unexpected command ${command}`);
    });
    await expect(listIssues({ provider: "gitlab", repo: "owner/repo", host: "evil.example.com" })).rejects.toThrow("not connected to this host");
  });

});
