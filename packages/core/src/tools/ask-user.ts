import { type AnyTool, type Tool, ToolError } from "./types.js";

/**
 * Questions to the user (Phase 11 §3–5): `ask_user`, and `propose_plan`, which is a question about
 * a plan. A session has them only when somebody can answer. An answer never allows an action: what
 * needs approval is still asked about by the permission checks, which know nothing of these.
 */

export interface QuestionOption {
  label: string;
  detail?: string;
}

export interface Question {
  question: string;
  /** What depends on the answer. */
  why?: string;
  /** The recommended one first. Empty: a free answer only. */
  options: QuestionOption[];
  /** Several options may be chosen. */
  multiple?: boolean;
}

/** Questions on screen, waiting for the user. */
export interface QuestionRequest {
  id: string;
  questions: Question[];
  /** The MCP server that asks; absent when the model does. */
  from?: string;
  /** A plan to approve, as Markdown, shown above the question. */
  plan?: string;
}

/** One answer: chosen options (from 0), words, or neither for "you decide". */
export interface QuestionAnswer {
  choices?: number[];
  text?: string;
}

/** Something the model went ahead with, unless the user says otherwise (§4). */
export interface Assumption {
  id: string;
  question: string;
  assumed: string;
  options: string[];
}

/** What the session does for these tools. */
export interface AskService {
  /** Undefined when the work was stopped. */
  ask(request: Omit<QuestionRequest, "id">, signal: AbortSignal): Promise<QuestionAnswer[] | undefined>;
  assume(assumption: Omit<Assumption, "id">): void;
  /** Counts a round of questions in this turn; true when it is time to stop asking. */
  round(): boolean;
  /** The user approved a plan: leave plan mode, asking before each edit or not, and take its steps as the todo list. */
  approvePlan(steps: string[], askFirst: boolean): void;
  /** Whether the session is in plan mode, which a yes to a plan ends. */
  planMode(): boolean;
}

interface AskArgs {
  questions: Question[];
  assume?: string;
}

const MAX_QUESTIONS = 3;
const MAX_OPTIONS = 4;

export const askUserTool: Tool<AskArgs> = {
  name: "ask_user",
  offer: "agents",
  kind: "meta",
  description:
    "Ask the user 1 to 3 questions with 2 to 4 options each, the recommended option first. Use it only when the answer changes what you build and the code cannot tell you; otherwise choose sensibly and go on. The user can also answer in their own words, or leave it to you. If a wrong guess is easy to correct, pass assume with what you will do: you go on at once, the question stays on screen, and the user speaks up if they disagree. Never use assume for something that cannot be undone. An answer is not permission: actions that need approval are still asked about.",
  parameters: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            question: { type: "string" },
            why: { type: "string", description: "What depends on it, in a few words" },
            options: { type: "array", items: { type: "object", properties: { label: { type: "string" }, detail: { type: "string" } }, required: ["label"] } },
            multiple: { type: "boolean", description: "Several options may be chosen" },
          },
          required: ["question", "options"],
        },
      },
      assume: { type: "string", description: "What you will do unless told otherwise" },
    },
    required: ["questions"],
  },
  describe(args) {
    const first = Array.isArray(args.questions) ? args.questions[0]?.question : undefined;
    return { subject: "ask", paths: [], title: `Ask: ${first ?? "a question"}` };
  },
  async execute(args, ctx) {
    const service = asking(ctx.state.services?.ask);
    const questions = checked(args.questions);
    if (args.assume?.trim()) {
      const assumed = args.assume.trim();
      for (const q of questions.slice(0, 1)) service.assume({ question: q.question, assumed, options: q.options.map((o) => o.label) });
      return {
        content: `The user sees your assumption and can object at any time. Go on with: ${assumed}. Name it as an assumption in your final reply. It does not approve any action.`,
        details: { assumed, question: questions[0]?.question ?? "", options: questions[0]?.options.map((o) => o.label) ?? [] },
      };
    }
    const enough = service.round();
    const answers = await service.ask({ questions }, ctx.signal);
    if (!answers) return { content: "[interrupted before the user answered]", isError: true };
    const lines = questions.map((q, i) => `${questions.length > 1 ? `${i + 1}. ` : ""}${q.question}\n→ ${answerText(q, answers[i])}`);
    if (enough) lines.push("You have asked several times in this turn. Decide the rest yourself, and say what you chose.");
    return { content: lines.join("\n\n"), details: { questions, answers } };
  },
};

interface PlanArgs {
  goal: string;
  steps: string[];
  files?: string[];
  check?: string;
  open?: string[];
}

const planOptions = (planMode: boolean): QuestionOption[] => [
  { label: "Go", ...(planMode ? { detail: "edits in this folder then no longer ask" } : {}) },
  { label: "Go, and ask before edits" },
  { label: "No, stop here" },
];

