import { join } from "node:path";
import { BUILTIN_COMMANDS } from "./builtin-commands.js";
import { type DiscoverOptions, extensionRoots, listDir, readDefinition, stringField } from "./discover.js";
import type { CommandInfo, ExtensionSource, ShadowedDefinition, SkillInfo } from "./types.js";

export interface LoadedCommands {
  /** Sorted by name. */
  commands: CommandInfo[];
  shadowed: ShadowedDefinition[];
  warnings: string[];
}

/** One part of a command name: a file stem or a sub-folder. */
const NAME_PART = /^[A-Za-z0-9_][\w.-]*$/;
/** Sub-folders deeper than this are ignored; it also stops symbolic-link loops. */
const MAX_DEPTH = 4;
/** Length of a description taken from the body's first line. */
const DESCRIPTION_CHARS = 100;

/**
 * Find every `<root>/commands/**\/*.md` under the `.fry` and `.claude` roots (the spec does not
 * read commands from `.agents`), then add the built-ins at the lowest priority. Sub-folders
 * become namespaces: `git/pr.md` is `git:pr`. The first definition of a name wins; later ones
 * are reported as shadowed. Never throws.
 */
export function loadCommands(opts: DiscoverOptions): LoadedCommands {
  const warnings: string[] = [];
  const shadowed: ShadowedDefinition[] = [];
  const byName = new Map<string, CommandInfo>();
  const add = (command: CommandInfo) => {
    const winner = byName.get(command.name);
    if (winner) shadowed.push({ kind: "command", name: command.name, file: fileLabel(command.source), shadowedBy: fileLabel(winner.source) });
    else byName.set(command.name, command);
  };
  for (const root of extensionRoots(opts)) {
    if (root.origin === "agents") continue;
    for (const { file, parts } of commandFiles(join(root.dir, "commands"), [], warnings)) {
      const command = readCommand(parts, { scope: root.scope, origin: root.origin, file }, warnings);
      if (command) add(command);
    }
  }
  for (const command of BUILTIN_COMMANDS) add(command);
  const commands = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { commands, shadowed, warnings };
}

function fileLabel(source: ExtensionSource): string {
  return source.scope === "builtin" ? "(built-in)" : source.file;
}

/** Markdown files under `dir`, each with its name parts (folders, then the stem). */
function commandFiles(dir: string, prefix: string[], warnings: string[]): { file: string; parts: string[] }[] {
  const found: { file: string; parts: string[] }[] = [];
  for (const entry of listDir(dir, warnings)) {
    if (entry.isDir && prefix.length < MAX_DEPTH) found.push(...commandFiles(entry.path, [...prefix, entry.name], warnings));
    else if (entry.isFile && entry.name.endsWith(".md")) found.push({ file: entry.path, parts: [...prefix, entry.name.slice(0, -3)] });
  }
  return found;
}

function readCommand(parts: string[], source: ExtensionSource, warnings: string[]): CommandInfo | undefined {
  const name = parts.join(":");
  if (!parts.every((part) => NAME_PART.test(part))) {
    warnings.push(`${source.file}: skipped: "${name}" is not a usable command name (use letters, digits, ".", "_" and "-").`);
    return undefined;
  }
  const def = readDefinition(source.file, warnings);
  if (!def) return undefined;
  const body = def.body.trim();
  if (!body) {
    warnings.push(`${source.file}: skipped command "${name}": the file has no prompt text.`);
    return undefined;
  }
  const description = stringField(def.data, "description") ?? firstLine(body);
  const argumentHint = stringField(def.data, "argument-hint");
  const model = stringField(def.data, "model");
  return {
    name,
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    ...(model && model !== "inherit" ? { model } : {}),
    body,
    source,
  };
}

/** The first non-heading text line, as Claude Code shows commands without a description. */
function firstLine(body: string): string | undefined {
  const line = body
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > DESCRIPTION_CHARS ? `${line.slice(0, DESCRIPTION_CHARS - 1)}…` : line;
}

/**
 * Expand a command template with the text typed after its name:
 * - `$ARGUMENTS` becomes the whole argument text, trimmed;
 * - `$1`…`$9` become shell-like words (simple single and double quotes are honoured); missing ones are empty;
 * - with neither placeholder in the template, non-empty arguments are appended as `Arguments: …`;
 * - `` !`cmd` `` (which Claude Code runs before sending) is not run: it is replaced by a note asking
 *   the model to run the command with bash, so it goes through the normal permission check.
 */
export function expandCommand(cmd: CommandInfo, args: string): string {
  const all = args.trim();
  const words = splitWords(all);
  const usesArgs = /\$ARGUMENTS|\$[1-9]/.test(cmd.body);
  const fill = (part: string) => part.replace(/\$ARGUMENTS|\$([1-9])/g, (_match, n: string | undefined) => (n ? (words[Number(n) - 1] ?? "") : all));
  // Only the template's own !`…` asks for a command; the same marks in what was typed are just text.
  let text = cmd.body
    .split(/(!`[^`\n]+`)/)
    .map((part, i) => (i % 2 ? `(Run \`${fill(part.slice(2, -1)).trim()}\` with bash to get this information.)` : fill(part)))
    .join("");
  if (!usesArgs && all) text += `\n\nArguments: ${all}`;
  return text;
}

/** Split arguments into words like a shell does for simple quoting: 'a b', "a b", and \x outside single quotes. */
export function splitWords(text: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === "\\" && quote === '"' && (text[i + 1] === '"' || text[i + 1] === "\\")) word += text[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\" && i + 1 < text.length) {
      word += text[++i];
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** The message sent when the user starts a skill directly with `/skill-name args`. */
export function skillCommandText(skill: SkillInfo, args: string): string {
  const extra = args.trim();
  return extra ? `Use the ${skill.name} skill.\n\n${extra}` : `Use the ${skill.name} skill.`;
}
