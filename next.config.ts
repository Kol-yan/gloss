import type { NextConfig } from "next";
import { MAX_DICTATION_UPLOAD_BYTES } from "./src/server/practice/wav";

const nextConfig: NextConfig = {
  headers() {
    // Cached shells contain Next's inline bootstrap; per-request nonces would
    // require replacing partial prerendering with dynamic rendering.
    const csp = [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
      "style-src 'self' 'unsafe-inline'",
      "connect-src 'self' data: blob:",
      "worker-src 'self' blob:",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      "media-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
    return [{
      source: "/:path*",
      headers: [
        { key: "Content-Security-Policy", value: csp },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      ],
    }];
  },
  // A self-contained server (.next/standalone) for the Mac app and the Docker image.
  output: "standalone",
  // The migration runner reads db/migrations at run time from a path the
  // tracer cannot follow, so name it. Keeps `node .next/standalone/server.js`
  // working without the source tree.
  outputFileTracingIncludes: {
    "/**": ["./db/migrations/**/*"],
  },
  // With this cache on, a restarted `next dev` (16.4.5) reloads every page in an
  // endless loop. Compiling again on start takes a second or two.
  experimental: {
    turbopackFileSystemCacheForDev: false,
    // Keep the origin checks in Proxy while delivering the complete WAV to the route.
    proxyClientMaxBodySize: MAX_DICTATION_UPLOAD_BYTES,
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
