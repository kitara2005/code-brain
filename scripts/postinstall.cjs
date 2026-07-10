#!/usr/bin/env node
/**
 * Postinstall: runs after `pnpm add -D code-brain` (and on upgrade).
 * 1. Install/UPGRADE the skill (version-stamped; refreshes on new versions)
 * 2. Refresh the code-brain block in CLAUDE.md (version-stamped, marker-bounded)
 * 3. Wire the deterministic adoption hooks into .claude/settings.json
 *    (SessionStart banner + PreToolUse Grep nudge) — merged, never clobbering
 * 4. Print next steps
 *
 * The whole point of (1)–(3): make code-brain actually get used, and stay
 * correct across upgrades, WITHOUT relying on the agent choosing to read prose.
 * CommonJS (.cjs), zero deps, for max package-manager compatibility.
 */
const fs = require("node:fs");
const path = require("node:path");

const pkgDir = path.resolve(__dirname, "..");
const projectRoot = findProjectRoot(pkgDir);
if (!projectRoot) process.exit(0); // dev mode (not inside node_modules) — skip

const VERSION = readPkgVersion(pkgDir);
console.log(`code-brain: Setting up (v${VERSION})...`);

installSkill();
upsertClaudeMdBlock();
wireSettingsHooks();
printNextSteps();

// ---------------------------------------------------------------------------

/** 1. Install or upgrade the skill, version-stamped so upgrades aren't frozen. */
function installSkill() {
  const src = path.join(pkgDir, "skill", "SKILL.md");
  const dest = path.join(projectRoot, ".claude", "skills", "code-brain", "SKILL.md");
  if (!fs.existsSync(src)) { console.log("  ⚠️  skill/SKILL.md missing in package"); return; }

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const srcBody = fs.readFileSync(src, "utf-8");

  if (!fs.existsSync(dest)) {
    fs.writeFileSync(dest, srcBody);
    console.log("  ✅ Installed skill → .claude/skills/code-brain/SKILL.md");
    return;
  }
  const destBody = fs.readFileSync(dest, "utf-8");
  const destVer = readSkillStamp(destBody);
  if (destBody === srcBody) return; // identical — nothing to do
  if (destVer === null) {
    // Unstamped copy: either an old auto-install or a user edit. Back it up so no
    // edit is lost, then install the current version (fixes the frozen-skill bug).
    fs.writeFileSync(dest + ".bak", destBody);
    fs.writeFileSync(dest, srcBody);
    console.log("  ✅ Upgraded skill (previous saved as SKILL.md.bak)");
  } else if (destVer !== VERSION) {
    fs.writeFileSync(dest, srcBody);
    console.log(`  ✅ Upgraded skill ${destVer} → ${VERSION}`);
  }
}

/** 2. Insert/refresh the marker-bounded code-brain block in CLAUDE.md. */
function upsertClaudeMdBlock() {
  const claudeMd = path.join(projectRoot, "CLAUDE.md");
  const START = "<!-- code-brain:start -->";
  const END = "<!-- code-brain:end -->";
  const block = `${START}\n<!-- v${VERSION} — auto-managed by code-brain; edits between these markers are overwritten on upgrade -->\n${claudeMdBlockBody()}\n${END}`;

  if (!fs.existsSync(claudeMd)) {
    fs.writeFileSync(claudeMd, `# CLAUDE.md\n\nGuidance for Claude Code.\n\n${block}\n`);
    console.log("  ✅ Created CLAUDE.md with code-brain block");
    return;
  }
  let content = fs.readFileSync(claudeMd, "utf-8");
  const s = content.indexOf(START);
  const e = content.indexOf(END);
  if (s !== -1 && e !== -1 && e > s) {
    content = content.slice(0, s) + block + content.slice(e + END.length);
    fs.writeFileSync(claudeMd, content);
    console.log("  ✅ Refreshed code-brain block in CLAUDE.md");
  } else if (content.includes("<!-- code-brain-auto-inserted -->")) {
    // Legacy single-marker block appended by older versions: append fresh block;
    // the stale legacy text stays but the new block carries current guidance.
    fs.appendFileSync(claudeMd, `\n${block}\n`);
    console.log("  ✅ Added code-brain block to CLAUDE.md (legacy block left in place)");
  } else {
    fs.appendFileSync(claudeMd, `\n${block}\n`);
    console.log("  ✅ Added code-brain block to CLAUDE.md");
  }
}

