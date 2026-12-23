import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type WhisperServer, whisperServer } from "../src/assistant/whisper.js";

// A stand-in for whisper-server: hangs while it "sets up the GPU", or always.
const dir = mkdtempSync(join(tmpdir(), "fry-whisper-"));
let server: WhisperServer | undefined;
afterEach(() => server?.stop());

function program(name: string, hangs: string): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(`${path}.log`)}, args.includes("-ng") ? "cpu\\n" : "gpu\\n");
console.error("loading the model");
if (${hangs}) setInterval(() => {}, 1000);
else require("node:http").createServer((q, r) => { q.resume(); q.on("end", () => r.end(JSON.stringify({ text: " Hello there." }))); }).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");
`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe.skipIf(process.platform === "win32")("the speech server", () => {
  it("starts again without the GPU when setting that up hangs", async () => {
    const path = program("hangs-on-gpu", '!args.includes("-ng")');
    server = whisperServer({ program: path, model: "m.bin", startMs: 1500 });
    await server.start();
    expect(readFileSync(`${path}.log`, "utf8")).toBe("gpu\ncpu\n");
    expect(await server.transcribe(Buffer.alloc(32_044))).toBe("Hello there.");
  });

  it("hears what is said after the server closed an idle connection that Fry could not see closing", async () => {
    const path = join(dir, "closes-idle");
    // It promises to keep a connection for 5 s, as whisper-server does, but the test need not wait that long.
    writeFileSync(path, `#!${process.execPath}
const args = process.argv.slice(2);
require("node:http").createServer((q, r) => {
  q.resume();
  q.on("end", () => {
    r.setHeader("keep-alive", "timeout=5");
    r.end(JSON.stringify({ text: " Hello there." }));
    setTimeout(() => q.socket.destroy(), 150);
  });
}).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");
`);
    chmodSync(path, 0o755);
    server = whisperServer({ program: path, model: "m.bin" });
    await server.start();
    for (let i = 0; i < 3; i++) {
      // Fry is busy meanwhile, so the news that the connection is gone waits.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      expect(await server.transcribe(Buffer.alloc(32_044))).toBe("Hello there.");
    }
  });

  it("says why it ended, and what to do about a broken model", async () => {
    const path = join(dir, "ends");
    // What whisper-server 1.9 prints for a file that is no model.
    writeFileSync(path, `#!${process.execPath}
console.error("whisper_model_load: loading model\\nwhisper_model_load: invalid model data (bad magic)\\nwhisper_init_with_params_no_state: failed to load model\\nerror: failed to initialize whisper context");
process.exitCode = 3;
`);
    chmodSync(path, 0o755);
    server = whisperServer({ program: path, model: "/m/ggml-base.en.bin" });
    const error = await server.start().catch((e: Error) => e.message);
    expect(error).toContain("exit 3: whisper_model_load: invalid model data (bad magic); error: failed to initialize whisper context");
    expect(error).toContain("The speech model /m/ggml-base.en.bin is damaged or was not downloaded whole: delete it, then run `fry hey setup`");
  });

  it("says what the program last said when it never starts", async () => {
    server = whisperServer({ program: program("hangs", "true"), model: "m.bin", startMs: 2000 });
    await expect(server.start()).rejects.toThrow("did not start in time (its last words: loading the model)");
    rmSync(dir, { recursive: true, force: true });
  });
});
