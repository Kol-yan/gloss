import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Expression } from "@/shared/contracts";
import { installAfterResponseForTests, type AfterResponseTask } from "@/server/after-response";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as captureRoute } from "@/app/api/expressions/capture/route";
import { chatReply, db, fetchMock, installApp, login, postJson } from "./helpers/app";

installApp();

const afterResponseTasks: AfterResponseTask[] = [];
beforeEach(() => {
  afterResponseTasks.length = 0;
  installAfterResponseForTests((task) => afterResponseTasks.push(task));
});
afterEach(() => installAfterResponseForTests());

async function captured(body: unknown): Promise<{ expression: Expression; created: boolean }> {
  const response = await postJson(captureRoute, body);
  expect(response.status).toBe(200);
  const json = await response.json();
  return { expression: Expression.parse(json.expression), created: json.created };
}

async function runAfterResponseTasks(): Promise<void> {
  while (afterResponseTasks.length) await afterResponseTasks.shift()?.();
}

function storedMeaning(learnerId: string, text: string): string {
  return (db().prepare("SELECT meaning FROM expressions WHERE learner_id = ? AND text = ?")
    .get(learnerId, text) as { meaning: string }).meaning;
}

describe("POST /api/expressions/capture and the Add a meaning form", () => {
  // The Add a meaning form can be open while the background meaning fill
  // finishes. Saving the learner's own words then must replace that earlier
  // meaning, not be silently dropped because a meaning already exists.
  it("replaces a meaning filled in earlier with the learner's text", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValue(chatReply({ meaning: "A happy chance discovery." }));

    const first = await captured({ text: "serendipity", sentence: "They met by serendipity." });
    expect(first.expression.meaning).toBe("");
    await runAfterResponseTasks();
    expect(storedMeaning(learner.id, "serendipity")).toBe("A happy chance discovery.");

    const typed = await captured({ text: "serendipity", meaning: "  Meeting someone by luck.  " });
    expect(typed.created).toBe(false);
    expect(typed.expression.meaning).toBe("Meeting someone by luck.");
    expect(storedMeaning(learner.id, "serendipity")).toBe("Meeting someone by luck.");
  });

  it("replaces a meaning the learner saved earlier when they type another one", async () => {
    const { learner } = login();

    await captured({ text: "reluctant", meaning: "Not willing." });
    const typed = await captured({ text: "reluctant", meaning: "Hesitant about doing something." });

    expect(typed.expression.meaning).toBe("Hesitant about doing something.");
    expect(storedMeaning(learner.id, "reluctant")).toBe("Hesitant about doing something.");
  });
});
