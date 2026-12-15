import { parse } from "yaml";

/** A Markdown file split into its YAML frontmatter and the text after it. */
export interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
}

const OPEN = /^﻿?---[ \t]*\r?\n/;
const CLOSE = /^---[ \t]*\r?$/m;

/**
 * Split a Markdown file into YAML frontmatter and body. A file that does not start with a
 * `---` line has no frontmatter: the data is empty and the body is the whole text.
 *
 * Claude Code accepts frontmatter that strict YAML rejects, most often an unquoted
 * description containing ": " (`description: Use when: the user asks…`). When the strict
 * parse fails, such plain values are quoted and the parse is tried once more, so those
 * files load unchanged. Anything still broken throws an Error naming the problem.
 */
export function parseFrontmatter(text: string): Frontmatter {
  const open = OPEN.exec(text);
  if (!open) return { data: {}, body: text.replace(/^﻿/, "") };
  const rest = text.slice(open[0].length);
  const close = CLOSE.exec(rest);
  if (!close) throw new Error("Frontmatter starts with --- but has no closing --- line.");
  const yamlText = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length).replace(/^\n/, "");
  return { data: parseYaml(yamlText), body };
}

function parseYaml(yamlText: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = parse(yamlText);
  } catch (error) {
    const lenient = quotePlainValues(yamlText);
    try {
      if (lenient === yamlText) throw error;
      value = parse(lenient);
    } catch {
      throw new Error(`Invalid YAML frontmatter: ${firstLine(error)}`);
    }
  }
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Frontmatter must be a set of key: value pairs.");
  return value as Record<string, unknown>;
}

/** Quote top-level `key: value` lines whose value is a plain scalar, e.g. one containing ": ". */
function quotePlainValues(yamlText: string): string {
  return yamlText
    .split(/\r?\n/)
    .map((line) => {
      const match = /^([A-Za-z_][\w-]*):[ \t]+(.+?)[ \t]*$/.exec(line);
      if (!match) return line;
      const value = match[2]!;
      if (/^["'[{|>&*!#]/.test(value)) return line;
      return `${match[1]}: ${JSON.stringify(value)}`;
    })
    .join("\n");
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.trim();
}

/**
 * Read a list-valued field: a YAML list, or a string separated by commas or spaces
 * (Claude Code agents write `tools: Read, Grep, Glob`). Spaces inside parentheses are kept,
 * so `Bash(git diff:*)` stays one entry. Returns undefined for a missing or non-list value.
 */
export function stringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.filter((v) => typeof v === "string" || typeof v === "number").map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value !== "string") return undefined;
  return splitList(value);
}

function splitList(text: string): string[] {
  const items: string[] = [];
  let current = "";
  let depth = 0;
  for (const c of text) {
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (c === "," || /\s/.test(c))) {
      if (current.trim()) items.push(current.trim());
      current = "";
    } else {
      current += c;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items;
}
