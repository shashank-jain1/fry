import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "./frontmatter.js";

/** One part of a command name: a file stem or a sub-folder. */
const NAME_PART = /^[A-Za-z0-9_][\w.-]*$/;
/** Sub-folders deeper than this are ignored; it also stops symbolic-link loops. */
const MAX_DEPTH = 4;
/** Length of a description taken from the text's first line. */
const DESCRIPTION_CHARS = 100;

/**
 * Every `**\/*.md` under `dir`, sorted by name. Sub-folders become prefixes: `git/pr.md` is `git:pr`.
 * A file that cannot be used is left out, with a line in `warnings`.
 */
export function loadCommands(dir) {
  const warnings = [];
  const commands = [];
  for (const { file, parts } of commandFiles(dir, [])) {
    const command = readCommand(file, parts, warnings);
    if (command) commands.push(command);
  }
  commands.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { commands, warnings };
}

function commandFiles(dir, prefix) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && prefix.length < MAX_DEPTH) found.push(...commandFiles(path, [...prefix, entry.name]));
    else if (entry.isFile() && entry.name.endsWith(".md")) found.push({ file: path, parts: [...prefix, entry.name.slice(0, -3)] });
  }
  return found;
}

function readCommand(file, parts, warnings) {
  const name = parts.join(":");
  if (!parts.every((part) => NAME_PART.test(part))) {
    warnings.push(`${file}: skipped: "${name}" is not a usable command name (use letters, digits, ".", "_" and "-").`);
    return undefined;
  }
  let parsed;
  try {
    parsed = parseFrontmatter(readFileSync(file, "utf8"));
  } catch (error) {
    warnings.push(`${file}: skipped: ${error.message}`);
    return undefined;
  }
  const body = parsed.body.trim();
  if (!body) {
    warnings.push(`${file}: skipped: the file has no text.`);
    return undefined;
  }
  const { data } = parsed;
  return {
    name,
    description: data.description || firstLine(body),
    ...(data["argument-hint"] ? { argumentHint: data["argument-hint"] } : {}),
    ...(data.model && data.model !== "inherit" ? { model: data.model } : {}),
    body,
    file,
  };
}

/** The first line of the text, without the signs of a heading. */
function firstLine(body) {
  const line = body
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  return line.length > DESCRIPTION_CHARS ? `${line.slice(0, DESCRIPTION_CHARS - 1)}…` : line;
}
