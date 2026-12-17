/**
 * Pure search-scoring core shared by the main thread and the search worker
 * (2026-12-17 perf pass). No Tauri/store imports here on purpose: this module
 * is bundled standalone into `searchWorker.ts` so the tokenize + coverage +
 * identifier scoring loop can run OFF the UI thread.
 *
 * `sessionLog.ts` re-exports `tokenizeSearchText` from here so existing
 * imports keep working, and uses these functions for the synchronous path.
 */

export const MAX_SNIPPET_CHARS = 320;
export const MAX_SEARCH_LIMIT = 25;

/**
 * Identifier-aware tokenizer matching `chunks.rs` spirit: preserves paths,
 * snake_case, hyphenated IDs, host:port pairs, and word#number pairs so exact
 * symbols, error codes, and ports rank above generic prose overlap.
 */
export function tokenizeSearchText(text: string): string[] {
  const spans: string[] = [];
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!.toLowerCase();
    const ok =
      (ch >= "a" && ch <= "z") ||
      (ch >= "0" && ch <= "9") ||
      ch === "_" ||
      ch === "." ||
      ch === "/" ||
      ch === ":" ||
      ch === "-";
    if (ok) {
      cur += ch;
    } else if (cur.length > 0) {
      spans.push(cur);
      cur = "";
    }
  }
  if (cur.length > 0) spans.push(cur);

  const trimPunct = (s: string) => s.replace(/^[._:/-]+|[._:/-]+$/g, "");
  const hasDigit = (s: string) => /[0-9]/.test(s);
  const allDigits = (s: string) => /^[0-9]+$/.test(s);

  const out: string[] = [];
  const stripped: string[] = [];
  for (const raw of spans) {
    const s = trimPunct(raw);
    if (!s) continue;
    if (s.length >= 2 || hasDigit(s)) {
      stripped.push(s);
      out.push(s);
      // Split composite identifiers (paths, snake_case, host:port, kebab-case)
      // so both the full identifier AND its sub-tokens match.
      if (/[_./:-]/.test(s)) {
        for (const piece of s.split(/[_./:-]+/)) {
          if (piece.length >= 2 || hasDigit(piece)) {
            out.push(piece);
          }
        }
      }
    }
  }

  for (let i = 0; i + 1 < stripped.length; i++) {
    const a = stripped[i]!;
    const b = stripped[i + 1]!;
    if (allDigits(a) && !allDigits(b)) out.push(`${b}#${a}`);
    else if (allDigits(b) && !allDigits(a)) out.push(`${a}#${b}`);
  }
  return out;
}

export function isIdentToken(tok: string): boolean {
  return /[0-9_./:#-]/.test(tok);
}

export type ParsedQuery = {
  queryLower: string;
  queryTokens: string[];
  identTokens: string[];
};

export function parseSearchQuery(query: string): ParsedQuery {
  const queryLower = query.trim().toLowerCase();
  const queryTokens = [...new Set(tokenizeSearchText(query))];
  const identTokens = queryTokens.filter(isIdentToken);
  return { queryLower, queryTokens, identTokens };
}

/**
 * Score one candidate text. Returns null when the candidate is not a match
 * (same acceptance gates as the original in-memory search: exact phrase OR
 * any token hit; multi-word queries need >= 40% coverage or an identifier).
 */
export function scoreCandidateText(
  text: string,
  q: ParsedQuery,
  isCurrent: boolean,
): number | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  const exactPhrase = lower.includes(q.queryLower);

  const docTokens = new Set(tokenizeSearchText(text));
  let matchedTokens = 0;
  let matchedIdents = 0;
  for (const tok of q.queryTokens) {
    if (docTokens.has(tok) || lower.includes(tok)) {
      matchedTokens++;
      if (isIdentToken(tok)) matchedIdents++;
    }
  }

  if (!exactPhrase && matchedTokens === 0) return null;
  // Multi-word queries with no phrase match and only 1 weak non-ident hit
  // are usually noise when >=3 query terms exist; still allow if ident hit.
  const coverage = q.queryTokens.length > 0 ? matchedTokens / q.queryTokens.length : 1;
  if (!exactPhrase && q.queryTokens.length >= 3 && matchedIdents === 0 && coverage < 0.4) {
    return null;
  }

  const identScore = q.identTokens.length > 0 ? matchedIdents / q.identTokens.length : 0;
  // Length damping keeps giant tool outputs from swamping concise turns.
  const lenNorm = 1 / (1 + Math.log10(1 + text.length / 800));
  const score =
    (exactPhrase ? 2.0 : 0) +
    coverage * 1.5 +
    identScore * 1.2 +
    lenNorm * 0.25 +
    (isCurrent ? 0.05 : 0);
  return Math.round(score * 1000) / 1000;
}

/** Build a centered snippet around the strongest query match in `text`. */
export function buildSnippet(
  text: string,
  queryLower: string,
  queryTokens: string[],
  maxChars = MAX_SNIPPET_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const lower = text.toLowerCase();
  let matchPos = lower.indexOf(queryLower);
  if (matchPos < 0) {
    // Prefer identifier tokens first so the snippet lands on the exact symbol.
    const ordered = [...queryTokens].sort(
      (a, b) => Number(isIdentToken(b)) - Number(isIdentToken(a)) || b.length - a.length,
    );
    for (const tok of ordered) {
      const idx = lower.indexOf(tok);
      if (idx >= 0) {
        matchPos = idx;
        break;
      }
    }
  }
  if (matchPos < 0) {
    return `${text.slice(0, maxChars)}…`;
  }
  const half = Math.floor(maxChars / 2);
  const start = Math.max(0, matchPos - Math.floor(half * 0.6));
  const end = Math.min(text.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

/** One candidate passed to the worker: the extracted text + which turn it
 *  came from. The worker returns `{ key, score }` per match. */
export type SearchCandidate = {
  key: number;
  text: string;
  isCurrent: boolean;
};

export type SearchCandidateResult = { key: number; score: number };

/** Score every candidate (used by the worker and by the sync fallback). */
export function scoreCandidates(
  query: string,
  candidates: SearchCandidate[],
): SearchCandidateResult[] {
  const q = parseSearchQuery(query);
  const out: SearchCandidateResult[] = [];
  for (const c of candidates) {
    const score = scoreCandidateText(c.text, q, c.isCurrent);
    if (score !== null) out.push({ key: c.key, score });
  }
  return out;
}
