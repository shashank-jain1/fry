/**
 * The seam between a Fry session and an external coding agent (Phase 4 §5). The ACP client
 * implements AgentBackendHost; Session uses it when its model's provider is "agent";
 * workflows and manager mode reach agents through such child sessions.
 */
import type { Usage } from "../provider.js";

/** Where an agent entry came from. Later sources override earlier ones by id. */
export type AgentSource = "known" | "registry" | "config";

export interface AgentSpec {
  /** Short id used in model refs: `agent/<id>`. */
  id: string;
  name: string;
  description?: string;
  /** The command that starts the agent in ACP mode, and its arguments. */
  command: string;
  /**
   * How Fry talks to it: ACP (the default), or "claude-code" for the user's installed
   * `claude`, driven through its own headless stream-json mode.
   */
  protocol?: "acp" | "claude-code";
  /**
   * "fry": the agent is used for its model and sign-in only. It gets Fry's system prompt and
   * Fry's tools and none of its own, so every call runs in Fry, under Fry's rules.
   */
  harness?: "fry";
  args: string[];
  env?: Record<string, string>;
  source: AgentSource;
  /** ready: the command is on PATH. installable: `installHint` says how. unavailable: not for this platform. */
  status: "ready" | "installable" | "unavailable";
  /** A command for the user to run themselves; Fry never installs agents. */
  installHint?: string;
  license?: string;
}

/** Content sent as one prompt. Files attached with @path go as resources. */
export type AgentPromptBlock =
  | { type: "text"; text: string }
  | { type: "resource"; uri: string; text: string; mimeType?: string };

/** One update streamed by the agent during a prompt. */
export type AgentUpdate =
  /** A message added with `steer` has reached the model. */
  | { type: "steered"; id: string }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | {
      type: "tool";
      callId: string;
      title: string;
      kind: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      locations?: { path: string; line?: number }[];
      /** The shell command, when the agent says it. */
      command?: string;
      content?: ({ type: "text"; text: string } | { type: "diff"; path: string; oldText?: string; newText: string })[];
    }
  | { type: "plan"; entries: { content: string; status: "pending" | "in_progress" | "completed"; priority?: "high" | "medium" | "low" }[] }
  | { type: "usage"; usage: Usage }
  /** The model the agent says it is using, e.g. claude-opus-5-5. */
  | { type: "model"; model: string };

export interface AgentPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface AgentPermissionRequest {
  callId: string;
  title: string;
  /** ACP tool kind. */
  kind: string;
  options: AgentPermissionOption[];
  locations?: { path: string; line?: number }[];
  /** Command text or diff to show the user. */
  detail?: string;
  /** What a web search looks for. */
  search?: string;
}

/** What Fry provides to a running agent. */
export interface AgentCallbacks {
  update(update: AgentUpdate): void;
  /** Resolves with the chosen optionId, or undefined when the request was cancelled. */
  requestPermission(request: AgentPermissionRequest): Promise<string | undefined>;
  /** Client file access, checked by Fry's rules. Throw to refuse. */
  readTextFile(path: string, line?: number, limit?: number): Promise<string>;
  writeTextFile(path: string, content: string): Promise<void>;
}

export type AgentStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "error";

export interface AgentBackendSession {
  readonly agentId: string;
  /** The agent's own session id. */
  readonly agentSessionId: string;
  /** Run one prompt to completion. Never throws: failures resolve with stopReason "error". */
  prompt(content: AgentPromptBlock[], signal?: AbortSignal): Promise<{ stopReason: AgentStopReason; usage?: Usage; error?: string }>;
  /**
   * Put the agent in its own read-only mode (an ACP session mode or "mode" setting named
   * plan, read-only or ask), or back to the mode it started in. Resolves false when the agent
   * offers no such mode. Fry uses it in plan mode, since an agent may edit without asking.
   */
  setReadOnly?(readOnly: boolean): Promise<boolean>;
  /** The agent's own models, when it lists them. */
  readonly availableModels?: AgentModelChoice[];
  /** Switch the agent's own model; undefined goes back to its default. False when it cannot. */
  setModel?(model: string | undefined): Promise<boolean>;
  /**
   * Add a message to the prompt that is running. True when the agent took it: it reaches the model
   * at its next step, and a "steered" update with this id says when. A prompt does not end while
   * one is still on its way. Absent when the agent cannot.
   */
  steer?(id: string, content: AgentPromptBlock[]): boolean;
  /** End the agent process. */
  close(): Promise<void>;
}

export interface AgentModelChoice {
  /** What goes after `agent/<id>/`. */
  id: string;
  name?: string;
  description?: string;
}

export interface AgentOpenOptions {
  agentId: string;
  cwd: string;
  /** A previous agentSessionId to load, when the agent supports it. */
  resume?: string;
  /** The agent's own model to use, from `agent/<id>/<model>`. */
  model?: string;
  callbacks: AgentCallbacks;
  signal?: AbortSignal;
  /** Fry's own tools for this session (attached with attachTools), when the agent can take them. */
  tools?: AgentToolsOffer;
}

/** An MCP server with tools Fry adds to a session, such as live control. */
export interface AgentToolsOffer {
  url: string;
  token: string;
  /** The tools' names as Fry knows them. */
  names: string[];
  /** What the session's system prompt says about them; the whole system prompt when `replace` is set. */
  prompt?: string;
  /** These are all the tools, and `prompt` is the whole system prompt: the agent's own are switched off. */
  replace?: boolean;
  /** With `replace`: the agent may keep its own web search, since Fry has none set up. */
  search?: boolean;
  /**
   * The part of the prompt that belongs to tools attached later (live control). An agent may keep
   * the system prompt a conversation began with, so a resumed one is told this in a message too.
   */
  attached?: string;
}

/**
 * Whether Fry can hand an agent its own tools. Only Claude Code's headless mode, for now: its
 * permission requests name the tool exactly, so Fry can tell its own tools from the agent's.
 * An ACP agent's request only carries a title, which the model could make look like anything.
 */
export function agentTakesTools(spec: Pick<AgentSpec, "protocol"> | undefined): boolean {
  return spec?.protocol === "claude-code";
}

export interface AgentBackendHost {
  /** Agents Fry knows about, merged from every source. */
  list(): AgentSpec[];
  get(id: string): AgentSpec | undefined;
  /** Start the agent process and open (or load) a session. Rejects with a readable message. */
  open(options: AgentOpenOptions): Promise<AgentBackendSession>;
  /**
   * The agent's own models, for /model. Some agents list them only in a session, so this may
   * start the agent briefly (no prompt is sent); the answer is cached.
   */
  models?(agentId: string, cwd: string): Promise<AgentModelChoice[]>;
  /** Look at PATH again now, e.g. right after the user installed an agent. */
  refresh?(): void;
}
