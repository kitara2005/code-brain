/**
 * Deterministic adoption hooks — the layer that does NOT depend on the model
 * choosing to read prose. Two handlers, both emit Claude Code hook JSON on
 * stdout (exit 0) and MUST never throw / never block the underlying action.
 *
 *  - sessionStart: injects an "code-brain ACTIVE + freshness + rule" banner at
 *    the top of every session so the agent always knows the tools exist, sees
 *    index staleness, and has the symbol→search / string→Grep rule in context.
 *  - preToolNudge: on a Grep whose pattern looks like a bare symbol name, injects
 *    a non-blocking reminder that code_brain_search answers it in one call.
 */
import path from "node:path";
import type { DbDriver } from "../db/db-driver.js";
import type { CodeBrainConfig } from "../config.js";
import { getIndexFreshness, freshnessBanner } from "../indexer/index-freshness.js";

const RULE = "Rule: to find a function/class/method/type/module, call code_brain_search BEFORE Grep/Glob (one call → file:line). Use Grep only for string literals, routes, error messages, or config keys.";

/** Build the SessionStart additionalContext text. Never throws. */
export function sessionStartContext(db: DbDriver | null, projectRoot: string): string {
  let banner: string;
  try {
    banner = db
      ? freshnessBanner(getIndexFreshness(db, projectRoot))
      : "code-brain: index not built yet — run `code-brain build` to enable symbol search.";
  } catch {
    banner = "code-brain: available (status unknown).";
  }
  return `${banner}\n${RULE}`;
}

/** Emit the SessionStart hook JSON. */
export function emitSessionStart(db: DbDriver | null, projectRoot: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: sessionStartContext(db, projectRoot),
    },
  });
}

// A bare identifier: no spaces, no regex metacharacters, looks like code.
const SYMBOL_SHAPE = /^[A-Za-z_$][A-Za-z0-9_$]{2,}$/;

/** Decide whether a Grep pattern is symbol-shaped enough to nudge. */
export function shouldNudge(toolName: string, pattern: unknown): boolean {
  if (toolName !== "Grep") return false; // Glob = file patterns; leave alone
  if (typeof pattern !== "string") return false;
  const p = pattern.trim();
  return SYMBOL_SHAPE.test(p);
}

/**
 * Given the raw stdin JSON of a PreToolUse hook, return the JSON string to emit.
 * Always returns an allow decision; adds a nudge only for symbol-shaped Greps.
 */
export function preToolNudge(stdin: string): string {
  const base = { hookEventName: "PreToolUse", permissionDecision: "allow" as const };
  try {
    const payload = JSON.parse(stdin || "{}");
    const toolName = payload?.tool_name;
    const pattern = payload?.tool_input?.pattern;
    if (shouldNudge(toolName, pattern)) {
      return JSON.stringify({
        hookSpecificOutput: {
          ...base,
          additionalContext: `💡 "${String(pattern).trim()}" looks like a symbol name — code_brain_search("${String(pattern).trim()}") returns its file:line in one call (no file scan). Grep is right only if you're matching a string literal / route / error message, not a symbol.`,
        },
      });
    }
  } catch { /* malformed stdin — fall through to plain allow */ }
  return JSON.stringify({ hookSpecificOutput: base });
}

/** Resolve projectRoot from an index path like <root>/.code-brain/index.db. */
export function rootFromIndexPath(indexPath: string): string {
  return indexPath.includes(`${path.sep}.code-brain${path.sep}`)
    ? path.dirname(path.dirname(indexPath))
    : process.cwd();
}

export type { CodeBrainConfig };
