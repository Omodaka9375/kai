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
    expect(requestBody?.variables).toEqual({ team: "ENG", state: { type: { nin: ["completed", "canceled", "duplicate"] } } });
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

  it("refuses off-host tokens", async () => {
    invokeMock.mockImplementation(async (...args: unknown[]) => {
      const [command] = args as [string, InvokeArgs?];
      if (command === "secrets_get") return "token";
      throw new Error(`unexpected command ${command}`);
    });
    await expect(listIssues({ provider: "gitlab", repo: "owner/repo", host: "evil.example.com" })).rejects.toThrow("not connected to this host");
  });

});
