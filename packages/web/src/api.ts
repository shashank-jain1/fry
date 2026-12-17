/** Talking to `fry serve` (Phase 7 §2.3). Same origin, cookie auth. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    text: string,
  ) {
    super(text);
  }
}

export interface Info {
  version: string;
  kind: "serve" | "remote";
  defaultCwd: string;
  home: string;
  canOpen: boolean;
  fixed?: string;
  theme?: string;
  approvalDelayMs: number;
  modes: string[];
  local: boolean;
}

export interface SessionRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  cwd: string;
  title?: string;
  parentId?: string;
  model: string;
  eventCount: number;
  live: boolean;
  elsewhere?: number;
}

export interface CommandResult {
  level?: "info" | "warning" | "success" | "error";
  text?: string;
  open?: string;
  toggle?: string;
  run?: { id: string; name: string };
  problems?: { text: string; line?: number }[];
  path?: string;
}

/** Exchange the link's token (in the fragment, never sent to a server) for the cookie. */
export async function login(): Promise<void> {
  const m = /[#&]k=([A-Za-z0-9_-]+)/.exec(location.hash);
  if (!m) return;
  const res = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: m[1] }), credentials: "same-origin" });
  // The token leaves the address bar either way.
  // A route may come with it (`fry gui <folder>` opens #/open/<folder>&k=…); that part stays.
  const route = location.hash.replace(/^#/, "").replace(/(^|&)k=[A-Za-z0-9_-]+/, "").replace(/^&/, "");
  history.replaceState(null, "", location.pathname + location.search + (route.startsWith("/") ? `#${route}` : ""));
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Sign-in failed.");
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/${path}`, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `${res.status} ${res.statusText}`);
  return data;
}

export const api = {
  get: <T>(path: string) => call<T>("GET", path),
  post: <T>(path: string, body: unknown = {}) => call<T>("POST", path, body),
  put: <T>(path: string, body: unknown) => call<T>("PUT", path, body),
};

export type StreamHandlers = Record<string, (data: unknown, id: string) => void>;

/**
 * The session's event stream. EventSource reconnects by itself and sends Last-Event-ID, so a
 * dropped connection resumes after the last logged event the page saw.
 */
export function openStream(sessionId: string, after: number, handlers: StreamHandlers, onState: (open: boolean) => void): () => void {
  const source = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events?after=${after}`, { withCredentials: true });
  for (const [name, fn] of Object.entries(handlers)) {
    source.addEventListener(name, (e) => {
      const msg = e as MessageEvent<string>;
      fn(JSON.parse(msg.data), msg.lastEventId);
    });
  }
  source.onopen = () => onState(true);
  source.onerror = () => onState(false);
  return () => source.close();
}
