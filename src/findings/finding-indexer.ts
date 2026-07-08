/**
 * Index curated findings from their markdown source into SQLite for FTS search.
 * Markdown under findings.dir is the source of truth; this rebuilds the derived
 * `findings` table (and its FTS index) from it.
 */
import type { DbDriver } from "../db/db-driver.js";
import type { Finding } from "../types.js";
import { clearFindings } from "../schema.js";
import { loadAllFindings } from "./finding-store.js";

/** Insert or replace a single finding row (by slug). */
export function upsertFinding(db: DbDriver, f: Finding): void {
  const stmt = db.prepare(`
    INSERT INTO findings (slug, title, domain, body, source_paths, git_ref, last_verified, ttl_days, confidence, status, related, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(slug) DO UPDATE SET
      title=excluded.title, domain=excluded.domain, body=excluded.body,
      source_paths=excluded.source_paths, git_ref=excluded.git_ref,
      last_verified=excluded.last_verified, ttl_days=excluded.ttl_days,
      confidence=excluded.confidence, status=excluded.status,
      related=excluded.related, updated_at=datetime('now')
  `);
  try {
    stmt.bind([
      f.slug, f.title, f.domain ?? null, f.body,
      JSON.stringify(f.source_paths), f.git_ref ?? null, f.last_verified ?? null,
      f.ttl_days, f.confidence, f.status, JSON.stringify(f.related),
    ]);
    stmt.step();
  } finally {
    stmt.free();
  }
}

/** Rebuild the entire findings index from markdown. Returns count indexed. */
export function indexFindings(db: DbDriver, findingsRoot: string): number {
  const findings = loadAllFindings(findingsRoot);
  clearFindings(db);
  for (const f of findings) upsertFinding(db, f);
  return findings.length;
}
