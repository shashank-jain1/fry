import { bashPath, onWindows } from "./windows.js";

/**
 * Just enough shell parsing to judge a command: split it into simple commands at
 * `;`, `&&`, `||`, `|`, `&` and newlines, honouring quotes, comments, here-documents and
 * command or process substitution, and split each into words.
 * It is deliberately conservative: anything it cannot follow is treated as "not read-only",
 * is never allowed by a rule, and a protected target it cannot resolve is refused.
 */

/** One simple command. */
export interface CommandSegment {
  words: string[];
  /** Output is redirected to a file (`>`, `>>`, `&>`, `>|`, `<>`); /dev/null and fd copies do not count. */
  redirectsOutput: boolean;
  /** The file it is redirected to. */
  outputTo?: string;
  /** Text fed to standard input by a here-document or here-string. */
  input?: string;
  /** Index, in the same list, of the segment piped into this one. */
  pipedFrom?: number;
  /** Came from inside `$(...)`, backticks, `<(...)` or `>(...)`. */
  substituted: boolean;
  /** One of its words holds a `$(...)`, backticks, `<(...)` or `>(...)`. */
  hasSubstitution: boolean;
}

export interface ParsedCommand {
  /** The words of every segment, substituted commands included. */
  segments: string[][];
  /** Output redirection to a file, command or process substitution, or here-docs. */
  writesOrSubstitutes: boolean;
  details: CommandSegment[];
  /** False when the parser could not follow the command (an unclosed quote, bracket or here-doc). */
  complete: boolean;
}

const MAX_NESTING = 32;
/** The words of a command nested too deeply to check; the hard floors refuse it. */
const TOO_DEEP = "<nested too deeply>";

/** `/dev/null` and friends: redirecting there writes no file. */
const HARMLESS_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

class Parser {
  i = 0;
  out: CommandSegment[] = [];
  writes = false;
  complete = true;
  nesting = 0;
  private heredocs: { seg: CommandSegment; delim: string; strip: boolean }[] = [];

  constructor(private readonly s: string) {}

