---
name: code-brain
description: Use for ANY task on this codebase that needs to find a function/class/method/type/module, read a symbol's code, understand a module or its dependencies, check change impact before editing, or recall past decisions — query via code-brain's MCP tools instead of Glob/Grep/Read. Also covers safety checks (blast radius, cycles, duplicates, regression) and curated findings.
---

<!-- code-brain-skill v0.10.0 -->

# code-brain

Compile your codebase into searchable knowledge for Claude Code.

## MCP Availability Check

**Before using any code_brain_* tool, verify MCP is connected.**

Check if these tools are available in your current session:
- `code_brain_search`
- `code_brain_symbol`
- `code_brain_module`
- `code_brain_blast_radius`
- `code_brain_cycles`
- `code_brain_duplicates`
- `code_brain_finding_search`

**If tools are NOT available**, tell the user:
```
code-brain MCP tools are not connected. To fix:

1. Connect MCP:
   claude mcp add code-brain -- npx code-brain serve

2. If npx is blocked (pnpm minimumReleaseAge), use local path instead:
   claude mcp add code-brain -- node node_modules/code-brain/bin/code-brain.js serve

3. Restart this Claude Code session.
```

Do NOT silently fall back to Glob/Grep — tell the user MCP is missing so they can fix it.

---

## Query Workflow (daily use — most important)

**When you need to find code, ALWAYS try MCP tools BEFORE Glob/Grep/Read.**

### Step 1: Search for symbols
```
code_brain_search("authMiddleware")
→ [function] authMiddleware — src/auth.ts:45 (auth)
```
Use when: looking for a function, class, method, or module by name.

### Step 2: Get symbol details + code snippet
```
code_brain_symbol("authMiddleware")
→ auth.ts:45
  function authMiddleware(req, res, next) {
    const token = req.headers['authorization'];
    ...
```
Use when: you found a symbol and need its code. **Replaces Read()** — snippet is included.

### Step 3: Check file summary before reading
```
code_brain_file_summary("auth.ts")
→ auth.ts (120 lines, auth module)
  Authentication middleware and token validation
  Exports: authMiddleware, validateToken
```
Use when: deciding IF a file is relevant. **Check summary BEFORE Read().**

### Step 4: Understand module structure
```
code_brain_module("auth")
→ Purpose, key files, dependencies, gotchas
```
Use when: working on a module for the first time, or need architectural context.

### Step 5: Check dependencies
```
code_brain_relations("auth")
→ auth --[depends_on]--> users
  auth --[depends_on]--> crypto
  session --[depends_on]--> auth
```
Use when: need to understand impact of changes (what depends on this module?).

### Step 6: Check past work before starting
```
code_brain_recent_activity(module="auth", failures_only=true)
→ ❌ [Apr 7] Tried WebSocket approach → too complex
```
Use when: about to work on a module. **Prevents retrying failed approaches.**

### Step 7: Check proven patterns
```
code_brain_patterns(module="auth", min_success_rate=0.8)
→ ✅ Linear backoff + health check (100% success)
  When to use: network unstable, retry needed
  When NOT to use: real-time streaming
```
Use when: looking for best approach to a recurring problem.

### Token-efficient Read pattern (IMPORTANT)

When you need to read code after a symbol lookup:

1. `code_brain_symbol("isAbsent")` → tells you `file.ts:1000`
2. **Do NOT** `Read(file.ts)` (reads entire file — could be 1500+ lines = 35K tokens wasted)
3. **DO** `Read(file.ts, offset=995, limit=30)` (only the function = ~500 tokens)

Rule: **Never read a full file >200 lines. Always use offset+limit from the line number MCP gave you.**

Same for `code_brain_file_symbols` — it gives line numbers for every symbol. Use those to read targeted sections.

### Decision tree
```
Need code?
├── Know the symbol name? → code_brain_symbol (get snippet directly, often no Read needed)
├── Need more context?    → Read(file, offset=line-5, limit=50) — NEVER full file
├── Don't know the name?  → code_brain_search (fuzzy search)
├── Need file relevance?  → code_brain_file_summary (check BEFORE Read)
├── Need module overview?  → code_brain_module
├── Need to understand deps? → code_brain_relations
└── All tools unavailable? → Tell user to connect MCP, then fall back to Glob/Grep
```

