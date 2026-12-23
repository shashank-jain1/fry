/** What Fry may do with one app (Phase 15 §9). */
export type AppAccess = "never" | "look" | "risky" | "everything";
export const APP_ACCESS: readonly AppAccess[] = ["never", "look", "risky", "everything"];

export const ACCESS_TEXT: Record<AppAccess, string> = {
  never: "never read or used",
  look: "may look, not touch",
  risky: "may use it, asks before anything risky",
  everything: "asks before each batch",
};

/** Banks and the like: closed until the user opens them. Password managers cannot be opened at all. */
const MONEY = /\b(bank(ing)?|paypal|venmo|revolut|wise|n26|monzo|coinbase|binance|kraken|metamask|ledger live|trezor|robinhood|zerodha|groww|paytm|phonepe|google pay|gpay|quicken|gnucash|ynab)\b/i;

/** What the user set for this app, or what it starts with. */
export function accessFor(app: string, set: Readonly<Record<string, AppAccess>> = {}): AppAccess {
  const low = app.toLowerCase();
  const own = Object.entries(set).find(([name]) => name.toLowerCase() === low) ?? Object.entries(set).filter(([name]) => name && low.includes(name.toLowerCase())).sort((a, b) => b[0].length - a[0].length)[0];
  // Something else in the file is no permission.
  if (own) return APP_ACCESS.includes(own[1]) ? own[1] : "everything";
  return MONEY.test(app) ? "never" : "risky";
}

/** "geary=look": an app and what Fry may do with it, or why that is not one. */
export function parseAccess(text: string): { app: string; access: AppAccess } | string {
  const m = /^(.+?)\s*[=:]\s*(\w+)$/.exec(text.trim());
  if (!m) return "Write it like this: mail=look. After the = comes never, look, risky or everything.";
  const word = m[2]!.toLowerCase();
  const access = word === "use" || word === "ask" ? "risky" : (word as AppAccess);
  if (!APP_ACCESS.includes(access)) return `"${m[2]}" is none of never, look, risky, everything.`;
  return { app: m[1]!.trim(), access };
}