  /** Parse commands until `until` (consumed) or the end of the text. */
  list(substituted: boolean, until?: ")" | "`"): void {
    const s = this.s;
    const newSeg = (): CommandSegment => ({ words: [], redirectsOutput: false, substituted, hasSubstitution: false });
    let seg = newSeg();
    let word = "";
    let inWord = false;
    let target: "out" | "in" | "herestring" | "heredoc" | undefined;
    let stripTabs = false;
    let depth = 0;

    const endWord = () => {
      if (!inWord) return;
      if (target === "out") {
        if (!HARMLESS_TARGETS.has(word)) {
          seg.redirectsOutput = true;
          seg.outputTo = word;
          this.writes = true;
        }
      } else if (target === "herestring") seg.input = word;
      else if (target === "heredoc") this.heredocs.push({ seg, delim: word, strip: stripTabs });
      else if (target !== "in") seg.words.push(word);
      target = undefined;
      word = "";
      inWord = false;
    };
    const endSeg = (pipe = false) => {
      endWord();
      if (target) {
        // A redirection with nothing after it.
        this.complete = false;
        target = undefined;
      }
      let index: number | undefined;
      if (seg.words.length > 0 || seg.redirectsOutput || seg.input !== undefined || this.heredocs.some((h) => h.seg === seg)) {
        this.out.push(seg);
        index = this.out.length - 1;
      }
      seg = newSeg();
      if (pipe && index !== undefined) seg.pipedFrom = index;
    };
    const substitute = (skip: number, end: ")" | "`") => {
      const start = this.i;
      this.i += skip;
      if (this.nesting >= MAX_NESTING) {
        // Too deep to follow: give up on the rest, which the floors then refuse.
        this.out.push({ words: [TOO_DEEP], redirectsOutput: false, substituted: true, hasSubstitution: false });
        this.complete = false;
        this.i = s.length;
        return;
      }
      this.nesting++;
      this.list(true, end);
      this.nesting--;
      word += s.slice(start, this.i);
      inWord = true;
      seg.hasSubstitution = true;
      this.writes = true;
    };

    while (this.i < s.length) {
      const c = s[this.i]!;
      const next = s[this.i + 1];

      if (until === "`" && c === "`") {
        endSeg();
        this.i++;
        return;
      }
      if (c === ")") {
        endSeg();
        this.i++;
        if (depth > 0) depth--;
        else if (until === ")") return;
        continue;
      }
      if (c === "'") {
        const close = s.indexOf("'", this.i + 1);
        if (close < 0) {
          this.complete = false;
          word += s.slice(this.i + 1);
          this.i = s.length;
        } else {
          word += s.slice(this.i + 1, close);
          this.i = close + 1;
        }
        inWord = true;
        continue;
      }
      if (c === "$" && next === "'") {
        // ANSI-C quoting: $'...' with backslash escapes.
        let j = this.i + 2;
        while (j < s.length && s[j] !== "'") {
          if (s[j] === "\\" && j + 1 < s.length) j++;
          word += s[j];
          j++;
        }
        if (j >= s.length) this.complete = false;
        this.i = j + 1;
        inWord = true;
        continue;
      }
      if (c === '"' || (c === "$" && next === '"')) {
        this.i += c === "$" ? 2 : 1;
        inWord = true;
        let closed = false;
        while (this.i < s.length) {
          const d = s[this.i]!;
          const dn = s[this.i + 1];
          if (d === '"') {
            closed = true;
            this.i++;
            break;
          }
          if (d === "\\" && dn !== undefined) {
            if (dn === "\n") this.i += 2;
            else if ('$`"\\'.includes(dn)) {
              word += dn;
              this.i += 2;
            } else {
              word += d + dn;
              this.i += 2;
            }
            continue;
          }
          if (d === "$" && dn === "(") {
            substitute(2, ")");
            continue;
          }
          if (d === "`") {
            substitute(1, "`");
            continue;
          }
          word += d;
          this.i++;
        }
        if (!closed) this.complete = false;
        continue;
      }
      if (c === "\\") {
        if (next === "\n") this.i += 2;
        else if (next === undefined) {
          word += c;
          inWord = true;
          this.i++;
        } else {
          word += next;
          inWord = true;
          this.i += 2;
        }
        continue;
      }
      if (c === "#" && !inWord) {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
        continue;
      }
      if (c === "$" && next === "(") {
        substitute(2, ")");
        continue;
      }
      if (c === "`") {
        substitute(1, "`");
        continue;
      }
      if ((c === "<" || c === ">") && next === "(") {
        substitute(2, ")");
        continue;
      }
      if (c === ">" || (c === "&" && next === ">") || (c === "<" && next === ">")) {
        // An fd number before the operator (2>file) is not a word.
        if (inWord && /^\d+$/.test(word)) {
          word = "";
          inWord = false;
        } else endWord();
        let j = this.i + 1;
        if (c === "&" || c === "<") j++;
        if (s[j] === ">" || s[j] === "|") j++;
        if (c === ">" && s[j] === "&") {
          // >&2, >&- only copy or close a stream; >&file writes the file.
          const m = /^&(\d+|-)/.exec(s.slice(j));
          if (m) {
            this.i = j + m[0].length;
            continue;
          }
          j++;
        }
        target = "out";
        this.i = j;
        continue;
      }
      if (c === "<") {
        if (inWord && /^\d+$/.test(word)) {
          word = "";
          inWord = false;
        } else endWord();
        if (next === "<" && s[this.i + 2] === "<") {
          target = "herestring";
          this.writes = true;
          this.i += 3;
        } else if (next === "<") {
          target = "heredoc";
          this.writes = true;
          stripTabs = s[this.i + 2] === "-";
          this.i += stripTabs ? 3 : 2;
        } else if (next === "&") {
          const m = /^<&(\d+|-)/.exec(s.slice(this.i));
          this.i += m ? m[0].length : 2;
        } else {
          target = "in";
          this.i++;
        }
        continue;
      }
      if (c === "\n") {
        endSeg();
        this.readHeredocs();
        this.i++;
        continue;
      }
      if (c === ";") {
        endSeg();
        this.i++;
        continue;
      }
      if (c === "&") {
        endSeg();
        this.i += next === "&" ? 2 : 1;
        continue;
      }
      if (c === "|") {
        if (next === "|") {
          endSeg();
          this.i += 2;
        } else {
          endSeg(true);
          this.i += next === "&" ? 2 : 1;
        }
        continue;
      }
      if (c === "(") {
        endSeg();
        depth++;
        this.i++;
        continue;
      }
      if (c === " " || c === "\t") {
        endWord();
        this.i++;
        continue;
      }
      word += c;
      inWord = true;
      this.i++;
    }
    endSeg();
    if (until || depth > 0) this.complete = false;
  }

