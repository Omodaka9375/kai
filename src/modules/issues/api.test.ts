import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listIssues, parseGitRemote } from "./api";

type InvokeArgs = { url?: string; body?: number[]; method?: string; cmd?: string };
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

});
