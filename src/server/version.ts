import packageJson from "../../package.json";
import type { MetaResponse } from "@/shared/contracts";

// The version of this server: the website's own number (see docs/releasing.md).
export const SERVER_VERSION: string = packageJson.version;

// The contract the Mac app and the browser extension are built against. Raise
// it only when a change breaks an endpoint they use: a new field or a new
// endpoint does not. Clients list the range they understand in
// extension/lib/compat.mjs and desktop/src-tauri/src/compat.rs.
export const GLOSS_API_VERSION = 1;

// The oldest client versions this server still works with.
export const MIN_CLIENT_VERSIONS = {
  desktop: "0.1.0-alpha.1",
  extension: "0.1.0-alpha.1",
} as const;

export function serverMeta(): MetaResponse {
  return { server: SERVER_VERSION, api: GLOSS_API_VERSION, minClient: { ...MIN_CLIENT_VERSIONS } };
}
