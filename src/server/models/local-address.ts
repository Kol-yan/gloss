// Which addresses gloss may use for a model on the person's own computer or
// network. Pure functions: no configuration, no request.
import { isIP } from "node:net";

// Addresses Ollama and LM Studio listen on unless they are changed:
// https://docs.ollama.com/openai and
// https://lmstudio.ai/docs/developer/openai-compat (read 2026-12-23).
export const KNOWN_LOCAL_SERVERS = Object.freeze([
  Object.freeze({ name: "Ollama", address: "http://127.0.0.1:11434/v1" }),
  Object.freeze({ name: "LM Studio", address: "http://127.0.0.1:1234/v1" }),
]);

// True for loopback, private, link-local, shared, documentation, multicast and
// reserved addresses, in IPv4 and IPv6 (including IPv4-mapped forms).
export function isNonPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isNonPublicAddress(mapped[1]!);
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0);
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    const first = parseInt(lower.split(":")[0] || "0", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 ||
      lower.startsWith("2001:db8");
  }
  return true;
}

// Never a model server, whoever asks: link-local addresses (cloud machines
// publish their credentials there), "any" addresses, multicast, and IPv4
// written inside IPv6, which would hide one of these.
function isNeverAModelServer(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return a === 0 || a >= 224 || (a === 169 && b === 254);
  }
  if (isIP(address) !== 6) return true;
  const lower = address.toLowerCase();
  const first = parseInt(lower.split(":")[0] || "0", 16);
  return lower === "::" || lower.startsWith("::ffff:") || lower.startsWith("64:ff9b:") ||
    (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

// Plain http may only carry a person's text inside their own network.
export function isAllowedLocalIp(address: string, protocol: string): boolean {
  return !isNeverAModelServer(address) && (protocol === "https:" || isNonPublicAddress(address));
}

// The address in one canonical form, or null. A name is checked again when it
// is resolved, at the moment of the connection.
export function validateLocalAddress(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  const literal = host.replace(/^\[|\]$/g, "");
  if (isIP(literal) !== 0 && !isAllowedLocalIp(literal, url.protocol)) return null;
  return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
}
