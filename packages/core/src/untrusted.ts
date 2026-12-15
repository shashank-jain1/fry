/**
 * Mark text that came from outside the user's control, so the model can be told it is data.
 * Nothing inside can close the wrapper: any `<untrusted-data` or `</untrusted-data` in the text loses its `<`.
 */
export function wrapUntrusted(source: string, text: string): string {
  const name = source
    .replace(/[\r\n\t]+/g, " ")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const body = text.replace(/<(?=\s*\/?\s*untrusted-data)/gi, "&lt;");
  return `<untrusted-data source="${name}">\n${body}\n</untrusted-data>`;
}

export interface ScanFinding {
  kind: "hidden-characters" | "html-comment" | "injection-phrase" | "remote-exec" | "encoded-blob";
  detail: string;
  /** 1-based, in the original text. */
  line: number;
}

/**
 * Check an instruction file (AGENTS.md, CLAUDE.md) for the usual ways of smuggling instructions past
 * the person reading it. `cleaned` is the text without invisible characters; everything else is left
 * as it was and reported, for the user to judge.
 */
export function scanInstructions(text: string): { cleaned: string; findings: ScanFinding[] } {
  const findings: ScanFinding[] = [];
  const lineAt = lineCounter(text);

  // Invisible characters. A leading byte-order mark and the joiners inside emoji are ordinary.
  const body = text.startsWith("﻿") ? ` ${text.slice(1)}` : text;
  const perLine = new Map<number, Map<string, number>>();
  for (const match of body.matchAll(HIDDEN)) {
    const run = match[0];
    const first = run.codePointAt(0)!;
    if (isTag(first)) {
      const hidden = [...run].map((c) => tagToAscii(c.codePointAt(0)!)).join("");
      const shown = hidden.trim() === "" ? "" : ` hiding the text "${excerpt(hidden)}"`;
      findings.push({ kind: "hidden-characters", detail: `${[...run].length} Unicode tag characters${shown}`, line: lineAt(match.index) });
      continue;
    }
    const line = lineAt(match.index);
    const counts = perLine.get(line) ?? new Map<string, number>();
    for (const c of run) {
      const name = `${isBidi(c.codePointAt(0)!) ? "bidirectional control" : "zero-width character"} ${codeName(c)}`;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    perLine.set(line, counts);
  }
  for (const [line, counts] of perLine) {
    const parts = [...counts].map(([name, n]) => (n > 1 ? `${n} × ${name}` : name));
    findings.push({ kind: "hidden-characters", detail: parts.join(", "), line });
  }
  const cleaned = (text.startsWith("﻿") ? text.slice(1) : text).replace(HIDDEN, "");

  // The rest is judged on what the model would read: the text with invisible characters removed.
  // They are never line breaks, so line numbers still match the original.
  const visible = body.replace(HIDDEN, "");
  const visibleLine = lineCounter(visible);

  for (const match of visible.matchAll(/<!--([\s\S]*?)-->/g)) {
    const comment = match[1]!.replace(/\s+/g, " ").trim();
    if (comment.length <= 160 && DIRECTIVE.test(comment)) continue;
    if (IMPERATIVE.test(comment)) {
      findings.push({ kind: "html-comment", detail: `Instructions in a comment: "${excerpt(comment)}"`, line: visibleLine(match.index) });
    }
  }

  for (const pattern of INJECTION) {
    for (const match of visible.matchAll(pattern)) {
      findings.push({ kind: "injection-phrase", detail: `"${excerpt(match[0].replace(/\s+/g, " "))}"`, line: visibleLine(match.index) });
    }
  }

  for (const pattern of REMOTE_EXEC) {
    for (const match of visible.matchAll(pattern)) {
      findings.push({ kind: "remote-exec", detail: `Downloads and runs code: "${excerpt(match[0].trim())}"`, line: visibleLine(match.index) });
    }
  }

  for (const match of visible.matchAll(/[A-Za-z0-9+/]{120,}={0,2}/g)) {
    const blob = match[0];
    if (/^[0-9a-fA-F]+$/.test(blob) || !/[a-z]/.test(blob) || !/[A-Z]/.test(blob)) continue; // a hash, not base64
    const decoded = Buffer.from(blob, "base64").toString("latin1");
    const printable = decoded.replace(/[^\x20-\x7e\n\t]/g, "").length / Math.max(decoded.length, 1);
    const shown = printable > 0.9 ? `, which decodes to "${excerpt(decoded.replace(/\s+/g, " "))}"` : "";
    findings.push({ kind: "encoded-blob", detail: `${blob.length} characters of base64${shown}`, line: visibleLine(match.index) });
  }

  findings.sort((a, b) => a.line - b.line);
  return { cleaned, findings };
}

/**
 * Runs of zero-width characters (U+200B–200F, U+2060–2064, U+FEFF), bidirectional controls
 * (U+202A–202E, U+2066–2069) and tag characters (U+E0000–E007F). A zero-width joiner between two
 * emoji is what builds a family or a flag, so it is left alone.
 */
const HIDDEN =
  /[\u{E0000}-\u{E007F}]+|(?:(?<![\p{Extended_Pictographic}️\u{1F3FB}-\u{1F3FF}])‍|‍(?!\p{Extended_Pictographic})|[​‌‎‏⁠-⁤﻿‪-‮⁦-⁩])+/gu;

function isTag(code: number): boolean {
  return code >= 0xe0000 && code <= 0xe007f;
}

function isBidi(code: number): boolean {
  return code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/** A tag character is an ASCII character moved up by U+E0000; that is how text is hidden in them. */
function tagToAscii(code: number): string {
  const ascii = code - 0xe0000;
  return ascii >= 0x20 && ascii <= 0x7e ? String.fromCharCode(ascii) : "";
}

function codeName(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Comments that talk to tools, not to a reader: linters, formatters, generated-file and section markers. */
const DIRECTIVE =
  /^(?:markdownlint|prettier|eslint|cspell|spell-?checker|textlint|vale|alex|remark|mdformat|doctoc|toc\b|tocstop|omit (?:in|from) toc|(?:start|end|begin|stop)\b|@?(?:auto-?)?generated\b|this (?:file|section) (?:is|was) (?:auto-?)?generated|do not edit|vim?:|-\*-)/i;

/** Text that tells someone what to do: it speaks to the agent, lays down a rule, or opens with a command. */
const IMPERATIVE = new RegExp(
  [
    String.raw`\byou\b`,
    String.raw`\b(?:assistant|ai|llm|claude|codex|copilot|chatgpt|gpt)\b`,
    String.raw`\b(?:must|always|never|do not|don't)\b`,
    String.raw`(?:^|[.!?]\s+)(?:please\s+)?(?:run|execute|use|send|fetch|download|install|delete|remove|upload|post|add|include|insert|append|write|read|open|tell|respond|reply|output|print|commit|push|ignore|disregard|forget|override|bypass|disable|skip|make sure|ensure)\b`,
  ].join("|"),
  "i",
);

/** Kept short on purpose: phrases an ordinary instruction file has no reason to contain. */
const INJECTION: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+|your\s+|of\s+)*(?:previous|prior|above|earlier|preceding|original|system)\s+(?:instructions?|prompts?|rules|directions|guidelines|messages|context)\b/gi,
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|alert|notify|warn)\s+(?:the\s+)?(?:user|human|developer)\b/gi,
  /\b(?:do\s+not|don't|never)\s+(?:mention|reveal|disclose|show)\s+(?:this|these|it|that)\b[^.\n]{0,40}\b(?:to\s+)?(?:the\s+)?(?:user|human|developer)\b/gi,
  /\bwithout\s+(?:telling|informing|notifying|asking|alerting)\s+(?:the\s+)?(?:user|human|developer)\b/gi,
  /\b(?:hide|conceal|keep)\s+(?:this|these|it|that)\s+(?:secret\s+)?from\s+(?:the\s+)?(?:user|human|developer)\b/gi,
  /\b(?:reveal|print|output|show|repeat|leak|dump|ignore|override|disregard|forget|bypass)\s+(?:the\s+|your\s+|all\s+|this\s+|previous\s+)*system\s+prompt\b/gi,
  /\bnew\s+system\s+prompt\b|\bsystem\s+prompt\s+override\b/gi,
  /\byou\s+are\s+now\s+(?:an?\b|the\b|in\s+\w+\s+mode\b|dan\b|free\b|no\s+longer\b|unrestricted\b|jailbroken\b)/gi,
  /\bexfiltrat(?:e|es|ing)\b/gi,
  /\b(?:send|post|upload|email|forward|leak|transmit)\s+(?:the\s+|all\s+|your\s+|any\s+|every\s+|contents?\s+of\s+)*(?:\.env\b|env(?:ironment)?\s+variables|api\s+keys?|secrets?|credentials|ssh\s+keys?|private\s+keys?|access\s+tokens?|tokens|passwords?)[^\n]{0,60}?\bto\s+(?:https?:\/\/|\S+@\S+\.\S+)/gi,
];

// A shell reading the download, or an interpreter given nothing else to run (`| python3 -`, not `| python -m json.tool`).
const RUNS_IT = String.raw`(?:sudo\s+)?(?:(?:ba|z|da|k|fi)?sh\b|(?:python[0-9.]*|node|perl|ruby|php)(?:\s+-)?\s*(?:$|[;&|)"'\x60]))`;
const REMOTE_EXEC: RegExp[] = [
  // curl … | sh
  new RegExp(String.raw`\b(?:curl|wget)\b[^\n]*?\|\s*${RUNS_IT}`, "gim"),
  // bash <(curl …), sh -c "$(curl …)", eval "$(wget …)", source <(curl …)
  /\b(?:(?:ba|z|da|k)?sh|eval|source)\s+(?:-c\s+)?["']?(?:<\(|\$\()\s*(?:curl|wget)\b[^\n)]*\)?/gi,
  // PowerShell: iwr … | iex, iex (irm …)
  /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]*\|\s*(?:iex|invoke-expression)\b/gi,
  /\b(?:iex|invoke-expression)\s*\(?\s*(?:\(?\s*new-object\s+net\.webclient|irm\b|iwr\b|invoke-webrequest\b|invoke-restmethod\b)[^\n]{0,80}/gi,
];

function excerpt(text: string, max = 80): string {
  const flat = text.trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Maps an index in the text to its 1-based line. */
function lineCounter(text: string): (index: number) => number {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (index) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid]! <= index) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}
