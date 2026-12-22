/**
 * Setting agents and providers up from inside Fry. Fry knows, for the agents it ships with,
 * which packages install them and which command signs them in; for providers that need more
 * than a key, which login sets them up. Fry runs these only when the user picks them, shows
 * the exact command first, and hands the terminal over to it: the agent's or cloud's own login
 * talks to the user directly, and Fry never sees or stores what is typed there.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { launchable } from "../launch.js";

/** How one known agent is installed and signed in. */
export interface AgentRecipe {
  /** npm packages that install it; absent when it has no npm package. */
  packages?: string[];
  /** Where to read how to install it, when there is no package. */
  installUrl?: string;
  /** The agent's own command that signs in or picks its model and provider. */
  setup?: { command: string[]; label: string; note?: string; short: string };
}

export const AGENT_RECIPES: Readonly<Record<string, AgentRecipe>> = {
  claude: { packages: ["@anthropic-ai/claude-code"], setup: { command: ["claude", "auth", "login"], label: "Sign in to your Claude account", short: "Sign in" } },
  codex: {
    packages: ["@openai/codex", "@agentclientprotocol/codex-acp"],
    setup: { command: ["codex", "login"], label: "Sign in to your ChatGPT or OpenAI account", short: "Sign in" },
  },
  gemini: {
    packages: ["@google/gemini-cli"],
    setup: { command: ["gemini"], label: "Sign in to Google", short: "Sign in", note: "Gemini CLI asks how to sign in on its first run. When it is done, type /quit to come back to Fry." },
  },
  copilot: { packages: ["@github/copilot"], setup: { command: ["copilot", "login"], label: "Sign in to GitHub (needs a Copilot plan; Copilot Free works)", short: "Sign in" } },
  opencode: { packages: ["opencode-ai"], setup: { command: ["opencode", "auth", "login"], label: "Connect a provider account to opencode", short: "Connect an account" } },
  qwen: {
    packages: ["@qwen-code/qwen-code"],
    setup: { command: ["qwen"], label: "Sign in to Qwen", short: "Sign in", note: "Qwen Code asks how to sign in on its first run (or type /auth). Type /quit to come back to Fry." },
  },
  goose: { installUrl: "https://block.github.io/goose/docs/getting-started/installation", setup: { command: ["goose", "configure"], label: "Choose goose's provider and model", short: "Configure" } },
  hermes: { setup: { command: ["hermes", "model"], label: "Choose the model and provider Hermes uses", short: "Choose its model" } },
};

/** Providers that need a login or more settings than an API key. */
export interface ProviderRecipe {
  /** Use this agent instead: the provider's own sign-in belongs to it. */
  agent?: string;
  /** A login to run, when its command is installed. */
  login?: { command: string[]; label: string };
  /** What else the provider needs, in a sentence. */
  note: string;
  /** Whether a typed API key is enough on its own. */
  keyWorks: boolean;
}

export const PROVIDER_RECIPES: Readonly<Record<string, ProviderRecipe>> = {
  "github-copilot": {
    agent: "copilot",
    keyWorks: false,
    note: "Copilot signs in through GitHub, not with a key. Fry uses it through the Copilot CLI (agent/copilot), with your own GitHub login.",
  },
  "amazon-bedrock": {
    login: { command: ["aws", "configure"], label: "Set up AWS credentials (aws configure)" },
    keyWorks: false,
    note: "Bedrock uses your AWS credentials: an AWS profile (aws configure or aws sso login) and a region with Bedrock model access.",
  },
  "google-vertex": {
    login: { command: ["gcloud", "auth", "application-default", "login"], label: "Sign in with gcloud (application-default login)" },
    keyWorks: false,
    note: "Vertex AI uses gcloud's application-default login and needs GOOGLE_CLOUD_PROJECT (and GOOGLE_CLOUD_LOCATION) set in your environment.",
  },
  azure: { keyWorks: true, note: "Azure also needs your resource's endpoint: set AZURE_OPENAI_BASE_URL (or AZURE_OPENAI_RESOURCE_NAME) in your environment." },
  "cloudflare-ai-gateway": { keyWorks: true, note: "Cloudflare AI Gateway also needs CLOUDFLARE_ACCOUNT_ID and your gateway id in your environment." },
  "cloudflare-workers-ai": { keyWorks: true, note: "Workers AI also needs CLOUDFLARE_ACCOUNT_ID in your environment." },
};

export function agentRecipe(id: string): AgentRecipe | undefined {
  return AGENT_RECIPES[id];
}

export function providerRecipe(id: string): ProviderRecipe | undefined {
  return PROVIDER_RECIPES[id];
}

export interface InstallPlan {
  command: string[];
  /** Why the plan looks the way it does, or what to do after it. */
  notes: string[];
}

/**
 * The npm command that installs packages for this user, without sudo: a global install when
 * npm's global folder is writable, otherwise into ~/.local (whose bin folder is then used).
 */
export function installPlan(packages: readonly string[], opts: { env?: NodeJS.ProcessEnv; npmPrefix?: string; writable?: (dir: string) => boolean; home?: string } = {}): InstallPlan {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const prefix = opts.npmPrefix ?? npmGlobalPrefix(env);
  const writable =
    opts.writable ??
    ((dir: string) => {
      try {
        accessSync(dir, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    });
  const notes: string[] = [];
  // On Windows npm makes its folder, in the user's own AppData, with the first global install.
  if (prefix && (process.platform === "win32" ? writable(prefix) || (!existsSync(prefix) && writable(dirname(prefix))) : writable(join(prefix, "lib")))) {
    return { command: ["npm", "install", "-g", ...packages], notes };
  }
  const local = join(home, ".local");
  notes.push(`npm's global folder${prefix ? ` (${prefix})` : ""} needs admin rights, so this installs into ${local} instead, with no sudo.`);
  const bin = process.platform === "win32" ? local : join(local, "bin");
  if (!(env.PATH ?? env.Path ?? "").split(delimiter).includes(bin)) notes.push(`Add ${bin} to your PATH so the agent's command is found.`);
  return { command: ["npm", "install", "-g", "--prefix", local, ...packages], notes };
}

function npmGlobalPrefix(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const { file, args, ...how } = launchable("npm", ["config", "get", "prefix"], env);
    const out = spawnSync(file, args, { ...how, env, encoding: "utf8", timeout: 10_000, windowsHide: true });
    const prefix = out.stdout?.trim();
    return out.status === 0 && prefix ? prefix : undefined;
  } catch {
    return undefined;
  }
}

/** A command as it is shown to the user before it runs. */
export function shellText(command: readonly string[]): string {
  return command.map((a) => (/^[\w@./:=+-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
}