/** 3. Merge the two adoption hooks into .claude/settings.json without clobbering. */
function wireSettingsHooks() {
  const settingsPath = path.join(projectRoot, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  let settings = {};
  if (fs.existsSync(settingsPath)) {
    try { settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8")); }
    catch { console.log("  ⚠️  .claude/settings.json is not valid JSON — skipping hook wiring"); return; }
  }
  settings.hooks = settings.hooks || {};

  const changed =
    ensureHook(settings.hooks, "SessionStart", "startup|resume", "npx code-brain session-start", 15000) |
    ensureHook(settings.hooks, "PreToolUse", "Grep|Glob", "npx code-brain pre-tool-nudge", 3000);

  if (changed) {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    console.log("  ✅ Wired adoption hooks into .claude/settings.json (SessionStart + PreToolUse)");
  } else {
    console.log("  ℹ️  Adoption hooks already present in .claude/settings.json");
  }
}

/**
 * Ensure a code-brain command hook is wired under an event AND its timeout is at
 * least `timeout`. If our hook already exists (identified by the command string),
 * reconcile it: raise a too-low timeout (e.g. an old install's 5s SessionStart that
 * predates auto-rebuild's need for ~15s) to the required minimum. Never LOWERS a
 * timeout a user set higher on purpose. Returns 1 if it added or changed anything.
 */
function ensureHook(hooks, event, matcher, command, timeout) {
  const arr = (hooks[event] = hooks[event] || []);
  let existing = null;
  for (const entry of arr) {
    if (!Array.isArray(entry.hooks)) continue;
    const h = entry.hooks.find((x) => x && x.command === command);
    if (h) { existing = h; break; }
  }
  if (!existing) {
    arr.push({ matcher, hooks: [{ type: "command", command, timeout }] });
    return 1;
  }
  // Reconcile timeout upward only.
  if (typeof existing.timeout !== "number" || existing.timeout < timeout) {
    existing.timeout = timeout;
    return 1;
  }
  return 0;
}

function claudeMdBlockBody() {
  return `## code-brain

This project is indexed by [code-brain](https://github.com/kitara2005/code-brain). Prefer its MCP tools over blind Glob/Grep/Read.

**Finding code — the rule:**
- Symbol name (function / class / method / type / module) → \`code_brain_search("name")\` → file:line in one call. Do NOT Glob/Grep for symbol names.
- String literal / route / error message / config key / JSX text → **Grep** (those are not indexed symbols).
- Symbol's code → \`code_brain_symbol("name")\` (returns the snippet; no Read needed).
- Is a file relevant? → \`code_brain_file_summary("file")\` before Read.
- Module shape / dependencies → \`code_brain_module("name")\` / \`code_brain_relations("name")\`.

**Trust / freshness:** snippets & line numbers are cached at build time. If a tool prints a ⚠️ stale warning, or you're unsure, call \`code_brain_status\` — if the index is behind HEAD, run \`code-brain build\` (<2s) or Read to confirm before acting on a line number.

**Before editing:** \`code_brain_blast_radius("file")\` (impact), \`code_brain_duplicates("name")\` (collisions), \`code_brain_cycles()\` (dep cycles).

**Durable knowledge:** \`code_brain_finding_search("topic")\` to recall gotchas/decisions (freshness-checked); \`code_brain_finding_save\` after learning something durable and non-obvious.

Maintenance: \`code-brain build\` (rebuild index, free) · \`/code-brain\` (enrich wiki, LLM).`;
}

function printNextSteps() {
  console.log("");
  console.log("code-brain: Setup complete. Next:");
  console.log("  1. npx code-brain init      ← create config (first time)");
  console.log("  2. npx code-brain build     ← build index (free, <15s)");
  console.log("  3. claude mcp add code-brain -- npx code-brain serve");
  console.log("  4. Restart Claude Code — hooks + MCP tools activate automatically");
}

// --- helpers ---------------------------------------------------------------

function readPkgVersion(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8")).version || "0.0.0"; }
  catch { return "0.0.0"; }
}

/** Read the `<!-- code-brain-skill vX.Y.Z -->` stamp from a skill file, or null. */
function readSkillStamp(body) {
  const m = body.match(/<!--\s*code-brain-skill v([^\s]+)\s*-->/);
  return m ? m[1] : null;
}

function findProjectRoot(startDir) {
  const initCwd = process.env.INIT_CWD;
  if (initCwd &&
      path.isAbsolute(initCwd) &&
      !initCwd.split(path.sep).includes("node_modules") &&
      fs.existsSync(path.join(initCwd, "package.json"))) {
    return initCwd;
  }
  let dir = startDir;
  while (true) {
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
    if (dir.split(path.sep).includes("node_modules")) continue;
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
  }
}
