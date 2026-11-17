import { InvalidRequestError } from "../errors";
import { BodyTooLargeError, readBoundedBody } from "../bounded-body";

// Access endpoints accept only an empty object; credentials belong in the
// request-scoped header, never a JSON body that might be retained by tooling.
export async function requireEmptyAccessBody(request: Request): Promise<void> {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") throw new InvalidRequestError();
  let text: string;
  try {
    text = new TextDecoder().decode(await readBoundedBody(request, 512));
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    throw new InvalidRequestError();
  }
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || Array.isArray(value) || typeof value !== "object" || Object.keys(value).length) throw new InvalidRequestError();
  } catch {
    throw new InvalidRequestError();
  }
}

export async function parseGuestAccessBody(request: Request): Promise<{ turnstileToken?: string }> {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    throw new InvalidRequestError();
  }
  let text: string;
  try {
    text = new TextDecoder().decode(await readBoundedBody(request, 4096));
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    throw new InvalidRequestError();
  }
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || Array.isArray(value) || typeof value !== "object") {
      throw new InvalidRequestError();
    }
    const body = value as Record<string, unknown>;
    if (Object.keys(body).some((key) => key !== "turnstileToken")) {
      throw new InvalidRequestError();
    }
    if (body.turnstileToken === undefined) return {};
    if (typeof body.turnstileToken !== "string") throw new InvalidRequestError();
    const token = body.turnstileToken.trim();
    if (token.length < 1 || token.length > 2048) throw new InvalidRequestError();
    return { turnstileToken: token };
  } catch {
    throw new InvalidRequestError();
  }
}
