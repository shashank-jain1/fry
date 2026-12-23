import { lstatSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

/**
 * A way into a sandboxed background job, whose network is its own: the job answers on a socket in the
 * sandbox's private temp folder, takes the number of a port, and passes the connection on to it. Only
 * Fry's page tool uses it, to look at the server the job runs.
 */

/** What the job runs beside its command. `socket` has the same path inside the sandbox and outside. */
export function reachScript(socket: string): string {
  // socat reads `:`, `,` and quotes in an address in its own way; a socket's path has a length limit.
  if (!/^[\w./-]+$/.test(socket) || socket.length > 100) return "";
  const helper = `${socket}.sh`;
  writeFileSync(
    helper,
    [
      "read -r word port",
      '[ "$word" = fry ] || exit 0',
      'case $port in ""|*[!0-9]*) exit 0;; esac',
      // Servers listen on either of the machine's own addresses.
      'if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then to="TCP:127.0.0.1:$port"',
      'elif (exec 3<>"/dev/tcp/::1/$port") 2>/dev/null; then to="TCP6:[::1]:$port"',
      "else exit 0; fi",
      "printf 'ok\\n'",
      'exec socat STDIO "$to" 2>/dev/null',
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return `if command -v socat >/dev/null; then socat "UNIX-LISTEN:${socket},fork,mode=600" "EXEC:bash ${helper}" </dev/null >/dev/null 2>&1 & fi\n`;
}

/** A connection to a port inside the job, or undefined when nothing answers there. */
export function reachJob(socket: string, port: number, ms = 3000): Promise<Duplex | undefined> {
  try {
    // The job could have put a link to some other program's socket here.
    if (!lstatSync(socket).isSocket()) return Promise.resolve(undefined);
  } catch {
    return Promise.resolve(undefined);
  }
  return new Promise((done) => {
    const s = connect(socket);
    let got = Buffer.alloc(0);
    const no = () => {
      clearTimeout(timer);
      s.destroy();
      done(undefined);
    };
    const timer = setTimeout(no, ms);
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (got.length < 3) return;
      if (got.subarray(0, 3).toString() !== "ok\n") return no();
      clearTimeout(timer);
      s.pause();
      s.off("data", onData);
      s.off("close", no);
      s.off("error", no);
      if (got.length > 3) s.unshift(got.subarray(3));
      done(s);
    };
    s.on("error", no);
    s.on("close", no);
    s.on("data", onData);
    // First of all a word no other program's protocol begins with.
    s.write(`fry ${port}\n`);
  });
}
