import { afterEach, describe, expect, it, vi } from "vitest";
import { EXIT_REQUEST_FAILED, EXIT_SESSION_EXPIRED, EXIT_SUCCESS, EXIT_USAGE } from "@/cli/errors";
import { runCli } from "@/cli/run";
import { createTestContext, startMockServer, type MockRoute, type MockServer } from "./helpers";

const accountId = "uid:5566";
const feed = "/api/weibo/feed";
const special = { id: "special", title: "特别关注" };
const today = new Date(2026, 0, 3).getTime();
const post = (id: string, createdAt = today, text = "正文") => ({
  id, createdAt, url: "https://weibo.com/detail/" + id, author: { id: "17", name: "小舟", avatar: "unused" },
  text, longText: false, images: ["unused"], videos: ["unused"],
});
const base = { ok: true, accountId, posts: [post("12")], nextCursor: null };

describe("weibo-im feed", () => {
  let server: MockServer | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await server?.close();
    server = undefined;
  });

  async function read(args: string[], pages: MockRoute[], isTty = false) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(today + 3600000);
    server = await startMockServer({
      [feed]: (_, index) => pages[index],
      [feed + "/longtext"]: (_, index) => pages[index],
    });
    const capture = createTestContext({ isTty });
    const code = await runCli(["feed", "--server", server.url, "--account", accountId, ...args], capture.context);
    const requests = server.requests.slice(1).map(({ pathname, method, query }) => ({ pathname, method, query }));
    return { code, ...capture, requests };
  }

  it("queries only the selected group, keeps local midnight, follows empty pages and omits media", async () => {
    const entry = { ...post("13"), repost: { ...post("5", today - 1000, "Ai 芯片"), longText: true } };
    const pages = [
      { posts: [post("4", today - 1, "AI 置顶"), entry], nextCursor: "13" },
      { posts: [], nextCursor: "12" },
      { posts: [entry, post("11", today + 1000, "AI"), post("9")], nextCursor: "9" },
      { posts: [post("3", today - 1, "AI")], nextCursor: "3" },
    ];
    const result = await read(["--group", "special", "--days", "1", "--search", "ai"], pages.map(page => ({
      json: { ...base, group: special, ...page },
    })));
    expect(result.code).toBe(EXIT_SUCCESS);
    expect(result.requests).toEqual([undefined, "13", "12", "9"].map(cursor => ({
      pathname: feed, method: "GET", query: { accountId, group: "special", cursor },
    })));
    expect(result.stdout()).not.toContain("unused");
    expect(JSON.parse(result.stdout())).toMatchObject({
      accountId, group: special, pages: 4, count: 2, truncated: false, hasMore: false, nextCursor: null,
      since: new Date(today).toISOString(), posts: [
        { id: "11", author: { id: "17", name: "小舟" }, url: "https://weibo.com/detail/11" },
        { id: "13", repost: { id: "5", text: "Ai 芯片", longText: true } },
      ],
    });
  });

  it("keeps groups, account and continuation pinned when resuming a limited sample", async () => {
    const group = { id: "123", title: "旅行" };
    const result = await read(["--before", "13", "--group", group.id, "--search", "无匹配"], [
      { json: { ...base, group, nextCursor: "12" } },
    ]);
    expect(result.requests).toEqual([{ pathname: feed, method: "GET", query: { accountId, group: "123", cursor: "13" } }]);
    expect(JSON.parse(result.stdout())).toMatchObject({ count: 0, pages: 1, truncated: true, hasMore: true, nextCursor: "12" });
  });

  it("handles increasing author page numbers and the date window across a year boundary", async () => {
    const result = await read(["--uid", "17", "--days", "7", "--max-pages", "2"], [
      { json: { ...base, nextCursor: "2" } },
      { json: { ...base, posts: [post("10")], nextCursor: "3" } },
    ]);
    expect(result.requests.map(request => request.query)).toEqual([{ accountId, uid: "17" }, { accountId, uid: "17", cursor: "2" }]);
    expect(JSON.parse(result.stdout())).toMatchObject({
      count: 2, since: new Date(2025, 11, 28).toISOString(), truncated: true, nextCursor: "3",
    });
  });

  it("continues past an old pinned profile entry before applying a date boundary", async () => {
    const result = await read(["--uid", "17", "--days", "1"], [
      { json: { ...base, posts: [post("1", today - 1)], nextCursor: "2" } },
      { json: base },
    ]);
    expect(JSON.parse(result.stdout())).toMatchObject({ pages: 2, posts: [{ id: "12" }] });
  });

  it("reports a stalled cursor as partial without handing it back", async () => {
    const result = await read(["--max-pages", "8"], [1, 2].map(() => ({ json: { ...base, nextCursor: "12" } })));
    expect(JSON.parse(result.stdout())).toMatchObject({ count: 1, pages: 2, truncated: true, nextCursor: null });
  });

  it("expands a single long text without walking a timeline", async () => {
    const result = await read(["--longtext", "42", "--json"], [{ json: { ok: true, accountId, text: "全文" } }], true);
    expect(result.requests).toEqual([{ pathname: feed + "/longtext", method: "GET", query: { accountId, id: "42" } }]);
    expect(JSON.parse(result.stdout())).toEqual({ ok: true, accountId, id: "42", text: "全文" });
  });

  it.each([
    { args: [], patch: { accountId: "uid:11" } },
    { args: [], patch: { group: special } },
    { args: ["--group", "special"], patch: { group: null } },
    { args: ["--uid", "17"], patch: { posts: [{ ...post("22"), author: { id: "18" } }] } },
  ])("discards all results when page two changes scope for $args", async ({ args, patch }) => {
    const group = args[0] === "--group" ? special : undefined;
    const result = await read([...args, "--max-pages", "2"], [
      { json: { ...base, group, nextCursor: "2" } }, { json: { ...base, group, ...patch } },
    ]);
    expect(result.code).toBe(EXIT_REQUEST_FAILED);
    expect(result.stdout()).toBe("");
  });

  it("propagates an expired login as exit code 4", async () => {
    const result = await read([], [{ status: 401, json: { ok: false, error: { code: "SESSION_EXPIRED" } } }]);
    expect(result.code).toBe(EXIT_SESSION_EXPIRED);
    expect(result.stdout()).toBe("");
  });

  it("renders a readable terminal preview and warns on partial results", async () => {
    const result = await read([], [{ json: { ...base, nextCursor: "12" } }], true);
    expect(result.stdout()).toContain("正文");
    expect(result.stderr()).toContain("--before 12");
  });

  it("rejects unscoped and incompatible options before connecting", async () => {
    const capture = createTestContext({ env: { WEIBO_IM_SERVER: "http://127.0.0.1:1" } });
    expect(await runCli(["feed"], capture.context)).toBe(EXIT_USAGE);
    expect(await runCli(["feed", "--account", "invalid"], capture.context)).toBe(EXIT_USAGE);
    for (const args of [
      ["--group", "special", "--uid", "17"], ["--group", "0"], ["--group", "wrong"], ["--uid", "-1"],
      ["--longtext", "9", "--days", "1"], ["--longtext", "bad"], ["--search", " "],
      ["--days", "32"], ["--days", "0"], ["--max-pages", "21"], ["--before", "0"],
    ]) {
      expect(await runCli(["feed", "--account", accountId, ...args], capture.context)).toBe(EXIT_USAGE);
    }
  });
});
