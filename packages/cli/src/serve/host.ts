import type { AgentSpec, EventLog, MemoryStore, ModelProvider, PermissionMode, Session } from "@fry/core";
import type { GatewayControl } from "@fry/tui";
import type { LiveControlHandle } from "../live-command.js";
import type { GuiSessionHandle } from "./live.js";

/** Where a GUI server gets its sessions (Phase 7 §2.1): `fry serve`, or the TUI for /remote. */
export interface GuiHost {
  kind: "serve" | "remote";
  version: string;
  /** The folder offered for new sessions. */
  defaultCwd: string;
  log: EventLog;
  provider: ModelProvider;
  /** Open a new session or resume one. Absent for /remote: only `fixed` can be driven. */
  open?(request: { cwd: string; model?: string; mode?: PermissionMode; resumeId?: string }): Promise<GuiSessionHandle>;
  /** /remote: the TUI's own session as it is now. */
  fixed?(): GuiSessionHandle;
  agents?(): AgentSpec[];
  agentsReport?(): string;
  agentModels?(agentId: string, cwd: string): Promise<{ id: string; name?: string; description?: string }[]>;
  doctor?(): Promise<string>;
  /** Fry's data folder, for what other commands keep there. */
  dataDir?: string;
  /** What leaves this computer, for /offline. */
  offlineReport?(session: Session): string;
  gateway?: GatewayControl;
  /** The theme named in the config, and where the choice is saved. */
  theme?: string;
  saveTheme?(name: string): void;
  /** Save an API key typed into the model picker; returns where it went. */
  saveKey?(provider: string, key: string): string;
  /** A model picked in the GUI is remembered for next time, as in the TUI. */
  onModelChange?(ref: string): void;
  /** Memory for a folder, for the memory view of sessions without one. */
  memory?(cwd: string): MemoryStore;
  /** Clicks on approval buttons are ignored this long after the card appears. */
  approvalDelayMs?: number;
  /** Fry Live for /live and /voice (Phase 8 §14.5): one desktop, so one session at a time. */
  live?: LiveControlHandle;
}