  /** At a newline: read the bodies of the here-documents opened on the line just ended. */
  private readHeredocs(): void {
    const s = this.s;
    for (const h of this.heredocs.splice(0)) {
      let body = "";
      let found = false;
      while (this.i < s.length) {
        const start = this.i + 1;
        let end = s.indexOf("\n", start);
        if (end < 0) end = s.length;
        const line = s.slice(start, end);
        this.i = end;
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) {
          found = true;
          break;
        }
        body += `${line}\n`;
        if (end >= s.length) break;
      }
      if (!found) this.complete = false;
      h.seg.input = body;
    }
  }

  finish(): void {
    if (this.heredocs.length > 0) {
      for (const h of this.heredocs.splice(0)) h.seg.input = "";
      this.complete = false;
    }
  }
}

export function parseCommand(command: string): ParsedCommand {
  const p = new Parser(command);
  p.list(false);
  p.finish();
  return {
    segments: p.out.filter((d) => d.words.length > 0).map((d) => d.words),
    writesOrSubstitutes: p.writes,
    details: p.out,
    complete: p.complete,
  };
}

/** Every simple command in a command line, substituted commands included. */
export function commandSegments(command: string): CommandSegment[] {
  return parseCommand(command).details;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
/** Variables that change only how output looks; anything else (PATH, LD_PRELOAD, GIT_*) can run code. */
const SAFE_ASSIGNMENT = /^(LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|TERM|COLUMNS|LINES)=/;

const READ_ONLY = new Set([
  "ls", "ll", "la", "cat", "head", "tail", "wc", "pwd", "which", "whereis", "type", "stat", "du", "df",
  "grep", "egrep", "fgrep", "echo", "printf", "true", "false", "whoami", "uname",
  "basename", "dirname", "realpath", "readlink", "cut", "tr", "diff", "cmp",
  "jq", "column", "nl", "od", "hexdump", "sha256sum", "md5sum", "cd", "test", "[",
]);

/** True when a long option (`--name` or `--name=value`) is one of `names` or an abbreviation of one. */
function longOption(arg: string, names: string[], exact: string[] = []): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.slice(2).split("=")[0]!;
  if (!name || exact.includes(name)) return false;
  return names.some((n) => n.startsWith(name));
}

/** A cluster of short options (`-abc`) that holds one of `letters`. */
function shortHas(arg: string, letters: string): boolean {
  if (!/^-[^-]/.test(arg)) return false;
  return [...arg.slice(1)].some((ch) => letters.includes(ch));
}

/** True when every part of the command only reads. Used to skip approval for safe commands. */
export function isReadOnlyCommand(command: string): boolean {
  const parsed = parseCommand(command);
  if (!parsed.complete || parsed.writesOrSubstitutes || parsed.segments.length === 0) return false;
  return parsed.details.every((d) => !d.redirectsOutput && isReadOnlySegment(d.words));
}

/** True when one simple command, judged by its words alone, only reads. */
export function isReadOnlySegment(words: string[]): boolean {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i]!)) {
    if (!SAFE_ASSIGNMENT.test(words[i]!)) return false;
    i++;
  }
  while (words[i] === "time" || words[i] === "nice") i++;
  const [cmd, ...args] = words.slice(i);
  if (!cmd) return true;
  switch (cmd) {
    case "git":
      return gitReadOnly(args);
    case "find":
      return !args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a));
    case "sed":
      return sedReadOnly(args);
    case "rg":
      // --pre runs a program on every file searched.
      return !args.some((a) => /^--pre(-glob)?(=|$)/.test(a));
    case "ag":
      return !args.some((a) => /^--pager(=|$)/.test(a));
    case "tree":
      // -o writes the listing to a file; -R writes 00Tree.html into every folder.
      return !args.some((a) => shortHas(a, "oR") || longOption(a, ["output"]));
    case "sort":
      return !args.some((a) => shortHas(a, "o") || longOption(a, ["output", "compress-program"]));
    case "uniq":
      return uniqReadOnly(args);
    case "date":
      return dateReadOnly(args);
    case "file":
      // -C compiles a magic file and writes it.
      return !args.some((a) => shortHas(a, "C") || longOption(a, ["compile"]));
    case "command":
      return (args[0] === "-v" || args[0] === "-V") && args.length > 1;
    case "printf":
    case "test":
    case "[":
      // A variable name like 'a[$(id)]' given to printf -v or test -v runs the subscript.
      return !args.some((a) => a === "-v" || a === "-R");
    default:
      return READ_ONLY.has(cmd);
  }
}

/** `uniq in out` writes `out`: allow at most one file operand. */
function uniqReadOnly(args: string[]): boolean {
  let operands = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      operands += args.length - i - 1;
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      if (/^-[fsw]$/.test(a) || (!a.includes("=") && longOption(a, ["skip-fields", "skip-chars", "check-chars"]))) i++;
      continue;
    }
    operands++;
  }
  return operands <= 1;
}

