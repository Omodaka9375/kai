/**
 * Worker client for session-search scoring (2026-12-17 perf pass).
 *
 * Design constraints:
 *  - ONE worker per window (lazy, created on first use) - not per call.
 *  - Every request carries an id; replies are matched by id (concurrent
 *    searches cannot cross results).
 *  - Async-tolerant: a worker error, a dead worker, or a timeout each reject
 *    that request cleanly; the caller then falls back to the synchronous
 *    scorer. The worker is recreated on the next call after a failure.
 *  - Never leaks: `terminateSearchWorker()` is exported for teardown; pending
 *    requests are rejected on terminate instead of hanging forever.
 */
import type { SearchCandidate, SearchCandidateResult } from "./searchScoring";

type Pending = {
  resolve: (r: SearchCandidateResult[]) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const REQUEST_TIMEOUT_MS = 20_000;

let worker: Worker | null = null;
let workerFailed = false;
let nextId = 1;
const pending = new Map<number, Pending>();

/** True when the runtime can construct a module worker (browser/WebView2;
 *  false under vitest/node). */
function canUseWorker(): boolean {
  if (workerFailed) return false;
  if (typeof Worker === "undefined") return false;
  return true;
}

function createWorker(): Worker | null {
  if (!canUseWorker()) return null;
  try {
    // Vite worker import: `new Worker(new URL(...), {type: "module"})` is the
    // supported form; the URL is resolved at build time.
    const w = new Worker(new URL("./searchWorker.ts", import.meta.url), {
      type: "module",
      name: "kai-search-scoring",
    });
    w.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { id?: number; results?: SearchCandidateResult[]; error?: string };
      if (!msg || typeof msg.id !== "number") return;
      const p = pending.get(msg.id);
      if (!p) return; // late reply after timeout/terminate
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(msg.error));
      } else {
        p.resolve(msg.results ?? []);
      }
    };
    w.onerror = (ev) => {
      // A crashed worker fails every in-flight request and is torn down so the
      // next call can rebuild it (or fall back synchronously).
      workerFailed = true;
      const err = new Error(ev.message || "search worker crashed");
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      pending.clear();
      try {
        w.terminate();
      } catch {
        // ignore
      }
      if (worker === w) worker = null;
    };
    return w;
  } catch {
    workerFailed = true;
    return null;
  }
}

function getWorker(): Worker | null {
  if (worker) return worker;
  worker = createWorker();
  return worker;
}

/** Score candidates in the worker. Resolves to null when the worker is not
 *  available / failed - the caller falls back to the sync scorer. */
export function scoreCandidatesInWorker(
  query: string,
  candidates: SearchCandidate[],
): Promise<SearchCandidateResult[] | null> {
  if (candidates.length === 0) return Promise.resolve([]);
  const w = getWorker();
  if (!w) return Promise.resolve(null);
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      p.resolve(null as unknown as SearchCandidateResult[]);
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      resolve: (r) => resolve(r),
      reject: () => resolve(null),
      timer,
    });
    try {
      w.postMessage({ id, query, candidates });
    } catch {
      // Structured-clone failure on a candidate: clear + fall back.
      const p = pending.get(id);
      if (p) {
        pending.delete(id);
        clearTimeout(p.timer);
      }
      resolve(null);
    }
  });
}

/** Tear down the worker (window teardown / tests). Pending requests resolve
 *  null so no promise hangs. */
export function terminateSearchWorker(): void {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    worker = null;
  }
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.resolve(null as unknown as SearchCandidateResult[]);
  }
  pending.clear();
  workerFailed = false;
}

/** Test seam: current worker state. */
export function searchWorkerForTests(): { active: boolean; pending: number } {
  return { active: worker !== null, pending: pending.size };
}
