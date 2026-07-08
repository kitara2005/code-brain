/**
 * Minimal YAML frontmatter parser/serializer for finding markdown files.
 * Supports the flat schema code-brain writes: scalar `key: value`, block-style
 * string arrays (`key:` + `  - item` lines), and inline `key: [a, b]` arrays.
 * Not a general YAML implementation — only what findings need (KISS).
 */

export interface ParsedFile {
  frontmatter: Record<string, string | string[]>;
  body: string;
}

/** Split a markdown file into frontmatter map + body. */
export function parseFrontmatter(raw: string): ParsedFile {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: raw.trim() };

  const [, fmBlock, body] = match;
  const frontmatter: Record<string, string | string[]> = {};
  const lines = fmBlock.split(/\r?\n/);
  let currentKey: string | null = null;

  for (const line of lines) {
    if (!line.trim()) continue;

    // Block-array item: "  - value" belonging to the previous key
    const itemMatch = line.match(/^\s+-\s+(.*)$/);
    if (itemMatch && currentKey) {
      const arr = frontmatter[currentKey];
      const val = stripQuotes(itemMatch[1].trim());
      if (Array.isArray(arr)) arr.push(val);
      else frontmatter[currentKey] = [val];
      continue;
    }

    // "key: value" or "key:" (block-array header)
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    currentKey = key;
    const value = rawVal.trim();

    if (value === "") {
      frontmatter[key] = []; // block array header — items follow
    } else if (value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      frontmatter[key] = inner ? inner.split(",").map((s) => stripQuotes(s.trim())) : [];
    } else {
      frontmatter[key] = stripQuotes(value);
    }
  }

  return { frontmatter, body: (body || "").trim() };
}

/** Serialize a frontmatter map + body back into a markdown file string. */
export function serializeFrontmatter(
  frontmatter: Record<string, string | string[] | number | undefined>,
  body: string,
): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of value) lines.push(`  - ${item}`);
      }
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  lines.push("---", "", body.trim(), "");
  return lines.join("\n");
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}