/** `date` reads the clock unless it is told to set it (`-s`, `--set`, or a bare time operand). */
function dateReadOnly(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("+")) continue;
    if (["-u", "--utc", "--universal", "-R", "--rfc-email", "--debug"].includes(a)) continue;
    if (/^-I/.test(a) || /^--iso-8601/.test(a) || /^--rfc-3339=/.test(a)) continue;
    if (["-d", "--date", "-r", "--reference", "-f", "--file"].includes(a)) {
      i++;
      continue;
    }
    if (/^-[drf]./.test(a) || /^--(date|reference|file)=/.test(a)) continue;
    return false;
  }
  return true;
}

/**
 * sed only reads with a script made of print-style commands: no `e`, `w`, `W`, `r` or `R`
 * commands, no `s///e` or `s///w`, no `-i`, no script files. `--sandbox` (which refuses those
 * commands itself) makes any script read-only.
 */
function sedReadOnly(args: string[]): boolean {
  const scripts: string[] = [];
  const operands: string[] = [];
  let sandbox = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (a === "-e" || a === "--expression") {
      const script = args[++i];
      if (script === undefined) return false;
      scripts.push(script);
      continue;
    }
    if (a.startsWith("--expression=")) {
      scripts.push(a.slice("--expression=".length));
      continue;
    }
    if (a.startsWith("--")) {
      const name = a.slice(2);
      if (name === "sandbox") sandbox = true;
      else if (!["quiet", "silent", "posix", "debug", "regexp-extended", "null-data", "zero-terminated", "separate", "unbuffered"].includes(name)) return false;
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k]!;
        if ("nEsuzr".includes(ch)) continue;
        if (ch === "e") {
          const rest = a.slice(k + 1);
          const script = rest || args[++i];
          if (script === undefined) return false;
          scripts.push(script);
          break;
        }
        return false; // -i, -f, -l and anything unknown
      }
      continue;
    }
    operands.push(a);
  }
  if (scripts.length === 0) {
    const script = operands.shift();
    if (script === undefined) return false;
    scripts.push(script);
  }
  return sandbox || scripts.every((script) => SED_SAFE.test(script));
}

const SED_PART = String.raw`(?:[^/\\\n]|\\[^\n])*`;
const SED_ADDR = String.raw`(?:\d+(?:~\d+)?|\$|/${SED_PART}/[IM]*)`;
const SED_RANGE = String.raw`${SED_ADDR}(?:\s*,\s*(?:${SED_ADDR}|[+~]\d+))?`;
const SED_CMD = String.raw`(?:[pPdDnNgGhHxlz=]|[qQ]\d*|s/${SED_PART}/${SED_PART}/[gpiImM0-9]*|y/${SED_PART}/${SED_PART}/)`;
const SED_ONE = String.raw`\s*(?:${SED_RANGE}\s*!?\s*)?${SED_CMD}\s*`;
const SED_SAFE = new RegExp(String.raw`^${SED_ONE}(?:[;\n]${SED_ONE})*;?\s*$`);

/** Long options that make a git command run a program or write a file. */
const GIT_DANGEROUS = ["output", "output-directory", "ext-diff", "textconv", "open-files-in-pager", "exec-path", "upload-pack", "filters", "config-env"];

function gitReadOnly(args: string[]): boolean {
  // Global options: only -C <dir> and the pager switches. -c, --config-env, --exec-path,
  // --git-dir and --work-tree can all point git at a program to run.
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const a = args[i]!;
    if (a === "-C") {
      if (args[i + 1] === undefined) return false;
      i += 2;
    } else if (a === "--no-pager" || a === "-P" || a === "--no-optional-locks") i++;
    else return a === "--version" && i === args.length - 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub) return false;
  if (rest.some((a) => longOption(a, GIT_DANGEROUS, ["text"]))) return false;
  switch (sub) {
    case "status":
    case "log":
    case "show":
    case "diff":
    case "blame":
    case "ls-files":
    case "rev-parse":
    case "rev-list":
    case "describe":
    case "shortlog":
    case "cat-file":
    case "ls-tree":
    case "show-ref":
    case "merge-base":
      return true;
    case "grep":
      // -O / --open-files-in-pager runs the given program.
      return !rest.some((a) => /^-[^-]*O/.test(a));
    case "reflog": {
      const action = rest.find((a) => !a.startsWith("-"));
      return !["expire", "delete", "drop"].includes(action ?? "");
    }
    case "config": {
      if (rest.some((a) => a === "-e" || longOption(a, ["add", "unset", "unset-all", "replace-all", "rename-section", "remove-section", "edit"]))) return false;
      const first = rest.find((a) => !a.startsWith("-"));
      if (first === "get" || first === "list") return true;
      return rest.some((a) => a === "-l" || a === "--list" || /^--get(-all|-regexp|-urlmatch|-color|-colorbool)?$/.test(a));
    }
    case "branch":
      return listingOnly(rest, /^(-[arvlq]+|--(all|remotes|verbose|list|show-current|no-color|color|column|no-column|ignore-case|omit-empty|no-abbrev))$/, (a) => a === "--list" || /^-[arvq]*l[arvlq]*$/.test(a));
    case "tag":
      return listingOnly(rest, /^(-l|-n\d*|-i|--(list|column|no-column|color|no-color|ignore-case|omit-empty))$/, (a) => a === "-l" || a === "--list" || /^-n\d*$/.test(a));
    case "remote":
      if (rest.length === 0) return true;
      if (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) return true;
      return rest[0] === "get-url" && rest.slice(1).filter((a) => !["--push", "--all"].includes(a)).length <= 1;
    case "stash":
      return rest[0] === "list" || rest[0] === "show";
    case "worktree":
      return rest[0] === "list";
    default:
      return false;
  }
}

