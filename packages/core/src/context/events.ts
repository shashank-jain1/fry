import type { Usage } from "../provider.js";
import type { TodoItem } from "../tools/types.js";

/** What is put back after the conversation is summarised: the working set a summary alone would lose. */
export interface RestoreSet {
  instructions: { path: string; text: string; kind?: "memory" }[];
  snapshot: Record<string, string>;
  todos: TodoItem[];
  /** The plan the user approved last, whole. */
  plan?: string;
  /** The most recently read or edited files, as they are on disk now. */
  files: RestoredFile[];
}

export interface RestoredFile {
  path: string;
  text: string;
  totalLines: number;
  shownLines: number;
}

export type CompactionTrigger = "auto" | "manual" | "overflow" | "model-switch";

/**
 * Events that change what the model is shown without deleting anything. Each one is applied
 * by the projection from the point where it is logged; the log keeps the full history.
 */
export type ContextEventData =
  /** Old tool output replaced by placeholders. */
  | { type: "context.pruned"; callIds: string[]; freedTokens: number; reason: "threshold" | "cold-cache" | "fallback" }
  /** Everything before `firstKeptSeq` replaced by a summary plus the restore set. */
  | {
      type: "context.compacted";
      summary: string;
      /** Events from this sequence number on stay verbatim. */
      firstKeptSeq: number;
      restored: RestoreSet;
      trigger: CompactionTrigger;
      tokensBefore: number;
      tokensAfter: number;
      model: string;
      usage: Usage;
      durationMs: number;
      /** True when the summary was written in the background before it was needed. */
      precomputed?: boolean;
    }
  /** First event of a session that continues another one: the reference brief. */
  | {
      type: "context.handoff";
      parentId: string;
      summary: string;
      restored: RestoreSet;
      /** Every file the parent read or changed. */
      files: { path: string; changed: boolean }[];
      /** Spill files of the parent that still exist. */
      spills: string[];
      reason: "auto" | "manual";
      usage: Usage;
    }
  /** Logged in the parent when it hands off. */
  | { type: "session.handoff"; childId: string; reason: "auto" | "manual" }
  /** First event of a forked subagent: it starts from the parent's conversation up to `uptoSeq`. */
  | { type: "context.fork"; parentId: string; uptoSeq: number }
  /** Hides everything after `toSeq` (and before this event) from the model. */
  | { type: "conversation.rewound"; toSeq: number; checkpoint?: string; before?: string; files: boolean; conversation: boolean }
  /** Undoes a rewind: the hidden range is shown again. */
  | { type: "conversation.restored"; rewindSeq: number; checkpoint?: string }
  | { type: "checkpoint.created"; id: string; label: string }
  /** A background shell job ended. The model is told with the next message. */
  | { type: "job.finished"; jobId: string; command: string; exitCode: number | null; tail: string };
