import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/weibo/feed/route";
import { GET as longText } from "@/app/api/weibo/feed/longtext/route";

const row = (id: string, time: number, author = "42") => ({
  idstr: id, created_at: time, user: { idstr: author, screen_name: "测试博主" }, text_raw: "微博" + id,
});
const request = (query = "", accountId = "uid:101") =>
  new NextRequest("http://localhost:3000/api/weibo/feed?accountId=" + accountId + query);

describe("Weibo following feed", () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubEnv("WEIBO_COOKIE", "test-session");
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reads the signed-in chronological group, filters recommendations and returns only normalized fields", async () => {
    const recommended = { ...row("91", 123), user: { id: 91, following: false } };
    fetchMock.mockResolvedValueOnce(Response.json({ ok: 1, max_id: 17, max_id_str: "18",
      statuses: [row("18", 55), row("19", 60), row("19", 60), recommended, { ...row("90", 21), isAd: true }],
      private_metadata: "discard" }));
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const data = await response.json();
    expect(data.posts.map((p: {id:string}) => p.id)).toEqual(["19", "18"]);
    expect(data).toMatchObject({ ok: true, accountId: "uid:101", nextCursor: "18" });
    expect(data).not.toHaveProperty("private_metadata");
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url).split("?")[0]).toBe("https://weibo.com/ajax/feed/friendstimeline");
    expect(Object.fromEntries(new URL(String(url)).searchParams)).toMatchObject({
      list_id: "11000101", fid: "11000101", since_id: "0", refresh: "4",
    });
    expect(init).toMatchObject({ method: "GET", redirect: "manual", cache: "no-store" });
  });

  it("keeps large numeric cursors exact and never combines max_id with the increment filter", async () => {
    fetchMock.mockResolvedValueOnce(new Response(
      '{"ok":1,"max_id":98765432101234566,"statuses":[{"id":98765432101234567,"created_at":1600000000,"user":{"id":2}}]}'));
    const body = await (await GET(request("&cursor=98765432101234568"))).json();
    expect(body.nextCursor).toBe("98765432101234566");
    expect(body.posts[0].id).toBe("98765432101234567");
    const params = new URL(String(fetchMock.mock.calls[0][0])).searchParams;
    expect(params.get("max_id")).toBe("98765432101234568");
    expect(params.has("since_id")).toBe(false);
    for (const max_id of [0, -1, 10, 20]) {
      fetchMock.mockResolvedValueOnce(Response.json({ ok: 1, max_id, statuses: [row("10", 10)] }));
      expect((await (await GET(request("&cursor=10"))).json()).nextCursor).toBeNull();
    }
  });

  it("uses page numbers for a single author, with pinned posts in publication order", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: 1, data: { total: -1, since_id: "opaque",
      list: [{ ...row("11", 10), isTop: 1 }, row("22", 20), row("30", 30, "88")] } }));
    const data = await (await GET(request("&uid=42&cursor=2"))).json();
    expect(fetchMock.mock.calls[0][0]).toBe("https://weibo.com/ajax/statuses/mymblog?uid=42&page=2&feature=0");
    expect(data.posts.map((p: {id:string}) => p.id)).toEqual(["22", "11"]);
    expect(data.nextCursor).toBe("3");
    fetchMock.mockResolvedValueOnce(Response.json({ ok: 1, data: { list: [] } }));
    expect((await (await GET(request("&uid=42&cursor=3"))).json()).nextCursor).toBeNull();
  });

  it("expands only a numeric post ID and returns plain text", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: 1, data: { longTextContent: "第一行<br>第二行" } }));
    expect(await (await longText(request("&id=123"))).json()).toEqual({ ok: true, accountId: "uid:101", text: "第一行\n第二行" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://weibo.com/ajax/statuses/longtext?id=123");
    expect((await longText(request("&id=1x"))).status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses invalid parameters, other accounts and missing sessions before making an upstream request", async () => {
    for (const params of ["&uid=", "&uid=abc", "&cursor=-1", "&uid=42&cursor=999999999"]) {
      expect((await GET(request(params))).status).toBe(400);
    }
    expect((await GET(request("", "uid:102"))).status).toBe(409);
    vi.stubEnv("WEIBO_COOKIE", "");
    vi.stubEnv("WEIBO_SESSION_FILE", "absent-session-for-feed-tests.json");
    expect((await GET(request())).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("distinguishes expired, malformed and stale responses from an empty feed", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error_code: 21301 }));
    expect((await GET(request())).status).toBe(401);
    for (const payload of [{ ok: 0 }, { ok: 1 }, { ok: 1, statuses: [{}] }, { ok: 1, statuses: [{ user: {} }] }]) {
      fetchMock.mockResolvedValueOnce(Response.json(payload));
      expect((await GET(request())).status).toBe(502);
    }
    fetchMock.mockImplementationOnce(async () => {
      vi.stubEnv("WEIBO_ACCOUNT_ID", "202");
      return Response.json({ ok: 1, statuses: [row("10", 12)] });
    });
    expect((await GET(request())).status).toBe(409);
  });
});
