import { WordsQuery, WordsResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { InvalidRequestError } from "@/server/errors";
import { errorResponse, jsonOk } from "@/server/http";
import { listWords } from "@/server/learning/words";

export async function GET(request: Request) {
  try {
    const learner = await requireLearner();
    const query = WordsQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success) throw new InvalidRequestError();
    return jsonOk(WordsResponse.parse(listWords(learner, {}, query.data)));
  } catch (error) {
    return errorResponse(error);
  }
}
