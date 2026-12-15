import { describe, expect, it } from "vitest";
import { feedText, parseFeedPost } from "@/server/weibo/feed-post";

const sample = {
  idstr: "98765432101234567",
  mblogid: "OFabc0123",
  created_at: "Mon Dec 14 17:00:00 +0800 2026",
  user: { id: 123, screen_name: "风铃", avatar_large: "//tvax1.sinaimg.cn/crop/avatar.jpg?kid=1" },
  text_raw: " 今天的天气 <很好> ",
};

describe("Weibo feed posts", () => {
  it("keeps exact IDs, plain text and publication time, without exposing the raw record", () => {
    expect(parseFeedPost({
      ...sample, id: Number(sample.idstr), text: "<b>其他内容</b>", isLongText: true,
      reposts_count: 23, comments_count: "5", attitudes_count: -1, private: "discard",
    })).toEqual({
      id: sample.idstr, url: "https://weibo.com/123/OFabc0123", createdAt: Date.UTC(2026, 11, 14, 9),
      author: { id: "123", name: "风铃", avatar: "https://tvax1.sinaimg.cn/crop/avatar.jpg" },
      text: "今天的天气 <很好>", longText: true, reposts: 23, comments: 5, likes: 0, images: [], videos: [],
    });
    for (const created_at of ["1797238800", 1797238800000]) {
      expect(parseFeedPost({ ...sample, created_at })?.createdAt).toBe(Date.UTC(2026, 11, 14, 9));
    }
  });

  it("turns formatted text into plain text without passing links, tags or invalid codepoints on", () => {
    const html = '<a href="https://example.org">@风铃</a><br />&#x1F31E; &#26089;&amp;晚<img alt="[爱你]" src="x">';
    expect(feedText(html)).toBe("@风铃\n🌞 早&晚[爱你]");
    expect(parseFeedPost({ ...sample, text_raw: "", text: html })?.text).toBe(feedText(html));
    expect(feedText("A&nbsp;B &#x110000; &lt;3")).toBe("A B &#x110000; <3");
    expect(feedText(null)).toBe("");
  });

  it("retains picture order, separates previews from originals and skips untrusted URLs", () => {
    const full = "https://wx1.sinaimg.cn/large/1.jpg";
    const preview = "https://wx1.sinaimg.cn/bmiddle/1.jpg";
    const second = "https://wx2.sinaimg.cn/large/2.gif";
    const post = parseFeedPost({
      ...sample, pic_ids: ["b", "a", "a", "c", "d"],
      pic_infos: {
        a: { bmiddle: { url: preview }, large: { url: full } },
        b: { largest: { url: second }, original: { url: "https://other.example/2" } },
        c: { large: { url: "https://api.weibo.com/2/mss/msget" } },
        d: { original: { url: "https://example.com@wx1.sinaimg.cn/1" } },
      },
    });
    expect(post?.images).toEqual([{ url: second, previewUrl: second }, { url: full, previewUrl: preview }]);
  });

  it("reads forwarded mixed media, limits nesting and picks the first trusted stream", () => {
    const video = "https://f.video.weibocdn.com/ready.mp4?x=1";
    const poster = "https://wx3.sinaimg.cn/large/poster.jpg";
    const image = "https://wx3.sinaimg.cn/large/photo.jpg";
    const post = parseFeedPost({
      ...sample, retweeted_status: {
        ...sample, idstr: "20", retweeted_status: sample,
        mix_media_info: { items: [
          { type: "pic", data: { large: { url: image } } },
          { type: "video", data: { page_pic: poster, media_info: {
            stream_url_hd: "https://f.video.weibocdn.com.example/0.mp4",
            playback_list: [{ play_info: { url: video } }],
          } } },
          { type: "video", data: { page_pic: image, media_info: { stream_url: video + "2" } } },
        ] },
      },
    });
    expect(post?.repost?.id).toBe("20");
    expect(post?.repost?.repost).toBeUndefined();
    expect(post?.repost?.images).toEqual([{ url: image, previewUrl: image }]);
    expect(post?.repost?.videos).toEqual([{ url: video, poster }, { url: video + "2", poster: image }]);
    expect(post?.videos).toEqual([]);
    expect(parseFeedPost({ ...sample, retweeted_status: { deleted: 1 } })?.text).toContain("原微博不可见");
  });

  it("keeps a link to the post when video playback is unavailable", () => {
    for (const url of [
      "http://f.video.weibocdn.com/0.mp4", "https://localhost/0.mp4",
      "https://host@f.video.weibocdn.com/a", "https://f.video.weibocdn.com:8000/0.mp4",
    ]) {
      const post = parseFeedPost({
        ...sample, mblogid: "../redirect", page_info: {
          type: "video", page_pic: "https://example.org/poster", media_info: { stream_url: url },
        },
      });
      expect(post?.url).toBe("https://weibo.com/detail/" + sample.idstr);
      expect(post?.videos).toEqual([{ url: undefined, poster: undefined }]);
    }
  });

  it("drops ads, missing authors, unsafe IDs, invalid times and deleted entries", () => {
    for (const item of [
      null, [], { ...sample, is_ad: 1 }, { ...sample, user: null }, { ...sample, deleted: "1" },
      { ...sample, idstr: null, id: Number(sample.idstr) }, { ...sample, created_at: "not a date" },
      { ...sample, created_at: "0" },
    ]) expect(parseFeedPost(item)).toBeNull();
  });
});
