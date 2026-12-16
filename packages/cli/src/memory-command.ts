import type { EventLog, MemoryStore } from "@fry/core";

export interface MemoryCommandContext {
  memory: MemoryStore;
  print(line: string): void;
  /** Asks yes/no on the terminal; absent when there is none (then nothing is removed). */
  confirm?(question: string): Promise<boolean>;
}

/** `fry memory [path | forget <words>]` (Phase 5 §2.5). */
export async function memoryCommand(args: readonly string[], ctx: MemoryCommandContext): Promise<number> {
  const { memory, print } = ctx;
  const [sub, ...rest] = args;
  if (sub === "path") {
    for (const target of ["user", "memory", "project", "soul"] as const) print(`${target.padEnd(8)} ${memory.pathOf(target)}`);
    print(`facts    ${memory.factDir()}`);
    return 0;
  }
  if (sub === "forget") {
    const words = rest.join(" ").trim();
    if (!words) {
      print("Usage: fry memory forget <words from the entry>");
      return 2;
    }
    const found = (["user", "memory", "project"] as const).flatMap((target) => memory.entries(target).filter((e) => e.toLowerCase().includes(words.toLowerCase())).map((entry) => ({ target, entry })));
    if (found.length === 0) {
      print(`No memory entry contains "${words}".`);
      return 1;
    }
    if (found.length > 1) {
      print(`${found.length} entries contain "${words}"; use more of the one you mean:`);
      for (const f of found) print(`  ${f.target.padEnd(8)} ${f.entry}`);
      return 1;
    }
    const [hit] = found;
    print(`${hit!.target}: ${hit!.entry}`);
    if (!ctx.confirm || !(await ctx.confirm("Forget this?"))) {
      print("Nothing removed.");
      return 1;
    }
    print(memory.remove(hit!.target, words));
    return 0;
  }
  if (sub && sub !== "show") {
    print("Usage: fry memory [show | path | forget <words>]");
    return 2;
  }
  let any = false;
  for (const f of memory.list()) {
    if (!f.exists) continue;
    any = true;
    const name = f.target === "fact" ? `fact ${f.path.split("/").pop()}` : f.target;
    print(`${name} · ${f.chars}${f.cap ? `/${f.cap}` : ""} characters · ${f.path}`);
    if (f.target === "soul" || f.target === "fact") continue;
    for (const e of f.entries) print(`  - ${e}`);
  }
  if (!any) print("Nothing saved yet. Fry saves what you tell it to remember; you can also edit the files yourself (`fry memory path`).");
  return 0;
}

/** `fry search <words>` (Phase 5 §3.2). */
export function searchCommand(args: readonly string[], ctx: { log: EventLog; print(line: string): void; json?: boolean }): number {
  const query = args.join(" ").trim();
  if (!query) {
    ctx.print("Usage: fry search <words>");
    return 2;
  }
  const hits = ctx.log.search(query, { limit: 20, topLevelOnly: true });
  if (ctx.json) {
    ctx.print(JSON.stringify(hits));
    return hits.length > 0 ? 0 : 1;
  }
  if (hits.length === 0) {
    ctx.print(`No session mentions "${query}".`);
    return 1;
  }
  for (const h of hits) {
    const when = new Date(h.ts).toISOString().slice(0, 16).replace("T", " ");
    ctx.print(`${h.sessionId.slice(-8)}  ${when}  ${h.title ?? "Untitled"}  ${h.cwd}`);
    ctx.print(`    ${h.role}: ${h.snippet.replace(/\s+/g, " ")}`);
  }
  ctx.print("Open one with `fry -r <id>`.");
  return 0;
}
