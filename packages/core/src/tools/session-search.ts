import { type Tool, ToolError } from "./types.js";

interface Args {
  query?: string;
  call_id?: string;
  limit?: number;
}

const FULL_RESULT_LIMIT = 30_000;

export const sessionSearchTool: Tool<Args> = {
  name: "session_search",
  kind: "meta",
  description:
    "Search this session's full history, including earlier sessions it continues: messages, tool calls and complete tool output, even parts cleared or summarised to save context. Give query (case-insensitive text) to find matches, or call_id to get one tool result in full.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Text to look for" },
      call_id: { type: "string", description: "Return this tool call's full output" },
      limit: { type: "integer", description: "Most matches to return; default 10" },
    },
  },
  describe(args) {
    const what = args.call_id ? `call ${args.call_id}` : `"${args.query ?? ""}"`;
    return { subject: what, paths: [], title: `Search session history for ${what}` };
  },
  async execute(args, ctx) {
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