/**
 * `git branch` and `git tag` are read-only only when they list: no name operand unless a
 * list option is given (`git branch newb` and `git tag v9` create).
 */
function listingOnly(rest: string[], flags: RegExp, isList: (a: string) => boolean): boolean {
  let list = false;
  let positional = 0;
  const takesCommit = ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"];
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k]!;
    if (isList(a)) list = true;
    if (takesCommit.includes(a)) {
      const next = rest[k + 1];
      if (next !== undefined && !next.startsWith("-")) k++;
      continue;
    }
    if (/^--(contains|no-contains|merged|no-merged|points-at|sort|format|color|column|abbrev)=/.test(a)) continue;
    if (flags.test(a)) continue;
    if (a.startsWith("-")) return false;
    positional++;
  }
  return positional === 0 || list;
}

export interface FloorContext {
  root: string;
  home: string;
  /** Windows folders and Git's bash; this computer's system when unset. */
  windows?: boolean;
}

/** The command a segment really runs, once wrappers like `sudo`, `env` or `sh -c` are seen through. */
export interface EffectiveCommand {
  words: string[];
  /** Run by xargs: its operands also come from standard input. */
  viaXargs: boolean;
  /** Standard input, when it is known (a here-doc, here-string, or a piped `echo`). */
  input?: string;
  /** The file its output is redirected to. */
  outputTo?: string;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);
const RESERVED = new Set(["!", "{", "}", "if", "then", "elif", "else", "fi", "do", "done", "while", "until"]);
/** Wrappers that run the rest of their words as a command, and their options that take a value. */
const WRAPPERS: Record<string, { short: string; long: string[] }> = {
  env: { short: "uCSP", long: ["unset", "chdir", "split-string"] },
  exec: { short: "a", long: [] },
  command: { short: "", long: [] },
  builtin: { short: "", long: [] },
  nohup: { short: "", long: [] },
  busybox: { short: "", long: [] },
  setsid: { short: "", long: [] },
  time: { short: "fo", long: ["format", "output"] },
  nice: { short: "n", long: ["adjustment"] },
  ionice: { short: "cnpPu", long: ["class", "classdata", "pid", "pgid", "uid"] },
  stdbuf: { short: "ioe", long: ["input", "output", "error"] },
  timeout: { short: "sk", long: ["signal", "kill-after"] },
  xargs: { short: "adEILnPs", long: ["arg-file", "delimiter", "max-args", "max-procs", "max-chars", "process-slot-var"] },
  sudo: { short: "ugChprtUDTR", long: ["user", "group", "close-from", "host", "prompt", "role", "type", "other-user", "chdir", "chroot", "command-timeout"] },
  doas: { short: "uC", long: [] },
};
const MAX_DEPTH = 6;

/** Skip a wrapper's options; returns the index of its first operand. */
function skipOptions(args: string[], spec: { short: string; long: string[] }, onOption?: (name: string, value: string | undefined) => void): number {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") return i + 1;
    if (!a.startsWith("-") || a === "-") return i;
    if (a.startsWith("--")) {
      const [name, value] = [a.slice(2).split("=")[0]!, a.includes("=") ? a.slice(a.indexOf("=") + 1) : undefined];
      if (value === undefined && spec.long.includes(name)) {
        onOption?.(name, args[i + 1]);
        i += 2;
      } else {
        onOption?.(name, value);
        i++;
      }
      continue;
    }
    let consumed = 1;
    for (let k = 1; k < a.length; k++) {
      const ch = a[k]!;
      if (spec.short.includes(ch)) {
        const glued = a.slice(k + 1);
        if (glued) onOption?.(ch, glued);
        else {
          onOption?.(ch, args[i + 1]);
          consumed = 2;
        }
        break;
      }
      onOption?.(ch, undefined);
    }
    i += consumed;
  }
  return i;
}

