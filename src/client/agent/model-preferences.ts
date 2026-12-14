import { isCustomModelId } from "@/domain/agent/model";
import type { AgentId } from "@/types/agent";
import type { AgentDraftSession } from "./controller";

const key = (id: AgentId) => `weibo-im:agent-model:v1:${id}`;

function choice(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length <= 200 && value.trim().length > 0);
}

/** Persist only explicit choices. Catalog membership is checked against the next live probe. */
export function readModelPreferences(agentId: AgentId | null): AgentDraftSession {
  const defaults = { agentId, model: null, effort: null };
  if (!agentId) return defaults;
  try {
    const raw = localStorage.getItem(key(agentId));
    if (!raw) return defaults;
    const { model, effort, customModel } = JSON.parse(raw);
    if (!choice(model) || !choice(effort)) return defaults;
    if (customModel === true) {
      return model && isCustomModelId(model) ? { agentId, model, effort: null, customModel: true } : defaults;
    }
    return { agentId, model, effort };
  } catch {
    return defaults;
  }
}

export function saveModelPreferences({ agentId, model, effort, customModel }: AgentDraftSession) {
  if (!agentId || (customModel && (!model || !isCustomModelId(model)))) return;
  try {
    if (model === null && effort === null) localStorage.removeItem(key(agentId));
    else localStorage.setItem(key(agentId), JSON.stringify({ model, effort, customModel }));
  } catch {
    // Storage can be disabled in a WebView. Keep the active draft usable.
  }
}
