import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeNextFire,
  createTask,
  deleteTask,
  deliverWebhookEvent,
  loadTasks,
  resetTasksForTests,
  setTaskEnabled,
  setTaskSessionBusyProbe,
  taskTick,
  type TaskSchedule,
} from "./tasks";

/** Scheduled tasks (T3 parity 2026-12-28) — timing + skip semantics pins.
 *  The store seam (LazyStore) is mocked; the scheduler/tick logic under
 *  test is pure. */
const storeMock = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: vi.fn(async (key: string) => data.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      data.set(key, value);
    }),
    save: vi.fn(async () => {}),
  };
});
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    get = storeMock.get;
    set = storeMock.set;
    save = storeMock.save;
  },
}));

/** chatStore is imported dynamically inside fireTask — a top-level vi.mock
 *  covers the dynamic import too (same module registry). */
const injectMessage = vi.hoisted(() => vi.fn());
vi.mock("@/modules/ai/store/chatStore", () => ({
  useChatStore: {
    getState: () => ({
      injectMessage,
      sessions: [
        { id: "s-1" },
        { id: "s-busy" },
        { id: "s-away" },
        { id: "s-wake" },
        { id: "s-hook" },
        { id: "s-slow" },
        { id: "s-off" },
        { id: "s" },
        { id: "s-x" },
      ],
    }),
  },
}));

/** Webhook delivery fences the payload with the session's tool nonce - the
 *  fence module is real (cheap, pure); transport's fence-state cache is
 *  mocked so no session machinery loads. */
vi.mock("@/modules/ai/lib/transport", () => ({
  getSessionFenceState: () => ({ nonces: { tool: "testnonce" } }),
}));

