import type { ToolSchema } from "../provider.js";
import { bashTool } from "./bash.js";
import { editTool } from "./edit.js";
import { FileTracker } from "./files.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { jobTool } from "./job.js";
import { pageTools } from "./page.js";
import { readTool } from "./read.js";
import { sessionSearchTool } from "./session-search.js";
import type { AgentDefinition } from "../extensions/types.js";
import { createTaskTool } from "./task.js";
import { Spill } from "./spill.js";
import { todoTool } from "./todo.js";
import { webFetchTool } from "./web-fetch.js";
import { createWebSearchTool, type SearchService } from "./web-search.js";
import type { AnyTool, ToolSessionState } from "./types.js";
import { writeTool } from "./write.js";
import { memoryTool } from "../memory/tool.js";
import { scheduleTool } from "../schedule/tool.js";

/**
 * The built-in tools, sorted by name. The list never changes during a session, so the
 * tool block of the prompt stays byte-identical and cacheable.
 */
export function builtinTools(opts: { agents?: readonly AgentDefinition[]; extra?: readonly AnyTool[]; memory?: boolean; schedule?: boolean; page?: boolean; search?: SearchService } = {}): AnyTool[] {
  const tools: AnyTool[] = [
    bashTool,
    editTool,
    globTool,
    grepTool,
    jobTool,
    readTool,
    sessionSearchTool,
    createTaskTool(opts.agents),
    todoTool,
    webFetchTool,
    writeTool,
    ...(opts.memory ? [memoryTool] : []),
    ...(opts.schedule ? [scheduleTool] : []),
    ...(opts.page ? pageTools() : []),
    ...(opts.search ? [createWebSearchTool(opts.search)] : []),
    ...(opts.extra ?? []),
  ];
  return tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** What the model is told about each tool. */
export function toolSchemas(tools: AnyTool[]): ToolSchema[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}

/** Fresh shared state for one session's tools. */
export function createToolState(root: string, spillDir: string): ToolSessionState {
  return {
    root,
    shellCwd: root,
    files: new FileTracker(),
    spill: new Spill(spillDir),
    jobs: new Map(),
    detachable: new Map(),
    todos: [],
  };
}