function basename(word: string): string {
  return word.includes("/") ? word.slice(word.lastIndexOf("/") + 1) : word;
}

/** Text a piped `echo`/`printf`/`cat <<EOF` feeds to the next command. */
function pipedInput(all: CommandSegment[], seg: CommandSegment): string | undefined {
  if (seg.input !== undefined) return seg.input;
  if (seg.pipedFrom === undefined) return undefined;
  const src = all[seg.pipedFrom];
  if (!src) return undefined;
  const [cmd, ...args] = src.words;
  if (cmd === "echo" || cmd === "printf") return args.filter((a) => !/^-[neE]+$/.test(a)).join(" ");
  if (cmd === "cat" && args.length === 0 && src.input !== undefined) return src.input;
  return undefined;
}

function collect(parsed: ParsedCommand, depth: number, out: EffectiveCommand[]): void {
  for (const seg of parsed.details) {
    const from = out.length;
    unwrap(seg.words, pipedInput(parsed.details, seg), depth, out, false);
    if (seg.outputTo !== undefined && out.length > from) out[out.length - 1]!.outputTo = seg.outputTo;
  }
}

function collectText(text: string, depth: number, out: EffectiveCommand[]): void {
  if (depth > MAX_DEPTH) {
    out.push({ words: [TOO_DEEP], viaXargs: false });
    return;
  }
  collect(parseCommand(text), depth, out);
}

function unwrap(words: string[], input: string | undefined, depth: number, out: EffectiveCommand[], viaXargs: boolean): void {
  let w = words;
  for (let guard = 0; guard < 64; guard++) {
    let i = 0;
    while (i < w.length && (ASSIGNMENT.test(w[i]!) || RESERVED.has(w[i]!))) i++;
    if (w[i] === "function") i += 2;
    w = w.slice(i);
    if (w.length === 0) return;
    const name = basename(w[0]!);
    w = [name, ...w.slice(1)];
    const args = w.slice(1);
    const spec = WRAPPERS[name];
    if (spec) {
      out.push({ words: w, viaXargs, ...(input !== undefined ? { input } : {}) });
      let split: string | undefined;
      let replace: string | undefined;
      let start = skipOptions(args, spec, (opt, value) => {
        if (name === "env" && (opt === "S" || opt === "split-string") && value !== undefined) split = value;
        if (name === "xargs" && (opt === "I" || opt === "replace")) replace = value ?? "{}";
        if (name === "xargs" && opt === "i") replace = "{}";
      });
      if (name === "timeout") start++; // the duration
      if (name === "xargs") viaXargs = true;
      if (split !== undefined) {
        // env -S 'cmd args' splits the string into words.
        unwrap([...parseCommand(split).segments.flat(), ...args.slice(start)], input, depth + 1, out, viaXargs);
        return;
      }
      // xargs -I{} rm -rf {}: the replacement string stands for the input, which is checked instead.
      w = args.slice(start).filter((a) => replace === undefined || a !== replace);
      continue;
    }
    if (name === "eval") {
      out.push({ words: w, viaXargs });
      collectText(args.join(" "), depth + 1, out);
      return;
    }
    if (SHELLS.has(name) || name === "su") {
      out.push({ words: w, viaXargs });
      const script = shellScript(name, args);
      if (script !== undefined) collectText(script, depth + 1, out);
      else if (input !== undefined && !shellHasOperand(name, args)) collectText(input, depth + 1, out);
      return;
    }
    if (name === "find") {
      out.push({ words: w, viaXargs });
      for (const clause of findExecClauses(args)) unwrap(clause, undefined, depth + 1, out, false);
      return;
    }
    out.push({ words: w, viaXargs, ...(input !== undefined ? { input } : {}) });
    return;
  }
}

