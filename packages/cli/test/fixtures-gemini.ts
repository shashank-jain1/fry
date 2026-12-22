import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

/** A stand-in for Google's Live API: WebSocket text messages, as few lines as it takes. */
export class FakeGemini {
  readonly got: Record<string, any>[] = [];
  readonly keys: string[] = [];
  private socket: Duplex | undefined;
  private constructor(private readonly server: Server) {}

  static async start(refuse?: { code: number; reason: string }): Promise<FakeGemini> {
    const server = createServer();
    const me = new FakeGemini(server);
    server.on("upgrade", (req, socket: Duplex) => {
      me.keys.push(new URL(req.url!, "http://x").searchParams.get("key") ?? "");
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on("error", () => {});
      me.socket = socket;
      if (refuse) return me.end(refuse.code, refuse.reason);
      let rest = Buffer.alloc(0);
      socket.on("data", (d: Buffer) => {
        rest = Buffer.concat([rest, d]);
        for (;;) {
          if (rest.length < 2) return;
          let [size, at] = [rest[1]! & 127, 2];
          if (size === 126) [size, at] = [rest.length >= 4 ? rest.readUInt16BE(2) : Infinity, 4];
          else if (size === 127) [size, at] = [rest.length >= 10 ? Number(rest.readBigUInt64BE(2)) : Infinity, 10];
          if (rest.length < at + 4 + size) return;
          const [op, mask] = [rest[0]! & 15, rest.subarray(at, at + 4)];
          const body = Buffer.from(rest.subarray(at + 4, at + 4 + size)).map((b, i) => b ^ mask[i % 4]!);
          rest = rest.subarray(at + 4 + size);
          if (op !== 1) continue;
          const message = JSON.parse(Buffer.from(body).toString("utf8")) as Record<string, any>;
          me.got.push(message);
          if (message.setup) me.send({ setupComplete: {} });
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return me;
  }

  get host(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private frame(op: number, body: Buffer): void {
    const head = body.length < 126 ? Buffer.from([0x80 | op, body.length]) : Buffer.concat([Buffer.from([0x80 | op, 126]), Buffer.from([body.length >> 8, body.length & 255])]);
    this.socket?.write(Buffer.concat([head, body]));
  }

  send(message: Record<string, unknown>): void {
    this.frame(1, Buffer.from(JSON.stringify(message)));
  }

  /** What the user said, as it was understood. */
  hears(text: string): void {
    this.send({ serverContent: { inputTranscription: { text } } });
  }

  says(text: string): void {
    this.send({ serverContent: { outputTranscription: { text }, modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(4800).toString("base64") } }] } } });
  }

  calls(id: string, name: string, args: Record<string, unknown>): void {
    this.send({ toolCall: { functionCalls: [{ id, name, args }] } });
  }

  turnDone(): void {
    this.send({ serverContent: { turnComplete: true } });
  }

  end(code: number, reason: string): void {
    this.frame(8, Buffer.concat([Buffer.from([code >> 8, code & 255]), Buffer.from(reason)]));
    this.socket?.end();
  }

  get results(): { name: string; response: { result: string }; scheduling: string }[] {
    return this.got.flatMap((m) => m.toolResponse?.functionResponses ?? []);
  }

  get sound(): number {
    return this.got.reduce((n, m) => n + Buffer.from(m.realtimeInput?.audio?.data ?? "", "base64").length, 0);
  }

  async close(): Promise<void> {
    this.socket?.destroy();
    await new Promise((r) => this.server.close(r));
  }
}
