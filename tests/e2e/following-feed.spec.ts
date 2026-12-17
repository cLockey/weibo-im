import { expect, test } from "@playwright/test";
import type { FeedPost } from "../../src/types/feed";
import { SYNTHETIC_ACCOUNT_ID as accountId } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

const original: FeedPost = {
  id: "701", url: "https://weibo.com/detail/701", createdAt: 1700000000000,
  author: { id: "51", name: "小舟", avatar: "https://tvax1.sinaimg.cn/zhou.jpg" },
  text: "沿河散步拍到的晚霞", longText: true,
  images: ["river", "sunset"].map(name => ({
    url: `https://wx1.sinaimg.cn/large/${name}.jpg`,
    previewUrl: `https://wx1.sinaimg.cn/bmiddle/${name}.jpg`,
  })),
  videos: [], reposts: 3, comments: 12, likes: 20,
};
const shared: FeedPost = {
  ...original, id: "702", url: "https://weibo.com/detail/702", createdAt: 1700000100000,
  author: { id: "52", name: "山间客", avatar: "https://tvax1.sinaimg.cn/shan.jpg" },
  text: "周末一起去吧 @小舟", longText: false, images: [], repost: original,
};
const videoUrl = "https://f.video.weibocdn.com/synthetic.mp4";
const clip: FeedPost = {
  ...original, id: "703", url: "https://weibo.com/detail/703", createdAt: 1700000200000,
  text: "一段散步视频", longText: false, images: [], videos: [{ url: videoUrl }],
};

test.beforeEach(async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.route(/\/api\/weibo\/feed\?/, route => {
    const params = new URL(route.request().url()).searchParams;
    const uid = params.get("uid");
    const posts = uid === original.author.id ? [original] : uid ? [] : [shared, clip];
    return route.fulfill({ json: { ok: true, accountId: params.get("accountId"), posts, nextCursor: null } });
  });
  await page.route("**/api/weibo/feed/longtext?*", route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("accountId") !== accountId || params.get("id") !== original.id) return route.fulfill({ status: 400 });
    return route.fulfill({ json: { ok: true, accountId, text: "沿河散步拍到的晚霞，远处还有一只白鹭。" } });
  });
  await page.route(videoUrl, route => route.fulfill({ status: 404 }));
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
  await page.getByRole("button", { name: "关注动态", exact: true }).click();
  await expect(page.getByRole("article")).toHaveCount(2);
});

test("expand a repost, browse its author and return with privacy mode applied", async ({ page }) => {
  const feed = page.getByRole("region", { name: "关注动态" });
  const quote = feed.locator("blockquote");
  await expect(quote).toContainText(original.text);
  await quote.getByRole("button", { name: "展开全文" }).click();
  await expect(quote).toContainText("远处还有一只白鹭");
  await quote.getByRole("button", { name: "查看小舟的微博" }).click();
  const author = page.getByRole("region", { name: "博主微博" });
  await expect(author.getByRole("heading")).toHaveText("小舟");
  await expect(author.getByRole("article")).toHaveCount(1);
  await expect(author.getByRole("article")).toContainText(original.text);
  await expect(author.getByRole("link", { name: "打开原微博" })).toHaveAttribute("href", original.url);
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await expect(author).not.toContainText("小舟");
  await author.getByRole("button", { name: "返回关注动态" }).click();
  await expect(quote).toBeVisible();
  await expect(quote).toContainText("远处还有一只白鹭");
  await expect(feed).toContainText("@****");
  await expect(feed).not.toContainText(/小舟|山间客/);
  await expect(feed.getByRole("button", { name: "查看博主的微博" })).toHaveCount(3);
  await page.getByRole("button", { name: "关闭隐私模式" }).click();
  await expect(feed).toContainText(shared.text);
  await quote.getByRole("button", { name: "收起", exact: true }).click();
  await expect(quote).not.toContainText("远处还有一只白鹭");
});

test("the gallery opens original images, advances and closes back to the feed", async ({ page }) => {
  await page.getByRole("button", { name: "查看图片 1" }).click();
  const dialog = page.getByRole("dialog", { name: "图片预览" });
  const preview = dialog.getByRole("img", { name: "图片预览" });
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute("src", /large%2Friver\.jpg/);
  await dialog.getByRole("button", { name: "下一张" }).click();
  await expect(preview).toHaveAttribute("src", /large%2Fsunset\.jpg/);
  await dialog.getByRole("button", { name: "关闭 (ESC)" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("article")).toHaveCount(2);
});

test("a failed video links to its own original post", async ({ page }) => {
  const videoRequest = page.waitForRequest(videoUrl);
  await page.getByRole("button", { name: "播放视频" }).click();
  await videoRequest;
  const dialog = page.getByRole("dialog", { name: "微博视频" });
  await expect(dialog.getByRole("alert")).toContainText("视频加载失败");
  await expect(dialog.getByRole("link", { name: "去微博播放" })).toHaveAttribute("href", clip.url);
  await dialog.getByRole("button", { name: "关闭视频" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("article")).toHaveCount(2);
});
