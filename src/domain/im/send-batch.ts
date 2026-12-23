import { isSupportedImage, MAX_FILE_BYTES, MAX_IMAGE_BYTES, type UploadKind } from "./upload";

export type SendItemKind = "text" | UploadKind;
export type SendItemStatus = "accepted" | "failed" | "unknown" | "not_attempted";

export interface SendAttachment {
  kind: UploadKind;
  name: string;
  size: number;
  type?: string;
}

export interface SendIntent {
  conversationKey: string;
  /** Original text, including newlines and emotion tokens. Not the trimmed form. */
  text: string;
  replyTo?: string;
  attachments: SendAttachment[];
  /**
   * Prefix the desktop already inserted, or the prefix the CLI is about to insert.
   * It is removed only when deciding whether a quote has real text.
   */
  mentionPrefix?: string;
}

export interface PlannedText {
  index: number;
  kind: "text";
  text: string;
  replyTo?: string;
}

export interface PlannedAttachment {
  index: number;
  kind: UploadKind;
  attachmentIndex: number;
  text: string;
}

export type PlannedItem = PlannedText | PlannedAttachment;

export interface SendPlan {
  items: PlannedItem[];
}

export interface SendItemResult {
  index: number;
  kind: SendItemKind;
  status: SendItemStatus;
  /** Present for failed or unknown items. Callers may omit it from the public JSON. */
  error?: string;
}

export interface SendReport {
  ok: boolean;
  items: SendItemResult[];
}

/**
 * True only when the desktop transport cannot prove the outcome.
 * A Weibo business code, including the generic UPSTREAM_ERROR rejection, is a definite failure.
 */
export function transportReceiptUnclear(error: { name?: string; code?: string; message?: string }): boolean {
  if (error.name === "TypeError") return true;
  if (error.code === "UPSTREAM_TIMEOUT" || error.code === "UPSTREAM_UNCONFIRMED" || error.code === "PROTOCOL_ERROR") {
    return true;
  }
  return (error.message ?? "").includes("未收到微博发送确认");
}

export class SendValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SendValidationError";
  }
}

const CONVERSATION_KEY = /^(?:dm|group):[1-9]\d{0,31}$/;
const UNSAFE_FILE_NAME = /[/\\\u0000-\u001f\u007f]/;

/** Group quotes of someone else get one `@nickname ` prefix. Self quotes and missing names do not. */
export function groupMentionPrefix(input: {
  conversationKey: string;
  isSelf: boolean;
  senderName: string;
}): string {
  const name = input.senderName.trim();
  if (!input.conversationKey.startsWith("group:") || input.isSelf || !name) return "";
  return `@${name} `;
}

/**
 * Insert the prefix once. Text the user already edited is left unchanged, and a prefix
 * that is already at the start is not added a second time.
 */
export function applyMentionOnce(text: string, prefix: string, edited = false): string {
  if (!prefix || edited || text.startsWith(prefix)) return text;
  return prefix + text;
}

export function textWithoutMention(text: string, mentionPrefix = ""): string {
  return mentionPrefix && text.startsWith(mentionPrefix) ? text.slice(mentionPrefix.length) : text;
}

function attachmentError(attachment: SendAttachment): string | undefined {
  const name = attachment.name;
  if (!name.trim() || UNSAFE_FILE_NAME.test(name)) {
    return "A named file without path separators is required";
  }
  const limit = attachment.kind === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (attachment.size === 0) return `${name} 是空文件。`;
  if (attachment.size > limit) return `${name} 超过 ${limit / 1024 / 1024} MB。`;
  if (attachment.kind === "image" && !isSupportedImage(attachment)) {
    return `${name} 的格式不支持作为图片发送，可使用「添加附件」。`;
  }
  return undefined;
}

/** One ordered plan: optional text first, then attachments in the order they were added. */
export function planSend(intent: SendIntent): SendPlan {
  if (!CONVERSATION_KEY.test(intent.conversationKey)) {
    throw new SendValidationError("A conversation is required");
  }
  if (intent.replyTo !== undefined && !/^[1-9]\d{0,31}$/.test(intent.replyTo)) {
    throw new SendValidationError("replyTo must identify a message");
  }
  const items: PlannedItem[] = [];
  const body = textWithoutMention(intent.text, intent.mentionPrefix);
  const hasText = Boolean(intent.text.trim());
  if (intent.replyTo && !body.trim()) {
    throw new SendValidationError("引用回复需要非空正文");
  }
  if (!hasText && intent.attachments.length === 0) {
    throw new SendValidationError("纯空白不能单独发送");
  }
  for (const attachment of intent.attachments) {
    const problem = attachmentError(attachment);
    if (problem) throw new SendValidationError(problem);
  }
  if (hasText) {
    items.push({
      index: 0,
      kind: "text",
      text: intent.text,
      ...(intent.replyTo ? { replyTo: intent.replyTo } : {}),
    });
  }
  intent.attachments.forEach((attachment, attachmentIndex) => {
    items.push({
      index: items.length,
      kind: attachment.kind,
      attachmentIndex,
      text: attachment.kind === "image" ? "分享图片" : attachment.name,
    });
  });
  return { items };
}

/** The submit may have reached upstream, but the receipt is not enough to treat it as accepted. */
export class UnconfirmedSendError extends Error {
  constructor(message = "回执不足，未自动重发") {
    super(message);
    this.name = "UnconfirmedSendError";
  }
}

/**
 * Run the plan once. A failure or an unclear receipt stops the sequence.
 * Accepted items are never submitted again, and later items stay `not_attempted`.
 */
export async function runSendPlan(
  plan: SendPlan,
  step: (item: PlannedItem) => Promise<void>,
): Promise<SendReport> {
  const items: SendItemResult[] = plan.items.map((item) => ({
    index: item.index,
    kind: item.kind,
    status: "not_attempted",
  }));
  for (const planned of plan.items) {
    const current = items[planned.index]!;
    try {
      await step(planned);
      current.status = "accepted";
    } catch (error) {
      const unconfirmed = error instanceof UnconfirmedSendError;
      current.status = unconfirmed ? "unknown" : "failed";
      current.error = error instanceof Error ? error.message : "发送失败";
      return { ok: false, items };
    }
  }
  return { ok: true, items };
}
