import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isLoopback } from "../sandbox/proxy.js";

/**
 * Signing in to an MCP server through the browser (Phase 13 §10). Fry registers itself with the
 * server under its own name, never with another product's client id. What it gets is kept by the
 * address of the server, so a server that changes its address, or another one under the same name,
 * is never sent it.
 */

/** What is kept for one server. Never shown, logged or given to the model. */
export interface McpLogin {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
}

export interface McpLoginStore {
  get(url: string): McpLogin | undefined;
  /** Undefined forgets it. */
  set(url: string, login: McpLogin | undefined): void;
}

/** The server needs the user to sign in. */
export class SignInNeeded extends Error {}

const metadata = (redirect: string): OAuthClientMetadata => ({
  client_name: "Fry",
  client_uri: "https://github.com/shashank-jain1/fry",
  redirect_uris: [redirect],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
});

/** The address a login belongs to. */
export function loginKey(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

/** Uses a saved login, and renews it. It never sends the user anywhere. */
export function savedLogin(url: string, store: McpLoginStore): OAuthClientProvider {
  const key = loginKey(url);
  return {
    redirectUrl: "http://127.0.0.1/callback",
    clientMetadata: metadata("http://127.0.0.1/callback"),
    clientInformation: () => store.get(key)?.client,
    // Read each time: another Fry may have renewed it.
    tokens: () => store.get(key)?.tokens,
    saveTokens: (tokens) => store.set(key, { ...store.get(key), tokens }),
    // Without this a lost registration would be made anew, with nobody there to sign in.
    saveClientInformation: () => {
      throw new SignInNeeded("sign in again");
    },
    redirectToAuthorization: () => {
      throw new SignInNeeded("sign in again");
    },
    saveCodeVerifier: () => {},
    codeVerifier: () => "",
    invalidateCredentials: (scope) => {
      if (scope === "tokens" || scope === "all") store.set(key, { ...store.get(key), tokens: undefined });
    },
  };
}

export interface BrowserSignIn {
  provider: OAuthClientProvider;
  /** The code the browser brought back. */
  code: Promise<string>;
  /** Keep what was got. Call it when the sign-in is complete. */
  keep(): void;
  close(): void;
}

/** Wait on this machine for the browser to come back. `open` shows the user the server's page. */
export async function browserSignIn(url: string, store: McpLoginStore, open: (page: URL) => void | Promise<void>, timeoutMs = 5 * 60_000): Promise<BrowserSignIn> {
  const state = randomBytes(24).toString("base64url");
  let resolve!: (code: string) => void;
  let reject!: (error: Error) => void;
  const code = new Promise<string>((a, b) => {
    resolve = a;
    reject = b;
  });
  code.catch(() => {});
  const server = createServer((req, res) => {
    const at = new URL(req.url ?? "/", "http://127.0.0.1");
    const say = (status: number, text: string) => void res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close" }).end(`<!doctype html><meta charset="utf-8"><title>Fry</title><body style="font:16px system-ui;margin:4rem auto;max-width:28rem"><p>${text}</p>`);
    if (at.pathname !== "/callback") return say(404, "Not found.");
    // Only the answer to this very request counts; a page elsewhere could call this address too.
    if (!same(at.searchParams.get("state") ?? "", state)) return say(400, "This is not the sign-in Fry is waiting for.");
    const got = at.searchParams.get("code");
    if (got) {
      say(200, "Signed in. You can close this page and go back to Fry.");
      return resolve(got);
    }
    say(200, "The sign-in did not work. Fry says more.");
    reject(new Error(at.searchParams.get("error") === "access_denied" ? "the sign-in was declined" : `the server answered ${(at.searchParams.get("error") ?? "without a code").slice(0, 80)}`));
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done());
  });
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  const timer = setTimeout(() => reject(new Error("nobody signed in within 5 minutes")), timeoutMs);
  let login: McpLogin = {};
  let verifier = "";
  return {
    code,
    provider: {
      redirectUrl: redirect,
      clientMetadata: metadata(redirect),
      state: () => state,
      clientInformation: () => login.client,
      saveClientInformation: (client) => void (login.client = client),
      tokens: () => login.tokens,
      saveTokens: (tokens) => void (login.tokens = tokens),
      saveCodeVerifier: (v) => void (verifier = v),
      codeVerifier: () => verifier,
      redirectToAuthorization: async (page) => {
        // The server chose this address: nothing but a web page may be opened.
        if (page.protocol !== "https:" && !(page.protocol === "http:" && isLoopback(page.hostname.replace(/^\[|\]$/g, "")))) throw new Error(`the server wants to open ${page.protocol}//${page.host}, which is not a secure web page`);
        await open(page);
      },
    },
    keep: () => {
      if (!login.tokens) throw new Error("the server gave no access");
      store.set(loginKey(url), login);
      login = {};
    },
    close: () => {
      clearTimeout(timer);
      reject(new Error("the sign-in was ended"));
      server.close();
      server.closeAllConnections();
    },
  };
}

function same(a: string, b: string): boolean {
  const hash = (t: string) => createHash("sha256").update(t).digest();
  return timingSafeEqual(hash(a), hash(b));
}
