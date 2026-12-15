/**
 * Just enough shell parsing to judge a command: split it into simple commands at
 * `;`, `&&`, `||`, `|`, `&` and newlines, honouring quotes, and split each into words.
 * It is deliberately conservative: anything it cannot follow is treated as "not read-only".
 */
export interface ParsedCommand {
  segments: string[][];
  /** Output redirection to a file (`>`, `>>`, `&>`, `tee`), command substitution, or here-docs. */
  writesOrSubstitutes: boolean;
}

export function parseCommand(command: string): ParsedCommand {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  let writes = false;

  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === "\\" && quote === '"' && next !== undefined) {
        word += next;
        i++;
      } else {
        if (quote === '"' && (c === "`" || (c === "$" && next === "("))) writes = true;
        word += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
      continue;
    }
    if (c === "\\" && next !== undefined) {
      word += next;
      inWord = true;
      i++;
      continue;
    }
    if (c === "`" || (c === "$" && next === "(")) writes = true;
    if (c === ">") {
      // 2>&1 and >&2 only move streams; they write no file.
      const target = command.slice(i + 1).trimStart();
      const fdDup = /^&\d/.test(target) || (word === "2" && target.startsWith("&1"));
      const devNull = /^>?\s*\/dev\/null\b/.test(target);
      if (!fdDup && !devNull) writes = true;
      endWord();
      continue;
    }
    if (c === "<" && next === "<") writes = true;
    if (c === ";" || c === "\n" || c === "|" || c === "&" || c === "(" || c === ")") {
      endSegment();
      continue;
    }
    if (c === " " || c === "\t") {
      endWord();
      continue;
    }
    word += c;
    inWord = true;
  }
  endSegment();
  return { segments, writesOrSubstitutes: writes };
}

/** Strip leading `VAR=value` assignments and harmless wrappers such as `time` or `nice`. */
function commandWords(words: string[]): string[] {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++;
  while (i < words.length && ["time", "nice", "nohup", "command"].includes(words[i]!)) i++;
  return words.slice(i);
}

const READ_ONLY = new Set([
  "ls", "ll", "la", "cat", "head", "tail", "wc", "pwd", "which", "whereis", "type", "file", "stat", "du", "df",
  "grep", "egrep", "fgrep", "rg", "ag", "tree", "echo", "printf", "true", "false", "date", "whoami", "uname",
  "basename", "dirname", "realpath", "readlink", "sort", "uniq", "cut", "tr", "diff", "cmp", "less", "more",
  "jq", "column", "nl", "od", "hexdump", "sha256sum", "md5sum", "cd", "test", "[",
]);

const GIT_READ_ONLY = new Set([
  "status", "diff", "log", "show", "branch", "blame", "ls-files", "rev-parse", "describe", "remote",
  "shortlog", "grep", "tag", "reflog", "cat-file", "ls-tree", "config",
]);

