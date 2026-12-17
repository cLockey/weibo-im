import { getMessageId, getMessageSenderName } from "@/domain/im/message";
import { getQuoteLayers } from "@/domain/im/message-quote";
import type { MessageQuote, WeiboMessage } from "@/types/im";
import type { fetchQuoteRecord } from "./transport";

interface QuoteContext {
  messages(): WeiboMessage[];
  current(): boolean;
  canReveal(message: WeiboMessage): boolean;
  probe(id: string, upstream: boolean, resolveReply: boolean): ReturnType<typeof fetchQuoteRecord>;
}

function compatible(expected: MessageQuote, actual?: MessageQuote) {
  if (!actual) return false;
  if (expected.id && actual.id) return expected.id === actual.id;
  if (expected.sender && actual.sender && expected.sender !== actual.sender) return false;
  return actual.placeholder || expected.placeholder || expected.text === actual.text;
}

async function revealExact(id: string, context: QuoteContext) {
  const visible = (message: WeiboMessage) => getMessageId(message) === id && context.canReveal(message);
  const loaded = context.messages().find(visible);
  if (loaded) return loaded;
  for (const upstream of [false, true]) {
    const { messages } = await context.probe(id, upstream, false);
    if (!context.current()) return null;
    const target = messages.find(visible);
    if (target) return target;
  }
  // An unavailable exact target must never fall through to text matching.
  return null;
}

async function resolveParent(reply: WeiboMessage, expected: MessageQuote, context: QuoteContext) {
  const id = getMessageId(reply);
  const liveReply = () => context.messages().find(message => getMessageId(message) === id) ?? reply;
  const initial = liveReply().quote;
  if (initial && !compatible(expected, initial)) return null;
  if (initial?.id) return revealExact(initial.id, context);

  for (const upstream of [false, true]) {
    const { messages, inferredSourceId } = await context.probe(id, upstream, true);
    if (!context.current()) return null;
    const latest = liveReply().quote;
    if (latest && !compatible(expected, latest)) return null;
    if (latest?.id) return revealExact(latest.id, context);
    const record = messages.find(message => getMessageId(message) === id)?.quote;
    if (!record) continue;
    if (!compatible(expected, record)) return null;
    if (record.id) return revealExact(record.id, context);
    // Only the server can establish a unique text match. Its result is scoped to this click.
    if (upstream && inferredSourceId && latest?.sender === record.sender && latest.text === record.text) {
      const target = messages.find(message => getMessageId(message) === inferredSourceId);
      if (!target || !context.canReveal(target)) return null;
      return target;
    }
  }
  return null;
}

export async function navigateQuote(reply: WeiboMessage, context: QuoteContext, depth = 0): Promise<string | null> {
  const layers = getQuoteLayers(reply.quote);
  if (!layers[depth]) return null;
  const origin = getMessageId(reply);
  const current = () => {
    if (!context.current()) return false;
    const live = context.messages().find(message => getMessageId(message) === origin);
    const latest = getQuoteLayers(live?.quote);
    return layers.slice(0, depth + 1).every((layer, i) => compatible(layer, latest[i]));
  };
  if (!current()) return null;

  // Start at the nearest known ID on the way to the selected layer. If the
  // remaining links are text-only, verify each actual reply in turn without
  // moving the reader or adding intermediate entries to the Back stack.
  let start = depth;
  while (start > 0 && !layers[start].id) start--;
  const seen = new Set([origin]);
  let source = reply;
  for (let i = start; i <= depth; i++) {
    const layer = layers[i];
    const parent = layer.id ? await revealExact(layer.id, context) : await resolveParent(source, layer, context);
    if (!parent || !current() || seen.has(getMessageId(parent))) return null;
    // The outer excerpt can retain a signature omitted in an intermediate
    // reply. A match based on that narrower record must also satisfy it.
    if (!layer.id && layer.sender && layer.sender !== getMessageSenderName(parent)) return null;
    source = parent;
    seen.add(getMessageId(parent));
  }
  return getMessageId(source);
}
