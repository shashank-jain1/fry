import { sendToPhone } from "../gateway/command.js";
import { lastNight, nightAnswer } from "../night.js";
import {
  type Effort,
  expandCommand,
  modelRef,
  PERMISSION_MODES,
  type PermissionMode,
  shortId,
  skillCommandText,
  splitWords,
  changeCommand,
  workText,
  helpersCommand,
} from "@fry/core";
import { COMMANDS, CONTEXT_COMMANDS, formatCost, formatPercent, formatTokens, INIT_PROMPT, pauseWork, runContextCommand, Theme, withAttachments } from "@fry/tui";
import type { GuiHost } from "./host.js";
import type { LiveSession } from "./live.js";
import type { RunRegistry } from "./runs.js";

/**
 * What a command gives back to the browser (Phase 7 §6). Text is shown as a notice; `open` asks
 * the client to show one of its own views; `run` is a workflow run that started.
 */
export interface CommandResult {
  level?: "info" | "warning" | "success" | "error";
  text?: string;
  open?: "new" | "sessions" | "model" | "theme" | "keys" | "workflows" | "board" | "rewind" | "memory" | "close" | "gateway";
  /** Set by `/thinking`: the client toggles its own setting. */
  toggle?: "thinking";
  run?: { id: string; name: string };
}

export const EFFORTS: Effort[] = ["off", "low", "medium", "high", "max"];

/** Reports are drawn without colour: the browser styles them itself. */
const PLAIN = new Theme(undefined, undefined, { name: "plain", colorless: true });

