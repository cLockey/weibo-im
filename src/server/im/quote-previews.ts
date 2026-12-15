import { MAX_QUOTE_DEPTH, quoteMessage, supplementQuote } from "@/domain/im/message-quote";
import type { MessageQuote, WeiboMessage } from "@/types/im";

interface Path {
  reply: WeiboMessage;
  quote: MessageQuote;
  previous?: MessageQuote;
  seen: Set<string>;
}

/** Only follow exact IDs. Resolve one depth for the entire window at a time
 * and remember misses, without reading upstream or persisting inferred links. */
export function completeQuotePreviews(messages: WeiboMessage[], load: (ids: string[]) => WeiboMessage[]) {
  let paths: Path[] = messages.flatMap(reply => reply.kind === "chat" && reply.quote
    ? [{ reply, quote: reply.quote, seen: new Set([String(reply.id)]) }] : []);
  if (!paths.length) return;
  // Keep original chains independent of the order in which replies are enriched.
  const known = new Map<string, WeiboMessage | null>(messages.map(message => [String(message.id), { ...message }]));
  for (let depth = 0; depth < MAX_QUOTE_DEPTH && paths.length; depth++) {
    const missing: string[] = [];
    for (const { quote: { id } } of paths) {
      if (id && !known.has(id)) {
        known.set(id, null);
        missing.push(id);
      }
    }
    if (missing.length) {
      for (const message of load(missing)) known.set(String(message.id), message);
    }

    const next: Path[] = [];
    for (const { reply, quote, previous, seen } of paths) {
      if (quote.id) seen.add(quote.id);
      const source = quote.id ? known.get(quote.id) : null;
      let enriched = quote;
      if (source?.kind === "chat" && !source.summaryOnly) {
        enriched = supplementQuote(quote, { ...quoteMessage(source), parent: source.quote }, MAX_QUOTE_DEPTH - depth);
      } else if (source?.kind === "recalled" && quote.placeholder) {
        enriched = { id: quote.id, sender: "", text: "[消息已撤回]" };
      }
      const { parent, ...current } = enriched;
      if (previous) previous.parent = current;
      else reply.quote = current;
      if (parent && !(parent.id && seen.has(parent.id))) {
        next.push({ reply, quote: parent, previous: current, seen });
      }
    }
    paths = next;
  }
}