export const proposePlanTool: Tool<PlanArgs> = {
  name: "propose_plan",
  kind: "meta",
  description:
    "Show the user a plan and wait for their decision. In plan mode, finish with this once you have read enough: if the user says go, you can start editing. Outside plan mode, use it before large or risky work. Steps should be concrete; say how the result will be checked, and list open questions.",
  parameters: {
    type: "object",
    properties: {
      goal: { type: "string", description: "What will be true when it is done" },
      steps: { type: "array", items: { type: "string" } },
      files: { type: "array", items: { type: "string" }, description: "Files that will change" },
      check: { type: "string", description: "How the result will be checked" },
      open: { type: "array", items: { type: "string" }, description: "Open questions" },
    },
    required: ["goal", "steps"],
  },
  describe(args) {
    return { subject: "plan", paths: [], title: `Plan: ${args.goal ?? ""}` };
  },
  async execute(args, ctx) {
    const service = asking(ctx.state.services?.ask);
    const steps = (Array.isArray(args.steps) ? args.steps : []).map((s) => String(s).trim()).filter(Boolean);
    if (steps.length === 0) throw new ToolError("A plan needs at least one step.");
    const plan = renderPlan({ ...args, steps });
    const answers = await service.ask({ questions: [{ question: "Go ahead with this plan?", options: planOptions(service.planMode()) }], plan }, ctx.signal);
    if (!answers) return { content: "[interrupted before the user decided]", isError: true };
    const { choices, text } = answers[0] ?? {};
    const comment = text?.trim();
    const choice = choices?.[0];
    if (choice !== 0 && choice !== 1) {
      // Words alone ask for changes. No answer at all is not a yes.
      return {
        content: comment
          ? `The user did not approve the plan yet. They said: "${comment}". Change the plan and propose it again, unless they asked for something else.`
          : "The user did not approve the plan. Change nothing; ask what they would like instead.",
        details: { plan, approved: false },
      };
    }
    service.approvePlan(steps, choice === 1);
    return {
      content: `The user approved the plan${comment ? `, and added: "${comment}"` : ""}. Its steps are now your todo list: keep it up to date with the todo tool, and say so if you have to leave the plan. ${choice === 1 ? "Each edit will be shown to the user first." : "Actions that need approval are still asked about."}`,
      details: { plan, approved: true, todos: steps.map((content) => ({ content, status: "pending" })) },
    };
  },
};

function renderPlan(p: PlanArgs): string {
  const list = (items: readonly string[] | undefined) => (items ?? []).map((s) => String(s).trim()).filter(Boolean);
  const files = list(p.files);
  const open = list(p.open);
  return [
    `**${p.goal.trim()}**`,
    p.steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    files.length > 0 ? `Files: ${files.map((f) => `\`${f}\``).join(", ")}` : "",
    p.check?.trim() ? `Check: ${p.check.trim()}` : "",
    open.length > 0 ? `Open questions:\n${open.map((o) => `- ${o}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function asking(service: AskService | undefined): AskService {
  if (!service) throw new ToolError("Nobody can answer questions here. Take the safest choice, and say what you chose.");
  return service;
}

function checked(questions: Question[]): Question[] {
  if (!Array.isArray(questions) || questions.length === 0) throw new ToolError("Give at least one question.");
  return questions.slice(0, MAX_QUESTIONS).map((q) => {
    const options = (Array.isArray(q.options) ? q.options : []).filter((o) => typeof o?.label === "string" && o.label.trim() !== "").slice(0, MAX_OPTIONS);
    if (options.length < 2) throw new ToolError(`"${q.question}" needs 2 to ${MAX_OPTIONS} options.`);
    return { question: String(q.question), ...(q.why ? { why: q.why } : {}), options: options.map((o) => ({ label: o.label.trim(), ...(o.detail ? { detail: o.detail } : {}) })), ...(q.multiple ? { multiple: true } : {}) };
  });
}

/** An answer in words: the labels chosen, what was typed, or that it was left to Fry. */
export function answerText(q: Question, a: QuestionAnswer | undefined): string {
  const labels = (a?.choices ?? []).flatMap((i) => (q.options[i] ? [q.options[i].label] : []));
  const text = a?.text?.trim();
  if (labels.length === 0 && !text) return "The user leaves this to you. Choose, and say what you chose.";
  return [labels.join(", "), text ? `"${text}"` : ""].filter(Boolean).join(" — ");
}

/**
 * Words matched to an option: its number, its label, or words only one label has. For voice and
 * chat, where the answer is said or typed. Undefined when it is not clear.
 */
export function matchOption(q: Question, said: string): number | undefined {
  const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const heard = words(said);
  if (heard.length === 0) return undefined;
  const ordinals: string[][] = [["1", "one", "first"], ["2", "two", "second"], ["3", "three", "third"], ["4", "four", "fourth"]];
  const filler = new Set(["the", "option", "number", "please", "a", "an", "go", "with", "use", "take", "i", "want", "ll", "let", "s", "one", "that", "it"]);
  const exact = q.options.findIndex((o) => words(o.label).join(" ") === heard.join(" "));
  if (exact >= 0) return exact;
  const rest = heard.filter((w) => !filler.has(w));
  const counted = rest.length <= 1 ? ordinals.findIndex((names) => names.includes(rest[0] ?? "") || (rest.length === 0 && names[0] === "1" && heard.includes("one"))) : -1;
  if (counted >= 0 && counted < q.options.length) return counted;
  // Words only this option's label has.
  const labels = q.options.map((o) => new Set(words(o.label)));
  const hits = labels.map((l, i) => rest.filter((w) => l.has(w) && labels.every((other, j) => j === i || !other.has(w))).length);
  const best = Math.max(...hits);
  return best > 0 && hits.filter((h) => h > 0).length === 1 ? hits.indexOf(best) : undefined;
}

export const questionTools: AnyTool[] = [askUserTool as unknown as AnyTool, proposePlanTool as unknown as AnyTool];
