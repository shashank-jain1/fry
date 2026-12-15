/**
 * The expression language of workflow files (docs/phases/phase-3-extensibility.md §8.3).
 *
 * Grammar, lowest precedence first:
 *
 *   or      := and ("||" and)*
 *   and     := eq ("&&" eq)*
 *   eq      := rel (("==" | "!=") rel)*
 *   rel     := unary (("<" | ">" | "<=" | ">=") unary)*
 *   unary   := "!" unary | primary
 *   primary := number | string | true | false | null | "(" or ")" | path
 *   path    := name ("." (name | digits) | "[" or "]")*
 *
 * Names may contain hyphens (`steps.fix-loop.ok`), since step ids do. There is no function
 * call, no assignment and no arithmetic, and a path only ever reads own properties of plain
 * data, so `constructor.constructor` or `__proto__` lead nowhere. The parser is a small
 * recursive descent over tokens; nothing is ever passed to eval or Function.
 */

export class ExprError extends Error {
  constructor(
    message: string,
    readonly expression: string,
  ) {
    super(message);
    this.name = "ExprError";
  }
}

export type Scope = Record<string, unknown>;

type Node =
  | { k: "lit"; v: unknown }
  | { k: "path"; root: string; segs: (string | Node)[] }
  | { k: "not"; e: Node }
  | { k: "bin"; op: string; l: Node; r: Node };

type Token =
  | { t: "num"; v: number; pos: number }
  | { t: "str"; v: string; pos: number }
  | { t: "id"; v: string; pos: number }
  | { t: "op"; v: string; pos: number }
  | { t: "end"; pos: number };

const OPS = ["==", "!=", "<=", ">=", "&&", "||", "<", ">", "!", "(", ")", "[", "]", "."];

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const fail = (msg: string, at: number): never => {
    throw new ExprError(`Bad expression "${src}": ${msg} at column ${at + 1}`, src);
  };
  const valueBefore = () => {
    const last = out.at(-1);
    return last !== undefined && (last.t === "num" || last.t === "str" || last.t === "id" || (last.t === "op" && (last.v === ")" || last.v === "]")));
  };
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i;
      let text = "";
      i++;
      for (;;) {
        if (i >= src.length) fail("unterminated string", start);
        const d = src[i]!;
        if (d === c) {
          i++;
          break;
        }
        if (d === "\\") {
          const e = src[i + 1];
          if (e === undefined) fail("unterminated string", start);
          text += e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e!;
          i += 2;
          continue;
        }
        text += d;
        i++;
      }
      out.push({ t: "str", v: text, pos: start });
      continue;
    }
    const afterDot = out.at(-1)?.t === "op" && (out.at(-1) as { v: string }).v === ".";
    if (/[0-9]/.test(c) || (c === "-" && /[0-9]/.test(src[i + 1] ?? "") && !valueBefore())) {
      // After a dot only an integer key is read, so `a.0.1` is two keys, not the number 0.1.
      const re = afterDot ? /^\d+/ : /^-?\d+(\.\d+)?/;
      const m = re.exec(src.slice(i))!;
      out.push({ t: "num", v: Number(m[0]), pos: i });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(src.slice(i))!;
      out.push({ t: "id", v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) {
      out.push({ t: "op", v: op, pos: i });
      i += op.length;
      continue;
    }
    if (c === "=") fail('use "==" to compare', i);
    if (c === "&" || c === "|") fail(`use "${c}${c}"`, i);
    fail(`unexpected "${c}"`, i);
  }
  out.push({ t: "end", pos: src.length });
  return out;
}

class Parser {
  private i = 0;
  constructor(
    private readonly src: string,
    private readonly tokens: Token[],
  ) {}

  parse(): Node {
    if (this.peek().t === "end") this.fail("empty expression");
    const node = this.or();
    if (this.peek().t !== "end") this.fail(`unexpected ${describe(this.peek())}`);
    return node;
  }

  private peek(): Token {
    return this.tokens[this.i]!;
  }

  private next(): Token {
    return this.tokens[this.i++]!;
  }

  private isOp(...ops: string[]): string | undefined {
    const t = this.peek();
    return t.t === "op" && ops.includes(t.v) ? t.v : undefined;
  }

  private fail(msg: string): never {
    throw new ExprError(`Bad expression "${this.src}": ${msg} at column ${this.peek().pos + 1}`, this.src);
  }

  private binary(ops: string[], sub: () => Node): Node {
    let left = sub();
    for (let op = this.isOp(...ops); op; op = this.isOp(...ops)) {
      this.next();
      left = { k: "bin", op, l: left, r: sub() };
    }
    return left;
  }

  private or = (): Node => this.binary(["||"], this.and);
  private and = (): Node => this.binary(["&&"], this.eq);
  private eq = (): Node => this.binary(["==", "!="], this.rel);
  private rel = (): Node => this.binary(["<", ">", "<=", ">="], this.unary);

  private unary = (): Node => {
    if (this.isOp("!")) {
      this.next();
      return { k: "not", e: this.unary() };
    }
    return this.primary();
  };

  private primary(): Node {
    const t = this.next();
    if (t.t === "num" || t.t === "str") return { k: "lit", v: t.v };
    if (t.t === "op" && t.v === "(") {
      const inner = this.or();
      if (!this.isOp(")")) this.fail('expected ")"');
      this.next();
      return inner;
    }
    if (t.t === "id") {
      if (t.v === "true") return { k: "lit", v: true };
      if (t.v === "false") return { k: "lit", v: false };
      if (t.v === "null") return { k: "lit", v: null };
      const segs: (string | Node)[] = [];
      for (;;) {
        if (this.isOp(".")) {
          this.next();
          const key = this.next();
          if (key.t === "id") segs.push(key.v);
          else if (key.t === "num") segs.push(String(key.v));
          else {
            this.i--;
            this.fail('expected a name after "."');
          }
        } else if (this.isOp("[")) {
          this.next();
          segs.push(this.or());
          if (!this.isOp("]")) this.fail('expected "]"');
          this.next();
        } else break;
      }
      return { k: "path", root: t.v, segs };
    }
    this.i--;
    return this.fail(`unexpected ${describe(t)}`);
  }
}

