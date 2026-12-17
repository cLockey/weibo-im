// The real ACP bridge runs CODEX_PATH app-server. In the test CODEX_PATH is
// Node, and this script is copied to the disposable workspace as "app-server".
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const model = {
  id: "listed", model: "listed", displayName: "Listed", isDefault: true, description: "Listed fixture",
  inputModalities: ["text"], defaultReasoningEffort: "low",
  supportedReasoningEfforts: ["low", "high"].map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })),
};
const thread = {
  id: "a11ce000-0000-4000-a000-000000000001", path: null, status: { type: "idle" },
  turns: [], modelProvider: "offline", cwd: process.cwd(),
};
let sequence = 0;

createInterface({ input: process.stdin }).on("line", line => {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = { data: [], nextCursor: null };
  switch (method) {
    case "initialize": result = { userAgent: "offline/1.0", codexHome: process.cwd() }; break;
    case "account/read": result = { account: null, requiresOpenaiAuth: false }; break;
    case "config/read": result = { config: { model_provider: "offline" }, layers: [] }; break;
    case "model/list": result = { data: [model], nextCursor: null }; break;
    case "thread/start":
    case "thread/resume":
      result = { thread, model: params.config?.model ?? model.id, reasoningEffort: "medium", modelProvider: "offline", cwd: thread.cwd };
      break;
    case "thread/read": result = { thread }; break;
    case "turn/start": {
      appendFileSync("turns.jsonl", JSON.stringify([params.model, params.effort]) + "\n");
      const turn = { id: "turn-" + ++sequence, status: "inProgress", items: [], error: null };
      result = { turn };
      setTimeout(() => {
        send({ method: "turn/started", params: { threadId: thread.id, turn } });
        send({ method: "turn/completed", params: { threadId: thread.id, turn: { ...turn, status: "completed" } } });
      }, 30);
      break;
    }
  }
  send({ id, result });
});
