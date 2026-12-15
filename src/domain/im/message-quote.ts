import type { MessageQuote, WeiboMessage } from "@/types/im";
import { getMessageId, getMessageSenderName, isMessageRecalled, resolveMessageImage, VIDEO_MEDIA_TYPE } from "./message";

export const groupReplyDivider = "」\n- - - - - - - - - - - - - - -\n";
export const MAX_QUOTE_DEPTH = 16;

export function getQuoteLayers(quote?: MessageQuote): MessageQuote[] {
  const layers: MessageQuote[] = [];
  const ids = new Set<string>();
  for (let current = quote; current && layers.length < MAX_QUOTE_DEPTH; current = current.parent) {
    if (layers.includes(current) || (current.id && ids.has(current.id))) break;
    if (current.id) ids.add(current.id);
    layers.push(current);
  }
  return layers;
}

/** Keep the embedded snapshot. Compatible native records, excerpts or local
 * copies can supply missing IDs, author labels and earlier links. */
export function supplementQuote(quote: MessageQuote, extra: MessageQuote, remaining = MAX_QUOTE_DEPTH): MessageQuote {
  if ((quote.id && extra.id && quote.id !== extra.id) ||
      (quote.sender && extra.sender && quote.sender !== extra.sender) ||
      (!quote.placeholder && !extra.placeholder && quote.text.trim() !== extra.text.trim())) return quote;
  const result = { ...quote };
  if (extra.id) result.id = extra.id;
  result.sender ||= extra.sender;
  if (quote.placeholder && !extra.placeholder && extra.text.trim()) {
    result.text = extra.text;
    delete result.placeholder;
  }
  if (remaining > 1 && extra.parent) {
    result.parent = quote.parent ? supplementQuote(quote.parent, extra.parent, remaining - 1) : extra.parent;
  }
  return result;
}

function quoteText(message: WeiboMessage) {
  if (isMessageRecalled(message)) return "[消息已撤回]";
  const text = (message.text || message.content || "").trim();
  // A shared post's card title can be the author's screen name, even when
  // the body only contains a short URL. Do not turn that label into chat text.
  if (message.url_objects?.length && (!text || /^(?:https?:\/\/|t\.cn\/)\S+$/i.test(text))) {
    return message.url_objects.some(item => item.status) ? "[分享微博]" : "[链接]";
  }
  if (text) return text;
  if (message.media_type === VIDEO_MEDIA_TYPE) return "[视频]";
  if (message.media_type === 5) return "[文件]";
  return message.media_type === 1 || resolveMessageImage(message) ? "[图片]" : "[消息]";
}

export function quoteMessage(message: WeiboMessage): MessageQuote {
  return { id: getMessageId(message), sender: getMessageSenderName(message), text: quoteText(message) };
}

function replyBoundary(content: string) {
  if (!content.startsWith("「")) return -1;
  const end = content.lastIndexOf(groupReplyDivider);
  return end > 1 ? end : -1;
}

/** A reply can itself be quoted as either its full wire text or just its own words. */
function ownMessageText(content: string) {
  const end = replyBoundary(content);
  return end < 0 ? content : content.slice(end + groupReplyDivider.length);
}

/** Nearest message first. The last surviving layer may have lost its own ancestors. */
export interface QuoteLayer {
  sender: string;
  texts: string[];
}

export function quoteChain(content: string, prefixLength = Infinity): QuoteLayer[] {
  const layers: QuoteLayer[] = [];
  let current = splitGroupReply(content);
  while (current && layers.length < prefixLength) {
    // An incomplete chain is safe to preview, but must not support a guessed jump.
    if (layers.length === MAX_QUOTE_DEPTH) return [];
    const parent = splitGroupReply(current.bodies[0]);
    const texts = parent ? [parent.reply] : current.bodies;
    if (!texts[0].trim() || texts[0].includes(groupReplyDivider)) return [];
    layers.push({ sender: current.quote.sender, texts });
    current = parent;
  }
  return layers;
}

/** Only older layers can disappear. Keep every author and text constraint
 * supplied by either representation, including those absent from the other. */
function mergeLayers(a: QuoteLayer[], b: QuoteLayer[]) {
  const merged: QuoteLayer[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const left = a[i], right = b[i];
    if (left.sender && right.sender && left.sender !== right.sender) return;
    const texts = left.texts.filter(text => right.texts.includes(text));
    if (!texts.length) return;
    merged.push({ sender: left.sender || right.sender, texts });
  }
  return merged.concat((a.length > b.length ? a : b).slice(merged.length));
}

export function reconcileReply(history: string, detail: string) {
  if (ownMessageText(history) !== ownMessageText(detail)) return;
  const a = quoteChain(history), b = quoteChain(detail);
  if (a.length && b.length) return mergeLayers(a, b);
}

export function matchesQuotedMessage(content: string, chain: QuoteLayer[]) {
  if (!chain[0]?.texts.includes(ownMessageText(content))) return false;
  if (chain.length === 1) return true;
  // Check all supplied constraints. A much deeper candidate still counts
  // against uniqueness even if its oldest layers exceed the preview limit.
  const ancestors = quoteChain(content, chain.length - 1);
  return ancestors.length > 0 && !!mergeLayers(ancestors, chain.slice(1));
}

export function splitGroupReply(content: string): { quote: MessageQuote; bodies: string[]; reply: string } | undefined {
  const end = replyBoundary(content);
  if (end < 0 || end + groupReplyDivider.length === content.length) return;
  const excerpt = content.slice(1, end);
  const author = /^@([^@:\s：]{1,64})[:：]/u.exec(excerpt);
  const literal = excerpt.slice(author?.[0].length ?? 0);
  // One space after the label may be formatting or part of the original.
  // Check both spellings together so a collision cannot select either one.
  const bodies = author && literal.startsWith(" ") ? [literal.slice(1), literal] : [literal];
  return {
    bodies,
    quote: { sender: author?.[1] ?? "", text: ownMessageText(bodies[0]) },
    reply: content.slice(end + groupReplyDivider.length),
  };
}

/** Keep only the words belonging to each layer, in nearest-to-oldest order. */
export function groupReplyPreview(content: string, remaining = MAX_QUOTE_DEPTH) {
  const first = splitGroupReply(content);
  if (!first) return;
  let current = first;
  for (let depth = 1; depth < remaining; depth++) {
    const older = splitGroupReply(current.bodies[0]);
    if (!older) break;
    current.quote.parent = older.quote;
    current = older;
  }
  return first;
}
