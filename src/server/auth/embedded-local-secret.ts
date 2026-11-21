import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const EMBEDDED_LOCAL_SECRET_ENV = "GLOSSY_EMBEDDED_LOCAL_SECRET";
export const EMBEDDED_LOCAL_SECRET_HEADER = "x-gloss-local-secret";
export const EMBEDDED_SESSION_HEADER = "x-gloss-session";

export function matchesEmbeddedLocalSecret(candidate: string | null): boolean {
  const expected = process.env[EMBEDDED_LOCAL_SECRET_ENV];
  if (!expected || expected.length < 16 || expected.length > 512) return false;

  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const candidateDigest = createHash("sha256").update(candidate ?? "", "utf8").digest();
  return timingSafeEqual(expectedDigest, candidateDigest) && candidate !== null;
}

export function embeddedLocalHealthProof(challenge: string | null): string | null {
  const secret = process.env[EMBEDDED_LOCAL_SECRET_ENV];
  if (!secret || !challenge || !/^[a-f\d]{64}$/i.test(challenge)) return null;
  return createHmac("sha256", secret).update(challenge, "utf8").digest("base64");
}
