import { AppearanceBody } from "@/shared/contracts";
import { readAppearance, setAppearance } from "@/server/appearance";
import { requireLearner } from "@/server/auth/request";
import { readBoundedText } from "@/server/bounded-body";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { NotFoundError } from "@/server/errors";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";

// Light or dark is chosen in gloss for Mac. A website follows the browser.
async function requireMacEngine(): Promise<void> {
  await requireLearner();
  if (!isEmbeddedLocalModeActive(getConfig())) throw new NotFoundError();
}

export async function GET() {
  try {
    await requireMacEngine();
    return jsonOk({ appearance: readAppearance() });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    await requireMacEngine();
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return jsonError("invalid_request");
    }
    let input;
    try {
      input = AppearanceBody.parse(JSON.parse(await readBoundedText(request, 1024)));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    setAppearance(input.appearance);
    return jsonOk(input);
  } catch (error) {
    return errorResponse(error);
  }
}