beforeEach(() => {
  resetTasksForTests();
  storeMock.data.clear();
  storeMock.get.mockClear();
  storeMock.set.mockClear();
  storeMock.save.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("computeNextFire", () => {
  it("interval fires N minutes out", () => {
    const from = new Date("2026-12-28T10:00:00Z");
    const next = computeNextFire({ kind: "interval", everyMinutes: 30 }, from);
    expect(next.toISOString()).toBe("2026-12-28T10:30:00.000Z");
  });

  it("daily rolls to tomorrow when the time already passed", () => {
    const schedule: TaskSchedule = { kind: "daily", at: "09:00" };
    const from = new Date(2026, 11, 28, 15, 0); // Dec 28 2026 15:00 local
    const next = computeNextFire(schedule, from);
    expect(next.getDate()).toBe(29);
    expect(next.getHours()).toBe(9);
    expect(next.getMinutes()).toBe(0);
  });

  it("daily later today when the time has not passed", () => {
    const schedule: TaskSchedule = { kind: "daily", at: "23:30" };
    const from = new Date(2026, 11, 28, 15, 0);
    const next = computeNextFire(schedule, from);
    expect(next.getDate()).toBe(28);
    expect(next.getHours()).toBe(23);
  });
});

describe("taskTick", () => {
  it("fires a due task and re-arms", async () => {
    const created = await createTask({
      prompt: "check CI",
      schedule: { kind: "interval", everyMinutes: 60 },
      sessionId: "s-1",
    });
    // Make it due: backdate the next fire.
    const tasks = await loadTasks();
    tasks[0]!.nextFireAt = new Date(Date.now() - 1000).toISOString();
    injectMessage.mockClear();

    const fired = await taskTick();
    expect(fired).toBe(1);
    expect(injectMessage).toHaveBeenCalledTimes(1);
    const arg = injectMessage.mock.calls[0]![1] as string;
    expect(arg).toContain("check CI");
    expect(arg).toContain("<scheduled-task");
    // Fired + re-armed 60 minutes out.
    expect(tasks[0]!.lastFiredAt).toBeTruthy();
    expect(new Date(tasks[0]!.nextFireAt).getTime()).toBeGreaterThan(Date.now());
    void created;
  });

  it("skips a fire when the session is busy and re-arms", async () => {
    await createTask({
      prompt: "summarize",
      schedule: { kind: "interval", everyMinutes: 10 },
      sessionId: "s-busy",
    });
    const tasks = await loadTasks();
    tasks[0]!.nextFireAt = new Date(Date.now() - 1000).toISOString();
    setTaskSessionBusyProbe(() => true);

    const fired = await taskTick();
    expect(fired).toBe(0);
    // Re-armed to the future.
    expect(new Date(tasks[0]!.nextFireAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("skips a DAILY occurrence missed by >10 minutes (machine off)", async () => {
    await createTask({
      prompt: "old fire",
      schedule: { kind: "daily", at: "09:00" },
      sessionId: "s-away",
    });
    const tasks = await loadTasks();
    tasks[0]!.nextFireAt = new Date(Date.now() - 60 * 60_000).toISOString();

    const fired = await taskTick();
    expect(fired).toBe(0);
    expect(new Date(tasks[0]!.nextFireAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("an INTERVAL task fires late once on wake (no 10-minute skip)", async () => {
    await createTask({
      prompt: "late interval",
      schedule: { kind: "interval", everyMinutes: 5 },
      sessionId: "s-wake",
    });
    const tasks = await loadTasks();
    tasks[0]!.nextFireAt = new Date(Date.now() - 60 * 60_000).toISOString();
    injectMessage.mockClear();

    const fired = await taskTick();
    expect(fired).toBe(1);
    expect(injectMessage).toHaveBeenCalledTimes(1);
    expect(new Date(tasks[0]!.nextFireAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("does not write the store when nothing is due", async () => {
    await createTask({
      prompt: "future",
      schedule: { kind: "interval", everyMinutes: 60 },
      sessionId: "s-future",
    });
    storeMock.set.mockClear();
    storeMock.save.mockClear();
    expect(await taskTick()).toBe(0);
    expect(storeMock.set).not.toHaveBeenCalled();
    expect(storeMock.save).not.toHaveBeenCalled();
  });

  it("webhook-bound tasks are skipped by the timer", async () => {
    await createTask({
      prompt: "hook",
      schedule: { kind: "interval", everyMinutes: 1 },
      sessionId: "s-hook",
      webhook: true,
    });
    const tasks = await loadTasks();
    tasks[0]!.nextFireAt = new Date(Date.now() - 1000).toISOString();
    injectMessage.mockClear();

    expect(await taskTick()).toBe(0);
    expect(injectMessage).not.toHaveBeenCalled();
  });

  it("overlapping ticks do not double-fire (re-entrancy latch)", async () => {
    await createTask({
      prompt: "slow",
      schedule: { kind: "interval", everyMinutes: 5 },
      sessionId: "s-slow",
    });
    const tasks = await loadTasks();
    tasks[0]!.nextFireAt = new Date(Date.now() - 1000).toISOString();
    injectMessage.mockClear();

    // fireTask awaits injectMessage; a second tick starts while it's in flight.
    const first = taskTick();
    const second = taskTick();
    const [a, b] = await Promise.all([first, second]);
    expect(a + b).toBe(1);
    expect(injectMessage).toHaveBeenCalledTimes(1);
  });

  it("does not fire disabled tasks", async () => {
    const created = await createTask({
      prompt: "paused",
      schedule: { kind: "interval", everyMinutes: 5 },
      sessionId: "s-off",
    });
    await setTaskEnabled(created.id, false);
    const tasks = await loadTasks();
    tasks[0]!.nextFireAt = new Date(Date.now() - 1000).toISOString();

    expect(await taskTick()).toBe(0);
  });
});

describe("task lifecycle", () => {
  it("creates, disables, re-enables (re-armed), deletes", async () => {
    const created = await createTask({
      prompt: "p",
      schedule: { kind: "daily", at: "08:00" },
      sessionId: "s",
    });
    expect(created.id).toMatch(/^task-/);
    expect(created.enabled).toBe(true);

    await setTaskEnabled(created.id, false);
    expect((await loadTasks()).find((t) => t.id === created.id)?.enabled).toBe(false);

    await setTaskEnabled(created.id, true);
    const reEnabled = (await loadTasks()).find((t) => t.id === created.id);
    expect(reEnabled?.enabled).toBe(true);
    expect(new Date(reEnabled!.nextFireAt).getTime()).toBeGreaterThan(Date.now() - 1000);

    await deleteTask(created.id);
    expect((await loadTasks()).find((t) => t.id === created.id)).toBeUndefined();
  });

  it("drops corrupt entries on load instead of crashing", async () => {
    storeMock.data.set("tasks", { tasks: [{ id: 1 }, "garbage", null] });
    const tasks = await loadTasks();
    expect(tasks).toEqual([]);
  });
});

describe("webhook delivery (2026-12-28 review fix)", () => {
  const hookTask = () =>
    createTask({
      prompt: "handle the hook",
      schedule: { kind: "daily", at: "09:00" },
      sessionId: "s-hook",
      webhook: true,
    });

  it("injects a FENCED payload into the webhook-bound session", async () => {
    await hookTask();
    injectMessage.mockClear();
    await deliverWebhookEvent("{\"action\":\"opened\"}");
    expect(injectMessage).toHaveBeenCalledTimes(1);
    const text = injectMessage.mock.calls[0]![1] as string;
    expect(text).toContain("[start tool_testnonce]");
    expect(text).toContain("opened");
    expect(text).toContain("untrusted remote data");
  });

  it("dedups retries by delivery id", async () => {
    await hookTask();
    injectMessage.mockClear();
    await deliverWebhookEvent("{}", "delivery-1");
    await deliverWebhookEvent("{}", "delivery-1");
    expect(injectMessage).toHaveBeenCalledTimes(1);
    await deliverWebhookEvent("{}", "delivery-2");
    expect(injectMessage).toHaveBeenCalledTimes(2);
  });

  it("no-op without a webhook-bound task", async () => {
    await createTask({
      prompt: "timer only",
      schedule: { kind: "interval", everyMinutes: 5 },
      sessionId: "s-x",
    });
    injectMessage.mockClear();
    await deliverWebhookEvent("{}", "d-1");
    expect(injectMessage).not.toHaveBeenCalled();
  });

  it("unbound payload is not delivered to a disabled hook task", async () => {
    const t = await hookTask();
    await setTaskEnabled(t.id, false);
    injectMessage.mockClear();
    await deliverWebhookEvent("{}", "d-2");
    expect(injectMessage).not.toHaveBeenCalled();
  });

  it("drops the delivery while the bound session is busy (no queue stacking)", async () => {
    await hookTask();
    setTaskSessionBusyProbe(() => true);
    try {
      injectMessage.mockClear();
      await deliverWebhookEvent("{}", "d-busy");
      expect(injectMessage).not.toHaveBeenCalled();
    } finally {
      setTaskSessionBusyProbe(() => false);
    }
  });

  it("removes a webhook task whose session no longer exists (phantom-session burn)", async () => {
    // beforeEach reset makes this the ONLY webhook task, so
    // deliverWebhookEvent's find() cannot target some other task.
    const created = await createTask({
      prompt: "[webhook] handler",
      schedule: { kind: "interval", everyMinutes: 60 },
      sessionId: "s-gone",
      webhook: true,
    });
    injectMessage.mockClear();
    await deliverWebhookEvent("{}", "d-gone");
    expect(injectMessage).not.toHaveBeenCalled();
    const remaining = await loadTasks();
    expect(remaining.some((t) => t.id === created.id)).toBe(false);
  });
});
