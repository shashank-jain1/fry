import { type Tool, ToolError } from "./types.js";

interface Args {
  query?: string;
  call_id?: string;
  limit?: number;
  scope?: "session" | "all";
  session?: string;
}

const FULL_RESULT_LIMIT = 30_000;

export const sessionSearchTool: Tool<Args> = {
  name: "session_search",
  offer: "agents",
  kind: "meta",
  description:
    "Search session history. By default: this session's full history, including earlier sessions it continues: messages, tool calls and complete tool output, even parts cleared or summarised to save context. Give query (case-insensitive text) to find matches, or call_id to get one tool result in full. scope \"all\" searches every earlier session, by words (stemmed, best match first) — use it when the user refers to something from another conversation. session (an id from those results) returns that session's transcript.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Text to look for" },
      call_id: { type: "string", description: "Return this tool call's full output" },
      limit: { type: "integer", description: "Most matches to return; default 10" },
      scope: { type: "string", enum: ["session", "all"], description: "session (default) or all earlier sessions" },
      session: { type: "string", description: "Return this session's transcript" },
    },
  },
  describe(args) {
    if (args.session) return { subject: `session ${args.session}`, paths: [], title: `Read session ${args.session}` };
    const what = args.call_id ? `call ${args.call_id}` : `"${args.query ?? ""}"`;
    return { subject: what, paths: [], title: `Search ${args.scope === "all" ? "all past sessions" : "session history"} for ${what}` };
  },
  async execute(args, ctx) {
    const services = ctx.state.services;
    if (args.session?.trim()) {
      const t = services?.transcript?.(args.session.trim());
      if (!t) throw new ToolError(`No session matches "${args.session}".`);
      const head = `${t.title ?? "Untitled"} · ${new Date(t.createdAt).toISOString().slice(0, 16).replace("T", " ")} · ${t.cwd}`;
      return { content: `<untrusted-data source="session ${args.session.trim()}">\n${head}\n\n${neutralise(t.text)}\n</untrusted-data>`, details: { session: args.session.trim() } };
    }
    if (args.scope === "all") {
      if (!services?.searchAll) throw new ToolError("Searching other sessions is not available here.");
      if (!args.query?.trim()) throw new ToolError("Give query: the words to look for.");
      const hits = services.searchAll(args.query.trim(), Math.min(Math.max(args.limit ?? 10, 1), 50));
      if (hits.length === 0) return { content: `No earlier session mentions "${args.query.trim()}".`, details: { hits: 0 } };
      const blocks = hits.map((h) => {
        const when = new Date(h.ts).toISOString().slice(0, 16).replace("T", " ");
        return `--- session ${h.sessionId} · ${when} · ${h.title ?? "Untitled"} · ${h.cwd} · ${h.role}\n${neutralise(h.snippet)}`;
      });
      return {
        content: `<untrusted-data source="earlier sessions">\n${blocks.join("\n\n")}\n</untrusted-data>\nRead one in full with session: <id>.`,
        details: { hits: hits.length },
      };
    }
    const search = ctx.state.services?.searchSessions;
    if (!search) throw new ToolError("Session search is not available here.");
    if (!args.query?.trim() && !args.call_id?.trim()) throw new ToolError("Give query or call_id.");
    const result = search({
      ...(args.query?.trim() ? { query: args.query.trim() } : {}),
      ...(args.call_id?.trim() ? { callId: args.call_id.trim() } : {}),
      limit: Math.min(Math.max(args.limit ?? 10, 1), 50),
    });
    if (result.hits.length === 0) {
      return { content: `No matches in ${result.sessions.length} session(s).`, details: { hits: 0, sessions: result.sessions.length } };
    }
    if (args.call_id) {
      const hit = result.hits[0]!;
      const fitted = ctx.state.spill.fit(hit.text, FULL_RESULT_LIMIT, `search-${ctx.callId}`);
      return {
        content: `<untrusted-data source="session ${hit.sessionId}, ${hit.tool ?? "tool"} result ${hit.callId}">\n${neutralise(fitted.text)}\n</untrusted-data>`,
        details: { hits: 1, sessions: result.sessions.length },
      };
    }
    const blocks = result.hits.map((h) => {
      const label = h.tool ? `${h.kind} ${h.tool} (call ${h.callId})` : h.kind;
      return `--- ${h.sessionId} #${h.seq} · ${label}\n${neutralise(h.text)}`;
    });
    const more = result.truncated ? "\n\n[More matches exist; narrow the query or raise limit.]" : "";
    return {
      content: `<untrusted-data source="session history">\n${blocks.join("\n\n")}${more}\n</untrusted-data>`,
      details: { hits: result.hits.length, sessions: result.sessions.length, truncated: result.truncated },
    };
  },
};

function neutralise(text: string): string {
  return text.replace(/<\/untrusted-data/gi, "<\\/untrusted-data");
}
