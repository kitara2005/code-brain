import type { DbDriver } from "./db/db-driver.js";

/** Initialize SQLite schema */
export function initSchema(db: DbDriver): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS modules (
      name TEXT PRIMARY KEY,
      path TEXT,
      purpose TEXT,
      key_files TEXT,
      dependencies TEXT,
      depended_by TEXT,
      gotchas TEXT,
      file_count INTEGER
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS symbols (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      file TEXT NOT NULL,
      line_start INTEGER NOT NULL,
      line_end INTEGER,
      signature TEXT,
      module TEXT,
      scope TEXT,
      snippet TEXT
    )
  `);
  // Upgrade older schema
  try { db.run(`ALTER TABLE symbols ADD COLUMN snippet TEXT`); } catch {}

  db.run(`CREATE INDEX IF NOT EXISTS idx_sym_name ON symbols(name)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sym_name_lower ON symbols(lower(name))`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sym_file ON symbols(file)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sym_module ON symbols(module)`);

  db.run(`
    CREATE TABLE IF NOT EXISTS relations (
      source TEXT NOT NULL,
      target TEXT NOT NULL,
      kind TEXT NOT NULL,
      details TEXT,
      PRIMARY KEY (source, target, kind)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);

  // Session memory — Claude's activity log (7 days default)
  db.run(`
    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      session_id TEXT,
      action_type TEXT NOT NULL,
      summary TEXT NOT NULL,
      files_changed TEXT,
      modules_affected TEXT,
      outcome TEXT DEFAULT 'done',
      details TEXT,
      reflection TEXT,
      attempt_history TEXT,
      conditions_failed TEXT
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_activity_time ON activity_log(timestamp)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_activity_outcome ON activity_log(outcome)`);

  // Add reflection columns if upgrading from older schema (idempotent)
  try { db.run(`ALTER TABLE activity_log ADD COLUMN reflection TEXT`); } catch {}
  try { db.run(`ALTER TABLE activity_log ADD COLUMN attempt_history TEXT`); } catch {}
  try { db.run(`ALTER TABLE activity_log ADD COLUMN conditions_failed TEXT`); } catch {}

  // Dedup key for git-mined entries (see git-pattern-extractor.ts) — nullable because
  // manual/session-checkpoint entries (checkpoint.ts) have no single commit hash. A
  // partial UNIQUE index (WHERE commit_hash IS NOT NULL) lets many NULLs coexist while
  // still rejecting re-imports of the same commit (extract-patterns re-run, or overlap
  // with the Stop-hook checkpoint), which previously double-inserted and inflated counts.
  try { db.run(`ALTER TABLE activity_log ADD COLUMN commit_hash TEXT`); } catch {}
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_activity_commit_hash ON activity_log(commit_hash) WHERE commit_hash IS NOT NULL`);

  // File-level summaries (extracted from top comment/docstring + exports)
  db.run(`
    CREATE TABLE IF NOT EXISTS file_summaries (
      file TEXT PRIMARY KEY,
      module TEXT,
      summary TEXT,
      exports TEXT,
      imports TEXT,
      line_count INTEGER
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_file_sum_module ON file_summaries(module)`);

  // Consolidated patterns library (semantic memory)
  db.run(`
    CREATE TABLE IF NOT EXISTS patterns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT,
      modules TEXT,
      approach TEXT,
      gotchas TEXT,
      references_json TEXT,
      success_rate REAL,
      times_used INTEGER DEFAULT 1,
      last_used TEXT DEFAULT (datetime('now'))
    )
  `);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_patterns_name ON patterns(name)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_patterns_category ON patterns(category)`);

  // Semantic pattern columns (v0.4.0 upgrade — when to use, constraints, trade-offs)
  try { db.run(`ALTER TABLE patterns ADD COLUMN when_to_use TEXT`); } catch {}
  try { db.run(`ALTER TABLE patterns ADD COLUMN when_not_to_use TEXT`); } catch {}
  try { db.run(`ALTER TABLE patterns ADD COLUMN tradeoff TEXT`); } catch {}

  // File metadata for incremental builds (Phase 2 populates this)
  db.run(`
    CREATE TABLE IF NOT EXISTS file_meta (
      file TEXT PRIMARY KEY,
      mtime INTEGER NOT NULL,
      size INTEGER NOT NULL,
      hash_prefix TEXT,
      symbol_count INTEGER,
      parse_time_ms INTEGER
    )
  `);

  // Curated findings (durable, human/agent-authored knowledge about the code).
  // Source of truth is markdown files under findings/; this table is a derived
  // search index rebuilt from them. Each finding records the git ref + source
  // paths it was verified against, so a freshness gate can flag it as stale.
  db.run(`
    CREATE TABLE IF NOT EXISTS findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      domain TEXT,
      body TEXT NOT NULL,
      source_paths TEXT,
      git_ref TEXT,
      last_verified TEXT,
      ttl_days INTEGER DEFAULT 60,
      confidence TEXT DEFAULT 'medium',
      status TEXT DEFAULT 'active',
      related TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_findings_slug ON findings(slug)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_findings_domain ON findings(domain)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_findings_status ON findings(status)`);

  // FTS5 over findings for O(log n) recall as the store grows to thousands.
  try {
    db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS findings_fts
        USING fts5(slug, title, body, domain, content=findings, content_rowid=id)
    `);
    db.run(`CREATE TRIGGER IF NOT EXISTS findings_ai AFTER INSERT ON findings BEGIN
      INSERT INTO findings_fts(rowid, slug, title, body, domain) VALUES (new.id, new.slug, new.title, new.body, new.domain);
    END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS findings_ad AFTER DELETE ON findings BEGIN
      INSERT INTO findings_fts(findings_fts, rowid, slug, title, body, domain) VALUES ('delete', old.id, old.slug, old.title, old.body, old.domain);
    END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS findings_au AFTER UPDATE ON findings BEGIN
      INSERT INTO findings_fts(findings_fts, rowid, slug, title, body, domain) VALUES ('delete', old.id, old.slug, old.title, old.body, old.domain);
      INSERT INTO findings_fts(rowid, slug, title, body, domain) VALUES (new.id, new.slug, new.title, new.body, new.domain);
    END`);
  } catch {
    // FTS5 not available — findings still queryable via LIKE fallback
  }

  // FTS5 virtual table for fast fuzzy symbol search (only if SQLite supports it)
  try {
    db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts
        USING fts5(name, kind, module, content=symbols, content_rowid=id)
    `);
    // Triggers auto-sync FTS index with symbols table — avoids full rebuild per incremental
    db.run(`CREATE TRIGGER IF NOT EXISTS symbols_ai AFTER INSERT ON symbols BEGIN
      INSERT INTO symbols_fts(rowid, name, kind, module) VALUES (new.id, new.name, new.kind, new.module);
    END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS symbols_ad AFTER DELETE ON symbols BEGIN
      INSERT INTO symbols_fts(symbols_fts, rowid, name, kind, module) VALUES ('delete', old.id, old.name, old.kind, old.module);
    END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS symbols_au AFTER UPDATE ON symbols BEGIN
      INSERT INTO symbols_fts(symbols_fts, rowid, name, kind, module) VALUES ('delete', old.id, old.name, old.kind, old.module);
      INSERT INTO symbols_fts(rowid, name, kind, module) VALUES (new.id, new.name, new.kind, new.module);
    END`);
  } catch {
    // FTS5 not available in this SQLite build — skip silently
  }

  // Schema version tracking for auto-migration
  db.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '2')");
}

/** Cleanup activity entries older than retentionDays */
export function cleanupActivity(db: DbDriver, retentionDays: number = 7): number {
  db.run("DELETE FROM activity_log WHERE timestamp < datetime('now', '-' || ? || ' days')", [retentionDays]);
  const result = db.exec("SELECT changes()");
  return result[0]?.values[0]?.[0] as number || 0;
}

/** Clear all activity entries */
export function clearActivity(db: DbDriver): void {
  db.run("DELETE FROM activity_log");
}

/** Clear index tables (symbols, modules, relations, file_summaries) but KEEP activity_log + patterns */
export function clearIndex(db: DbDriver): void {
  db.run("DELETE FROM symbols");
  // Rebuild FTS5 from empty content — faster than N per-row trigger deletes
  try { db.run("INSERT INTO symbols_fts(symbols_fts) VALUES('rebuild')"); } catch {}
  db.run("DELETE FROM modules");
  db.run("DELETE FROM relations");
  db.run("DELETE FROM file_summaries");
  db.run("DELETE FROM file_meta");
  db.run("DELETE FROM meta WHERE key != 'schema_version'");
}

/** Clear findings index (derived from markdown — repopulated by indexFindings). */
export function clearFindings(db: DbDriver): void {
  db.run("DELETE FROM findings");
  try { db.run("INSERT INTO findings_fts(findings_fts) VALUES('rebuild')"); } catch {}
}
