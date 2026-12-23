import type { ModelInfo } from "../provider.js";

/** How a model is worked with (Phase 12 §9). A guess to start from, to be set by our own runs. */
export interface Profile {
  name: "strong" | "small";
  /** Keep a written plan in view for every change, not only for long ones. */
  alwaysPlan: boolean;
  /** How often unproven work goes back in one turn. */
  sendBack: number;
}

const STRONG: Profile = { name: "strong", alwaysPlan: false, sendBack: 1 };
const SMALL: Profile = { name: "small", alwaysPlan: true, sendBack: 2 };

/** Models that are small by name, or run on the user's own computer. */
const SMALL_NAME = /haiku|\bmini\b|-mini|nano|flash|lite\b|small|tiny|instant|air\b|(^|[^\d.])([1-9]|[12]\d|3[0-5])b\b/i;

export function profileFor(model: Pick<ModelInfo, "provider" | "id" | "name">, wanted: "auto" | "strong" | "small" = "auto"): Profile {
  if (wanted !== "auto") return wanted === "small" ? SMALL : STRONG;
  return model.provider === "ollama" || SMALL_NAME.test(`${model.id} ${model.name}`) ? SMALL : STRONG;
}

export const PLAN_NOTE = "before you change code, write a short plan with the todo tool, with the check that will prove it as the last item; keep it up to date";
