import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Export libraries run only on the server and are loaded from node_modules, not bundled.
  serverExternalPackages: ["pptxgenjs", "docx", "jszip", "pdfkit", "fontkit", "mammoth"],
  // e2e builds into a separate dir so it never collides with a running dev/prod server.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Clickjacking / sniffing / referrer hardening for every route (pages, API, uploads).
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      {
        // Config headers replace a route's own header of the same name, so uploaded images keep
        // their stricter route CSP (`default-src 'none'; sandbox; frame-ancestors 'none'`).
        source: "/((?!api/uploads/).*)",
        headers: [{ key: "Content-Security-Policy", value: "frame-ancestors 'none'" }],
      },
    ];
  },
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
