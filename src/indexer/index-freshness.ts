/**
 * Index freshness — is the AST index still in sync with the working tree?
 *
 * The index caches symbols, snippets and line numbers at build time. If the
 * code moved since (agent edits this session, or a teammate's commit), those
 * cached line numbers mislead. This module exposes that drift so every read
 * surface (SessionStart banner, code_brain_status, search/symbol responses)
 * can warn the agent instead of handing it stale coordinates silently.
 */
import type { DbDriver } from "../db/db-driver.js";
import { queryRows } from "../db/query-helpers.js";
import { getGitHead, countCommitsBehind } from "./git-utils.js";

export interface IndexFreshness {
  builtSha: string | null;      // git HEAD when the index was last built
  headSha: string | null;       // current git HEAD
  commitsBehind: number | null; // commits from builtSha..HEAD (null if unknown)
  stale: boolean;               // index HEAD differs from current HEAD
  symbolCount: number;
  lastBuildTime: string | null;
  gitAvailable: boolean;
}

function meta(db: DbDriver, key: string): string | null {
  try {
    const rows = queryRows(db, "SELECT value FROM meta WHERE key = ?", [key]);
    return rows.length ? (rows[0].value as string) : null;
  } catch {
    return null;
  }
}

export function getIndexFreshness(db: DbDriver, projectRoot: string): IndexFreshness {
  const builtSha = meta(db, "last_git_commit");
  const headSha = getGitHead(projectRoot);
  const lastBuildTime = meta(db, "last_build_time");
  let symbolCount = 0;
  try {
    const rows = queryRows(db, "SELECT COUNT(*) AS n FROM symbols");
    symbolCount = (rows[0]?.n as number) ?? 0;
  } catch { /* table missing — leave 0 */ }

  const gitAvailable = headSha !== null;
  const stale = Boolean(builtSha && headSha && builtSha !== headSha);
  const commitsBehind = stale && builtSha ? countCommitsBehind(projectRoot, builtSha) : (stale ? null : 0);

  return { builtSha, headSha, commitsBehind, stale, symbolCount, lastBuildTime, gitAvailable };
}

function short(sha: string | null): string {
  return sha ? sha.slice(0, 8) : "unknown";
}

/** One-line staleness warning, or null when the index is fresh / git absent. */
export function stalenessWarning(f: IndexFreshness): string | null {
  if (!f.gitAvailable || !f.stale) return null;
  const behind = f.commitsBehind === null ? "history diverged" : `${f.commitsBehind} commit(s) behind`;
  return `⚠️ index built @ ${short(f.builtSha)}, HEAD is ${short(f.headSha)} (${behind}) — snippets/line numbers may be stale; run \`code-brain build\` (<2s) or Read to confirm.`;
}

/** Compact banner for SessionStart / status: active state + freshness + rule. */
export function freshnessBanner(f: IndexFreshness): string {
  if (f.symbolCount === 0) {
    return "code-brain: index EMPTY — run `code-brain build` to enable symbol search.";
  }
  const warn = stalenessWarning(f);
  const state = warn
    ? warn
    : `code-brain: ACTIVE | index @ ${short(f.builtSha)} fresh | ${f.symbolCount} symbols`;
  return state;
}