/** The command string of `sh -c '...'`, `bash -lc '...'` or `su -c '...'`. */
function shellScript(name: string, args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (name === "su") {
      if (a === "-c" || a === "--command") return args[i + 1];
      if (a.startsWith("--command=")) return a.slice("--command=".length);
      continue;
    }
    if (a === "--") return undefined;
    if (a === "-o" || a === "+o" || a === "-O" || a === "+O" || a === "--rcfile" || a === "--init-file") {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    if (/^[-+][A-Za-z]+$/.test(a)) {
      if (a.startsWith("-") && a.includes("c")) {
        // The first operand after the options is the command string.
        for (let j = i + 1; j < args.length; j++) {
          const b = args[j]!;
          if (/^[-+]/.test(b)) continue;
          return b;
        }
        return undefined;
      }
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** A shell with a script file operand (`bash build.sh`) does not read commands from stdin. */
function shellHasOperand(name: string, args: string[]): boolean {
  if (name === "su") return true;
  if (args.some((a) => /^-[A-Za-z]*s[A-Za-z]*$/.test(a))) return false;
  return args.some((a) => !/^[-+]/.test(a));
}

/** The commands of `find ... -exec cmd {} ;` clauses, `{}` removed. */
function findExecClauses(args: string[]): string[][] {
  const clauses: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    if (!/^-(exec|execdir|ok|okdir)$/.test(args[i]!)) continue;
    const clause: string[] = [];
    let j = i + 1;
    for (; j < args.length; j++) {
      const a = args[j]!;
      if (a === ";" || (a === "+" && args[j - 1] === "{}")) break;
      if (a !== "{}") clause.push(a);
    }
    clauses.push(clause);
    i = j;
  }
  return clauses;
}

/** What each segment really runs, with wrappers (`sudo`, `env`, `nice`, `xargs`, `sh -c` ...) seen through. */
export function effectiveCommands(command: string): EffectiveCommand[] {
  const out: EffectiveCommand[] = [];
  collect(parseCommand(command), 0, out);
  return out;
}

/**
 * Commands that are refused in every mode, whatever the rules say. Returns the reason, or
 * undefined when the command is not one of them.
 */
export function hardFloorReason(command: string, given: FloorContext): string | undefined {
  // On Windows folders are compared as Git's bash writes them, and case does not count.
  const ctx = (given.windows ?? onWindows) ? { root: bashPath(given.root).toLowerCase(), home: bashPath(given.home).toLowerCase(), windows: true } : { ...given, windows: false };
  const compact = command.replace(/\s+/g, "");
  if (compact.includes(":(){:|:&};:") || /(?<!\w)(\w{1,64})\(\)\{\1\|\1&\};\1/.test(compact)) return "a fork bomb";
  for (const e of effectiveCommands(command)) {
    const reason = floorFor(e, ctx);
    if (reason) return reason;
  }
  if (/>\s*\/dev\/(sd|nvme|hd|vd|xvd|mmcblk|disk)/.test(command)) return "writing to a disk device";
  return undefined;
}

function floorFor(e: EffectiveCommand, ctx: FloorContext): string | undefined {
  const [word, ...args] = e.words;
  if (!word) return undefined;
  const cmd = ctx.windows ? word.replace(/\.exe$/i, "") : word;
  if (cmd === TOO_DEEP) return "a command nested too deeply to check";
  if (/^mkfs(\.|$)/.test(cmd) || cmd === "mkswap" || cmd === "wipefs") return "formatting a disk";
  if (cmd === "dd" && args.some((a) => /^of=\/dev\/(sd|nvme|hd|vd|xvd|mmcblk|disk)/.test(a))) return "writing to a disk device";
  if (cmd === "shred" && args.some((a) => a.startsWith("/dev/"))) return "wiping a disk device";
  if (cmd === "rm" && isRecursive(args)) {
    const targets = operands(args);
    if (e.viaXargs && e.input !== undefined) targets.push(...e.input.split(/\s+/).filter(Boolean));
    for (const target of targets) {
      const reason = protectedTarget(target, ctx);
      if (reason) return `recursively deleting ${reason}`;
    }
  }
  if (cmd === "find") {
    const reason = findDeletes(args, ctx);
    if (reason) return reason;
  }
  if ((cmd === "chmod" || cmd === "chown" || cmd === "chgrp") && isRecursive(args)) {
    for (const target of operands(args)) {
      if (isRootOrHome(target, ctx)) return `recursively changing permissions on ${target}`;
    }
  }
  return undefined;
}

function operands(args: string[]): string[] {
  const end = args.indexOf("--");
  if (end < 0) return args.filter((a) => !a.startsWith("-"));
  return [...args.slice(0, end).filter((a) => !a.startsWith("-")), ...args.slice(end + 1)];
}

function isRecursive(args: string[]): boolean {
  return args.some((a) => a === "--recursive" || /^-[a-zA-Z]*[rR]/.test(a));
}

/** Tests that narrow what `find` matches; with one, `find . -name x -delete` is ordinary cleanup. */
const FIND_FILTER = /^-(i?name|i?path|i?wholename|i?regex|i?lname|x?type|newer\w*|[acm](time|min|newer)|size|empty|user|group|uid|gid|nouser|nogroup|perm|links|inum|samefile|context)$/;

/** `find <protected> -delete` (or `-exec rm`) is refused like `rm -rf <protected>`. */
function findDeletes(args: string[], ctx: FloorContext): string | undefined {
  const execRemoves = findExecClauses(args).some((clause) => ["rm", "rmdir", "unlink", "shred"].includes(basename(clause[0] ?? "")));
  if (!args.includes("-delete") && !execRemoves) return undefined;
  let i = 0;
  while (i < args.length && /^-[HLP]$|^-O\d$/.test(args[i]!)) i++;
  if (args[i] === "-D") i += 2;
  const starts: string[] = [];
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("-") || a === "(" || a === "!" || a === ",") break;
    starts.push(a);
  }
  if (starts.length === 0) starts.push(".");
  const filtered = args.some((a) => FIND_FILTER.test(a));
  for (const start of starts) {
    const reason = protectedTarget(start, ctx, !filtered);
    if (reason) return `deleting everything in ${reason} (find -delete)`;
  }
  return undefined;
}

