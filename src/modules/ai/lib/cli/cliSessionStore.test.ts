import { beforeEach, describe, expect, it, vi } from "vitest";

/** Per-provider ACP conversation ids (2026-12-28 review fix): the six ACP
 *  CLIs share the protocol but not session ids. A single shared field made
 *  switching providers load the wrong id; remember() also never persisted
 *  antigravitySessionId at all. */
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    get = vi.fn(async () => undefined);
    set = vi.fn(async () => {});
    save = vi.fn(async () => {});
    entries = vi.fn(async () => []);
  },
}));

import {
  __resetCliSessionStoreForTests,
  acpSessionIdFor,
  getCliConversationIds,
  rememberCliConversationId,
} from "./cliSessionStore";

beforeEach(() => {
  __resetCliSessionStoreForTests();
});

describe("ACP session ids per provider", () => {
  it("remembers and reads back per-provider ids independently", () => {
    rememberCliConversationId("s1", { acpSessionIds: { "opencode-cli": "oc-1" } });
    rememberCliConversationId("s1", { acpSessionIds: { "kiro-cli": "kiro-1" } });

    expect(acpSessionIdFor(getCliConversationIds("s1"), "opencode-cli")).toBe("oc-1");
    expect(acpSessionIdFor(getCliConversationIds("s1"), "kiro-cli")).toBe("kiro-1");
    // A provider with no stored id is undefined, never another provider's id.
    expect(acpSessionIdFor(getCliConversationIds("s1"), "muse-cli")).toBeUndefined();
  });

  it("still reads the legacy antigravitySessionId field for antigravity-cli", () => {
    rememberCliConversationId("s2", { antigravitySessionId: "agy-legacy" });
    expect(acpSessionIdFor(getCliConversationIds("s2"), "antigravity-cli")).toBe("agy-legacy");
    // ...and does NOT leak it to other ACP providers.
    expect(acpSessionIdFor(getCliConversationIds("s2"), "opencode-cli")).toBeUndefined();
  });

  it("remembers antigravitySessionId at all (pre-fix bug: dropped)", () => {
    rememberCliConversationId("s3", { antigravitySessionId: "agy-1" });
    expect(getCliConversationIds("s3").antigravitySessionId).toBe("agy-1");
  });
});
