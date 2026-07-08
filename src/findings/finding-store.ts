/**
 * Read/write curated findings as git-committed markdown files.
 * Layout: <findings.dir>/<domain>/<slug>.md  (domain optional → root).
 * Markdown is the source of truth; SQLite is a derived search index.
 */
import fs from "node:fs";
import path from "node:path";
import type { Finding } from "../types.js";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter.js";

/** Resolve the absolute path a finding's markdown file should live at. */
export function findingPath(findingsRoot: string, finding: Pick<Finding, "slug" | "domain">): string {
  const sub = finding.domain ? finding.domain.split("/").filter(Boolean) : [];
  return path.join(findingsRoot, ...sub, `${finding.slug}.md`);
}

/** Serialize a finding to markdown (frontmatter + body). */
export function findingToMarkdown(f: Finding): string {
  return serializeFrontmatter(
    {
      slug: f.slug,
      title: f.title,
      domain: f.domain,
      source_paths: f.source_paths,
      git_ref: f.git_ref,
      last_verified: f.last_verified,
      ttl_days: f.ttl_days,
      confidence: f.confidence,
      status: f.status,
      related: f.related,
    },
    f.body,
  );
}

/** Parse a markdown file into a Finding (frontmatter drives fields). */
export function markdownToFinding(raw: string): Finding | null {
  const { frontmatter: fm, body } = parseFrontmatter(raw);
  const slug = asString(fm.slug);
  const title = asString(fm.title);
  if (!slug || !title) return null; // malformed — skip

  return {
    slug,
    title,
    domain: asString(fm.domain) || undefined,
    body,
    source_paths: asArray(fm.source_paths),
    git_ref: asString(fm.git_ref) || undefined,
    last_verified: asString(fm.last_verified) || undefined,
    ttl_days: parseInt(asString(fm.ttl_days) || "60", 10) || 60,
    confidence: (asString(fm.confidence) as Finding["confidence"]) || "medium",
    status: (asString(fm.status) as Finding["status"]) || "active",
    related: asArray(fm.related),
  };
}

/** Write a finding to its markdown file, creating parent dirs. Returns the path written. */
export function writeFinding(findingsRoot: string, finding: Finding): string {
  const filePath = findingPath(findingsRoot, finding);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, findingToMarkdown(finding), "utf-8");
  return filePath;
}

/** Load a single finding by slug (scans the tree — findings are few relative to symbols). */
export function loadFinding(findingsRoot: string, slug: string): Finding | null {
  for (const file of walkMarkdown(findingsRoot)) {
    const f = markdownToFinding(fs.readFileSync(file, "utf-8"));
    if (f && f.slug === slug) return f;
  }
  return null;
}

/** Load every finding under findingsRoot. */
export function loadAllFindings(findingsRoot: string): Finding[] {
  const out: Finding[] = [];
  for (const file of walkMarkdown(findingsRoot)) {
    const f = markdownToFinding(fs.readFileSync(file, "utf-8"));
    if (f) out.push(f);
  }
  return out;
}

/** Recursively yield all .md file paths under a root (empty if root missing). */
function* walkMarkdown(root: string): Generator<string> {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) yield* walkMarkdown(full);
    else if (entry.isFile() && entry.name.endsWith(".md")) yield full;
  }
}

function asString(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v.join(", ");
  return v ?? "";
}

function asArray(v: string | string[] | undefined): string[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string" && v.trim()) return [v.trim()];
  return [];
}
