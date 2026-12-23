import { expandCommand } from "./expand.js";

/**
 * What to send for a line the user typed. `/name rest` runs a command, `//` sends a line that begins
 * with a slash, and everything else goes out as it is. An unknown command gives `error`.
 */
export function promptFor(line, commands) {
  if (line.startsWith("//")) return { text: line.slice(1) };
  const m = /^\/([\w.:-]+)(?:\s+([\s\S]*))?$/.exec(line);
  if (!m) return { text: line };
  const command = commands.find((c) => c.name === m[1]);
  if (!command) return { error: `There is no command /${m[1]}.${closest(m[1], commands)}` };
  return { text: expandCommand(command, m[2] ?? ""), ...(command.model ? { model: command.model } : {}) };
}

function closest(name, commands) {
  const near = commands.filter((c) => c.name.startsWith(name) || c.name.endsWith(`:${name}`)).map((c) => `/${c.name}`);
  return near.length > 0 ? ` Did you mean ${near.join(" or ")}?` : "";
}

/** The list of commands, one line each. */
export function helpLines(commands) {
  const names = commands.map((c) => `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`);
  const width = Math.max(...names.map((n) => n.length));
  return commands.map((c, i) => `${names[i].padEnd(width)}  ${c.description}`);
}
