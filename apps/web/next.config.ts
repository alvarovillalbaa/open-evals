import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@open-evals/core", "@open-evals/adapters", "@open-evals/db"],
  ...(process.env.OPEN_EVALS_WEB_STANDALONE === "1" ? {
    output: "standalone",
    outputFileTracingRoot: fileURLToPath(new URL("../..", import.meta.url)),
    // Next traces pnpm's hoisted semver link without its virtual-store target.
    outputFileTracingIncludes: {
      "/*": ["../../node_modules/.pnpm/semver@*/node_modules/semver/**/*"],
    },
  } : {}),
};

export default nextConfig;
