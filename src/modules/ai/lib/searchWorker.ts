/// <reference lib="webworker" />
/**
 * Session-search scoring worker (2026-12-17 perf pass).
 *
 * Why: `session_search` scores candidate transcript texts (tokenize +
 * lowercase scan + coverage math) - on a big project that is tens of MB of
 * string work. Running it on the UI thread stalls clicks. This worker owns
 * that CPU: the main thread posts {id, query, candidates}, the worker replies
 * {id, results}. Any error is reported back as `{id, error}` instead of
 * leaving the promise hanging (async-tolerant).
 */
import { scoreCandidates, type SearchCandidate, type SearchCandidateResult } from "./searchScoring";

type WorkerRequest = {
  id: number;
  query: string;
  candidates: SearchCandidate[];
};

type WorkerResponse =
  | { id: number; results: SearchCandidateResult[]; elapsedMs: number }
  | { id: number; error: string };

const ctxSelf = self as unknown as DedicatedWorkerGlobalScope;

ctxSelf.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (!msg || typeof msg.id !== "number") return;
  try {
    const t0 = performance.now();
    const results = scoreCandidates(msg.query, msg.candidates ?? []);
    const res: WorkerResponse = {
      id: msg.id,
      results,
      elapsedMs: Math.round(performance.now() - t0),
    };
    ctxSelf.postMessage(res);
  } catch (e) {
    const res: WorkerResponse = { id: msg.id, error: String(e) };
    ctxSelf.postMessage(res);
  }
};
