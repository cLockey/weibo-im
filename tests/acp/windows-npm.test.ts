import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, it } from "vitest";
import { discoverLocalAgents } from "@/server/acp/local-agents";

let root: string;
const claude = "node_modules/@anthropic-ai/claude-code/bin/claude.exe";
const codex = "node_modules/@openai/codex/bin/codex.js";

function file(name: string, content = "fixture") {
  const target = path.join(root, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, { mode: 0o700 });
  return target;
}

function discover(platform: NodeJS.Platform = "win32") {
  return discoverLocalAgents({
    platform, bridgeDirectory: root,
    searchPath: [root, path.join(root, "second")].join(path.delimiter),
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "npm global "));
  file("claude.mjs");
  file("codex.mjs");
  file("claude.cmd", `@ECHO off\r\n"%dp0%\\${claude.replaceAll("/", "\\")}"   %*\r\n`);
  file("codex.cmd", `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${codex.replaceAll("/", "\\")}" %*\r\n`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("pairs the npm native and Node targets with their respective bridges", () => {
  const native = file(claude);
  const script = file(codex);
  expect(discover()).toMatchObject([
    { id: "claude", command: process.execPath, args: [path.join(root, "claude.mjs")], env: { CLAUDE_CODE_EXECUTABLE: native } },
    { id: "codex", command: process.execPath, args: [path.join(root, "codex.mjs")], env: { WEIBO_IM_CODEX_NODE_ENTRY: script } },
  ]);
  expect(discover("linux")).toEqual([]);
});

it("prefers ACP, then native CLI, and skips broken shims", () => {
  expect(discover()).toEqual([]);
  file(codex, "");
  expect(discover()).toEqual([]);
  file(codex);
  const native = file("second/codex.exe");
  expect(discover()).toMatchObject([{ env: { CODEX_PATH: native } }]);
  const acp = file("second/codex-acp.exe");
  expect(discover()).toMatchObject([{ command: acp, args: [], env: {} }]);
});

it("ignores unrelated, malformed and missing targets and absent bridges", () => {
  file(claude);
  file(codex);
  file("node_modules/other/bin/claude.exe");
  file("claude.cmd", '"%~dp0node_modules/other/bin/claude.exe" %*');
  file("codex.cmd", `"%_prog%" "%~dp0${codex}" %* & echo bad`);
  expect(discover()).toEqual([]);
  file("codex.cmd", `"%_prog%" "%~dp0${codex}" %*`);
  expect(discover()).toHaveLength(1);
  fs.unlinkSync(path.join(root, "codex.mjs"));
  expect(discover()).toEqual([]);
});

it("initializes the built bridges and starts Codex through Node with app-server", async () => {
  execFileSync(process.execPath, ["scripts/build-acp-bridges.mjs", root]);
  // Claude only needs the CLI path at initialize time. Do not start a real CLI.
  file(claude);
  const script = file(codex, `
    const fs = require("node:fs");
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { method, id } = JSON.parse(line);
      if (method === "initialize") fs.writeFileSync("launch.json", JSON.stringify(process.argv));
      if (id != null) console.log(JSON.stringify({ id, result: { userAgent: "fixture" } }));
    });
  `);
  fs.chmodSync(script, 0o600);
  const agents = discover();
  expect(agents.map(agent => agent.id)).toEqual(["claude", "codex"]);
  for (const agent of agents) {
    const child = spawn(agent.command, agent.args, {
      cwd: root, timeout: 8000,
      env: { NODE_ENV: "test", HOME: root, USERPROFILE: root, SYSTEMROOT: process.env.SYSTEMROOT, ...agent.env },
    });
    const exited = new Promise(resolve => child.once("close", resolve));
    const lines = createInterface({ input: child.stdout });
    let errors = "";
    child.stderr.on("data", chunk => { errors += chunk; });
    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} },
      }) + "\n");
      let response;
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.id === 1) {
          response = message;
          break;
        }
      }
      expect(response?.result?.agentInfo?.version, errors).toBeTruthy();
    } finally {
      child.stdin.end();
      await exited;
    }
  }
  expect(JSON.parse(fs.readFileSync(path.join(root, "launch.json"), "utf8")))
    .toEqual([process.execPath, script, "app-server"]);
}, 25000);
