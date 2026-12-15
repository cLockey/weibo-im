import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const output = process.argv[2] || "dist/acp";
const packages = "node_modules/@agentclientprotocol";
const claude = realpathSync(path.join(packages, "claude-agent-acp"));
mkdirSync(output, { recursive: true });
// codex-acp 2.13.0 stores the current effort even for unlisted models, but gives
// session/set_config_option an empty allowlist for them. Extend only that fallback
// in our bundled copy, both at startup and after provider recovery. Preserve all
// catalog entries, including explicit empty lists and non-reasoning models.
const levels = createRequire(import.meta.url)("../src/domain/agent/codex-efforts.json");
const fallback = Object.keys(levels).map(reasoningEffort => ({ reasoningEffort, description: levels[reasoningEffort] }));
let codex = readFileSync(path.join(packages, "codex-acp/dist/index.js"), "utf8");
for (const variable of ["model", "currentModel"]) {
  const expression = variable + "?.supportedReasoningEfforts ?? []";
  if (codex.split(expression).length !== 2) throw new Error("Review codex-acp custom model effort support after upgrading");
  codex = codex.replace(expression, variable + "?.supportedReasoningEfforts ?? " + JSON.stringify(fallback));
}
writeFileSync(path.join(output, "codex.mjs"), codex + "\n// Modified by Weibo IM to enable reasoning effort selection for unlisted models.\n");
await build({
  entryPoints: [path.join(claude, "dist/index.js")],
  outfile: path.join(output, "claude.mjs"),
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  legalComments: "eof",
});
copyFileSync(path.join(claude, "LICENSE"), path.join(output, "claude-LICENSE"));
copyFileSync(path.join(packages, "codex-acp/LICENSE"), path.join(output, "codex-LICENSE"));
const sdk = createRequire(path.join(claude, "package.json")).resolve("@anthropic-ai/claude-agent-sdk");
copyFileSync(path.join(path.dirname(sdk), "LICENSE.md"), path.join(output, "claude-sdk-LICENSE.md"));