---

## Safety Workflow (before editing code)

**Before modifying code, check consequences with safety tools.**

### Before editing a file — check blast radius
```
code_brain_blast_radius("auth.ts")
→ 🔴 Module: auth | Risk: HIGH | Affected: 7
  Direct dependents: session, api, middleware
  Transitive: routes, handlers, app, main
```
Use when: about to edit a file that might be imported by many modules.
Rule: **if risk = HIGH, mention it to the user before proceeding.**

### Before adding a new import — check for cycles
```
code_brain_cycles()
→ No circular dependencies found.
```
Use when: adding imports between modules. Prevents introducing dependency cycles.

### Before creating a new symbol — check for collisions
```
code_brain_duplicates("parseConfig")
→ Duplicate: "parseConfig" (function) — 2 modules
  - config: src/config/parser.ts
  - utils: src/utils/config.ts
```
Use when: about to create a function/class. Checks if the name already exists elsewhere.

### After making changes — pre-commit regression check
```bash
code-brain check --base=HEAD~1
→ 🔴 BREAKING: function validateToken (src/auth.ts) [auth]
   Removed — 3 module(s) depend on auth
  🟡 WARNING: function parseUser (src/user.ts) [user]
   Signature changed: (id: string) → (id: string, opts?: ParseOpts)
```
Use when: finished editing, before commit. Catches regressions.
Exit code 1 if breaking changes found — safe to use in CI.

### Safety decision tree
```
About to edit code?
├── High-traffic file?      → code_brain_blast_radius (check impact first)
├── Adding module import?   → code_brain_cycles (prevent circular deps)
├── New function/class?     → code_brain_duplicates (check name collision)
├── Done editing?           → code-brain check (catch regressions pre-commit)
└── Want codebase overview? → code-brain stats
```

---

## Findings Workflow (durable knowledge — recall + capture)

Findings are **curated, git-committed insights about the code** — gotchas,
conventions, non-obvious architecture decisions, debug conclusions. Unlike the
AST index (what the code *is*) and activity memory (what *you did*), findings
capture **what was learned and must not be rediscovered**. They are markdown
files under `findings/`, shared with the team, and freshness-checked on every read.

### Recall — before diving into an unfamiliar area
```
code_brain_finding_search("bulletin comment permission")
→ ✅ topic-edit-acl [backend/bulletin] — Edit allowed if any of 4 ACL conditions
     fresh (verified at ca368215, source unchanged)
→ ⚠️ comment-schema [backend/bulletin] — ...
     STALE — source changed since abc12345; RELEARN before trusting
```
Use when: starting work on a module, hitting a non-obvious behavior, or about to
make a decision someone likely already reasoned through.

### The freshness gate (HARD RULE)

> **Never trust a finding marked ⚠️ STALE.** Its cited source changed since it was
> verified. Re-read the current code, and only if the finding still holds call
> `code_brain_finding_verify(slug)` to clear the flag. If it no longer holds,
> `code_brain_finding_save` the corrected version (same slug overwrites).

The gate runs automatically inside `code_brain_finding_search` / `_get` — you
cannot read a finding without seeing its verdict. Heed it.

