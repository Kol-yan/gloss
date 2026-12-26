import { expect, it } from "vitest";
import { noticeForAnswerFailure } from "@/components/practice-session";
import { HELD_BACK_MESSAGE } from "@/shared/writing/secrets";

it("says why a practice answer with a key or a card number was not taken", () => {
  const failure = { ok: false as const, code: "invalid_request" as const, message: HELD_BACK_MESSAGE };
  expect(noticeForAnswerFailure(failure)).toBe(`${HELD_BACK_MESSAGE} Your answer is still here.`);
  expect(noticeForAnswerFailure({ ...failure, message: "That request was not valid." })).not.toContain("card number");
});
