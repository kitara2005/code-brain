/** Mine git commit history for recurring fix/refactor patterns */
import { execFileSync } from "node:child_process";
import path from "node:path";
import type { DbDriver } from "../db/db-driver.js";

export interface GitPattern {
  category: "fix" | "refactor" | "feature";
  subject: string;
  hash: string;
  date: string;
  files: string[];
  module?: string;
}

/** Extract patterns from git log over the last N days */
export function extractGitPatterns(projectRoot: string, sinceDays: number = 7): GitPattern[] {
  const patterns: GitPattern[] = [];
  try {
    // Coerce to integer to prevent any injection into CLI arg
    const days = Math.max(0, Math.floor(Number(sinceDays) || 7));
    // Limit to 2000 commits to avoid ENOBUFS on large repos
    const log = execFileSync("git", [
      "log",
      `--since=${days} days ago`,
      "--max-count=2000",
      "--format=%H|%ai|%s",
      "--name-only",
    ], { cwd: projectRoot, encoding: "utf-8", maxBuffer: 200 * 1024 * 1024 });

    // Split by lines; each commit header starts with "hash|date|subject"
    const lines = log.split("\n");
    const commitChunks: string[][] = [];
    let current: string[] = [];
    const headerPattern = /^[0-9a-f]{40}\|/;
    for (const line of lines) {
      if (headerPattern.test(line)) {
        if (current.length) commitChunks.push(current);
        current = [line];
      } else if (line.trim()) {
        current.push(line);
      }
    }
    if (current.length) commitChunks.push(current);

    for (const commitLines of commitChunks) {
      if (commitLines.length === 0) continue;
      const header = commitLines[0];
      const [hash, date, ...subjectParts] = header.split("|");
      const subject = subjectParts.join("|").toLowerCase();
      const files = commitLines.slice(1);

      // Categorize commit
      let category: GitPattern["category"] | null = null;
      if (/\b(fix|bug|issue|resolve|patch)\b/.test(subject)) category = "fix";
      else if (/\b(refactor|cleanup|improve|optimize)\b/.test(subject)) category = "refactor";
      else if (/\b(feat|feature|add|implement|new)\b/.test(subject)) category = "feature";

      if (!category) continue;

      patterns.push({
        category,
        subject: subjectParts.join("|"),
        hash: hash.substring(0, 8),
        date: date.split(" ")[0],
        files,
        module: inferModule(files),
      });
    }
  } catch (e) {
    console.error("git-pattern-extractor: Failed to read git log:", e instanceof Error ? e.message : e);
  }

  return patterns;
}

/** Infer module from file paths (use most common top-level dir) */
function inferModule(files: string[]): string | undefined {
  const moduleCounts: Record<string, number> = {};
  for (const f of files) {
    const parts = f.split("/");
    if (parts.length >= 2) {
      const mod = parts.slice(-2, -1)[0] || parts[0];
      moduleCounts[mod] = (moduleCounts[mod] || 0) + 1;
    }
  }
  const top = Object.entries(moduleCounts).sort((a, b) => b[1] - a[1])[0];
  return top?.[0];
}

/** Import git patterns into activity_log as "decision" entries — deduped by commit hash */
export function importPatternsToActivity(db: DbDriver, patterns: GitPattern[]): number {
  // Dedup by commit hash: re-running `extract-patterns` (or overlapping with the
  // Stop-hook checkpoint) would otherwise re-insert the same commit every time and
  // inflate consolidation frequency/success counts. `p.hash` is the short (8-char)
  // commit hash — stable across re-runs for the same commit — stored in commit_hash,
  // which has a UNIQUE index (see schema.ts). "INSERT OR IGNORE" silently skips a
  // commit already imported instead of double-inserting it.
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO activity_log (timestamp, action_type, summary, files_changed, modules_affected, outcome, details, commit_hash)
     VALUES (?, ?, ?, ?, ?, 'done', ?, ?)`
  );
  let imported = 0;
  for (const p of patterns) {
    try {
      stmt.bind([
        p.date + "T00:00:00",
        p.category === "fix" ? "fix" : p.category === "refactor" ? "refactor" : "implement",
        p.subject,
        JSON.stringify(p.files.slice(0, 10)),
        p.module ? JSON.stringify([p.module]) : null,
        `Git commit ${p.hash}`,
        p.hash,
      ]);
      stmt.step();
      stmt.reset();
      // INSERT OR IGNORE reports no error on a dedup skip — check changes() so the
      // returned count reflects rows actually inserted, not attempts made.
      const changed = db.exec("SELECT changes()");
      if ((changed[0]?.values[0]?.[0] as number) > 0) imported++;
    } catch {
      // skip duplicates / errors
    }
  }
  stmt.free();
  return imported;
}
