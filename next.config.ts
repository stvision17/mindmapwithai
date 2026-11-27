import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Export libraries run only on the server and are loaded from node_modules, not bundled.
  serverExternalPackages: ["pptxgenjs", "docx", "jszip"],
  // e2e builds into a separate dir so it never collides with a running dev/prod server.
  distDir: process.env.NEXT_DIST_DIR || ".next",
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
