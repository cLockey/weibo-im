import { expect, it, vi } from "vitest";
import { navigateQuote } from "@/client/im/quote-navigation";
import type { WeiboMessage } from "@/types/im";

const excerpt = { sender: "Lee", text: "Where should we meet?" };
const reply = {
  id: "3", text: "Thanks",
  quote: { id: "2", sender: "Kai", text: "Outside", parent: excerpt },
};
const intermediate = { id: "2", text: "Outside", sender_screen_name: "Kai", quote: { ...excerpt, sender: "" } };
const target = { id: "1", text: excerpt.text, sender_screen_name: "Lee" };

function context(messages: WeiboMessage[], found: WeiboMessage) {
  return {
    messages: () => messages, current: () => true, canReveal: () => true,
    probe: vi.fn<Parameters<typeof navigateQuote>[1]["probe"]>(async (id, upstream) => upstream && id === "2"
      ? { messages: [intermediate, found], inferredSourceId: found.id.toString() }
      : { messages: [intermediate] }),
  };
}

it("checks the older signed excerpt when the intermediate record lost the signature", async () => {
  for (const sender of ["Lee", "Alex", ""]) {
    const lookup = context([reply, intermediate], { ...target, sender_screen_name: sender });
    expect(await navigateQuote(reply, lookup, 1)).toBe(sender === "Lee" ? target.id : null);
  }
});

it("stops when the selected ancestor changes during the first lookup", async () => {
  const messages: WeiboMessage[] = [reply];
  const lookup = context(messages, target);
  const request = navigateQuote(reply, lookup, 1);
  messages[0] = { ...reply, quote: { ...reply.quote, parent: { ...excerpt, text: "A different question" } } };
  expect(await request).toBeNull();
  expect(lookup.probe).toHaveBeenCalledTimes(1);
});

it("does not visit the nearest reply when its parent is ambiguous, cyclic or unavailable", async () => {
  for (const quote of [excerpt, { ...excerpt, id: "3" }, { ...excerpt, id: "99" }]) {
    const lookup = context([reply, { ...intermediate, quote }], target);
    lookup.probe.mockResolvedValue({ messages: [intermediate, target] });
    expect(await navigateQuote(reply, lookup, 1)).toBeNull();
  }
});
