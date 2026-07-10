import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DbDriver } from "../db/db-driver.js";
import { queryRows, escLike, escFts5 } from "../db/query-helpers.js";
import { getIndexFreshness, stalenessWarning } from "../indexer/index-freshness.js";

function formatSymbols(rows: any[]): string {
  return rows.map((r) =>
    `[${r.kind}] ${r.scope ? `${r.scope}::` : ""}${r.name} — ${r.file}:${r.line_start}${r.signature ? ` ${r.signature}` : ""}${r.module ? ` (${r.module})` : ""}`
  ).join("\n");
}

function safeJson(s: string): string[] {
  try { return JSON.parse(s) || []; } catch { return []; }
}

/** Append the index-staleness warning to line-number-bearing output, once. */
function withStaleness(db: DbDriver, projectRoot: string, text: string): string {
  const warn = stalenessWarning(getIndexFreshness(db, projectRoot));
  return warn ? `${text}\n\n${warn}` : text;
}

/** Actionable message when a symbol lookup finds nothing — steer, don't dead-end. */
function noMatch(query: string): string {
  return `No indexed symbol matches "${query}". Either: (a) the index is stale — run \`code-brain build\` (<2s) and retry; (b) "${query}" is a string literal / route / error message / config key — use Grep for those; or (c) it's in an unparsed language.`;
}

