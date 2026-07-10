#!/usr/bin/env node
/**
 * code-brain CLI
 *
 * Usage:
 *   code-brain build [path]    Build AST index + wiki skeleton
 *   code-brain serve           Start MCP server (stdio)
 *   code-brain lint            Check wiki freshness
 *   code-brain init            Create default config
 *   code-brain help            Show this help
 */
import { resolve } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const command = args[0] || "help";
// First non-flag arg is projectRoot, else CWD
const positionalPath = args.slice(1).find(a => !a.startsWith("--"));
const projectRoot = resolve(positionalPath || process.cwd());

switch (command) {
  case "build": {
    // Step 1: Build AST index (incremental by default, --force for full rebuild)
    process.argv[2] = projectRoot; // pass to index-builder
    // --force flag is read directly by index-builder from process.argv
    const indexModule = await import("../dist/indexer/index-builder.js");

    // Step 2: Generate wiki skeleton — merge with existing enrichment
    const { openDbReadOnly } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { generateWikiSkeleton } = await import("../dist/wiki/skeleton-generator.js");
    const config = loadConfig(projectRoot);
    const db = await openDbReadOnly(resolve(projectRoot, config.index.path));
    // Pass affected modules for incremental wiki (undefined = rebuild all)
    const changedModules = indexModule.buildAffectedModules;
    const pageCount = generateWikiSkeleton(db, projectRoot, config, changedModules);
    db.close();
    const mode = changedModules ? `${changedModules.size} changed modules` : "all modules";
    console.error(`\nWiki: ${pageCount} pages updated (${mode}) — enriched sections preserved`);

    // Re-index curated findings from their markdown source of truth.
    const { openDb: openDbW } = await import("../dist/db/index.js");
    const { initSchema: initSchemaW } = await import("../dist/schema.js");
    const { saveDb: saveDbW } = await import("../dist/db/index.js");
    const { indexFindings } = await import("../dist/findings/finding-indexer.js");
    const dbW = await openDbW(resolve(projectRoot, config.index.path));
    initSchemaW(dbW);
    const findingsRoot = resolve(projectRoot, config.findings.dir);
    const findingCount = indexFindings(dbW, findingsRoot);
    saveDbW(dbW, resolve(projectRoot, config.index.path));
    dbW.close();
    console.error(`Findings: ${findingCount} indexed from ${config.findings.dir}`);
    console.error(`\nNext: Run /code-brain in Claude Code to enrich wiki with LLM.`);
    break;
  }

  case "watch": {
    const { openDb } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { initSchema } = await import("../dist/schema.js");
    const { startWatchMode } = await import("../dist/indexer/watch-mode.js");
    const watchConfig = loadConfig(projectRoot);
    const watchDbPath = resolve(projectRoot, watchConfig.index.path);

    // Initial build if no index exists (uses its own DB connection)
    const { statSync } = await import("node:fs");
    if (!existsSync(watchDbPath) || statSync(watchDbPath).size < 100) {
      console.error("No index found, running initial build...");
      process.argv[2] = projectRoot;
      await import("../dist/indexer/index-builder.js");
    }

    // Open DB AFTER initial build completes (single connection)
    const watchDb = await openDb(watchDbPath);
    initSchema(watchDb);

    const watcher = startWatchMode(projectRoot, watchConfig, watchDb, watchDbPath);

    // Graceful shutdown
    const cleanup = () => {
      console.error("\nShutting down...");
      watcher.close();
      watchDb.close();
      process.exit(0);
    };
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
    break;
  }

  case "serve": {
    process.env.CODE_BRAIN_INDEX = process.env.CODE_BRAIN_INDEX
      || resolve(projectRoot, ".code-brain/index.db");
    process.env.CODE_BRAIN_ROOT = process.env.CODE_BRAIN_ROOT || projectRoot;
    await import("../dist/mcp/server.js");
    break;
  }

  case "init": {
    const { createDefaultConfig } = await import("../dist/config.js");
    const configPath = createDefaultConfig(projectRoot);
    console.log(`Created: ${configPath}`);
    console.log(`Edit it, then run: code-brain build`);
    break;
  }

  case "lint": {
    const { loadConfig } = await import("../dist/config.js");
    const config = loadConfig(projectRoot);
    const wikiDir = resolve(projectRoot, config.wiki.dir, "modules");
    if (!existsSync(wikiDir)) {
      console.error("No wiki found. Run: code-brain build");
      process.exit(1);
    }
    // Build basename → full-paths index once by querying the symbols DB
    const basenameMap = new Map(); // basename → string[] of full paths
    try {
      const { openDbReadOnly } = await import("../dist/db/index.js");
      const db = await openDbReadOnly(resolve(projectRoot, config.index.path));
      const stmt = db.prepare("SELECT DISTINCT file FROM symbols");
      while (stmt.step()) {
        const file = stmt.getAsObject().file;
        if (!file) continue;
        const base = file.split("/").pop();
        if (!basenameMap.has(base)) basenameMap.set(base, []);
        basenameMap.get(base).push(file);
      }
      stmt.free();
      db.close();
    } catch { /* no index yet — lint without resolution help */ }

    const files = readdirSync(wikiDir).filter(f => f.endsWith(".md"));
    let deadRefs = 0;
    let resolvedRefs = 0;
    let emptyPurpose = 0;
    let templateSkipped = 0;

    for (const f of files) {
      const content = readFileSync(resolve(wikiDir, f), "utf-8");

      // Check dead file references
      const refs = content.matchAll(/`([^`]+\.(ts|tsx|js|jsx|mjs|cjs|php|csp|py|go|rs|java|cs|swift|kt|kts|rb|cpp|hpp|cc|h|dart))`/g);
      for (const ref of refs) {
        const path = ref[1];

        // Skip template placeholders: contains <...>, {...}, [...]
        if (/[<{\[]/.test(path)) { templateSkipped++; continue; }

        // Exists at full path → OK
        if (existsSync(resolve(projectRoot, path))) continue;

        // Try basename resolution: if short name + unique match in index → OK
        if (!path.includes("/")) {
          const matches = basenameMap.get(path);
          if (matches && matches.length === 1) {
            console.error(`  ℹ️  ${f}: short ref '${path}' → should be '${matches[0]}'`);
            resolvedRefs++;
            continue;
          }
          if (matches && matches.length > 1) {
            console.error(`  ⚠️  ${f}: ambiguous ref '${path}' (${matches.length} matches)`);
            deadRefs++;
            continue;
          }
        }

        console.error(`  ⚠️  ${f}: dead ref → ${path}`);
        deadRefs++;
      }

      if (content.includes("_To be filled by")) emptyPurpose++;
    }
    console.log(`\nLint: ${files.length} pages`);
    console.log(`  Dead refs:         ${deadRefs}`);
    console.log(`  Short-name refs:   ${resolvedRefs} (resolvable — consider fixing to full paths)`);
    console.log(`  Template skipped:  ${templateSkipped} (placeholders like <name>)`);
    console.log(`  Unenriched:        ${emptyPurpose} (run /code-brain to enrich)`);
    console.log(`  OK:                ${files.length - emptyPurpose}`);
    break;
  }

  case "graph": {
    const { openDbReadOnly } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { generateGraph } = await import("../dist/graph/graph-generator.js");
    const config = loadConfig(projectRoot);
    const db = await openDbReadOnly(resolve(projectRoot, config.index.path));
    const outputPath = resolve(projectRoot, config.wiki.dir, "graph.html");
    const stats = generateGraph(db, outputPath, config.name);
    db.close();
    console.log(`Graph: ${stats.nodes} modules, ${stats.edges} relations → ${outputPath}`);
    // Auto-open in browser — use execFile to avoid shell injection via outputPath
    const { execFile } = await import("node:child_process");
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    execFile(opener, [outputPath], (err) => { if (err) console.error(`[warn] Could not open: ${err.message}`); });
    break;
  }

  case "extract-patterns": {
    const { openDb, saveDb } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { initSchema } = await import("../dist/schema.js");
    const { extractGitPatterns, importPatternsToActivity } = await import("../dist/memory/git-pattern-extractor.js");
    const config = loadConfig(projectRoot);
    const dbFile = resolve(projectRoot, config.index.path);
    const days = parseInt(args.find(a => a.startsWith("--since="))?.split("=")[1] || "7", 10);
    const db = await openDb(dbFile);
    initSchema(db);
    const patterns = extractGitPatterns(projectRoot, days);
    const imported = importPatternsToActivity(db, patterns);
    saveDb(db, dbFile);
    db.close();
    console.log(`Extracted ${patterns.length} patterns from git, imported ${imported} into activity log.`);
    break;
  }

  case "consolidate": {
    const { openDb, saveDb } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { initSchema } = await import("../dist/schema.js");
    const { consolidateActivity } = await import("../dist/memory/consolidation.js");
    const config = loadConfig(projectRoot);
    const dbFile = resolve(projectRoot, config.index.path);
    const days = parseInt(args.find(a => a.startsWith("--since="))?.split("=")[1] || "30", 10);
    const db = await openDb(dbFile);
    initSchema(db);
    const count = consolidateActivity(db, days);
    saveDb(db, dbFile);
    db.close();
    console.log(`Consolidated ${count} patterns from last ${days} days of activity.`);
    break;
  }

  case "recent-activity": {
    // Print recent activity — intended for SessionStart hook injection
    const { openDbReadOnly } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { formatRecentActivity } = await import("../dist/memory/recent-formatter.js");
    const cfgR = loadConfig(projectRoot);
    const dbR = await openDbReadOnly(resolve(projectRoot, cfgR.index.path));
    const daysR = parseInt(args.find(a => a.startsWith("--days="))?.split("=")[1] || "7", 10);
    const topR = parseInt(args.find(a => a.startsWith("--top="))?.split("=")[1] || "8", 10);
    const moduleR = args.find(a => a.startsWith("--module="))?.split("=")[1];
    const failuresR = args.includes("--failures-only");
    const out = formatRecentActivity(dbR, { days: daysR, top: topR, module: moduleR, failuresOnly: failuresR });
    dbR.close();
    process.stdout.write(out);
    break;
  }

  case "checkpoint": {
    // Auto-log activity from git diff since baseRef — intended for Stop hook
    const { openDb, saveDb } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { initSchema } = await import("../dist/schema.js");
    const { checkpoint } = await import("../dist/memory/checkpoint.js");
    const cfgC = loadConfig(projectRoot);
    const dbFileC = resolve(projectRoot, cfgC.index.path);
    const baseRef = args.find(a => a.startsWith("--base="))?.split("=")[1];
    const summaryArg = args.find(a => a.startsWith("--summary="))?.split("=")[1];
    const dbC = await openDb(dbFileC);
    initSchema(dbC);
    const result = checkpoint(dbC, projectRoot, { baseRef, summary: summaryArg });
    saveDb(dbC, dbFileC);
    dbC.close();
    if (result.logged) {
      console.log(`Checkpoint logged: ${result.summary} (${result.filesChanged} files, ${result.commits} commits, modules: ${result.modules.join(", ")})`);
    } else {
      console.log(`Checkpoint skipped: ${result.reason}`);
    }
    break;
  }

  case "check": {
    const { openDbReadOnly } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { checkRegressions, formatRegressions } = await import("../dist/analysis/symbol-regression.js");
    const config = loadConfig(projectRoot);
    const db = await openDbReadOnly(resolve(projectRoot, config.index.path));
    const baseRef = args.find(a => a.startsWith("--base="))?.split("=")[1] || "HEAD~1";
    const items = await checkRegressions(db, projectRoot, config, baseRef);
    db.close();
    console.log(formatRegressions(items));
    process.exit(items.some(i => i.severity === "breaking") ? 1 : 0);
    break;
  }

  case "cycles": {
    const { openDbReadOnly } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { detectCycles, formatCycles } = await import("../dist/analysis/cycle-detector.js");
    const config = loadConfig(projectRoot);
    const db = await openDbReadOnly(resolve(projectRoot, config.index.path));
    const cycles = detectCycles(db);
    db.close();
    console.log(formatCycles(cycles));
    process.exit(cycles.length > 0 ? 1 : 0);
    break;
  }

  case "stats": {
    const { openDbReadOnly } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { gatherStats, formatStats } = await import("../dist/analysis/stats-aggregator.js");
    const config = loadConfig(projectRoot);
    const dbPath = resolve(projectRoot, config.index.path);
    const db = await openDbReadOnly(dbPath);
    const stats = gatherStats(db, dbPath);
    db.close();
    console.log(formatStats(stats));
    break;
  }

  case "clear-memory": {
    const { openDb, saveDb } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { clearActivity } = await import("../dist/schema.js");
    const config = loadConfig(projectRoot);
    const dbFile = resolve(projectRoot, config.index.path);
    if (!existsSync(dbFile)) {
      console.error("No index found. Nothing to clear.");
      process.exit(1);
    }
    const db = await openDb(dbFile);
    clearActivity(db);
    saveDb(db, dbFile);
    db.close();
    console.log("Activity memory cleared.");
    break;
  }

  case "findings": {
    // List curated findings with freshness (index map). --stale = only stale.
    const { openDb: openDbF, saveDb: saveDbF } = await import("../dist/db/index.js");
    const { loadConfig } = await import("../dist/config.js");
    const { initSchema: initSchemaF } = await import("../dist/schema.js");
    const { indexFindings } = await import("../dist/findings/finding-indexer.js");
    const { loadAllFindings } = await import("../dist/findings/finding-store.js");
    const { checkFreshness } = await import("../dist/findings/freshness.js");
    const cfgF = loadConfig(projectRoot);
    const dbFileF = resolve(projectRoot, cfgF.index.path);
    const findingsRootF = resolve(projectRoot, cfgF.findings.dir);
    // Refresh the index from markdown so the listing reflects committed files.
    const dbF = await openDbF(dbFileF);
    initSchemaF(dbF);
    indexFindings(dbF, findingsRootF);
    saveDbF(dbF, dbFileF);
    dbF.close();
    const staleOnly = args.includes("--stale");
    const all = loadAllFindings(findingsRootF).filter(f => f.status !== "deprecated");
    const checked = all.map(f => ({ f, fr: checkFreshness(projectRoot, f) }))
      .filter(x => !staleOnly || !x.fr.fresh);
    if (checked.length === 0) { console.log(staleOnly ? "No stale findings." : "No findings yet."); break; }
    const staleN = all.filter(f => !checkFreshness(projectRoot, f).fresh).length;
    console.log(`Findings: ${all.length} total, ${staleN} stale\n`);
    for (const { f, fr } of checked.sort((a, b) => (a.f.domain || "").localeCompare(b.f.domain || ""))) {
      console.log(`${fr.fresh ? "✅" : "⚠️ "} ${f.domain || "(root)"}/${f.slug} — ${f.title}`);
      if (!fr.fresh) console.log(`     ${fr.reason}`);
    }
    break;
  }

  case "findings-doctor": {
    // Batch freshness sweep — prints stale findings, exits 1 if any (for hooks/CI).
    const { loadConfig } = await import("../dist/config.js");
    const { loadAllFindings } = await import("../dist/findings/finding-store.js");
    const { checkFreshness } = await import("../dist/findings/freshness.js");
    const cfgD = loadConfig(projectRoot);
    const findingsRootD = resolve(projectRoot, cfgD.findings.dir);
    const all = loadAllFindings(findingsRootD).filter(f => f.status !== "deprecated");
    const stale = all.map(f => ({ f, fr: checkFreshness(projectRoot, f) })).filter(x => !x.fr.fresh);
    if (stale.length === 0) { console.log(`All ${all.length} findings fresh.`); break; }
    console.log(`${stale.length}/${all.length} findings STALE — relearn before trusting:`);
    for (const { f, fr } of stale) console.log(`  ⚠️  ${f.slug} — ${fr.reason}`);
    process.exit(1);
    break;
  }

  case "session-start": {
    // SessionStart hook: auto-repair a stale index (incremental, fast), then emit a
    // freshness + adoption-rule banner as additionalContext.
    // Must never crash the session — always exit 0 with valid JSON.
    try {
      const { loadConfig } = await import("../dist/config.js");
      const { openDbReadOnly } = await import("../dist/db/index.js");
      const { getIndexFreshness } = await import("../dist/indexer/index-freshness.js");
      const { emitSessionStart } = await import("../dist/hooks/adoption-hooks.js");
      const cfg = loadConfig(projectRoot);
      const dbPath = resolve(projectRoot, cfg.index.path);

      // Auto-rebuild ONLY when an index already exists but is behind HEAD. We never
      // trigger a first full build here (too slow for a hook) — a missing index just
      // gets the "run code-brain build" banner. Incremental build is <2s.
      if (existsSync(dbPath) && cfg.index.autoRebuild !== false) {
        let stale = false;
        try {
          const probe = await openDbReadOnly(dbPath);
          const f = getIndexFreshness(probe, projectRoot);
          stale = f.gitAvailable && f.stale;
          probe.close();
        } catch { stale = false; }

        if (stale) {
          try {
            const { spawnSync } = await import("node:child_process");
            // Reuse this exact CLI (incremental build) in a child process so its
            // build logs go to the child's stderr, never our stdout (which must be
            // pure hook JSON). Bounded so a slow build can't hang session start.
            spawnSync(process.execPath, [process.argv[1], "build", projectRoot], {
              stdio: "ignore", timeout: 12000,
            });
          } catch { /* build failed/timed out — fall through and warn as stale */ }
        }
      }

      let db = null;
      if (existsSync(dbPath)) {
        try { db = await openDbReadOnly(dbPath); } catch { db = null; }
      }
      process.stdout.write(emitSessionStart(db, projectRoot));
      if (db) db.close();
    } catch {
      // Absolute fallback — still inject the rule even if the index is unavailable.
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: "code-brain: available. Rule: use code_brain_search before Grep/Glob for symbol names.",
        },
      }));
    }
    break;
  }

  case "pre-tool-nudge": {
    // PreToolUse hook (Grep|Glob): non-blocking reminder for symbol-shaped Greps.
    const { preToolNudge } = await import("../dist/hooks/adoption-hooks.js");
    let input = "";
    try {
      for await (const chunk of process.stdin) input += chunk;
    } catch { /* no stdin — allow silently */ }
    process.stdout.write(preToolNudge(input));
    break;
  }

  case "status": {
    // Human/CI-friendly index freshness report.
    const { loadConfig } = await import("../dist/config.js");
    const { openDbReadOnly } = await import("../dist/db/index.js");
    const { getIndexFreshness, freshnessBanner } = await import("../dist/indexer/index-freshness.js");
    const cfg = loadConfig(projectRoot);
    const dbPath = resolve(projectRoot, cfg.index.path);
    if (!existsSync(dbPath)) { console.log("No index. Run: code-brain build"); break; }
    const db = await openDbReadOnly(dbPath);
    console.log(freshnessBanner(getIndexFreshness(db, projectRoot)));
    db.close();
    break;
  }

  case "help":
  case "--help":
  case "-h": {
    console.log(`
code-brain — Turn any codebase into searchable knowledge for Claude Code

Usage:
  code-brain build [path] [--force]    Build index (incremental by default, --force for full rebuild)
  code-brain watch [path]              Watch source dirs + auto-rebuild on changes
  code-brain graph [path]              Generate interactive dependency graph (opens browser)
  code-brain serve                     Start MCP server (18 tools, stdio)
  code-brain status                    Show index freshness (built @ sha vs HEAD)
  code-brain lint                      Check wiki for dead refs and unenriched pages
  code-brain extract-patterns [--since=7] Mine git commits for fix/refactor patterns
  code-brain consolidate [--since=30]  Generalize activity log → patterns library
  code-brain recent-activity [--days=7] [--top=8] [--module=X] [--failures-only]
                                       Print recent activity (for SessionStart hook)
  code-brain checkpoint [--base=REF]   Auto-log git diff since REF (for Stop hook)
  code-brain check [--base=HEAD~1]     Detect symbol regressions vs a git ref (exit 1 if breaking)
  code-brain cycles                    Detect circular module dependencies (exit 1 if found)
  code-brain stats                     Show codebase health + agent activity metrics
  code-brain findings [--stale]        List curated findings + freshness (--stale = only stale)
  code-brain findings-doctor           Sweep findings for staleness (exit 1 if any; for hooks/CI)
  code-brain session-start             Emit SessionStart hook JSON (index banner + rule)
  code-brain pre-tool-nudge            Emit PreToolUse hook JSON (Grep→search nudge; reads stdin)
  code-brain clear-memory              Delete all activity memory entries
  code-brain init                      Create code-brain.config.json template
  code-brain help                      Show this help

Workflow:
  1. code-brain init                     Create config
  2. code-brain build                    Build index + wiki skeleton
  3. Claude Code → /code-brain           Enrich wiki with LLM
  4. New Claude Code session             Auto-uses MCP tools + wiki

MCP Tools (available after build):
  code_brain_search("query")         Fuzzy search symbols + modules
  code_brain_module("name")          Module summary, key files, gotchas
  code_brain_symbol("name")          Exact symbol → file:line
  code_brain_relations("name")       Module dependency graph
  code_brain_file_symbols("file")    All symbols in a file
  code_brain_blast_radius("file")    Check change impact — affected modules + risk level
  code_brain_cycles()                Detect circular module dependencies
  code_brain_duplicates("name?")     Find cross-module symbol name collisions
  code_brain_finding_search("q")     Search curated findings (freshness-checked)
  code_brain_finding_get("slug")     Full finding + freshness verdict
  code_brain_finding_save({...})     Save durable knowledge → git-committable markdown
  code_brain_finding_verify("slug")  Re-stamp a finding as verified vs current HEAD
  code_brain_finding_list()          Browse findings map (domain, freshness)
  code_brain_status()                Index freshness — built @ sha vs HEAD, counts
`);
    break;
  }

  default:
    console.error(`Unknown command: ${command}`);
    console.error(`Run: code-brain help`);
    process.exit(1);
}
