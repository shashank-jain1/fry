import type { ModelInfo, ModelProvider, Part, StreamEvent, StreamRequest, StreamResult } from "../src/index.js";

export const TEST_MODEL: ModelInfo = {
  provider: "test",
  id: "scripted",
  name: "Scripted",
  contextWindow: 100_000,
  maxOutput: 8_000,
  reasoning: true,
};

export interface Script {
  thinking?: string;
  text: string;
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

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    this.requests.push(structuredClone({ ...request, signal: undefined }));
    const script = this.scripts.shift() ?? { text: "(no script)" };
    const chunks = (s: string) => s.match(/.{1,4}/gs) ?? [];
    const parts: Part[] = [];
    let emitted = 0;
    const pause = () => new Promise((r) => setTimeout(r, script.delayMs ?? 0));

    for (const [kind, body] of [["thinking", script.thinking ?? ""], ["text", script.text]] as const) {
      if (!body) continue;
      parts.push({ type: kind, text: "" });
      for (const chunk of chunks(body)) {
        if (request.signal?.aborted) {
          yield done({ parts, usage: usage(request), stopReason: "aborted" });
          return;
        }
        if (script.throwAfter !== undefined && emitted >= script.throwAfter) throw new Error("connection reset");
        await pause();
        parts.at(-1)!.text += chunk;
        emitted++;
        yield { type: kind, delta: chunk };
      }
    }
    yield done({ parts, usage: usage(request), stopReason: "stop", native: { adapter: "test", data: { id: this.requests.length } } });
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
