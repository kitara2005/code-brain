#!/usr/bin/env node
/** code-brain MCP Server — 18 tools: 6 search + 1 status + 3 memory + 3 safety + 5 findings */
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { openDb } from "../db/index.js";
import { cleanupActivity, initSchema } from "../schema.js";
import { loadConfig } from "../config.js";
import { registerSearchTools } from "./search-tools.js";
import { registerMemoryTools } from "./memory-tools.js";
import { registerSafetyTools } from "./safety-tools.js";
import { registerFindingsTools } from "./findings-tools.js";
import { registerStatusTool } from "./status-tool.js";
import { indexFindings } from "../findings/finding-indexer.js";

const indexPath = process.env.CODE_BRAIN_INDEX
  || path.join(process.cwd(), ".code-brain/index.db");

// projectRoot: two levels up from <root>/.code-brain/index.db, else CWD.
const projectRoot = process.env.CODE_BRAIN_ROOT
  || (indexPath.includes(`${path.sep}.code-brain${path.sep}`)
      ? path.dirname(path.dirname(indexPath))
      : process.cwd());
const config = loadConfig(projectRoot);

const db = await openDb(indexPath);
initSchema(db);
cleanupActivity(db, 7);

// Reconcile the findings index against on-disk markdown at every boot — otherwise a
// finding whose .md was deleted (teammate edit, git revert, etc.) keeps being served
// from the DB until the next full `build`. Markdown is the source of truth; this makes
// the served index reflect it immediately. Wrapped so a findings error can't block startup.
try {
  const findingsRoot = path.resolve(projectRoot, config.findings.dir);
  indexFindings(db, findingsRoot);
} catch (e) {
  console.error("code-brain: findings reconciliation failed (continuing without it):", e);
}

const server = new McpServer({ name: "code-brain", version: "0.10.0" });

registerSearchTools(server, db, projectRoot);
registerMemoryTools(server, db, indexPath);
registerSafetyTools(server, db);
registerFindingsTools(server, db, indexPath, projectRoot, config);
registerStatusTool(server, db, projectRoot);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("code-brain MCP server started");
