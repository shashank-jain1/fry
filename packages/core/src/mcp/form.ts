import { matchOption, type Question, type QuestionAnswer } from "../tools/ask-user.js";

type Value = string | number | boolean | string[];

interface Field {
  name: string;
  question: Question;
  /** Undefined: the answer does not fit the field. */
  read(a: QuestionAnswer): Value | undefined;
  required: boolean;
}

/** Fields nobody should type into a card that ends up in a server: MCP forbids asking for them. */
const SECRET = /pass(word|phrase|code)|secret|token|api.?key|credential|\bpin\b|card.?number|\bcvv|\bssn\b|private.?key/i;

/**
 * An MCP server's form as questions (Phase 11 §3). Undefined when it asks for a secret, or for
 * something other than the simple fields MCP allows.
 */
export function formQuestions(message: string, schema: unknown): { questions: Question[]; read(answers: QuestionAnswer[]): Record<string, Value> | undefined } | undefined {
  const s = (schema ?? {}) as { properties?: Record<string, Record<string, unknown>>; required?: unknown };
  const required = new Set(Array.isArray(s.required) ? s.required.map(String) : []);
  const fields: Field[] = [];
  if (SECRET.test(message)) return undefined;
  for (const [name, p] of Object.entries(s.properties ?? {})) {
    const title = typeof p.title === "string" ? p.title : name;
    const about = typeof p.description === "string" ? p.description : undefined;
    if (SECRET.test(`${name} ${title} ${about ?? ""}`) || p.format === "password") return undefined;
    const base = { question: Object.keys(s.properties!).length === 1 ? message : `${title}?`, ...(about ? { why: about } : {}) };
    const field = (options: string[], read: Field["read"]) => fields.push({ name, question: { ...base, options: options.map((label) => ({ label })) }, read, required: required.has(name) });
    if (p.type === "boolean") {
      field(["Yes", "No"], (a) => pick(["Yes", "No"], a, [true, false]));
    } else if (p.type === "string" && (Array.isArray(p.enum) || Array.isArray(p.oneOf))) {
      const oneOf = Array.isArray(p.oneOf) ? (p.oneOf as { const?: unknown; title?: unknown }[]) : undefined;
      const values = (oneOf ? oneOf.map((o) => o.const) : (p.enum as unknown[])).map(String);
      const names = oneOf ? oneOf.map((o) => String(o.title ?? o.const)) : Array.isArray(p.enumNames) ? p.enumNames.map(String) : values;
      field(names, (a) => pick(names, a, values));
    } else if (p.type === "number" || p.type === "integer") {
      field([], (a) => {
        const n = Number(a.text?.trim() || "x");
        return Number.isFinite(n) && (p.type === "number" || Number.isInteger(n)) ? n : undefined;
      });
    } else if (p.type === "string") field([], (a) => a.text?.trim() || undefined);
    else return undefined;
  }
  // No fields: only whether to go on.
  if (fields.length === 0) {
    const yes = ["Yes", "No"];
    return { questions: [{ question: message, options: yes.map((label) => ({ label })) }], read: (a) => (pick(yes, a[0] ?? {}, [true, false]) ? {} : undefined) };
  }
  return {
    questions: fields.map((f) => f.question),
    read(answers) {
      const out: Record<string, Value> = {};
      for (const [i, f] of fields.entries()) {
        const value = f.read(answers[i] ?? {});
        if (value !== undefined) out[f.name] = value;
        else if (f.required) return undefined;
      }
      return out;
    },
  };
}

function pick<T>(labels: string[], a: QuestionAnswer, values: T[]): T | undefined {
  const at = a.choices?.[0] ?? (a.text ? matchOption({ question: "", options: labels.map((label) => ({ label })) }, a.text) : undefined);
  return at === undefined ? undefined : values[at];
}
