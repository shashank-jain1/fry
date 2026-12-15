import type { ModelInfo, ModelProvider, Part, StreamEvent, StreamRequest, StreamResult } from "../src/index.js";

export const TEST_MODEL: ModelInfo = {
  provider: "test",
  id: "scripted",
  name: "Scripted",
  contextWindow: 100_000,
  maxOutput: 8_000,
  reasoning: true,
};

export interface ScriptCall {
  name: string;
  args: Record<string, unknown>;
  id?: string;
}

export interface Script {
  thinking?: string;
  text?: string;
  /** Tool calls emitted after the text, each as soon as it is "written". */
  calls?: ScriptCall[];
  /** Delay before each tool call is emitted, in ms. */
  callDelayMs?: number;
  /** Delay after the last tool call before the reply ends, in ms. */
  tailDelayMs?: number;
  /** Delay between chunks in ms; 0 yields on a microtask. */
  delayMs?: number;
  /** Throw from the stream instead of finishing. */
  throwAfter?: number;
}

/** A provider that plays back scripted replies and records every request. */
export class ScriptedProvider implements ModelProvider {
  readonly requests: StreamRequest[] = [];
  private scripts: Script[] = [];

  queue(...scripts: Script[]): this {
    this.scripts.push(...scripts);
    return this;
  }

  listModels(): ModelInfo[] {
    return [TEST_MODEL];
  }

  resolveModel(ref: string): ModelInfo | undefined {
    return ref === "test/scripted" || ref === "scripted" ? TEST_MODEL : undefined;
  }

  async isConfigured(): Promise<boolean> {
    return true;
  }

  private callSeq = 0;

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    this.requests.push(structuredClone({ ...request, signal: undefined }));
    const script = this.scripts.shift() ?? { text: "(no script)" };
    const chunks = (s: string) => s.match(/.{1,4}/gs) ?? [];
    const parts: Part[] = [];
    let emitted = 0;
    const pause = () => new Promise((r) => setTimeout(r, script.delayMs ?? 0));

    for (const [kind, body] of [["thinking", script.thinking ?? ""], ["text", script.text ?? ""]] as const) {
      if (!body) continue;
      parts.push({ type: kind, text: "" });
      for (const chunk of chunks(body)) {
        if (request.signal?.aborted) {
          yield done({ parts, usage: usage(request), stopReason: "aborted" });
          return;
        }
        if (script.throwAfter !== undefined && emitted >= script.throwAfter) throw new Error("connection reset");
        await pause();
        const last = parts.at(-1);
        if (last && last.type !== "toolCall") last.text += chunk;
        emitted++;
        yield { type: kind, delta: chunk };
      }
    }
    for (const call of script.calls ?? []) {
      const id = call.id ?? `call_${++this.callSeq}`;
      yield { type: "toolcall.start", id, name: call.name };
      if (script.callDelayMs) await new Promise((r) => setTimeout(r, script.callDelayMs));
      if (request.signal?.aborted) {
        yield done({ parts, usage: usage(request), stopReason: "aborted" });
        return;
      }
      const part = { type: "toolCall" as const, id, name: call.name, args: call.args };
      parts.push(part);
      yield { type: "toolcall", call: part };
    }
    if (script.tailDelayMs) await new Promise((r) => setTimeout(r, script.tailDelayMs));
    const stopReason = (script.calls?.length ?? 0) > 0 ? "toolUse" : "stop";
    yield done({ parts, usage: usage(request), stopReason, native: { adapter: "test", data: { id: this.requests.length } } });
  }
}

function done(result: StreamResult): StreamEvent {
  return { type: "done", result };
}

function usage(request: StreamRequest) {
  const size = JSON.stringify(request.messages).length + request.system.length;
  const prompt = Math.ceil(size / 4);
  return { input: 10, output: 20, cacheRead: Math.max(prompt - 10, 0), cacheWrite: 0, cost: 0.001 };
}
