import http from "node:http";
import https from "node:https";
import { MAX_FILE_BYTES } from "@/domain/im/file-download";

/**
 * Minimal HTTP client over the Node built-ins. `fetch` would also work, but its global
 * dispatcher keeps sockets pooled and delays process exit, and the CLI must exit with a
 * deterministic status as soon as the last response is written.
 */

export interface HttpResponse {
  status: number;
  contentType: string;
  attachmentHeader?: string;
  body: Buffer;
}

export class NetworkError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "NetworkError";
    this.code = code;
  }
}

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export function requestUrl(targetUrl: URL, timeoutMilliseconds: number): Promise<HttpResponse> {
  return requestHttp(targetUrl, timeoutMilliseconds, { method: "GET" });
}

export function requestHttp(
  targetUrl: URL,
  timeoutMilliseconds: number,
  options: { method: "GET" | "POST"; headers?: Record<string, string>; body?: Buffer }
): Promise<HttpResponse> {
  const isSecure = targetUrl.protocol === "https:";
  const transport = isSecure ? https : http;
  const agent = isSecure
    ? new https.Agent({ keepAlive: false })
    : new http.Agent({ keepAlive: false });

  return new Promise<HttpResponse>((resolve, reject) => {
    const request = transport.request(
      targetUrl,
      {
        method: options.method,
        agent,
        headers: {
          accept: "application/json, */*",
          "user-agent": "weibo-im-cli",
          ...(options.body ? { "content-length": String(options.body.length) } : {}),
          ...options.headers,
        },
      },
      (response) => {
        const attachmentHeader = response.headers["x-weibo-attachment"];
        const limit = targetUrl.pathname === "/api/attachments" && typeof attachmentHeader === "string"
          ? MAX_FILE_BYTES : MAX_RESPONSE_BYTES;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        response.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > limit) {
            request.destroy(new NetworkError("Response body is too large", "E_TOO_LARGE"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          agent.destroy();
          resolve({
            status: response.statusCode ?? 0,
            contentType: String(response.headers["content-type"] ?? ""),
            ...(typeof attachmentHeader === "string" && { attachmentHeader }),
            body: Buffer.concat(chunks),
          });
        });
        response.on("error", (error: Error) => {
          agent.destroy();
          reject(toNetworkError(error));
        });
      }
    );

    request.setTimeout(timeoutMilliseconds, () => {
      request.destroy(new NetworkError("Request timed out", "ETIMEDOUT"));
    });

    request.on("error", (error: Error) => {
      agent.destroy();
      reject(toNetworkError(error));
    });

    if (options.body) request.end(options.body);
    else request.end();
  });
}

function toNetworkError(error: Error): NetworkError {
  if (error instanceof NetworkError) {
    return error;
  }
  const code = (error as NodeJS.ErrnoException).code ?? "E_NETWORK";
  return new NetworkError(error.message, code);
}
