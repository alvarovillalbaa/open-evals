import { extname } from "node:path";

const root = new URL("../../", import.meta.url);
const sourceRoots = [
  "apps/cli/src/", "apps/web/app/api/v1/", "apps/web/lib/",
  "packages/adapters/src/", "packages/core/src/", "packages/db/src/", "packages/sdk/src/",
].map(path => new URL(path, root).href);

// The workspace bundler resolves extensionless TypeScript imports. Apply that
// convention to first-party fixture sources while leaving package resolution to Node.
export function resolveWorkspaceSource(specifier, parentURL) {
  if (!parentURL || !sourceRoots.some(directory => parentURL.startsWith(directory))
      || !(specifier.startsWith("./") || specifier.startsWith("../")) || extname(specifier)) {
    return undefined;
  }
  const resolved = new URL(specifier + ".ts", parentURL).href;
  return sourceRoots.some(directory => resolved.startsWith(directory)) ? resolved : undefined;
}
