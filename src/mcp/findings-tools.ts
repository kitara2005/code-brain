/**
 * Curated-findings MCP tools. Findings are durable, git-committed knowledge
 * about the code. The freshness gate is baked into search/get: every returned
 * finding is checked against the current git HEAD and labelled ✅ fresh or
 * ⚠️ STALE — the agent can never read a finding without seeing its freshness.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DbDriver } from "../db/db-driver.js";
import type { CodeBrainConfig } from "../config.js";
import type { Finding } from "../types.js";
import { queryRows, escLike, escFts5 } from "../db/query-helpers.js";
import { saveDb } from "../db/index.js";
import { getGitHead } from "../indexer/git-utils.js";
import { checkFreshness } from "../findings/freshness.js";
import { writeFinding, loadFinding, findingPath } from "../findings/finding-store.js";
import { upsertFinding } from "../findings/finding-indexer.js";
import path from "node:path";

/** Reconstruct a Finding from a DB row (JSON columns parsed). */
function rowToFinding(r: any): Finding {
  return {
    slug: r.slug,
    title: r.title,
    domain: r.domain || undefined,
    body: r.body || "",
    source_paths: parseJsonArray(r.source_paths),
    git_ref: r.git_ref || undefined,
    last_verified: r.last_verified || undefined,
    ttl_days: r.ttl_days ?? 60,
    confidence: (r.confidence as Finding["confidence"]) || "medium",
    status: (r.status as Finding["status"]) || "active",
    related: parseJsonArray(r.related),
  };
}

function parseJsonArray(s: string | null | undefined): string[] {
  if (!s) return [];
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; }
}

/** One-line freshness badge for a finding. */
function badge(projectRoot: string, f: Finding): string {
  const fr = checkFreshness(projectRoot, f);
  return fr.fresh ? `✅ fresh (${fr.reason})` : `⚠️ STALE — ${fr.reason}; RELEARN before trusting`;
}

