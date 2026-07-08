/**
 * Freshness gate for curated findings.
 *
 * A finding records the git ref (git_ref) and source_paths it was verified
 * against. It is STALE when the cited files changed since that ref:
 *
 *     git log <git_ref>..HEAD -- <source_paths>
 *
 * Non-empty output ⇒ cited code moved ⇒ relearn before trusting the finding.
 * A TTL backstop covers findings with no source_paths (nothing to diff).
 */
import { execFileSync } from "node:child_process";
import type { Finding, FreshnessResult } from "../types.js";

/** Check whether a finding is still fresh against the current git HEAD. */
export function checkFreshness(projectRoot: string, finding: Finding): FreshnessResult {
  if (finding.status === "deprecated") {
    return { fresh: false, reason: "deprecated", changedFiles: [] };
  }

  // No git ref recorded → fall back to TTL only.
  if (!finding.git_ref) {
    return ttlBackstop(finding);
  }

  // With source paths: diff them between the verified ref and HEAD.
  if (finding.source_paths.length > 0) {
    try {
      const out = execFileSync(
        "git",
        ["log", "--name-only", "--pretty=format:", `${finding.git_ref}..HEAD`, "--", ...finding.source_paths],
        { cwd: projectRoot, encoding: "utf-8" },
      );
      const changedFiles = [...new Set(out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))];
      if (changedFiles.length > 0) {
        return { fresh: false, reason: `source changed since ${short(finding.git_ref)}`, changedFiles };
      }
      return { fresh: true, reason: `verified at ${short(finding.git_ref)}, source unchanged`, changedFiles: [] };
    } catch (e) {
      // Bad ref (e.g. history rewritten) or not a git repo — treat as needing relearn.
      return { fresh: false, reason: `cannot diff ${short(finding.git_ref)} (${errMsg(e)})`, changedFiles: [] };
    }
  }

  // Git ref but no source paths → TTL backstop.
  return ttlBackstop(finding);
}

/** TTL-only check for findings that cite no source files. */
function ttlBackstop(finding: Finding): FreshnessResult {
  if (!finding.last_verified) {
    return { fresh: false, reason: "never verified", changedFiles: [] };
  }
  const verified = Date.parse(finding.last_verified);
  if (Number.isNaN(verified)) {
    return { fresh: false, reason: "invalid last_verified date", changedFiles: [] };
  }
  const ageDays = (Date.now() - verified) / 86_400_000;
  if (ageDays > finding.ttl_days) {
    return { fresh: false, reason: `TTL expired (${Math.round(ageDays)}d > ${finding.ttl_days}d)`, changedFiles: [] };
  }
  return { fresh: true, reason: `within TTL (${Math.round(ageDays)}d ≤ ${finding.ttl_days}d)`, changedFiles: [] };
}

function short(ref: string): string {
  return ref.length > 8 ? ref.slice(0, 8) : ref;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message.split("\n")[0] : String(e);
}