/** True when every part of the command only reads. Used to skip approval for safe commands. */
export function isReadOnlyCommand(command: string): boolean {
  const parsed = parseCommand(command);
  if (parsed.writesOrSubstitutes || parsed.segments.length === 0) return false;
  return parsed.segments.every((segment) => {
    const words = commandWords(segment);
    const [cmd, ...args] = words;
    if (!cmd) return true;
    if (cmd === "git") {
      const sub = args.find((a) => !a.startsWith("-"));
      if (!sub || !GIT_READ_ONLY.has(sub)) return false;
      // `git branch -d`, `git tag -d`, `git remote add` and `git config --set` change things.
      if ((sub === "branch" || sub === "tag") && args.some((a) => /^-[a-zA-Z]*[dDmM]/.test(a) || a === "--delete")) return false;
      if (sub === "remote" && args.some((a) => ["add", "remove", "rm", "rename", "set-url"].includes(a))) return false;
      if (sub === "config" && !args.some((a) => a === "--get" || a === "--list" || a === "-l" || a.startsWith("--get"))) return false;
      return true;
    }
    if (cmd === "find") return !args.some((a) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"].includes(a));
    if (cmd === "sed") return !args.some((a) => a.startsWith("-i") || a === "--in-place");
    return READ_ONLY.has(cmd);
  });
}

export interface FloorContext {
  root: string;
  home: string;
}

/**
 * Commands that are refused in every mode, whatever the rules say. Returns the reason, or
 * undefined when the command is not one of them.
 */
export function hardFloorReason(command: string, ctx: FloorContext): string | undefined {
  const compact = command.replace(/\s+/g, "");
  if (compact.includes(":(){:|:&};:") || /(\w+)\(\)\{\1\|\1&\};\1/.test(compact)) return "a fork bomb";
  const parsed = parseCommand(command);
  for (const segment of parsed.segments) {
    const words = commandWords(segment);
    const wrapped = words[0] === "sudo" || words[0] === "doas" ? words.slice(1).filter((w, i) => i > 0 || !w.startsWith("-")) : words;
    const [cmd, ...args] = wrapped;
    if (!cmd) continue;
    if (/^mkfs(\.|$)/.test(cmd) || cmd === "mkswap" || cmd === "wipefs") return "formatting a disk";
    if (cmd === "dd" && args.some((a) => /^of=\/dev\/(sd|nvme|hd|vd|xvd|mmcblk|disk)/.test(a))) return "writing to a disk device";
    if (cmd === "shred" && args.some((a) => a.startsWith("/dev/"))) return "wiping a disk device";
    if (cmd === "rm" && isRecursive(args)) {
      for (const target of args.filter((a) => !a.startsWith("-"))) {
        const reason = protectedTarget(target, ctx);
        if (reason) return `recursively deleting ${reason}`;
      }
    }
    if ((cmd === "chmod" || cmd === "chown" || cmd === "chgrp") && isRecursive(args)) {
      for (const target of args.filter((a) => !a.startsWith("-"))) {
        if (isRootOrHome(target, ctx)) return `recursively changing permissions on ${target}`;
      }
    }
  }
  if (/>\s*\/dev\/(sd|nvme|hd|vd|xvd|mmcblk|disk)/.test(command)) return "writing to a disk device";
  return undefined;
}

function isRecursive(args: string[]): boolean {
  return args.some((a) => a === "--recursive" || /^-[a-zA-Z]*[rR]/.test(a));
}

const SYSTEM_DIRS = ["/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/opt", "/proc", "/root", "/sbin", "/srv", "/sys", "/usr", "/var", "/Users", "/System", "/Applications", "/Library"];

function normalise(target: string, ctx: FloorContext): string {
  let t = target.replace(/^["']|["']$/g, "");
  if (t === "~" || t === "$HOME" || t === "${HOME}") return ctx.home;
  t = t.replace(/^(~|\$HOME|\$\{HOME\})\//, `${ctx.home}/`);
  if (!t.startsWith("/")) t = `${ctx.root}/${t}`;
  // Collapse ./ and ../ and trailing slashes or /* without touching the disk.
  const parts: string[] = [];
  for (const p of t.split("/")) {
    if (p === "" || p === "." || p === "*") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return `/${parts.join("/")}`;
}

function isRootOrHome(target: string, ctx: FloorContext): boolean {
  const t = normalise(target, ctx);
  return t === "/" || t === ctx.home;
}

function protectedTarget(target: string, ctx: FloorContext): string | undefined {
  const t = normalise(target, ctx);
  if (t === "/") return "the root folder";
  if (t === ctx.home) return "the home folder";
  if (SYSTEM_DIRS.includes(t)) return `the system folder ${t}`;
  const root = ctx.root.replace(/\/+$/, "");
  if (t === root || root.startsWith(`${t}/`)) return "the workspace or a folder above it";
  return undefined;
}
