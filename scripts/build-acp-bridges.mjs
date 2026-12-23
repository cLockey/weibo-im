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
// Reuse codex-acp's Node launch path (including app-server restarts) for global npm installs.
// Fail the build if an adapter upgrade changes this integration point.
const lookup = 'require2.resolve("@openai/codex/bin/codex.js")';
const assignment = `const bundledCodexPath = ${lookup};`;
if (codex.split(assignment).length !== 2) throw new Error("Check codex-acp Node entry resolution");
codex = codex.replace(assignment,
  `const bundledCodexPath = process.env.WEIBO_IM_CODEX_NODE_ENTRY ?? ${lookup};`);
writeFileSync(path.join(output, "codex.mjs"), codex + "\n// Modified by Weibo IM for unlisted model efforts and npm discovery.\n");
const bridge = await build({
  write: false,
  entryPoints: [path.join(claude, "dist/index.js")],
  outfile: path.join(output, "claude.mjs"),
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  legalComments: "eof",
});
writeFileSync(path.join(output, "claude.mjs"), bridge.outputFiles[0].contents);
copyFileSync(path.join(claude, "LICENSE"), path.join(output, "claude-LICENSE"));
copyFileSync(path.join(packages, "codex-acp/LICENSE"), path.join(output, "codex-LICENSE"));
const sdk = createRequire(path.join(claude, "package.json")).resolve("@anthropic-ai/claude-agent-sdk");
copyFileSync(path.join(path.dirname(sdk), "LICENSE.md"), path.join(output, "claude-sdk-LICENSE.md"));
