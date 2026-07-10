/** Consolidate episodic activity log → semantic patterns library */
import type { DbDriver } from "../db/db-driver.js";

/**
 * Group activity entries by (action_type + modules + outcome) to identify recurring patterns.
 * Insert/update into patterns table.
 */
export function consolidateActivity(db: DbDriver, sinceDays: number = 7): number {
  // Pull the windowed subset ONCE (bounded by sinceDays + LIMIT 5000) and do all
  // grouping/aggregation in JS. Previously freq/summaries were computed over this
  // windowed subset via SQL GROUP BY, while success_rate came from a correlated
  // subquery over the ENTIRE unbounded activity_log — a population mismatch. Grouping
  // here in JS guarantees every derived stat (freq, summaries, success_rate) shares
  // the exact same row population.
  const rowsStmt = db.prepare(
    `SELECT action_type, modules_affected, outcome, summary, reflection, conditions_failed, timestamp
     FROM activity_log
     WHERE timestamp > datetime('now', '-' || ? || ' days')
       AND modules_affected IS NOT NULL
     ORDER BY timestamp DESC
     LIMIT 5000`
  );
  rowsStmt.bind([sinceDays]);
  const rows: any[] = [];
  while (rowsStmt.step()) rows.push(rowsStmt.getAsObject());
  rowsStmt.free();

  if (rows.length === 0) return 0;

  // modules_affected is a JSON array (see checkpoint.ts) written in file-scan order,
  // so ["a","b"] and ["b","a"] represent the SAME module set but compare unequal as raw
  // strings. Normalize to a sorted JSON key here (at compare time) so they group together.
  const normalizeModules = (raw: string | null | undefined): string => JSON.stringify(safeParseList(raw).slice().sort());

  interface GroupAcc {
    action_type: string;
    modules_affected: string; // normalized (sorted) key
    outcome: string;
    rows: any[];
  }
  const groups = new Map<string, GroupAcc>();
  // Per (action_type, normalized modules) — regardless of outcome — done-fraction,
  // used to compute a success_rate that meaningfully spans outcomes.
  const byActionModules = new Map<string, { done: number; total: number }>();

  for (const r of rows) {
    const modKey = normalizeModules(r.modules_affected);
    const amKey = `${r.action_type} ${modKey}`;
    const amAcc = byActionModules.get(amKey) || { done: 0, total: 0 };
    amAcc.total++;
    if (r.outcome === "done") amAcc.done++;
    byActionModules.set(amKey, amAcc);

    const key = `${amKey} ${r.outcome}`;
    let g = groups.get(key);
    if (!g) {
      g = { action_type: r.action_type, modules_affected: modKey, outcome: r.outcome, rows: [] };
      groups.set(key, g);
    }
    g.rows.push(r);
  }

  const upsert = db.prepare(
    `INSERT INTO patterns
       (name, category, modules, approach, gotchas, references_json, success_rate, times_used, last_used,
        when_to_use, when_not_to_use, tradeoff)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       category=excluded.category, modules=excluded.modules, approach=excluded.approach,
       gotchas=excluded.gotchas, success_rate=excluded.success_rate, times_used=excluded.times_used,
       last_used=excluded.last_used, when_to_use=excluded.when_to_use,
       when_not_to_use=excluded.when_not_to_use, tradeoff=excluded.tradeoff`
  );

  let count = 0;
  for (const g of groups.values()) {
    if (g.rows.length < 2) continue; // was HAVING freq >= 2

    const modulesList = safeParseList(g.modules_affected); // already normalized/sorted
    const name = `${g.action_type}-${modulesList.join("-")}-${g.outcome}`;
    const summaries = g.rows.map((r) => r.summary).filter(Boolean).slice(0, 5);
    const reflections = g.rows.map((r) => r.reflection).filter((s: string) => s && s !== "null");
    const blockers = g.rows.map((r) => r.conditions_failed).filter((s: string) => s && s !== "null");
    const lastUsed = g.rows.reduce((max: string, r: any) => (r.timestamp > max ? r.timestamp : max), g.rows[0].timestamp);

    // Only attach a success_rate to the 'done' bucket. A rate spanning outcomes attached
    // to a non-'done' bucket (e.g. "abandoned") would misleadingly imply success for a
    // row whose own name/outcome says the opposite — so those get an explicit 0 instead.
    const amAcc = byActionModules.get(`${g.action_type} ${g.modules_affected}`)!;
    const successRate = g.outcome === "done" ? Math.round((amAcc.done / amAcc.total) * 10000) / 10000 : 0;

    // Derive semantic context from reflections + blockers
    const { whenToUse, whenNotToUse, tradeoff } = deriveSemanticContext(
      g.outcome, reflections, blockers, successRate,
    );

    upsert.bind([
      name,
      g.action_type,
      g.modules_affected,
      summaries.join("\n"),
      [...reflections, ...blockers].join("\n"),
      null,
      successRate,
      g.rows.length,
      lastUsed || new Date().toISOString(),
      whenToUse,
      whenNotToUse,
      tradeoff,
    ]);
    upsert.step();
    upsert.reset();
    count++;
  }

  upsert.free();
  return count;
}

/**
 * Derive when_to_use / when_not_to_use / tradeoff from reflection text and outcome data.
 * Uses heuristics on reflection keywords — not LLM, fully deterministic.
 */
function deriveSemanticContext(
  outcome: string, reflections: string[], blockers: string[], successRate: number,
): { whenToUse: string | null; whenNotToUse: string | null; tradeoff: string | null } {
  let whenToUse: string | null = null;
  let whenNotToUse: string | null = null;
  let tradeoff: string | null = null;

  if (outcome === "done" && successRate >= 0.8) {
    // Successful pattern — extract "why it worked" from reflections
    const reasons = reflections.filter(r => r.length > 10).slice(0, 3);
    if (reasons.length) whenToUse = reasons.join("; ");
  }

  if (outcome === "partial") {
    // Partial success — has useful context about limitations
    const reasons = reflections.filter(r => r.length > 10).slice(0, 2);
    if (reasons.length) tradeoff = reasons.join("; ");
    const fails = blockers.filter(b => b.length > 5).slice(0, 2);
    if (fails.length) whenNotToUse = fails.join("; ");
  }

  if (outcome === "abandoned" || outcome === "blocked") {
    // Failed pattern — blockers become "when not to use"
    const fails = blockers.filter(b => b.length > 5).slice(0, 3);
    if (fails.length) whenNotToUse = fails.join("; ");
    // Reflections on failures → tradeoff insights
    const insights = reflections.filter(r => r.length > 10).slice(0, 2);
    if (insights.length) tradeoff = insights.join("; ");
  }

  if (successRate > 0 && successRate < 1) {
    // Mixed outcomes → tradeoff exists
    tradeoff = tradeoff || `Success rate ${Math.round(successRate * 100)}% — works sometimes, not always`;
  }

  return { whenToUse, whenNotToUse, tradeoff };
}

function safeParseList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p : [String(p)];
  } catch {
    return [raw];
  }
}
