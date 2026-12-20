import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { ContactsResponse } from "@/types/api";
import { parseConversationKeyArgument } from "../args";
import { connectToDesktop } from "../client";
import { writeJson, type CliContext } from "../context";
import {
  EXIT_REQUEST_FAILED,
  EXIT_SUCCESS,
  RequestFailedError,
  SessionExpiredError,
  UsageError,
} from "../errors";
import { SEND_HELP, SEND_USAGE } from "../help";

interface SendPart {
  kind: "image" | "file";
  filename: string;
  body: Buffer;
}

interface SendReport {
  ok?: unknown;
  items?: { status?: unknown; error?: unknown }[];
  error?: { code?: unknown; message?: unknown };
}

const FLAGS_WITH_VALUE = new Set([
  "--server",
  "--key",
  "--text",
  "--reply-to",
  "--account",
  "--image",
  "--file",
]);

export async function runSend(context: CliContext, argv: string[]): Promise<number> {
  const parsed = parseSendArgs(argv);
  if (parsed.help) {
    context.stdout(SEND_HELP);
    return EXIT_SUCCESS;
  }
  const key = parseConversationKeyArgument(parsed.key, SEND_USAGE);
  if (parsed.replyTo !== undefined && !/^[1-9]\d{0,31}$/.test(parsed.replyTo)) {
    throw new UsageError("reply-to must be a message id", SEND_USAGE);
  }
  if (parsed.replyTo && !parsed.text.trim()) {
    throw new UsageError("reply-to needs a non-empty --text", SEND_USAGE);
  }
  if (!parsed.text.trim() && parsed.parts.length === 0) {
    throw new UsageError("a send needs text or at least one file", SEND_USAGE);
  }

  const { client } = await connectToDesktop(context, parsed.server);
  let accountId = parsed.account;
  if (!accountId) {
    const contacts = await client.getJson<ContactsResponse>("/api/weibo/contacts", {});
    if (typeof contacts.accountId !== "string" || !contacts.accountId) {
      throw new RequestFailedError("The desktop app did not report an account");
    }
    accountId = contacts.accountId;
  }

  const payload = encodeSend({
    accountId,
    conversationKey: key.key,
    text: parsed.text,
    replyTo: parsed.replyTo,
    verbatim: parsed.verbatim,
    parts: parsed.parts,
  });
  const response = await client.post("/api/weibo/send-batch", payload.body, {
    "content-type": payload.contentType,
  });
  const report = decodeReport(response.body);
  if (response.status === 401) {
    throw new SessionExpiredError(errorText(report), errorCode(report));
  }
  if (response.status === 400) {
    throw new UsageError(errorText(report), SEND_USAGE);
  }
  if (report && typeof report.ok === "boolean" && Array.isArray(report.items)) {
    writeJson(context, report);
    if (report.ok !== true) {
      const problem = report.items.find((item) => item.status === "failed" || item.status === "unknown");
      const detail = typeof problem?.error === "string" ? problem.error : "the send stopped";
      context.stderr("weibo-im: " + detail + "\n");
      return EXIT_REQUEST_FAILED;
    }
    return EXIT_SUCCESS;
  }
  if (response.status < 200 || response.status >= 300) {
    throw new RequestFailedError(
      "Request failed with HTTP " + String(response.status) + " (" + errorCode(report) + "): " + errorText(report),
      errorCode(report)
    );
  }
  throw new RequestFailedError("The service returned a malformed send report");
}


function parseSendArgs(argv: string[]): {
  help: boolean;
  server?: string;
  key?: string;
  text: string;
  replyTo?: string;
  account?: string;
  verbatim: boolean;
  parts: SendPart[];
} {
  let help = false;
  let json = false;
  let server: string | undefined;
  let key: string | undefined;
  let text = "";
  let replyTo: string | undefined;
  let account: string | undefined;
  let verbatim = false;
  const parts: SendPart[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--verbatim") {
      verbatim = true;
      continue;
    }
    if (!FLAGS_WITH_VALUE.has(token)) {
      throw new UsageError("unknown option '" + token + "'", SEND_USAGE);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("-")) {
      throw new UsageError(token + " needs a value", SEND_USAGE);
    }
    index += 1;
    if (token === "--server") server = value;
    else if (token === "--key") key = value;
    else if (token === "--text") text = value;
    else if (token === "--reply-to") replyTo = value;
    else if (token === "--account") account = value;
    else parts.push(readPart(token === "--image" ? "image" : "file", value));
  }
  void json;
  return { help, server, key, text, replyTo, account, verbatim, parts };
}

function readPart(kind: "image" | "file", filePath: string): SendPart {
  let body: Buffer;
  try {
    body = readFileSync(filePath);
  } catch {
    throw new UsageError("cannot read " + filePath, SEND_USAGE);
  }
  const filename = basename(filePath);
  if (!filename || filename === "." || filename === ".." || /[/\\\u0000-\u001f\u007f]/.test(filename)) {
    throw new UsageError("file name is not sendable", SEND_USAGE);
  }
  if (body.length === 0) throw new UsageError(filename + " is empty", SEND_USAGE);
  const limit = kind === "image" ? 25 * 1024 * 1024 : 100 * 1024 * 1024;
  if (body.length > limit) throw new UsageError(filename + " exceeds " + String(limit / 1024 / 1024) + " MB", SEND_USAGE);
  return { kind, filename, body };
}

function encodeSend(input: {
  accountId: string;
  conversationKey: string;
  text: string;
  replyTo?: string;
  verbatim: boolean;
  parts: SendPart[];
}): { body: Buffer; contentType: string } {
  const boundary = "weiboim" + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  const push = (name: string, value: string) => {
    chunks.push(Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      "utf8"
    ));
  };
  push("accountId", input.accountId);
  push("conversationKey", input.conversationKey);
  push("text", input.text);
  if (input.replyTo) push("replyTo", input.replyTo);
  if (input.verbatim) push("verbatim", "1");
  for (const part of input.parts) {
    chunks.push(Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="${part.kind}"; filename="${part.filename}"\r\ncontent-type: application/octet-stream\r\n\r\n`,
      "utf8"
    ));
    chunks.push(part.body);
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

function decodeReport(body: Buffer): SendReport | null {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed as SendReport : null;
  } catch {
    return null;
  }
}

function errorCode(report: SendReport | null): string {
  return typeof report?.error?.code === "string" ? report.error.code : "UNKNOWN";
}

function errorText(report: SendReport | null): string {
  return typeof report?.error?.message === "string" ? report.error.message : "no details provided";
}