/** The same on any drive, as Git's bash writes them; a whole drive too. */
const WINDOWS_DIRS = /^\/[a-z](\/(windows(\/system32)?|users|program files( \(x86\))?|programdata))?$/;
const SYSTEM_DIRS = ["/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/opt", "/proc", "/root", "/sbin", "/srv", "/sys", "/usr", "/var", "/Users", "/System", "/Applications", "/Library"];

function normalise(target: string, ctx: FloorContext, keepGlobs = false): string {
  let t = target.replace(/^["']|["']$/g, "");
  if (t === "~" || t === "$HOME" || t === "${HOME}") return ctx.home;
  t = t.replace(/^(~|\$HOME|\$\{HOME\})\//, `${ctx.home}/`);
  if (ctx.windows) t = bashPath(t).replace(/^\/(?:proc\/)?cygdrive\//i, "/").toLowerCase();
  if (!t.startsWith("/")) t = `${ctx.root}/${t}`;
  // Collapse ./ and ../ and trailing slashes or /* without touching the disk.
  const parts: string[] = [];
  for (const p of t.split("/")) {
    if (p === "" || p === "." || (p === "*" && !keepGlobs)) continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return `/${parts.join("/")}`;
}

function isRootOrHome(target: string, ctx: FloorContext): boolean {
  const t = normalise(target, ctx);
  return t === "/" || t === ctx.home;
}

/** The workspace, every folder above it, home, root and the system folders. */
function protectedPaths(ctx: FloorContext): string[] {
  const paths = new Set(["/", ctx.home, ...SYSTEM_DIRS]);
  if (ctx.windows) for (const d of ["", "/windows", "/users", "/program files", "/program files (x86)", "/programdata"]) paths.add(`/c${d}`);
  let root = ctx.root.replace(/\/+$/, "") || "/";
  while (root && root !== "/") {
    paths.add(root);
    root = root.slice(0, root.lastIndexOf("/")) || "/";
  }
  return [...paths];
}

function protectedTarget(target: string, ctx: FloorContext, workspaceItself = true): string | undefined {
  // $HOME and ~ are resolved; any other variable, substitution, brace expansion or ~user
  // could point anywhere, so it is refused.
  const rest = target.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, "");
  if (/[$`{}]/.test(rest) || /^~[^/]/.test(target)) return `${target} (Fry cannot tell where a path with variables, substitutions, braces or ~user points)`;
  const reason = protectedPath(normalise(target, ctx), ctx, workspaceItself);
  if (reason) return reason;
  if (/[*?[]/.test(target)) {
    // A glob such as /us* or ~/../* can expand to a protected folder.
    const re = globRegex(normalise(target, ctx, true));
    for (const p of protectedPaths(ctx)) {
      if (re.test(p)) {
        const hit = protectedPath(p, ctx, workspaceItself);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

function protectedPath(t: string, ctx: FloorContext, workspaceItself: boolean): string | undefined {
  if (t === "/") return "the root folder";
  if (t === ctx.home) return "the home folder";
  if (SYSTEM_DIRS.includes(t) || (ctx.windows && WINDOWS_DIRS.test(t))) return `the system folder ${t}`;
  const root = ctx.root.replace(/\/+$/, "");
  if ((workspaceItself && t === root) || root.startsWith(`${t}/`)) return "the workspace or a folder above it";
  return undefined;
}

function globRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close < 0) re += "\\[";
      else {
        re += "[^/]";
        i = close;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
