import { test, before, after } from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pdf } from "./fixtures/synthetic-pdf.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { chromium, webkit, expect } from "@playwright/test";

const windows = process.platform === "win32";
const nodeName = windows ? "node.exe" : "node";
const shimName = windows ? "weibo-im.cmd" : "weibo-im";
const isolatedEnv = windows
  ? { SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, TEMP: os.tmpdir(), PATH: path.join(process.env.SystemRoot, "System32") }
  : { HOME: process.env.HOME, PATH: "/usr/bin:/bin" };
const port = 43184;
const origin = `http://127.0.0.1:${port}`;
let child;
let directory;
let manifest;
let output = "";

function launcherEnvironment(overrides = {}) {
  return {
    ...isolatedEnv,
    WEIBO_DESKTOP_PARENT_PID: String(process.pid),
    PORT: String(port),
    WEIBO_SESSION_FILE: path.join(directory, "missing-session.json"),
    WEIBO_IM_DOWNLOAD_DIR: path.join(directory, "downloads"),
    WEIBO_IM_DB: path.join(directory, "test.sqlite"),
    ...overrides,
  };
}

// Runs the relocated payload's own Node from outside the payload with a bare PATH, so nothing
// from the developer's toolchain or the repository can satisfy a lookup.
function runBundledNode(args, environment = {}) {
  return spawnSync(path.join(directory, nodeName), args, {
    cwd: os.tmpdir(),
    encoding: "utf8",
    env: { ...isolatedEnv, ...environment },
  });
}

function symlinksUnder(root) {
  const links = [];
  for (const entry of readdirSync(root)) {
    const filename = path.join(root, entry);
    const stats = lstatSync(filename);
    if (stats.isSymbolicLink()) links.push(filename);
    else if (stats.isDirectory()) links.push(...symlinksUnder(filename));
  }
  return links;
}

