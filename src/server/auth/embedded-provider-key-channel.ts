import { EMBEDDED_LOCAL_SECRET_HEADER, matchesEmbeddedLocalSecret } from "./embedded-local-secret";
import { getConfig, isEmbeddedLocalModeActive } from "../config";

export function embeddedProviderKeyChannelAuthorized(request: Request): boolean {
  if (!isEmbeddedLocalModeActive(getConfig())) return false;
  return matchesEmbeddedLocalSecret(request.headers.get(EMBEDDED_LOCAL_SECRET_HEADER));
}
