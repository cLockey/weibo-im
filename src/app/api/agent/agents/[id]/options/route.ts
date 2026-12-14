import { isAgentId } from "@/server/acp/adapters";
import { optionsForAgentModel } from "@/server/acp/probe";
import { requireAgentRequestOrigin } from "@/server/acp/validation";
import { InvalidParamsError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    requireAgentRequestOrigin(request);
    const { id } = await context.params;
    const model = new URL(request.url).searchParams.get("model");
    if (!isAgentId(id) || (model !== null && (!model.trim() || model.length > 200))) {
      throw new InvalidParamsError("Invalid Agent identifier or model");
    }
    const configOptions = await optionsForAgentModel(id, model ?? undefined);
    return jsonResponse({ ok: true, configOptions });
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
