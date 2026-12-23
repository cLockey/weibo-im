import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Loopback needs no gzip, and compression would buffer the agent SSE stream (ADR-0003 D9).
  compress: false,
  // The WebIM file limit is 100 MiB. Leave room for the multipart envelope in Next's proxy.
  experimental: { proxyClientMaxBodySize: "101mb" },
  // Keep Node-only modules intact, including unpdf's lazy, self-contained PDF.js loader.
  serverExternalPackages: ["@agentclientprotocol/sdk", "unpdf"],
  outputFileTracingExcludes: {
    "/*": ["./.local/**/*", "./log/**/*", "./.github/**/*", "./.env*", "./.git/**/*", "./test-results/**/*", "./docs/**/*", "./tests/**/*", "./gemini-*.log", "./src-tauri/**/*", "./artifacts/**/*"],
  },
  // The agent workspace template is read through `fs` at runtime (ADR-0003 D7), so nothing in
  // the module graph points at it. Pinning it here keeps it in the standalone payload no matter
  // how the agent routes are refactored, instead of relying on the tracer's own heuristics.
  outputFileTracingIncludes: {
    "/*": ["./resources/agent-workspace/**/*"],
    "/api/attachments": ["./node_modules/unpdf/dist/**/*", "./node_modules/unpdf/LICENSE*"],
  },
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