function describe(t: Token): string {
  if (t.t === "end") return "end of expression";
  if (t.t === "str") return `string "${t.v}"`;
  return `"${t.v}"`;
}

const cache = new Map<string, Node>();

function compile(expr: string): Node {
  const hit = cache.get(expr);
  if (hit) return hit;
  const node = new Parser(expr, tokenize(expr)).parse();
  if (cache.size > 500) cache.clear();
  cache.set(expr, node);
  return node;
}

/** Read one key of plain data: own properties only, array indices and `length`. */
function get(value: unknown, key: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof key !== "string" && typeof key !== "number") return undefined;
  const k = String(key);
  if (Array.isArray(value)) {
    if (k === "length") return value.length;
    if (!/^\d+$/.test(k)) return undefined;
    return value[Number(k)];
  }
  if (typeof value === "string") return k === "length" ? value.length : undefined;
  if (typeof value === "object") return Object.hasOwn(value, k) ? (value as Record<string, unknown>)[k] : undefined;
  return undefined;
}

/** Workflow truthiness: like JavaScript's, except that an empty list is false. */
export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

function equal(a: unknown, b: unknown): boolean {
  if (a == null && b == null) return true;
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) return stableJson(a) === stableJson(b);
  return a === b;
}

function compare(op: string, a: unknown, b: unknown): boolean {
  if (!((typeof a === "number" && typeof b === "number") || (typeof a === "string" && typeof b === "string"))) return false;
  switch (op) {
    case "<":
      return a < b;
    case ">":
      return a > b;
    case "<=":
      return a <= b;
    default:
      return a >= b;
  }
}

function run(node: Node, scope: Scope): unknown {
  switch (node.k) {
    case "lit":
      return node.v;
    case "not":
      return !truthy(run(node.e, scope));
    case "path": {
      let value: unknown = Object.hasOwn(scope, node.root) ? scope[node.root] : undefined;
      for (const seg of node.segs) {
        if (value === undefined || value === null) return undefined;
        value = get(value, typeof seg === "string" ? seg : run(seg, scope));
      }
      return value;
    }
    case "bin": {
      if (node.op === "&&") {
        const l = run(node.l, scope);
        return truthy(l) ? run(node.r, scope) : l;
      }
      if (node.op === "||") {
        const l = run(node.l, scope);
        return truthy(l) ? l : run(node.r, scope);
      }
      const l = run(node.l, scope);
      const r = run(node.r, scope);
      if (node.op === "==") return equal(l, r);
      if (node.op === "!=") return !equal(l, r);
      return compare(node.op, l, r);
    }
  }
}

/** Evaluate one expression (without braces). Unknown paths give undefined; bad syntax throws ExprError. */
export function evaluate(expr: string, scope: Scope): unknown {
  return run(compile(expr.trim()), scope);
}

type Piece = { text: string } | { expr: string };

/** Split a template into text and `{{ expr }}` pieces. A `}}` inside a quoted string does not close. */
function split(template: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf("{{", i);
    if (open < 0) {
      pieces.push({ text: template.slice(i) });
      break;
    }
    if (open > i) pieces.push({ text: template.slice(i, open) });
    let j = open + 2;
    let quote: string | undefined;
    for (; j < template.length; j++) {
      const c = template[j]!;
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = undefined;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "}" && template[j + 1] === "}") break;
    }
    if (j >= template.length) throw new ExprError(`Bad template "${template}": "{{" without "}}"`, template);
    pieces.push({ expr: template.slice(open + 2, j) });
    i = j + 2;
  }
  return pieces;
}

/** Throw ExprError if any `{{ }}` in the template does not parse. */
export function checkTemplate(template: string): void {
  for (const piece of split(template)) if ("expr" in piece) compile(piece.expr.trim());
}

/** How a value is shown inside a larger string. */
export function stringify(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
}

/**
 * Fill a template. A template that is exactly one `{{ }}` (surrounding spaces aside)
 * returns the value itself, so a list stays a list; otherwise the pieces are joined as text,
 * objects as JSON and undefined as "".
 */
export function render(template: string, scope: Scope): unknown {
  const pieces = split(template.trim());
  if (pieces.length === 1 && "expr" in pieces[0]!) return evaluate(pieces[0].expr, scope);
  if (!template.includes("{{")) return template;
  return split(template)
    .map((p) => ("expr" in p ? stringify(evaluate(p.expr, scope)) : p.text))
    .join("");
}

/** Render every string inside a value (tool arguments, nested workflow inputs). */
export function renderDeep(value: unknown, scope: Scope): unknown {
  if (typeof value === "string") return render(value, scope);
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, scope));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = renderDeep(v, scope);
    return out;
  }
  return value;
}

/** Check every template inside a value; returns the first problem, if any. */
export function checkDeep(value: unknown): string | undefined {
  if (typeof value === "string") {
    try {
      checkTemplate(value);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  const children = Array.isArray(value) ? value : typeof value === "object" && value !== null ? Object.values(value) : [];
  for (const v of children) {
    const problem = checkDeep(v);
    if (problem) return problem;
  }
  return undefined;
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(",")}}`;
}