### Capture — after learning something durable
```
code_brain_finding_save({
  slug: "slot-finding-timeout-tuning",
  title: "SLOT-FINDING intent needs raised timeout + reduced tokens",
  domain: "backend/schedule",
  body: "Finding: ...\nEvidence: file.ts:120 ...\nApply: ...",
  source_paths: ["src/schedule/slot.ts"],   // enables the freshness gate
  confidence: "high"
})
```
Capture when the insight is **durable and non-obvious** — would save a future
session real time. Do NOT capture: transient task state (that's activity memory),
things obvious from reading the code, or one-off trivia.

**Always cite `source_paths`** — without them the finding can only fall back to a
TTL and the git freshness gate can't protect it.

### Findings decision tree
```
Durable insight about the code?
├── Starting in unfamiliar area?  → code_brain_finding_search (recall first)
├── Result says ⚠️ STALE?          → re-read source, then _verify or _save corrected
├── Just learned something durable? → code_brain_finding_save (cite source_paths)
├── Confirmed an old finding holds? → code_brain_finding_verify
└── Want the full map?             → code_brain_finding_list  (CLI: code-brain findings)
```

---

## Usage Commands

```
/code-brain              — Full enrich: all unenriched wiki pages (expensive on large codebases)
/code-brain update       — Update stale modules only
/code-brain enrich auth  — Enrich ONE specific module (recommended for large codebases)
/code-brain lint         — Check wiki freshness
```

### CLI Safety & Analysis Commands
```
code-brain check [--base=HEAD~1]  — Detect symbol regressions vs a git ref
code-brain cycles                  — Detect circular module dependencies
code-brain stats                   — Show codebase health + agent activity metrics
code-brain findings [--stale]      — List curated findings + freshness
code-brain findings-doctor         — Sweep for stale findings (exit 1 if any; for hooks/CI)
```

---

## Token Cost Awareness (IMPORTANT)

**`npx code-brain build`** = FREE. Runs locally, no API calls. Run it anytime.

**`/code-brain` enrichment** = EXPENSIVE. LLM reads code + writes wiki pages.
- ~3-5K tokens per module page
- 10 modules ≈ 30-50K tokens
- 50 modules ≈ 150-250K tokens
- 100+ modules ≈ 500K+ tokens

### Strategy for large codebases (>20 modules)

**DO NOT enrich everything at once.** Instead:

1. **Run `npx code-brain build` first** (free, creates skeleton wiki)
2. **Enrich only the modules you're about to work on:**
   ```
   /code-brain enrich auth
   /code-brain enrich payment
   ```
3. **Enrich more modules over time** as you touch them
4. **Use `/code-brain update`** to only enrich pages that still have placeholder text

### Priority order for enrichment

Enrich high-value modules first:
1. Modules you're actively working on today
2. Modules with the most files (complex, need docs most)
3. Core/shared modules depended on by many others
4. Skip: test modules, generated code, simple config modules

### Safe to skip enrichment entirely

The AST index + MCP tools work **without** wiki enrichment. You get:
- Symbol search (`code_brain_search`, `code_brain_symbol`)
- File summaries (`code_brain_file_summary`)
- Module dependencies (`code_brain_relations`)
- Activity memory (`code_brain_recent_activity`, `code_brain_patterns`)

Wiki enrichment only adds: Purpose descriptions, Gotchas, Common Tasks. Nice to have, not required.

---

## Process: /code-brain enrich [module-name] (recommended)

### Step 1: Read the module's wiki skeleton
Read `wiki/modules/{module-name}.md` — it already has Key Files, Functions, Dependencies from AST.

### Step 2: Read the top 3-5 source files
Only read files listed in "Key Files" section. Don't read the entire module.

### Step 3: Fill in LLM sections only
- **Purpose**: 2-3 sentences explaining what this module does
- **Gotchas**: Non-obvious behaviors found while reading code
- **Common Tasks**: "How to add X", "How to modify Y" with **FULL relative paths from repo root** (e.g. `components/admin/admin-sidebar.tsx`, NOT `admin-sidebar.tsx`). Template placeholders like `lib/hooks/use-<name>.ts` are OK for describing patterns.

**Why full paths:** Future LLM sessions using the wiki `Read` files directly — no extra `Grep`/`Glob` needed. Short names trigger path resolution searches (wasted tool calls) and risk ambiguous matches.

### Step 4: Save
Write the enriched page back. Build will preserve these sections on future runs.

---

## Process: /code-brain (full enrich — use sparingly)

### Step 1: Read config
Read `code-brain.config.json` to learn source directories and languages.
If no config exists, scan common patterns (src/, lib/, source/).

### Step 2: Build AST index first
Run this Bash command:
```bash
npx code-brain build --force
```
This parses all source files with tree-sitter and creates `.code-brain/index.db`.
It also generates wiki skeleton pages at `wiki/modules/`.

### Step 3: Enrich wiki pages with LLM
For each wiki page in `wiki/modules/`:
1. Read the skeleton page (has file lists, symbols, deps from AST)
2. Read the top 3-5 source files listed in "Key Files"
3. Fill in these sections with your understanding:
   - **Purpose**: 2-3 sentences explaining what this module does
   - **Gotchas**: Non-obvious behaviors, legacy quirks, known issues
   - **Common Tasks**: "How to add X", "How to modify Y" with **FULL relative paths from repo root** (e.g. `lib/payment/checkout.ts`, NOT `checkout.ts`). Template placeholders like `components/<feature>/form.tsx` are OK for patterns.
4. Keep each page under 200 lines

**Path rule:** Always use full relative paths. Short filenames force future sessions to Grep/Glob to find the file — wastes tokens.

### Step 4: Update wiki/index.md
After enriching module pages, update `wiki/index.md`:
- Add one-line description for each module
- Sort by file count descending

### Step 5: Report
Print summary:
```
code-brain: Done
  Modules: X enriched
  Symbols: Y indexed
  Wiki pages: Z at wiki/
```

## Process: /code-brain update

1. Read `code-brain.config.json`
2. Run `npx code-brain build` (incremental rebuild)
3. Check each wiki page — if "Purpose" still says "_To be filled_", enrich it
4. Skip pages that already have content
5. Report: "X pages updated, Y already current"

## Process: /code-brain lint

1. Run `npx code-brain lint`
2. Report results to user
3. If dead refs found, offer to fix by re-enriching affected pages

## Wiki Page Template

When enriching a module page, follow this structure:

```markdown
# {Module Name}
**Path:** `{path}`
**Files:** {count} | **Last reviewed:** {date}

## Purpose
{2-3 sentences: what this module does, why it exists}

## Key Files
- `{full-relative-path}` — {responsibility}
(already filled by AST with full paths — verify and add descriptions; do NOT shorten to basename)

## Class Structure
(already filled by AST — add context if needed)

## Dependencies
(already filled by AST)

## Gotchas
- {Non-obvious behavior 1}
- {Legacy quirk}
(READ the code to find these — don't guess)

## Common Tasks
- **Add a new {entity}:** {full/relative/path.ts + steps}
- **Modify {behavior}:** {full/relative/path.ts + steps}
```

## Activity Memory

### When to recall
Before starting significant work, check if relevant work was done recently:
```
code_brain_recent_activity(days=7, module="relevant-module")
```
Use when: user says "continue", or you're about to work on a module.
Skip when: simple questions, code explanations, unrelated tasks.

### When to log
After completing significant work, log it with **reflection** (WHY, not just what):
```
code_brain_activity_log(
  action_type="implement",
  summary="Added POST /notification/subscribe endpoint",
  files_changed=["NotificationRoutes.csp", "SubscribeApi.csp"],
  modules_affected=["notification"],
  outcome="done",
  reflection="Used SSE instead of WebSocket — simpler for one-way push",
  attempt_history=["❌ Tried WebSocket: overkill for notifications", "✅ SSE: lightweight, browser-native"]
)
```

Log these: features implemented, bugs fixed, approaches abandoned, key decisions.
Skip these: file reads, greps, trivial edits, formatting.

Always log abandoned approaches with `outcome="abandoned"` and `conditions_failed` explaining why — this prevents future sessions from retrying.

## Important Rules

- **MCP first, Glob/Grep second** — always try code_brain_* tools before scanning files
- **Check blast radius before editing high-traffic files** — prevents unintended side effects
- **Run `code-brain check` before committing** — catches breaking changes early
- **Read code before writing** — don't guess purpose or gotchas
- **Max 200 lines per page** — be concise
- **Verify file paths exist** before listing them
- **Run build FIRST** — it creates the skeleton pages
- **If MCP unavailable, SAY SO** — don't silently degrade