// Sends a request with an explicit Host header; fetch() refuses to override Host, so use node:http directly.
function statusWithHost(host, pathname = "/api/desktop/health") {
  return new Promise((resolve, reject) => {
    http.get(`${origin}${pathname}`, { headers: { host } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
}

before(async () => {
  mkdirSync("artifacts", { recursive: true });
  directory = mkdtempSync(path.join(os.tmpdir(), "weibo-desktop-relocated-"));
  cpSync(process.env.DESKTOP_RUNTIME_DIR || "src-tauri/runtime", directory, { recursive: true, verbatimSymlinks: true });
  manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
  child = spawn(path.join(directory, nodeName), [path.join(directory, "launcher.cjs")], {
    cwd: directory,
    env: launcherEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => { output += bytes; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try {
      const response = await fetch(`${origin}/api/desktop/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Server failed to become ready: ${output}`);
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test("the distributed server contains only runtime directories and its Agent template", () => {
  const server = path.join(directory, "server");
  assert.deepEqual(readdirSync(server).sort(), [".next", "node_modules", "package.json", "public", "resources", "server.js"]);
  assert.deepEqual(readdirSync(path.join(server, "resources", "agent-workspace")), ["AGENTS.md"]);
});

test("relocated bundled Node serves exact build without system Node, pnpm, port 3000, tokens, or cookies", async () => {
  const response = await fetch(`${origin}/api/desktop/health`);
  assert.equal(response.status, 200);
  const { architecture, ...health } = await response.json();
  assert.match(architecture, /^(arm64|aarch64|x86_64)$/);
  assert.deepEqual(health, {
    service: "weibo-im-desktop",
    version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
    buildId: manifest.buildId,
    revision: manifest.revision,
    system: windows ? `Windows NT ${os.release()}` : `macOS ${spawnSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout.trim()}`,
    // The corner stamp reads these; a packaged build must never report them as unknown.
    builtAt: manifest.builtAt,
    commitAt: manifest.commitAt,
  });
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  const html = await page.text();
  const asset = html.match(/src="([^"]+\.js[^\"]*)"/)[1];
  assert.equal((await fetch(new URL(asset, origin))).status, 200);
});

test("Host allow list admits loopback names and refuses everything else (ADR-0003 D2)", async () => {
  assert.equal(await statusWithHost(`127.0.0.1:${port}`), 200);
  assert.equal(await statusWithHost(`localhost:${port}`), 200);
  assert.equal(await statusWithHost("example.com"), 403);
  assert.equal(await statusWithHost(`127.0.0.1:${port + 1}`), 403);
  assert.equal(await statusWithHost("example.com", "/"), 403);
  assert.equal(await statusWithHost("example.com", "/api/weibo/contacts"), 403);
});

test("missing Weibo credentials yield a session error, never sample history", async () => {
  for (const endpoint of ["contacts", "messages?id=101&isGroup=true", "feed", "feed/groups", "feed?group=special", "feed/longtext?id=123"]) {
    const result = await fetch(`${origin}/api/weibo/${endpoint}`);
    assert.equal(result.status, 401);
    const body = await result.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "SESSION_MISSING");
  }
});

test("occupied port fails instead of reusing a different service", async () => {
  const duplicate = spawn(path.join(directory, nodeName), [path.join(directory, "launcher.cjs")], {
    cwd: directory, stdio: "ignore", env: launcherEnvironment(),
  });
  const timeout = setTimeout(() => duplicate.kill(), 5000);
  try {
    const [code] = await once(duplicate, "exit");
    assert.equal(code, 1);
    assert.equal((await fetch(`${origin}/api/desktop/health`)).status, 200);
  } finally { clearTimeout(timeout); }
});

test("read reaches parameter validation regardless of Origin: no CSRF origin check remains", async () => {
  const session = path.join(directory, "missing-session.json");
  writeFileSync(session, JSON.stringify({ cookie: "synthetic-not-a-real-weibo-session", uid: "9001" }), { mode: 0o600 });
  try {
    for (const requestOrigin of [origin, "https://example.com"]) {
      const response = await fetch(`${origin}/api/weibo/read`, { method: "POST",
        headers: { Origin: requestOrigin, "Content-Type": "application/json" }, body: "{}" });
      assert.equal(response.status, 400, `Origin ${requestOrigin}`);
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "INVALID_PARAMS");
    }
  } finally { rmSync(session); }
});

test("relocated desktop can extract PDF text from an account-bound local file without upstream access", async () => {
  const config = launcherEnvironment();
  const id = "ab".repeat(32);
  const action = (name) => fetch(origin + "/api/attachments", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ id, action: name }),
  });
  assert.equal((await action("info")).status, 401);
  writeFileSync(config.WEIBO_SESSION_FILE, JSON.stringify({ cookie: "fake-desktop-test", uid: "9001" }), { mode: 0o600 });
  try {
    assert.equal((await action("info")).status, 404);
    const bytes = pdf("BT /F1 12 Tf 72 500 Td (Local report) Tj ET");
    const filename = "测试 附件.pdf";
    const target = path.join(config.WEIBO_IM_DOWNLOAD_DIR, filename);
    mkdirSync(config.WEIBO_IM_DOWNLOAD_DIR, { recursive: true });
    writeFileSync(target, bytes);
    const stat = statSync(target, { bigint: true });
    const db = new DatabaseSync(config.WEIBO_IM_DB);
    try {
      db.prepare("insert into agent_attachments values (?,?,?,?,?,?,?,?)").run(
        "uid:9001", id, target, filename, bytes.length, "application/pdf",
        [stat.dev, stat.ino, stat.birthtimeNs].join(":"), createHash("sha256").update(bytes).digest("hex"),
      );
    } finally { db.close(); }
    const response = await action("preview");
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.deepEqual(body.preview, { text: "Local report", truncated: false });
  } finally { rmSync(config.WEIBO_SESSION_FILE); }
});

test("payload ships the CLI bundle and its shim, runnable by the bundled Node (ADR-0003 D6, D10)", () => {
  const cli = path.join(directory, "cli");
  for (const name of ["cli.cjs", shimName]) {
    assert.ok(manifest.files[`cli/${name}`], `${name} is listed in the manifest`);
    if (!windows) assert.equal(statSync(path.join(cli, name)).mode & 0o111, 0o111, `${name} is executable`);
  }
  if (!windows) assert.ok(readFileSync(path.join(cli, shimName), "utf8").startsWith("#!/bin/sh\n"));
  const bundle = runBundledNode([path.join(cli, "cli.cjs"), "--help"]);
  assert.equal(bundle.status, 0, bundle.stderr);
  assert.match(bundle.stdout, /^weibo-im - local access to the Weibo IM desktop app/);
  assert.match(bundle.stdout, /files <key>/);
  assert.match(bundle.stdout, /download <fid>/);
  const download = runBundledNode([path.join(cli, "cli.cjs"), "--server", origin, "download", "1234567"]);
  assert.equal(download.status, 4, download.stderr);
  assert.match(download.stderr, /SESSION_MISSING/);
  // PATH holds no node, so succeeding here proves the shim found the bundled one beside it
  // rather than falling back, and that the lookup survives relocation.
  const shim = spawnSync(windows ? process.env.ComSpec : path.join(cli, shimName), windows ? ["/d", "/c", shimName, "--help"] : ["--help"], {
    cwd: cli, encoding: "utf8", env: isolatedEnv,
  });
  assert.equal(shim.status, 0, shim.stderr);
  assert.equal(shim.stdout, bundle.stdout);
  const feed = runBundledNode([path.join(cli, "cli.cjs"), "--server", origin, "feed", "--account", "uid:101", "--group", "special", "--days", "7"]);
  assert.equal(feed.status, 4, feed.stderr);
  assert.match(feed.stderr, /SESSION_MISSING/);
  assert.match(readFileSync(path.join(directory, "server/resources/agent-workspace/AGENTS.md"), "utf8"), /weibo-im feed --account/);
});

test("the distributed runtime contains no Agent provider packages or executables", () => {
  assert.equal(existsSync(path.join(directory, "adapters")), false);
  assert.equal(manifest.adapters, undefined);
  assert.deepEqual(readdirSync(path.join(directory, "acp")).sort(), [
    "claude-LICENSE", "claude-sdk-LICENSE.md", "claude.mjs", "codex-LICENSE", "codex.mjs",
  ]);
  for (const id of ["claude", "codex"]) {
    const bridge = runBundledNode([path.join(directory, "acp", id + ".mjs"), "--version"]);
    assert.equal(bridge.status, 0, bridge.stderr);
    assert.match(bridge.stdout, /\d+\.\d+\.\d+/);
  }
  const provider = /(?:^|[/+])(?:@anthropic-ai|@openai[/+]codex[^/]*|claude-agent-acp|codex-acp|claude|codex)(?:$|[/@])/;
  for (const filename of Object.keys(manifest.files)) assert.doesNotMatch(filename, provider);
  const payloadRoot = realpathSync(directory);
  for (const link of symlinksUnder(directory)) assert.ok(realpathSync(link).startsWith(`${payloadRoot}/`));
});

test("launcher points the server at the payload's CLI directory, ignoring inherited values", () => {
  // Intercept the server require so the launcher's environment can be read without starting a second server.
  const probe = path.join(directory, "launcher-probe.cjs");
  writeFileSync(probe, `const Module = require("node:module");
const original = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id.endsWith("server.js")) {
    process.stdout.write(JSON.stringify({ cli: process.env.WEIBO_IM_CLI_DIR }));
    process.exit(0);
  }
  return original.apply(this, arguments);
};
`);
  try {
    const result = spawnSync(path.join(directory, nodeName), ["--require", probe, path.join(directory, "launcher.cjs")], {
      cwd: directory, encoding: "utf8",
      env: launcherEnvironment({ WEIBO_IM_CLI_DIR: "/elsewhere/cli" }),
    });
    assert.equal(result.status, 0, result.stderr);
    // Node resolves the main module through realpath, so __dirname-derived values are canonical paths.
    const payloadRoot = realpathSync(directory);
    assert.deepEqual(JSON.parse(result.stdout), { cli: path.join(payloadRoot, "cli") });
  } finally { rmSync(probe); }
});

test("server exits when its owning process no longer exists", async () => {
  const orphan = spawn(path.join(directory, nodeName), [path.join(directory, "launcher.cjs")], {
    cwd: directory, stdio: "ignore",
    env: launcherEnvironment({ WEIBO_DESKTOP_PARENT_PID: "99999999", PORT: "43185" }),
  });
  const timeout = setTimeout(() => orphan.kill(), 5000);
  try {
    const [code] = await once(orphan, "exit");
    assert.equal(code, 0);
  } finally { clearTimeout(timeout); }
});

for (const [engine, browserType] of (windows ? [["Chromium", chromium]] : [["Chromium", chromium], ["WebKit", webkit]])) {
  test(`${engine}: production assets switch groups, auto-read, and receive a later poll`, async () => {
    const browser = await browserType.launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const accountId = "desktop-synthetic-account";
      const upstream = { status: "ok", fetchedAt: 1700000000 };
      const reads = [];
      const message = (id, text) => ({ id, content: text, text, time: 1700000000, sender_id: "9001", sender_screen_name: "测试成员" });
      await page.route("**/api/weibo/contacts*", route => route.fulfill({ json: { ok: true, accountId, upstream,
        contacts: ["101", "202"].map(id => ({ user: { id, type: 2, name: `测试群${id}`, screen_name: `测试群${id}` },
          message: message(`${id}1`, `会话${id}最新内容`), unread_count: reads.includes(id) ? 0 : 2 })) } }));
      await page.route("**/api/weibo/messages*", route => {
        const id = new URL(route.request().url()).searchParams.get("id");
        return route.fulfill({ json: { ok: true, accountId, upstream, conversationKey: `group:${id}`,
          messages: [message(`${id}1`, `会话${id}最新内容`)], hasMore: false, nextCursor: null } });
      });
      await page.route("**/api/weibo/read", route => {
        const id = route.request().postDataJSON().id;
        reads.push(id);
        return route.fulfill({ json: { ok: true, accountId, conversationKey: `group:${id}` } });
      });
      await page.route("**/api/weibo/poll*", route => {
        const id = new URL(route.request().url()).searchParams.get("activeId");
        return route.fulfill({ json: { ok: true, accountId, upstream, conversationKey: `group:${id}`,
          newMessages: [{ ...message(`${id}2`, `会话${id}轮询新增`), time: 1700000010 }] } });
      });
      await page.goto(`${origin}/`);
      await expect(page.getByTestId("empty-conversation")).toBeVisible();
      assert.deepEqual(reads, []);
      await page.getByTestId("conversation-group-101").click();
      try { await expect(page.getByTestId("message-1011")).toBeVisible(); }
      catch { throw new Error(JSON.stringify({ errors, body: await page.locator("body").innerText() })); }
      await expect.poll(() => reads.includes("101")).toBe(true);
      await page.getByTestId("conversation-group-202").click();
      await expect(page.getByTestId("message-2021")).toBeVisible();
      await expect(page.getByTestId("message-1011")).toHaveCount(0);
      await expect.poll(() => reads.includes("202")).toBe(true);
      await expect(page.getByTestId("message-2022")).toBeVisible({ timeout: 10000 });
      await expect(page.getByTestId("conversation-group-202").getByTestId("conversation-unread-badge")).toHaveCount(0);
      await page.screenshot({ path: `artifacts/desktop-${engine.toLowerCase()}.png` });
    } finally { await browser.close(); }
  });

  test(`${engine}: packaged chat keeps quote authors and mentions visible in privacy mode`, async () => {
    const browser = await browserType.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1040, height: 780 } });
      const accountId = "uid:101";
      const now = Math.floor(Date.now() / 1000);
      const first = { id: "101", sender: "小舟", text: "这周读书会的主题定了吗？" };
      const second = { id: "102", sender: "山月", text: "@小舟 聊聊唐诗吧，每人挑一位喜欢的诗人。", parent: first };
      const third = { id: "103", sender: "南风", text: "你准备讲哪一位？", parent: second };
      const latest = { id: "104", sender: "青禾", text: "李白", parent: third };
      const messages = [first, second, third, latest].map(({ id, sender, text, parent }, index) => ({
        id, sender_id: Number(id) + 500, sender_screen_name: sender, text, content: text, quote: parent,
        time: now - (4 - index) * 60, isSelf: index === 1,
      }));
      const base = { ok: true, accountId, upstream: { status: "ok", fetchedAt: now } };
      await page.route("**/api/weibo/contacts*", route => route.fulfill({ json: { ...base,
        contacts: ["河湾读书会", "周末徒步群", "小舟"].map((name, i) => ({
          user: { id: String(101 + i), type: i === 2 ? 1 : 2, name, screen_name: name },
          message: i === 0 ? messages.at(-1) : { id: String(200 + i), text: i === 1 ? "南门见" : "明天聊！", time: now - i * 300 },
          unread_count: 0,
        })),
      } }));
      await page.route("**/api/weibo/messages*", route => route.fulfill({ json: {
        ...base, conversationKey: "group:101", messages, hasMore: false, nextCursor: null,
      } }));
      await page.route("**/api/weibo/poll*", route => route.fulfill({ json: {
        ...base, conversationKey: "group:101", newMessages: [],
      } }));
      await page.goto(origin);
      await page.getByTestId("conversation-group-101").click();
      const row = page.getByTestId("message-104");
      await row.getByRole("button", { name: "展开 3 条引用" }).click();
      const quotes = row.getByTitle("定位原消息");
      await expect(quotes).toHaveText([/南风.*哪一位/, /山月.*唐诗/, /小舟.*主题/]);
      await page.mouse.move(1, 1);
      await page.screenshot({ path: `artifacts/desktop-quote-names-${engine.toLowerCase()}.png` });
      await page.getByRole("button", { name: "开启隐私模式" }).click();
      await expect(quotes).toHaveText([third, second, first].map(layer => layer.sender + "：" + layer.text));
      await expect(page.locator("body")).not.toContainText(/青禾|河湾读书会/);
      await expect(page.getByTestId("message-102").locator('[data-slot="message-bubble"]')).toContainText(second.text);
      await page.mouse.move(1, 1);
      await page.screenshot({ path: `artifacts/desktop-quote-${engine.toLowerCase()}.png` });
      await quotes.last().click();
      await expect(page.getByTestId("message-101").locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
      await page.getByRole("button", { name: "返回引用处" }).click();
      await expect(row).toBeInViewport();
      const notices = [
        "涉及资金问题请务必提高警惕，谨防诈骗。查看案例",
        "小舟 邀请 远山 加入了群",
        "恭喜南风今日获得“活跃之星”标识",
        "你领取了青禾的群红包，红包已领完",
        "@山月 本周的阅读清单已发布",
      ].map((content, i) => ({
        id: String(110 + i), time: now + i, type: i === 1 ? 320 : 321, sub_type: 101, content, text: content,
      }));
      await page.route("**/api/weibo/messages*", route => route.fulfill({ json: {
        ...base, conversationKey: "group:102", messages: [messages[0], ...notices], hasMore: false, nextCursor: null,
      } }));
      await page.getByTestId("conversation-group-102").click();
      const banners = page.getByRole("log").locator('[data-message-kind="system-notice"]');
      await expect(banners).toHaveText([notices[0].text, "**** 邀请 **** 加入了群", "恭喜****今日获得“活跃之星”标识",
        "你领取了****的群红包，红包已领完", "@**** 本周的阅读清单已发布"]);
      await expect(page.locator("body")).not.toContainText(/小舟|山月|南风|青禾|远山|周末徒步群/);
      await page.mouse.move(1, 1);
      await page.screenshot({ path: `artifacts/desktop-notice-${engine.toLowerCase()}.png` });
      await page.getByRole("button", { name: "关闭隐私模式" }).click();
      await expect(banners).toHaveText(notices.map(notice => notice.text));
      await page.mouse.move(1, 1);
      await page.screenshot({ path: `artifacts/desktop-notice-names-${engine.toLowerCase()}.png` });
    } finally { await browser.close(); }
  });

  test(`${engine}: the packaged feed opens, fits the minimum window and returns to chat`, async () => {
    const browser = await browserType.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 720 } });
      const accountId = "uid:101";
      const now = Date.now();
      const post = (id, name, text, minutes) => ({
        id, createdAt: now - minutes * 60_000, text, longText: false, url: "https://weibo.com/detail/" + id,
        author: { id, name, avatar: "" }, images: [], videos: [], reposts: minutes, comments: 8, likes: 72,
      });
      const posts = [
        post("31", "河湾书店", "周六的旧书交换会改在二楼靠窗的长桌。带一本读完的书来，也带走一本没读过的。", 5),
        { ...post("32", "山间客", "这周末有晴天，正适合去走一趟。", 19),
          repost: post("33", "城南漫步", "从南门沿河走到老桥，最后一段林荫道今天重新开放了。全程约四公里，傍晚能在桥头看到日落。", 30) },
        post("34", "松林电台", "今晚八点的节目聊聊电影配乐。你第一次留意到一首电影插曲，是在哪个场景？", 48),
      ];
      await page.route("**/api/weibo/contacts*", route => route.fulfill({ json: {
        ok: true, accountId, upstream: { status: "ok", fetchedAt: Math.floor(now / 1000) },
        contacts: ["河湾读书会", "周末徒步群", "小舟"].map((name, i) => ({
          user: { id: String(101 + i), type: i === 2 ? 1 : 2, name, screen_name: name },
          message: { id: String(200 + i), time: Math.floor(now / 1000) - i * 180, sender_id: "500",
            sender_screen_name: "小舟", text: ["这周读哪一本？", "南门见", "明天聊！"][i] },
          unread_count: i === 0 ? 2 : 0,
        })),
      } }));
      const special = { id: "special", title: "特别关注" };
      const custom = { id: "123", title: "旅行" };
      await page.route("**/api/agent/agents*", route => route.fulfill({ json: { ok: true, agents: [
        { id: "codex", name: "Codex", available: true, configOptions: [] },
      ] } }));
      await page.route("**/api/agent/sessions", route => route.fulfill({ json: { ok: true, sessions: [] } }));
      await page.route("**/api/weibo/feed/groups?*", route =>
        route.fulfill({ json: { ok: true, accountId, groups: [custom] } }));
      await page.route("**/api/weibo/feed?*", route => {
        const id = new URL(route.request().url()).searchParams.get("group");
        const group = [special, custom].find(item => item.id === id);
        return route.fulfill({ json: {
          ok: true, accountId, group, posts: id === special.id ? posts.slice(0, 2) : id === custom.id ? [posts[1]] : posts,
          nextCursor: null,
        } });
      });
      await page.goto(origin);
      await expect(page.getByTestId("conversation-group-101")).toBeVisible();
      await page.getByRole("button", { name: "关注动态", exact: true }).click();
      await expect(page.getByRole("article")).toHaveCount(3);
      await expect(page.getByRole("blockquote")).toContainText("日落");
      await page.screenshot({ path: `artifacts/desktop-feed-${engine.toLowerCase()}.png` });
      const specialTab = page.getByRole("button", { name: "特别关注", exact: true });
      await specialTab.click();
      await expect(specialTab).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("article")).toHaveCount(2);
      await page.screenshot({ path: `artifacts/desktop-special-${engine.toLowerCase()}.png` });
      await page.setViewportSize({ width: 1340, height: 780 });
      await page.getByTestId("feed-ask-agent").click();
      await expect(page.getByTestId("agent-feed-scope")).toContainText("特别关注");
      await expect(page.getByTestId("agent-select")).toContainText("Codex");
      await page.getByRole("button", { name: "总结今天" }).click();
      await expect(page.getByTestId("agent-composer-input")).toHaveValue(/今天/);
      await page.screenshot({ path: `artifacts/desktop-feed-agent-${engine.toLowerCase()}.png` });
      await page.getByTestId("agent-copy-prompt").click();
      await expect(page.getByTestId("agent-prompt-text")).toHaveValue(/feed --account uid:101 --group special --json/);
      await page.keyboard.press("Escape");
      await page.getByTestId("agent-composer-input").fill("");
      await page.setViewportSize({ width: 840, height: 560 });
      await page.getByRole("button", { name: "我的分组" }).click();
      await page.getByRole("menuitem", { name: custom.title }).click();
      await expect(page.getByRole("article")).toHaveCount(1);
      await expect(page.getByTestId("agent-feed-scope")).toContainText(custom.title);
      assert.equal(await page.getByTestId("agent-panel").evaluate(el => el.scrollWidth <= el.clientWidth), true);
      const header = page.locator("header").filter({ has: specialTab });
      assert.equal(await header.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      const scroll = page.getByTestId("feed-scroll");
      await expect(scroll).toBeVisible();
      assert.equal(await scroll.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      await page.getByRole("button", { name: "返回聊天" }).click();
      await expect(page.getByTestId("empty-conversation")).toBeVisible();
    } finally { await browser.close(); }
  });
}
