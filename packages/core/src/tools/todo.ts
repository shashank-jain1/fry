import type { TodoItem, Tool } from "./types.js";

interface Args {
  todos: TodoItem[];
}

export const todoTool: Tool<Args> = {
  name: "todo",
  kind: "meta",
  description:
    "Keep a task list for work with 3 or more steps. Each call replaces the whole list. Keep exactly one item in_progress, and mark each item completed as soon as it is done.",
  parameters: {
    type: "object",
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          properties: {
            content: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          },
          required: ["content", "status"],
        },
      },
    },
    required: ["todos"],
  },
  describe() {
    return { subject: "todos", paths: [], title: "Update the todo list" };
  },
  async execute(args, ctx) {
    const todos = args.todos.map((t) => ({ content: t.content, status: t.status }));
    ctx.state.todos = todos;
    if (todos.length === 0) return { content: "Todo list cleared.", details: { todos } };
    const count = (status: TodoItem["status"]) => todos.filter((t) => t.status === status).length;
    const active = count("in_progress");
    let content = `Todos updated: ${count("completed")} done, ${active} in progress, ${count("pending")} pending.`;
    if (active > 1) content += " Keep only one item in progress at a time.";
    return { content, details: { todos } };
  },
};