/** Report text without terminal escapes, in case a formatter adds bold or colour anyway. */
export function plainText(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escapes
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

export interface CommandContext {
  host: GuiHost;
  live: LiveSession;
  runs: RunRegistry;
}

const BUSY: CommandResult = { level: "warning", text: "Wait for the current reply, or press Esc first." };

/** Every command the GUI offers, for its menu: the TUI's built-ins plus the folder's own. */
export function commandList(live: LiveSession): { name: string; description: string; argumentHint?: string; kind: "builtin" | "command" | "skill" }[] {
  const builtin = COMMANDS.map((c) => ({ name: c.name, description: c.description, ...("argumentHint" in c && c.argumentHint ? { argumentHint: c.argumentHint } : {}), kind: "builtin" as const }));
  const custom = live.handle.commands.map((c) => ({ name: c.name, description: c.description ?? "", kind: "command" as const }));
  const skills = live.handle.skills.map((s) => ({ name: s.name, description: s.description.slice(0, 120), kind: "skill" as const }));
  return [...builtin, ...custom, ...skills];
}

/** Run one `/name args` line. */
export async function runCommand(line: string, ctx: CommandContext): Promise<CommandResult> {
  const { live, host } = ctx;
  const session = live.session;
  const [name = "", ...rest] = line.replace(/^\//, "").split(/\s+/);
  const arg = rest.join(" ").trim();
  switch (name) {
    case "help":
      return { level: "info", text: helpText(live) };
    case "exit":
    case "quit":
      return { open: "close" };
    case "new":
    case "clear":
      return { open: "new" };
    case "sessions":
      return { open: "sessions" };
    case "thinking":
      return { toggle: "thinking" };
    case "keys":
      return { open: "keys" };
    case "theme":
      if (!arg) return { open: "theme" };
      host.saveTheme?.(arg);
      return { level: "success", text: `Theme set to ${arg}.` };
    case "todos":
      return session.todos.length > 0
        ? { level: "info", text: session.todos.map((t) => `${t.status === "completed" ? "☑" : t.status === "in_progress" ? "◐" : "○"} ${t.content}`).join("\n") }
        : { level: "info", text: "No tasks yet." };
    case "usage":
      return { level: "info", text: usageText(live) };
    case "receipt":
      return { level: "info", text: session.receipt(arg) };
    case "helpers": {
      const out = await helpersCommand(session, arg);
      live.scheduleState();
      return out;
    }
    case "taste":
      return { level: "info", text: await session.tasteCommand(arg).catch((e: unknown) => message(e)) };
    case "project":
      return session.projectCommands(arg);
    case "mode": {
      if (!arg) return { level: "info", text: `Mode is ${session.mode}. Options: ${PERMISSION_MODES.join(", ")}.` };
      if (!PERMISSION_MODES.includes(arg as PermissionMode)) return { level: "warning", text: `Mode must be one of: ${PERMISSION_MODES.join(", ")}.` };
      session.setMode(arg as PermissionMode);
      return {};
    }
    case "effort": {
      if (!arg) return { level: "info", text: `Effort is ${session.effort ?? "the model default"}. Options: ${EFFORTS.join(", ")}.` };
      if (!EFFORTS.includes(arg as Effort)) return { level: "warning", text: `Effort must be one of: ${EFFORTS.join(", ")}.` };
      session.setEffort(arg as Effort);
      live.scheduleState();
      return { level: "success", text: `Effort set to ${arg}.` };
    }
    case "model":
      if (!arg) return { open: "model" };
      return switchModel(ctx, arg);
    case "status":
      return { level: "info", text: workText(session) };
    case "pause":
      return { level: "info", text: pauseWork(session) };
    case "btw":
      if (!arg) return { level: "info", text: "Usage: /btw <question>" };
      // Its answer goes into the conversation view when it comes; other commands need not wait for it.
      void session.aside(arg).then(
        (answer) => live.notify("info", `On the side: ${arg}\n\n${answer}`),
        (error: unknown) => live.notify("warning", `No answer to "${arg}": ${message(error)}`),
      );
      return {};
    case "next":
    case "now":
      if (!arg) return { level: "info", text: `Usage: /${name} <message>` };
      if (name === "now") void session.promptNow(promptText(live, arg)).catch((e: unknown) => live.notify("error", message(e)));
      else void session.prompt(promptText(live, arg), { when: "next" }).catch((e: unknown) => live.notify("error", message(e)));
      return {};
    case "change": {
      const said = changeCommand(session, arg);
      return said ? { level: "info", text: said } : {};
    }
    case "init":
      void session.prompt(INIT_PROMPT);
      return {};
    case "extensions":
      return { level: "info", text: live.handle.extensionsReport?.() ?? "No extensions loaded." };
    case "agents":
      return { level: "info", text: host.agentsReport?.() ?? "No agents found." };
    case "doctor":
      if (!host.doctor) return { level: "info", text: "Run `fry doctor` in a terminal." };
      try {
        return { level: "info", text: await host.doctor() };
      } catch (error) {
        return { level: "warning", text: `The checks failed: ${message(error)}` };
      }
    case "memory":
      return arg.startsWith("edit") ? { level: "info", text: "Edit memory in the Memory view, or with /memory edit in the terminal." } : { open: "memory" };
    case "remember": {
      const memory = live.handle.memory;
      if (!memory) return { level: "info", text: "Memory is not available in this session." };
      if (!arg) return { level: "info", text: "Usage: /remember <something to keep>. New sessions see it." };
      try {
        return { level: "success", text: `${memory.add("memory", arg)}. New sessions will see it.` };
      } catch (error) {
        return { level: "warning", text: message(error) };
      }
    }
    case "gateway":
      return { open: "gateway" };
    case "live":
    case "routine":
    case "watch":
    case "try":
    case "voice": {
      const control = host.live;
      if (!control) return { level: "info", text: host.kind === "remote" ? `/${name} works in the terminal this window follows.` : "Live control is not available here." };
      const holder = control.session();
      if (holder && holder !== session && (name === "voice" || name === "try" || name === "watch" || (name === "routine" && !/^(list|show|ok|remove)?(\s|$)/.test(arg)) || (name === "live" && !/^(stop|pause|resume|status|apps|log)\b/.test(arg)))) return { level: "info", text: "Live control is on in another session. /live stop there, or here, first." };
      try {
        const out = name === "live" ? await control.command(arg, session) : name === "routine" ? await control.routine(arg, session) : name === "watch" ? await control.watch(arg, session) : name === "try" ? await control.try(arg, session) : await control.voice(arg, session);
        live.scheduleState();
        return { level: out.level, text: out.text };
      } catch (error) {
        return { level: "warning", text: message(error) };
      }
    }
    case "workflow":
    case "workflows":
      return workflowCommand(ctx, arg);
    case "delegate":
    case "goal":
      return delegateCommand(ctx, name, arg);
    case "rewind":
      if (!arg) return { open: "rewind" };
      break;
    case "phone": {
      const problem = ctx.host.dataDir ? sendToPhone(ctx.host.dataDir, session.id) : "There is no phone to send it to here.";
      return { level: problem ? "warning" : "info", text: problem ?? "Sending it to your phone …" };
    }
    case "here":
      return { level: "info", text: "Open the session from the list on the left, and take it over there." };
    case "night":
      return { level: "info", text: ctx.host.dataDir ? await nightAnswer(ctx.host.dataDir, arg, lastNight(ctx.host.dataDir, session.cwd) ? session.cwd : undefined) : "Night shifts are not available here." };
    case "offline":
      return { level: "info", text: ctx.host.offlineReport?.(session) ?? "Start Fry with --offline to keep everything on this computer." };
    case "remote":
      return { level: "info", text: ctx.host.kind === "remote" ? "This window is the terminal's remote control. /remote off in the terminal stops it." : "This is already Fry's GUI. /remote is for driving a terminal session from a browser." };
    default:
      break;
  }
  if (CONTEXT_COMMANDS.some((c) => c.name === name)) {
    if ((name === "compact" || name === "handoff" || name === "back") && session.busy) return BUSY;
    const out = await runContextCommand(session, name, arg, PLAIN);
    return out ? { level: out.level === "success" ? "success" : out.level === "warning" ? "warning" : "info", text: plainText(out.text) } : {};
  }
  const custom = live.handle.commands.find((c) => c.name === name);
  if (custom) return sendExpanded(live, line.trim(), name, expandCommand(custom, arg));
  const skill = live.handle.skills.find((s) => s.name === name);
  if (skill) return sendExpanded(live, line.trim(), name, skillCommandText(skill, arg));
  return { level: "warning", text: `Unknown command /${name}. Type /help for the list.` };
}

/** A message from the composer: "@path" files attached, as in the TUI. */
export function promptText(live: LiveSession, text: string): string {
  const { text: withFiles, read } = withAttachments(live.handle.cwd, text);
  live.session.markRead(read);
  return withFiles;
}

function sendExpanded(live: LiveSession, typed: string, name: string, expanded: string): CommandResult {
  const { text: withFiles, read } = withAttachments(live.handle.cwd, expanded);
  const files = withFiles.slice(expanded.length);
  live.session.markRead(read);
  void live.session.prompt(`${typed}\n\n<command-expansion name="${name}">\n${expanded}\n</command-expansion>${files}`);
  return {};
}

export async function switchModel(ctx: CommandContext, ref: string): Promise<CommandResult> {
  const { host, live } = ctx;
  const session = live.session;
  const model = host.provider.resolveModel(ref);
  if (!model) return { level: "warning", text: `No model called "${ref}".` };
  if (!(await host.provider.isConfigured(model))) {
    if (model.provider === "agent") return { level: "warning", text: `The ${model.name} agent is not installed. /agents shows how to install it.` };
    return { level: "warning", text: `${modelRef(model)} needs an API key for ${model.provider}. Add one in the model picker, or run \`fry auth set ${model.provider}\`.` };
  }
  if (modelRef(model) === modelRef(session.model)) return { level: "info", text: `Already using ${modelRef(model)}.` };
  host.onModelChange?.(modelRef(model));
  if (session.busy) {
    session.setModel(model);
    return {};
  }
  // A long conversation is compacted first, so the new model starts from a summary.
  await session.switchModel(model);
  live.scheduleState();
  return {};
}

async function workflowCommand(ctx: CommandContext, arg: string): Promise<CommandResult> {
  const launcher = ctx.live.handle.workflows;
  if (!launcher) return { level: "warning", text: "Workflows are not available here." };
  if (!arg) return { open: "workflows" };
  const words = splitWords(arg);
  const resume = words[0] === "resume";
  const target = resume ? words[1] : words[0];
  if (!target) return { level: "warning", text: "Usage: /workflow resume <run-id>" };
  const inputs: Record<string, unknown> = {};
  for (const word of words.slice(resume ? 2 : 1)) {
    const eq = word.indexOf("=");
    if (eq <= 0) return { level: "warning", text: `Inputs are key=value; "${word}" is not.` };
    inputs[word.slice(0, eq)] = word.slice(eq + 1);
  }
  return startWorkflow(ctx, target, inputs, resume);
}

export async function startWorkflow(ctx: CommandContext, target: string, inputs: Record<string, unknown>, resume = false): Promise<CommandResult> {
  const launcher = ctx.live.handle.workflows;
  if (!launcher) return { level: "warning", text: "Workflows are not available here." };
  if (ctx.runs.activeFor(ctx.live)) return { level: "warning", text: "A workflow is still running in this session. Stop it first." };
  try {
    const started = await launcher.start(target, inputs, { resume, session: ctx.live.session });
    ctx.runs.track(ctx.live, started.run, started.name);
    return { run: { id: started.run.id, name: started.name } };
  } catch (error) {
    return { level: "warning", text: message(error) };
  }
}

async function delegateCommand(ctx: CommandContext, kind: "delegate" | "goal", arg: string): Promise<CommandResult> {
  const launcher = ctx.live.handle.delegate;
  if (!launcher) return { level: "warning", text: "Manager mode is not available here." };
  if (kind === "delegate" && !arg) return { open: "board" };
  if (ctx.runs.activeFor(ctx.live)) return { level: "warning", text: "A workflow is still running in this session. Stop it first." };
  try {
    const session = ctx.live.session;
    const started = kind === "delegate" ? await launcher.delegate(arg, session) : await launcher.goal(arg, session);
    if ("message" in started) return { level: "success", text: started.message };
    ctx.runs.track(ctx.live, started.run, started.name);
    return { run: { id: started.run.id, name: started.name } };
  } catch (error) {
    return { level: "warning", text: message(error) };
  }
}

function usageText(live: LiveSession): string {
  const session = live.session;
  const s = session.stats();
  const prompt = s.total.input + s.total.cacheRead + s.total.cacheWrite;
  return [
    `Session ${shortId(session.id)} · ${s.turns} turn${s.turns === 1 ? "" : "s"} · ${modelRef(session.model)}`,
    `Prompt tokens: ${formatTokens(prompt)} (${formatTokens(s.total.cacheRead)} cache reads, ${formatTokens(s.total.cacheWrite)} cache writes, ${formatTokens(s.total.input)} uncached)`,
    `Output tokens: ${formatTokens(s.total.output)}`,
    `Cache hit rate: ${formatPercent(s.cacheHitRate)} · Context: ${formatTokens(s.contextTokens)} of ${formatTokens(session.model.contextWindow)}`,
    `Cost: ${formatCost(s.total.cost)}`,
  ].join("\n");
}

function helpText(live: LiveSession): string {
  const rows = commandList(live).map((c) => `/${c.name.padEnd(12)} ${c.kind === "skill" ? "skill: " : ""}${c.description}`);
  return [
    "Commands",
    ...rows,
    "",
    "Keys",
    "Enter sends · Shift+Enter new line · Esc interrupts · Shift+Tab next mode · Ctrl+K command palette",
    "!command runs a shell command yourself · @path attaches a file from this folder",
    "Typing while Fry works sends your message at the next step.",
  ].join("\n");
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
