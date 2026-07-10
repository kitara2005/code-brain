/**
 * code_brain_status — lets an agent self-diagnose whether the index is trustworthy
 * (built at which commit, how far behind HEAD, symbol/finding counts) so it can
 * decide "trust the index" vs "rebuild / Read to confirm" instead of guessing.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DbDriver } from "../db/db-driver.js";
import { queryRows } from "../db/query-helpers.js";
import { getIndexFreshness, stalenessWarning } from "../indexer/index-freshness.js";

function count(db: DbDriver, sql: string): number {
  try { return (queryRows(db, sql)[0]?.n as number) ?? 0; } catch { return 0; }
}

export function registerStatusTool(server: McpServer, db: DbDriver, projectRoot: string): void {
  server.tool(
    "code_brain_status",
    "Report index health: build commit vs current HEAD (staleness), symbol/module/finding counts, enrichment coverage. Call this when unsure whether code_brain results are current before trusting cached snippets or line numbers.",
    {},
    async () => {
      try {
        const f = getIndexFreshness(db, projectRoot);
        const modules = count(db, "SELECT COUNT(*) AS n FROM modules");
        const enriched = count(db, "SELECT COUNT(*) AS n FROM modules WHERE purpose IS NOT NULL AND length(trim(purpose)) > 0");
        const findings = count(db, "SELECT COUNT(*) AS n FROM findings WHERE status != 'deprecated'");
        const warn = stalenessWarning(f);
        const lines = [
          warn ? warn : "index: fresh (in sync with HEAD)",
          `built @ ${f.builtSha?.slice(0, 8) || "unknown"}${f.lastBuildTime ? ` (${f.lastBuildTime})` : ""}`,
          `symbols: ${f.symbolCount} | modules: ${modules} (${enriched} enriched) | findings: ${findings}`,
          f.gitAvailable ? "" : "note: not a git repo — freshness gate limited to build-time snapshot",
        ].filter(Boolean);
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (e) {
        console.error("code_brain_status error:", e);
        return { content: [{ type: "text" as const, text: "Status unavailable — the index may be missing; run `code-brain build`." }] };
      }
    }
  );
}