/** Register search/query MCP tools on the server */
export function registerSearchTools(server: McpServer, db: DbDriver, projectRoot: string): void {
  server.tool(
    "code_brain_search",
    "Find a function / class / method / type / module BY NAME. Use this INSTEAD of Grep or Glob when you know (part of) a symbol's name — returns file:line ranked by relevance in one call, no file scanning. Use Grep instead for string literals, routes, error messages, config keys, or JSX/HTML text (those are not indexed symbol names).",
    {
      query: z.string().describe("A symbol name or fragment (e.g. 'authMiddleware', 'user service')"),
      module: z.string().optional().describe("Filter by module name"),
      kind: z.string().optional().describe("Filter by symbol kind: class, function, method, interface, type"),
      limit: z.number().optional().default(10),
    },
    async ({ query: q, module: mod, kind, limit }) => {
      try {
        const qLower = q.toLowerCase();
        let rows: any[] = [];

        const runFts = (matchExpr: string): any[] => {
          const params: any[] = [matchExpr, qLower];
          const joins: string[] = [];
          if (mod) { joins.push("AND s.module = ?"); params.push(mod); }
          if (kind) { joins.push("AND s.kind = ?"); params.push(kind); }
          params.push(limit);
          return queryRows(db,
            `SELECT s.name, s.kind, s.file, s.line_start, s.signature, s.module, s.scope
             FROM symbols_fts f JOIN symbols s ON s.id = f.rowid
             WHERE symbols_fts MATCH ? ${joins.join(" ")}
             ORDER BY (lower(s.name) = ?) DESC, length(s.name) ASC, f.rank LIMIT ?`, params);
        };

        try {
          const words = q.split(/\s+/).map(w => escFts5(w)).filter(w => w.length > 0);
          if (words.length > 0) {
            // Precise first: AND of prefix terms.
            rows = runFts(words.map(w => `"${w}"*`).join(" "));
            // camelCase / multi-word miss: retry OR-ing terms + the concatenated
            // form, since unicode61 keeps "UserService" as one token.
            if (rows.length === 0 && words.length > 1) {
              const concat = escFts5(words.join(""));
              const orExpr = [...words.map(w => `"${w}"*`), `"${concat}"*`].join(" OR ");
              rows = runFts(orExpr);
            }
          }
        } catch { /* FTS5 not available — fall through to LIKE */ }

        if (rows.length === 0) {
          const conditions = [`lower(name) LIKE lower(?) ESCAPE '\\'`];
          const params: any[] = [`%${escLike(q)}%`, qLower];
          if (mod) { conditions.push("module = ?"); params.push(mod); }
          if (kind) { conditions.push("kind = ?"); params.push(kind); }
          params.push(limit);
          rows = queryRows(db,
            `SELECT name, kind, file, line_start, signature, module, scope FROM symbols
             WHERE ${conditions.join(" AND ")}
             ORDER BY (lower(name) = ?) DESC, length(name) ASC, name LIMIT ?`,
            [params[0], ...params.slice(1)]);
        }

        if (rows.length < limit && !kind) {
          const modRows = queryRows(db,
            `SELECT name, path as file, 0 as line_start, '' as signature, '' as scope, name as module, 'module' as kind
             FROM modules WHERE lower(name) LIKE lower(?) ESCAPE '\\' OR lower(purpose) LIKE lower(?) ESCAPE '\\' LIMIT ?`,
            [`%${escLike(q)}%`, `%${escLike(q)}%`, limit - rows.length]);
          rows = [...rows, ...modRows];
        }

        const body = rows.length ? formatSymbols(rows) : noMatch(q);
        return { content: [{ type: "text" as const, text: withStaleness(db, projectRoot, body) }] };
      } catch (e) {
        console.error("code_brain_search error:", e);
        return { content: [{ type: "text" as const, text: `Search error for "${q}" — the index may be corrupt; run \`code-brain build\`. (details in server logs)` }] };
      }
    }
  );

  server.tool(
    "code_brain_module",
    "Module overview: files, dependencies, symbol count (always accurate from AST), plus LLM-enriched purpose/gotchas when available. Use when starting work on a module to get its shape without reading every file.",
    { name: z.string() },
    async ({ name }) => {
      try {
        const rows = queryRows(db, `SELECT * FROM modules WHERE name = ?`, [name]);
        if (!rows.length) return { content: [{ type: "text" as const, text: `Module '${name}' not found. Run \`code-brain build\` if it's new, or check the name via code_brain_search.` }] };
        const r = rows[0];
        // Lead with AST facts (accurate without enrichment); demote unenriched prose.
        const enriched = r.purpose && r.purpose.trim().length > 0;
        const parts = [
          `# ${r.name}`,
          `Path: ${r.path} | Files: ${r.file_count}`,
          `Depends on: ${r.dependencies || "(none)"}`,
          `Depended by: ${r.depended_by || "(none)"}`,
          `Key files: ${r.key_files || "(run code-brain build)"}`,
          enriched ? `\n## Purpose\n${r.purpose}` : `\n(not yet enriched — run /code-brain enrich ${r.name}; the AST facts above are accurate)`,
          r.gotchas ? `\n## Gotchas\n${r.gotchas}` : "",
        ];
        return { content: [{ type: "text" as const, text: parts.filter(Boolean).join("\n") }] };
      } catch (e) {
        console.error("code_brain_module error:", e);
        return { content: [{ type: "text" as const, text: `Error reading module '${name}'; run \`code-brain build\`.` }] };
      }
    }
  );

  server.tool(
    "code_brain_symbol",
    "Exact single-symbol lookup WITH its code snippet (first ~10 lines) and file:line. Use when you know the symbol name and want its code without Read(). For fuzzy / multi-result name search use code_brain_search. Snippets are cached at build time — if the index is flagged stale, Read the file to confirm.",
    { name: z.string(), with_snippet: z.boolean().optional().default(true).describe("Include code snippet (default true)"), limit: z.number().optional().default(15) },
    async ({ name, with_snippet, limit }) => {
      try {
        let rows = queryRows(db,
          `SELECT * FROM symbols WHERE name = ? ORDER BY kind, file LIMIT ?`, [name, limit + 1]);
        if (!rows.length) rows = queryRows(db,
          `SELECT * FROM symbols WHERE lower(name) LIKE lower(?) ESCAPE '\\'
           ORDER BY (lower(name) = lower(?)) DESC, length(name) ASC LIMIT ?`,
          [`%${escLike(name)}%`, name, limit + 1]);
        if (!rows.length) return { content: [{ type: "text" as const, text: withStaleness(db, projectRoot, noMatch(name)) }] };

        const overflow = rows.length > limit;
        if (overflow) rows = rows.slice(0, limit);
        const text = rows.map((r: any) => {
          const header = `[${r.kind}] ${r.scope ? `${r.scope}::` : ""}${r.name} — ${r.file}:${r.line_start}${r.signature ? ` ${r.signature}` : ""}${r.module ? ` (${r.module})` : ""}`;
          return (with_snippet && r.snippet) ? `${header}\n\`\`\`\n${r.snippet}\n\`\`\`` : header;
        }).join("\n\n");
        const note = overflow ? `\n\n(${limit}+ matches — narrow by module via code_brain_search("${name}", module=…).)` : "";
        return { content: [{ type: "text" as const, text: withStaleness(db, projectRoot, text + note) }] };
      } catch (e) {
        console.error("code_brain_symbol error:", e);
        return { content: [{ type: "text" as const, text: `Error looking up '${name}'; run \`code-brain build\`.` }] };
      }
    }
  );

  server.tool(
    "code_brain_file_summary",
    "One-line purpose of a file + its exports/imports. Check this BEFORE Read()-ing a file to decide if it's relevant. For the full symbol list of a file use code_brain_file_symbols.",
    { file: z.string().describe("File path or partial match") },
    async ({ file }) => {
      try {
        const esc = escLike(file);
        const pattern = file.includes("/") ? `%${esc}` : `%${esc}%`;
        const rows = queryRows(db,
          `SELECT file, module, summary, exports, imports, line_count FROM file_summaries WHERE file LIKE ? ESCAPE '\\' LIMIT 10`, [pattern]);
        if (!rows.length) return { content: [{ type: "text" as const, text: `No summary for '${file}'. Run \`code-brain build\`, or the path may be wrong.` }] };
        const text = rows.map((r: any) => {
          const exports = safeJson(r.exports);
          const imports = safeJson(r.imports);
          return `📄 ${r.file} (${r.line_count} lines${r.module ? `, ${r.module}` : ""})\n   ${r.summary}${exports.length ? `\n   Exports: ${exports.join(", ")}` : ""}${imports.length ? `\n   Imports: ${imports.slice(0, 3).join(", ")}` : ""}`;
        }).join("\n\n");
        return { content: [{ type: "text" as const, text }] };
      } catch (e) {
        console.error("code_brain_file_summary error:", e);
        return { content: [{ type: "text" as const, text: `Error reading summary for '${file}'.` }] };
      }
    }
  );

  server.tool(
    "code_brain_relations",
    "What a module depends on and what depends on it — the import/extends/implements graph. Use this INSTEAD of grepping import statements across the tree to gauge change impact.",
    { module: z.string().describe("Module name"), kind: z.string().optional().describe("Filter by relation kind: depends_on, extends, implements, calls, tests"), limit: z.number().optional().default(50) },
    async ({ module, kind, limit }) => {
      try {
        const conditions = ["(source = ? OR target = ?)"];
        const params: any[] = [module, module];
        if (kind) { conditions.push("kind = ?"); params.push(kind); }
        params.push(limit + 1);
        const rows = queryRows(db, `SELECT * FROM relations WHERE ${conditions.join(" AND ")} LIMIT ?`, params);
        if (!rows.length) return { content: [{ type: "text" as const, text: `No relations for '${module}'.` }] };
        const overflow = rows.length > limit;
        const shown = overflow ? rows.slice(0, limit) : rows;
        const text = shown.map((r: any) => `${r.source} --[${r.kind}]--> ${r.target}`).join("\n")
          + (overflow ? `\n(${limit}+ relations — filter by kind=depends_on/extends/…)` : "");
        return { content: [{ type: "text" as const, text }] };
      } catch (e) {
        console.error("code_brain_relations error:", e);
        return { content: [{ type: "text" as const, text: `Error reading relations for '${module}'.` }] };
      }
    }
  );

  server.tool(
    "code_brain_file_symbols",
    "Table of contents for a file — every symbol with its line number. Use to navigate a file without reading it, then Read(file, offset, limit) the section you need.",
    { file: z.string(), limit: z.number().optional().default(200) },
    async ({ file, limit }) => {
      try {
        const esc = escLike(file);
        const pattern = file.includes("/") ? `%${esc}` : `%${esc}%`;
        const rows = queryRows(db, `SELECT name, kind, line_start, line_end, signature, scope FROM symbols WHERE file LIKE ? ESCAPE '\\' ORDER BY line_start LIMIT ?`, [pattern, limit + 1]);
        if (!rows.length) return { content: [{ type: "text" as const, text: withStaleness(db, projectRoot, `No symbols in '${file}'.`) }] };
        const overflow = rows.length > limit;
        const shown = overflow ? rows.slice(0, limit) : rows;
        const text = shown.map((r: any) => `L${r.line_start} ${r.kind} ${r.scope ? `${r.scope}::` : ""}${r.name}${r.signature ? ` ${r.signature}` : ""}`).join("\n")
          + (overflow ? `\n(${limit}+ symbols — file is large.)` : "");
        return { content: [{ type: "text" as const, text: withStaleness(db, projectRoot, text) }] };
      } catch (e) {
        console.error("code_brain_file_symbols error:", e);
        return { content: [{ type: "text" as const, text: `Error listing symbols in '${file}'.` }] };
      }
    }
  );
}
