import { describe, expect, it } from "vitest";
import { mergeMessages } from "@/domain/im/message";
import { buildNoticeBody } from "@/domain/im/notice-body";
import { normalizeMessage, type RawWeiboMsg } from "@/server/weibo/normalize";

const base = { id: "20", type: 321, sub_type: 101 };
function preview(raw: RawWeiboMsg, names: string[] = []) {
  const message = normalizeMessage({ ...base, ...raw });
  const segments = buildNoticeBody(message, true, names);
  expect(segments).toHaveLength(1);
  const [segment] = segments;
  expect(segment.kind).toBe("text");
  return segment.kind === "text" ? segment.text : "";
}

describe("conversation notices", () => {
  it("keeps the notification text while masking names, mentions and profile links", () => {
    const content = "河湾读书群 本周的阅读清单已发布\n小舟，请联系 @南风 https://weibo.com/n/南风";
    const message = normalizeMessage({ ...base, content });
    expect(buildNoticeBody(message, true, ["河湾读书群", "小舟"])).toEqual([
      { kind: "text", text: "**** 本周的阅读清单已发布\n****，请联系 @**** [链接]" },
    ]);
    expect(message.content).toBe(content);
    expect(buildNoticeBody(message, false, [])[0]).toMatchObject({ kind: "text", text: content });
  });

  it("restores template-only notices without passing through profile metadata", () => {
    const message = normalizeMessage({ ...base, type: 320,
      content_template: "{{invite.DATA}} 邀请 {{userA.DATA}}、{{userB.DATA}} 加入了群",
      content_data: JSON.stringify({
        invite: { value: "小舟", scheme: "unrelated-profile" }, userA: { value: "远山" }, userB: "南风",
      }),
    });
    expect(message.banner?.key).toBe("known:invite");
    expect(message.content).toBe("小舟 邀请 远山、南风 加入了群");
    expect(JSON.stringify(message)).not.toContain("unrelated-profile");
    expect(buildNoticeBody(message, true, [])).toEqual([{ kind: "text", text: "**** 邀请 ****、**** 加入了群" }]);
    expect(preview({ type: 322, template: "{{operator.DATA}} 同意 {{join.DATA}} 加入群",
      data: { operator: "小舟", join: "远山" }, content: "小舟 同意 新昵称 加入群" })).toBe("**** 同意 **** 加入群");
    expect(preview({ type: 322, template: "{{operator.DATA}} 同意 {{join.DATA}} 加入群",
      data: { operator: "小舟" }, content: "小舟 同意 远山 加入群" })).toBe("**** 同意 **** 加入群");
  });

  it("keeps event details and the platform's own wording in both parameter formats", () => {
    const data = { user: { value: "海风" }, level: { value: "Lv.8" } };
    const raw = { ...base, template: "恭喜 {{user.DATA}} 升级至{{level.DATA}}", data };
    expect(preview(raw)).toBe("恭喜 **** 升级至Lv.8");
    expect(preview({ ...raw, content: "海风 已升至Lv.8！", data: JSON.stringify(data) })).toBe("**** 已升至Lv.8！");
    expect(preview({ template: "你领取了{{nick.DATA}}的{{title.DATA}}，红包已领完",
      data: { nick: { value: "远山" }, title: { value: "群红包" } } })).toBe("你领取了****的群红包，红包已领完");
    expect(preview({ template: "恭喜{{nick.DATA}}获得“{{title.DATA}}”标识",
      data: { nick: "山月", title: "活跃之星" } })).toBe("恭喜****获得“活跃之星”标识");
    expect(preview({ template: "公告已更新，请找 {{organizer.DATA}}", data: { organizer: "海风" } }))
      .toBe("公告已更新，请找 ****");
  });

  it.each([
    ["远山 加入了群", "**** 加入了群"],
    ["远山 退出了群聊", "**** 退出了群聊"],
    ["小舟 被移出群聊", "**** 被移出群聊"],
    ["新成员加入群聊", "新成员加入群聊"],
    ["南风 同意 小舟 加入群", "**** 同意 **** 加入群"],
    ["南风 邀请 小舟、山月 加入了群", "**** 邀请 **** 加入了群"],
    ["远山 将 小舟 设为管理员", "**** 将 **** 设为管理员"],
    ["恭喜小舟今日蝉联“活跃之星”标识", "恭喜****今日蝉联“活跃之星”标识"],
    ["恭喜 海风 首位升级至Lv.5", "恭喜****首位升级至Lv.5"],
    ["远山 是本轮最佳手气", "**** 是本轮最佳手气"],
    ["你领取了远山的红包，红包已领完", "你领取了****的红包，红包已领完"],
    ["你领取了远山的红包", "你领取了****的红包"],
    ["涉及资金问题请务必提高警惕，谨防诈骗。查看案例", "涉及资金问题请务必提高警惕，谨防诈骗。查看案例"],
  ])("uses a readable fallback without template data for %s", (content, expected) => {
    expect(preview({ content })).toBe(expected);
  });

  it("keeps phone-only notices even when the packet carries a recall flag", () => {
    const packet = { ...base, media_type: 13, is_redenvelope: 1, recall_status: 1 };
    expect(preview(packet)).toBe("收到红包，请在手机上查看");
    expect(buildNoticeBody(normalizeMessage(packet), false, [])).toEqual([{ kind: "text", text: "收到红包，请在手机上查看" }]);
    expect(preview({ content: "发出红包消息，请在手机上查看" })).toBe("发出红包消息，请在手机上查看");
    expect(preview({ template: "群规则已更新", data: "{" })).toBe("群规则已更新");
    expect(preview({})).toBe("微博未提供通知正文");
  });

  it("does not retain a stale masked preview after the notice is updated", () => {
    const original = normalizeMessage({ ...base, template: "{{nick.DATA}} 是本轮最佳手气", data: { nick: "远山" } });
    const update = normalizeMessage({ ...base, content: "新的群公告已发布" });
    const [merged] = mergeMessages([original], [update]);
    expect(buildNoticeBody(merged, true, [])).toEqual([{ kind: "text", text: update.content }]);
    expect(normalizeMessage({ type: 321, template: "模板", text: "我的原话" }).content).toBe("我的原话");
  });
});
