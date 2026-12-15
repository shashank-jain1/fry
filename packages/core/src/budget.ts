export interface BudgetLimits {
  /** US dollars for the whole session, including subagents and summaries. */
  usd?: number;
  /** Total tokens (input, cached, output) for the session. */
  tokens?: number;
  /** Model calls in the session. */
  steps?: number;
}

export interface BudgetUse {
  usd: number;
  tokens: number;
  steps: number;
}

export interface BudgetState {
  /** The largest share of any limit used so far, 0..1+ */
  share: number;
  /** Which limit is closest, e.g. "$4.10 of $5.00". */
  detail: string;
  exceeded: boolean;
  warn: boolean;
}

const WARN_AT = 0.8;

export function checkBudget(limits: BudgetLimits | undefined, use: BudgetUse): BudgetState | undefined {
  if (!limits) return undefined;
  const checks: { share: number; detail: string }[] = [];
  if (limits.usd !== undefined && limits.usd > 0) checks.push({ share: use.usd / limits.usd, detail: `$${use.usd.toFixed(2)} of $${limits.usd.toFixed(2)}` });
  if (limits.tokens !== undefined && limits.tokens > 0) checks.push({ share: use.tokens / limits.tokens, detail: `${use.tokens} of ${limits.tokens} tokens` });
  if (limits.steps !== undefined && limits.steps > 0) checks.push({ share: use.steps / limits.steps, detail: `${use.steps} of ${limits.steps} model calls` });
  if (checks.length === 0) return undefined;
  const top = checks.reduce((a, b) => (b.share > a.share ? b : a));
  return { share: top.share, detail: top.detail, exceeded: top.share >= 1, warn: top.share >= WARN_AT };
}
