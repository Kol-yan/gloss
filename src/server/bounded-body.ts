import { InvalidRequestError } from "./errors";

export class BodyTooLargeError extends Error {}

export const MAX_API_JSON_BODY_BYTES = 512 * 1024;

// Reads the request body into memory, giving up as soon as it exceeds the
// cap. A declared size is rejected before reading; the stream check also
// handles chunked bodies and clients that understate their size.
export async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) throw new InvalidRequestError();
    if (Number(declared) > maxBytes) throw new BodyTooLargeError();
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new BodyTooLargeError();
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function readBoundedText(
  request: Request,
  maxBytes = MAX_API_JSON_BODY_BYTES,
): Promise<string> {
  return new TextDecoder().decode(await readBoundedBody(request, maxBytes));
}

export async function readBoundedJson(
  request: Request,
  maxBytes = MAX_API_JSON_BODY_BYTES,
): Promise<unknown> {
  return JSON.parse(await readBoundedText(request, maxBytes));
}
