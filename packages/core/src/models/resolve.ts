import type { AgentSpec } from "../agents/types.js";
import type { ModelInfo, ModelProvider } from "../provider.js";

/** Role names the routing table may map to models (Phase 4 §4). */
export const ROLES = ["planner", "editor", "reviewer", "summariser", "guardian", "oracle", "driver"] as const;
export type Role = (typeof ROLES)[number];
export type RoleTable = Partial<Record<Role, string>>;

export interface ModelResolverOptions {
  provider: Pick<ModelProvider, "resolveModel">;
  /** Role → model ref. A role may not name another role. */
  roles?: RoleTable;
  /** User aliases from config, checked before the provider's own aliases. */
  aliases?: Record<string, string>;
  /** Agents that `agent/<id>` may name. */
  agents?: () => AgentSpec[];
}

/** The ModelInfo for an agent backend. Context and price are the agent's business. */
export function agentModel(spec: Pick<AgentSpec, "id" | "name">, model?: string): ModelInfo {
  return { provider: "agent", id: model ? `${spec.id}/${model}` : spec.id, name: model ? `${spec.name} · ${model}` : spec.name, contextWindow: 0, maxOutput: 0, reasoning: false };
}

/**
 * The agent an agent model runs on, and the agent's own model when one was chosen:
 * `agent/claude` is claude with its default model, `agent/claude/opus` asks it for opus.
 */
export function agentParts(model: Pick<ModelInfo, "id">): { agentId: string; model?: string } {
  const at = model.id.indexOf("/");
  return at < 0 ? { agentId: model.id } : { agentId: model.id.slice(0, at), model: model.id.slice(at + 1) };
}

export function isAgentModel(model: Pick<ModelInfo, "provider">): boolean {
  return model.provider === "agent";
}

/**
 * Resolve a model reference: `role:<name>`, `agent/<id>`, a user alias, or anything the
 * provider resolves (`provider/model`, its aliases, a bare id). An unset role resolves to
 * undefined so the caller can fall back to its default model.
 */
export function createModelResolver(opts: ModelResolverOptions): (ref: string) => ModelInfo | undefined {
  const resolve = (ref: string, depth: number): ModelInfo | undefined => {
    const trimmed = ref.trim();
    if (!trimmed || depth > 2) return undefined;
    if (trimmed.startsWith("role:")) {
      const target = opts.roles?.[trimmed.slice(5) as Role];
      return target && !target.startsWith("role:") ? resolve(target, depth + 1) : undefined;
    }
    if (trimmed.startsWith("agent/") || trimmed.startsWith("acp:")) {
      const id = trimmed.slice(trimmed.indexOf(trimmed.startsWith("acp:") ? ":" : "/") + 1);
      const { agentId, model } = agentParts({ id });
      const spec = opts.agents?.().find((a) => a.id === agentId);
      return spec ? agentModel(spec, model) : undefined;
    }
    const alias = opts.aliases?.[trimmed] ?? opts.aliases?.[trimmed.toLowerCase()];
    if (alias && alias !== trimmed) return resolve(alias, depth + 1);
    return opts.provider.resolveModel(trimmed);
  };
  return (ref) => resolve(ref, 0);
}
