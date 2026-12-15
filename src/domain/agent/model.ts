import type { AcpConfigOption } from "@/types/agent";
import codexEfforts from "./codex-efforts.json";

/** Manual IDs have no catalog entry. These are Codex request values, not a provider guarantee. */
export const customCodexEffort: AcpConfigOption = {
  id: "reasoning_effort", category: "thought_level", name: "推理强度",
  type: "select", currentValue: "",
  options: Object.entries(codexEfforts).map(([value, name]) => ({ value, name })),
};

/** Codex uses square brackets for effort suffixes. Accept model IDs, never URLs or config fragments. */
export function isCustomModelId(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._+:/@-]{0,199}$/.test(value)
    && !value.includes("//") && !/^sk-/i.test(value);
}
