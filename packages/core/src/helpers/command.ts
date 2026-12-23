import type { EventOf } from "../events.js";
import type { Session } from "../session.js";
import { evidenceLine, filesLine, helperRows, seenByFry } from "./text.js";
import type { HelperView } from "./types.js";

export const HELPERS_USAGE = [
  "/helpers send t1 <message> · tell one something",
  "/helpers stop t1, or stop all",
  "/helpers show t1 · what came back",
  "/helpers take t1 · bring its work in although its checks did not pass",
  "/helpers go t1 · go on with one that Fry was closed on",
  "/helpers drop t1 · forget it, and what it kept",
  "/helpers on, or off · whether Fry may go on while helpers work, each in its own copy of the project",
].join("\n");

export interface HelpersAnswer {
  level: "info" | "success" | "warning";
  text: string;
}

/** `/helpers`: the same in the terminal, the browser and chat. */
export async function helpersCommand(session: Session, arg: string): Promise<HelpersAnswer> {
  const [what = "", name = "", ...rest] = arg.trim().split(/\s+/);
  const id = name.toLowerCase();
  const text = arg.trim().slice(what.length).trim().slice(name.length).trim();
  const list = session.helpers;
  const all = id === "all";
  try {
    switch (what.toLowerCase()) {
      case "":
      case "list":
        if (list.length > 0) return { level: "info", text: `${helperRows(list).join("\n")}\n\n${HELPERS_USAGE}` };
        return { level: "info", text: `No helpers yet. ${session.helpersInBackground ? "Fry starts them when parts of a task do not depend on each other." : "Fry waits for each helper it starts. /helpers on lets it go on meanwhile, and gives each one that edits its own copy of the project."}` };
      case "on":
      case "off": {
        const on = what.toLowerCase() === "on";
        session.setHelpersInBackground(on);
        return { level: "success", text: on ? "Fry may now go on while helpers work, each in its own copy of the project. For every session: \"helpers\": { \"background\": true } in your config." : "Fry waits for each helper it starts." };
      }
      case "send":
        if (!id || !text) return { level: "info", text: "Usage: /helpers send t1 <message>" };
        return { level: "success", text: session.sendToHelper(id, text) };
      case "stop": {
        if (!id && session.helpersAtWork.length !== 1) return { level: "info", text: "Usage: /helpers stop t1, or /helpers stop all" };
        if (all) {
          const ids = session.stopHelpers();
          return { level: "info", text: ids.length > 0 ? `Stopped ${ids.join(", ")}. What they did is kept.` : "No helper is at work." };
        }
        const one = id || session.helpersAtWork[0]!.id;
        return { level: "info", text: (await session.stopHelper(one)) ? `Stopped ${one}. What it did is kept.` : `${one} had ended already.` };
      }
      case "take":
      case "go":
      case "drop": {
        if (!id || rest.length > 0) return { level: "info", text: `Usage: /helpers ${what} t1` };
        const done = what === "take" ? await session.takeHelper(id) : what === "go" ? session.resumeHelper(id) : await session.dropHelper(id);
        return { level: "success", text: done };
      }
      case "show": {
        const h = list.find((x) => x.id === id);
        if (!h) return { level: "info", text: "Usage: /helpers show t1" };
        return { level: "info", text: helperReport(h) };
      }
      default:
        return { level: "info", text: HELPERS_USAGE };
    }
  } catch (error) {
    return { level: "warning", text: error instanceof Error ? error.message : String(error) };
  }
}

function helperReport(h: HelperView): string {
  const head = helperRows([h])[0]!;
  return h.end ? [head, h.end.report.trim(), ...seenByFry(h.id, h.end).map((l) => `- ${l}`)].filter(Boolean).join("\n\n") : head;
}

/** The line drawn when a helper ends that nobody waited for. */
export function helperEndLine(e: EventOf<"helper.ended">): { tone: "good" | "warn" | "bad"; text: string } {
  const { end, id, description } = e;
  const said = { done: "is done", partly: "did a part", failed: "failed", stopped: "was stopped" }[end.status];
  const tone = end.status === "failed" ? "bad" : end.status === "done" && (end.inFolder || !end.changes?.length) ? "good" : "warn";
  const facts: string[] = [];
  if (end.changes?.length) facts.push(`${end.inFolder ? "brought in" : "not brought in"}: ${filesLine(end, 4)}`);
  for (const c of end.evidence ?? []) facts.push(evidenceLine({ ...c, tail: undefined }));
  if (end.why) facts.push(end.why.split("\n")[0]!);
  if (end.kept) facts.push(`/helpers take ${id} brings it in as it is, /helpers send ${id} … sends it back`);
  return { tone, text: `${{ good: "✓", warn: "◐", bad: "✗" }[tone]} ${id} (${description}) ${said}${facts.length > 0 ? ` · ${facts.join(" · ")}` : ""}` };
}

/** The message that starts a turn when something ended: Fry's words, not the user's. */
export function isNewsLine(text: string): boolean {
  return /^\[(Helpers? t\d+.* finished\. What came back is above\.|Something you started has news\. It is above\.)\]$/.test(text);
}
