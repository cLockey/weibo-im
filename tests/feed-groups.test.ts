import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as feed } from "@/app/api/weibo/feed/route";
import { GET as groups } from "@/app/api/weibo/feed/groups/route";
import { parseFeedGroups } from "@/server/weibo/feed-groups";

const directory = {
  ok: 1, groups: [
    { title: "默认分组", group_type: 0, group: [
      { gid: "11000101", title: "最新微博", type: "20", sysgroup: 2 },
      { gid: "233", title: "特别关注", type: "0", sysgroup: 1, count: 0 },
      { gid: "234", title: "互相关注", type: "9", sysgroup: 2 },
    ] },
    { title: "我的分组", group_type: 0, group: [
      { gid: "235", title: "悄悄关注", type: "5", sysgroup: 2 },
      { gid: "301", list_id: "401", title: "旅行", type: 0, private_metadata: "unused" },
      { gid: "301", title: "重复分组" },
      { gid: "bad", title: "无效分组" },
    ] },
    { title: "订阅分组", group_type: 0, group: [{ gid: "555", title: "特别关注" }] },
    { title: "我的频道", group_type: 1, group: [{ gid: "999", title: "特别关注" }] },
  ],
};
const post = { idstr: "107", user: { id: 202, screen_name: "小舟" }, created_at: 1700000000, text_raw: "晴天" };
const upstream = vi.fn<typeof fetch>();
let uid = 701;
function request(params: string) {
  return new NextRequest("http://localhost:3000/api/weibo/feed?accountId=uid:" + uid + params);
}
const url = (index: number) => new URL(String(upstream.mock.calls[index][0]));

describe("Weibo's own follow groups", () => {
  beforeEach(() => {
    vi.stubEnv("WEIBO_COOKIE", "synthetic-test-session");
    vi.stubEnv("WEIBO_ACCOUNT_ID", String(++uid));
    upstream.mockReset();
    vi.stubGlobal("fetch", upstream);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("separates the built-in group, custom lists and channels even when the reported count is zero", () => {
    expect(parseFeedGroups(directory)).toEqual([
      { id: "special", listId: "233", title: "特别关注" },
      { id: "301", listId: "401", title: "旅行" },
    ]);
    expect(parseFeedGroups({ data: { groups: [{ group: [{ gid: 100, type: 0, sysgroup: "1" }] }] } }))
      .toEqual([{ id: "special", listId: "100", title: "特别关注" }]);
    expect(() => parseFeedGroups({})).toThrow();
  });

  it("reads special follows directly, forwards the inclusive cursor, and preserves reposts from outside the group", async () => {
    upstream.mockResolvedValueOnce(Response.json(directory))
      .mockResolvedValueOnce(Response.json({ ok: 1, max_id_str: "98", statuses: [
        { ...post, retweeted_status: { ...post, idstr: "42", user: { id: 88, following: false } } },
      ] }))
      .mockResolvedValueOnce(Response.json({ ok: 1, data: { list: [post], max_id: "97" } }));
    const result = await feed(request("&group=special"));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      group: { id: "special", title: "特别关注" }, nextCursor: "98",
      posts: [{ id: "107", repost: { id: "42" } }],
    });
    expect(url(0).href).toBe("https://weibo.com/ajax/feed/allGroups");
    expect(url(1).pathname).toBe("/ajax/feed/groupstimeline");
    expect(Object.fromEntries(url(1).searchParams)).toEqual({ count: "25", refresh: "4", fast_refresh: "1", list_id: "233" });
    const older = await feed(request("&group=special&cursor=98"));
    expect((await older.json()).nextCursor).toBe("97");
    expect(Object.fromEntries(url(2).searchParams)).toEqual({ count: "25", max_id: "98", list_id: "233" });
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("keeps a group cursor across empty pages only if it advances", async () => {
    upstream.mockResolvedValueOnce(Response.json(directory))
      .mockResolvedValueOnce(Response.json({ ok: 1, data: { list: [] }, max_id_str: "81" }))
      .mockResolvedValueOnce(Response.json({ ok: 1, statuses: [], max_id: 81 }));
    const first = await feed(request("&group=special"));
    expect(await first.json()).toMatchObject({ posts: [], nextCursor: "81" });
    const next = await feed(request("&group=special&cursor=81"));
    expect(await next.json()).toMatchObject({ posts: [], nextCursor: null });
  });

  it("returns just the custom options and maps the selected gid to its own list_id", async () => {
    upstream.mockResolvedValueOnce(Response.json(directory))
      .mockResolvedValueOnce(Response.json({ ok: 1, statuses: [] }));
    const menu = await groups(request(""));
    expect(menu.headers.get("cache-control")).toContain("no-store");
    expect(await menu.json()).toEqual({ ok: true, accountId: "uid:" + uid, groups: [{ id: "301", title: "旅行" }] });
    const result = await feed(request("&group=301"));
    expect(await result.json()).toMatchObject({ group: { id: "301", title: "旅行" }, posts: [], nextCursor: null });
    expect(url(1).searchParams.get("list_id")).toBe("401");
  });

  it("uses only the official list ID if it is supplied by the following directory", async () => {
    upstream.mockResolvedValueOnce(Response.json({ ok: 1, groups: [] }))
      .mockResolvedValueOnce(new Response('{"ok":1,"data":{"specialAttention":{"list_id":98765432101234567,"users":[]}}}'))
      .mockResolvedValueOnce(Response.json({ ok: 1, statuses: [post] }));
    expect((await feed(request("&group=special"))).status).toBe(200);
    expect(url(1).pathname).toBe("/ajax/profile/followContent");
    expect(url(2).pathname).toBe("/ajax/feed/groupstimeline");
    expect(url(2).searchParams.get("list_id")).toBe("98765432101234567");
  });

  it("does not use the all-feed or the previous account's directory when a group is missing", async () => {
    upstream.mockResolvedValueOnce(Response.json(directory));
    await groups(request(""));
    vi.stubEnv("WEIBO_ACCOUNT_ID", String(++uid));
    upstream.mockResolvedValueOnce(Response.json({ ok: 1, groups: [] }))
      .mockResolvedValueOnce(Response.json({ ok: 1, data: { specialAttention: null } }));
    expect((await feed(request("&group=special"))).status).toBe(404);
    upstream.mockResolvedValueOnce(Response.json({ ok: 1, groups: [] }));
    expect((await feed(request("&group=301"))).status).toBe(404);
    expect(upstream.mock.calls.every(([target]) => !String(target).includes("timeline"))).toBe(true);
  });

  it("rejects ambiguous requests and prevents stale group names from reaching another account", async () => {
    for (const query of ["&uid=42&group=special", "&group=", "&group=invalid", "&group=0"]) {
      expect((await feed(request(query))).status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
    upstream.mockImplementationOnce(async () => {
      vi.stubEnv("WEIBO_ACCOUNT_ID", "8888");
      return Response.json(directory);
    });
    expect((await feed(request("&group=special"))).status).toBe(409);
    expect(upstream).toHaveBeenCalledTimes(1);
    upstream.mockImplementationOnce(async () => {
      vi.stubEnv("WEIBO_ACCOUNT_ID", "9999");
      return Response.json(directory);
    });
    vi.stubEnv("WEIBO_ACCOUNT_ID", String(uid));
    expect((await groups(request(""))).status).toBe(409);
  });
});