export function registerFindingsTools(
  server: McpServer,
  db: DbDriver,
  indexPath: string,
  projectRoot: string,
  config: CodeBrainConfig,
): void {
  const findingsRoot = path.resolve(projectRoot, config.findings.dir);

  server.tool(
    "code_brain_finding_search",
    "Search curated findings (durable knowledge about this codebase: gotchas, conventions, architecture decisions). Each result is freshness-checked against current git HEAD — heed ⚠️ STALE and relearn from code before trusting.",
    {
      query: z.string().describe("Keywords — matched against title, body, domain"),
      domain: z.string().optional().describe("Restrict to a domain prefix, e.g. 'backend/auth'"),
      include_stale: z.boolean().optional().default(true).describe("Include stale findings (labelled) vs fresh-only"),
      limit: z.number().optional().default(10),
    },
    async ({ query: q, domain, include_stale, limit }) => {
      try {
        let rows: any[] = [];
        try {
          const words = q.split(/\s+/).map((w) => escFts5(w)).filter((w) => w.length > 0);
          if (words.length === 0) throw new Error("empty query after sanitization");
          const ftsQuery = words.map((w) => `"${w}"*`).join(" ");
          const params: any[] = [ftsQuery];
          const joins: string[] = [];
          if (domain) { joins.push("AND fd.domain LIKE ? ESCAPE '\\'"); params.push(`${escLike(domain)}%`); }
          params.push(limit);
          rows = queryRows(db,
            `SELECT fd.* FROM findings_fts ft JOIN findings fd ON fd.id = ft.rowid
             WHERE findings_fts MATCH ? ${joins.join(" ")} ORDER BY ft.rank LIMIT ?`, params);
        } catch { /* FTS5 unavailable — LIKE fallback */ }

        if (rows.length === 0) {
          const conditions = ["(lower(title) LIKE lower(?) ESCAPE '\\' OR lower(body) LIKE lower(?) ESCAPE '\\')"];
          const params: any[] = [`%${escLike(q)}%`, `%${escLike(q)}%`];
          if (domain) { conditions.push("domain LIKE ? ESCAPE '\\'"); params.push(`${escLike(domain)}%`); }
          params.push(limit);
          rows = queryRows(db, `SELECT * FROM findings WHERE ${conditions.join(" AND ")} LIMIT ?`, params);
        }

        const findings = rows.map(rowToFinding).filter((f) => f.status !== "deprecated");
        const checked = findings
          .map((f) => ({ f, fr: checkFreshness(projectRoot, f) }))
          .filter((x) => include_stale || x.fr.fresh);

        if (checked.length === 0) return { content: [{ type: "text" as const, text: `No findings for: ${q}` }] };

        const lines = checked.map(({ f, fr }) => {
          const mark = fr.fresh ? "✅" : "⚠️";
          const dom = f.domain ? ` [${f.domain}]` : "";
          const status = fr.fresh ? "fresh" : `STALE — ${fr.reason}`;
          return `${mark} ${f.slug}${dom} — ${f.title}\n   ${status}\n   → code_brain_finding_get("${f.slug}") for detail`;
        });
        return { content: [{ type: "text" as const, text: `Findings (${checked.length}):\n${lines.join("\n")}` }] };
      } catch (e) {
        console.error("finding_search error:", e);
        return { content: [{ type: "text" as const, text: "Failed to search findings." }] };
      }
    }
  );

  server.tool(
    "code_brain_finding_get",
    "Get a curated finding by slug, with its full body and a freshness verdict. If ⚠️ STALE, re-read the cited source and call code_brain_finding_verify after confirming.",
    { slug: z.string() },
    async ({ slug }) => {
      try {
        const rows = queryRows(db, `SELECT * FROM findings WHERE slug = ?`, [slug]);
        if (rows.length === 0) return { content: [{ type: "text" as const, text: `No finding: ${slug}` }] };
        const f = rowToFinding(rows[0]);
        const fr = checkFreshness(projectRoot, f);
        const header = [
          `${fr.fresh ? "✅" : "⚠️"} ${f.slug} — ${f.title}`,
          f.domain ? `domain: ${f.domain}` : null,
          `confidence: ${f.confidence} | verified: ${f.last_verified || "never"} @ ${f.git_ref?.slice(0, 8) || "no-ref"}`,
          `freshness: ${fr.fresh ? fr.reason : `STALE — ${fr.reason}`}`,
          fr.changedFiles.length ? `changed since verified:\n  ${fr.changedFiles.join("\n  ")}` : null,
          f.source_paths.length ? `source_paths: ${f.source_paths.join(", ")}` : null,
          f.related.length ? `related: ${f.related.join(", ")}` : null,
        ].filter(Boolean).join("\n");
        return { content: [{ type: "text" as const, text: `${header}\n\n${f.body}` }] };
      } catch (e) {
        console.error("finding_get error:", e);
        return { content: [{ type: "text" as const, text: "Failed to read finding." }] };
      }
    }
  );

  server.tool(
    "code_brain_finding_save",
    "Save a durable finding about the code (gotcha, convention, architecture decision). Writes a git-committable markdown file and indexes it. Auto-stamps the current git HEAD + today as the verification point. Cite source_paths so the freshness gate can detect when the finding goes stale.",
    {
      slug: z.string().describe("kebab-case unique id, e.g. 'auth-token-refresh-race'"),
      title: z.string().describe("<=12 words"),
      body: z.string().describe("Finding + Evidence (file:line) + Apply. Telegraphic."),
      domain: z.string().optional().describe("Module path, e.g. 'backend/auth'"),
      source_paths: z.array(z.string()).optional().describe("Repo-relative files the finding is based on"),
      confidence: z.enum(["high", "medium", "low"]).optional().default("medium"),
      ttl_days: z.number().optional(),
      related: z.array(z.string()).optional().describe("slugs of related findings"),
    },
    async ({ slug, title, body, domain, source_paths, confidence, ttl_days, related }) => {
      try {
        // Markdown key is <domain>/<slug>.md, but the DB has UNIQUE(slug) — two findings
        // sharing a slug in different domains would silently overwrite each other in the
        // index and make loadFinding(slug) filesystem-order nondeterministic. Enforce
        // global slug uniqueness here: a slug may only be reused at the SAME domain (a
        // legitimate update), never at a different one.
        const existing = loadFinding(findingsRoot, slug);
        if (existing && (existing.domain || "") !== (domain || "")) {
          const existingRel = path.relative(projectRoot, findingPath(findingsRoot, existing));
          return {
            content: [{
              type: "text" as const,
              text: `Refused: slug '${slug}' already exists at ${existingRel} (domain: ${existing.domain || "(root)"}). ` +
                `Slugs must be globally unique — pick a different slug, or omit/match domain '${existing.domain || "(root)"}' to update the existing finding.`,
            }],
          };
        }

        const today = new Date().toISOString().slice(0, 10);
        const finding: Finding = {
          slug, title, domain, body,
          source_paths: source_paths ?? [],
          git_ref: getGitHead(projectRoot) || undefined,
          last_verified: today,
          ttl_days: ttl_days ?? config.findings.defaultTtlDays,
          confidence: confidence || "medium",
          status: "active",
          related: related ?? [],
        };
        const filePath = writeFinding(findingsRoot, finding);
        upsertFinding(db, finding);
        saveDb(db, indexPath);
        const rel = path.relative(projectRoot, filePath);
        return { content: [{ type: "text" as const, text: `Saved finding '${slug}' → ${rel} (verified @ ${finding.git_ref?.slice(0, 8) || "no-git"}). Commit ${rel} to share with the team.` }] };
      } catch (e) {
        console.error("finding_save error:", e);
        return { content: [{ type: "text" as const, text: `Failed to save finding: ${e instanceof Error ? e.message : e}` }] };
      }
    }
  );

  server.tool(
    "code_brain_finding_verify",
    "Re-stamp a finding as freshly verified against current git HEAD. Call ONLY after re-reading the cited source and confirming the finding still holds — this clears a STALE flag.",
    { slug: z.string() },
    async ({ slug }) => {
      try {
        const rows = queryRows(db, `SELECT * FROM findings WHERE slug = ?`, [slug]);
        if (rows.length === 0) return { content: [{ type: "text" as const, text: `No finding: ${slug}` }] };
        const f = rowToFinding(rows[0]);
        f.git_ref = getGitHead(projectRoot) || undefined;
        f.last_verified = new Date().toISOString().slice(0, 10);
        writeFinding(findingsRoot, f);
        upsertFinding(db, f);
        saveDb(db, indexPath);
        return { content: [{ type: "text" as const, text: `Re-verified '${slug}' @ ${f.git_ref?.slice(0, 8) || "no-git"} (${f.last_verified}).` }] };
      } catch (e) {
        console.error("finding_verify error:", e);
        return { content: [{ type: "text" as const, text: "Failed to verify finding." }] };
      }
    }
  );

  server.tool(
    "code_brain_finding_list",
    "List curated findings as a compact map (slug, domain, freshness). Use to browse what durable knowledge exists before searching.",
    {
      domain: z.string().optional().describe("Restrict to a domain prefix"),
      stale_only: z.boolean().optional().default(false).describe("Only findings needing relearn"),
    },
    async ({ domain, stale_only }) => {
      try {
        const conditions: string[] = ["status != 'deprecated'"];
        const params: any[] = [];
        if (domain) { conditions.push("domain LIKE ? ESCAPE '\\'"); params.push(`${escLike(domain)}%`); }
        const rows = queryRows(db,
          `SELECT * FROM findings WHERE ${conditions.join(" AND ")} ORDER BY domain, slug`, params);
        const items = rows.map(rowToFinding)
          .map((f) => ({ f, fr: checkFreshness(projectRoot, f) }))
          .filter((x) => !stale_only || !x.fr.fresh);

        if (items.length === 0) return { content: [{ type: "text" as const, text: stale_only ? "No stale findings." : "No findings yet." }] };
        const total = rows.length;
        const staleCount = items.filter((x) => !x.fr.fresh).length;
        const lines = items.map(({ f, fr }) => `${fr.fresh ? "✅" : "⚠️"} ${f.domain || "(root)"}/${f.slug} — ${f.title}`);
        return { content: [{ type: "text" as const, text: `Findings: ${total} total, ${staleCount} stale\n${lines.join("\n")}` }] };
      } catch (e) {
        console.error("finding_list error:", e);
        return { content: [{ type: "text" as const, text: "Failed to list findings." }] };
      }
    }
  );
}
