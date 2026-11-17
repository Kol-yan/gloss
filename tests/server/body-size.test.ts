import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as onboardingLevel } from "@/app/api/onboarding/level/route";
import { POST as onboardingWordCheck } from "@/app/api/onboarding/word-check/route";
import { POST as onboardingComplete } from "@/app/api/onboarding/complete/route";
import { POST as practiceAttempt } from "@/app/api/practice/attempts/[attemptId]/route";
import { POST as familiarity } from "@/app/api/practice/sessions/[sessionId]/familiarity/route";
import { POST as feedback } from "@/app/api/practice/sessions/[sessionId]/feedback/route";
import { POST as reactions } from "@/app/api/practice/sessions/[sessionId]/reactions/route";
import { POST as answers } from "@/app/api/practice/sessions/[sessionId]/answers/route";
import { POST as hint } from "@/app/api/practice/sessions/[sessionId]/hint/route";
import { POST as practiceSessions } from "@/app/api/practice/sessions/route";
import { POST as practiceTasks } from "@/app/api/practice/tasks/route";
import { POST as suggestion } from "@/app/api/suggestions/[id]/route";
import { POST as expressions } from "@/app/api/expressions/route";
import { POST as expressionsWriting } from "@/app/api/expressions/writing/route";
import { POST as expressionsCapture } from "@/app/api/expressions/capture/route";
import { POST as detect } from "@/app/api/detect/route";
import { POST as learning } from "@/app/api/learning/route";
import { POST as proofread } from "@/app/api/proofread/route";
import { POST as translationLanguage } from "@/app/api/settings/translation-language/route";
import { POST as speechStreamStart } from "@/app/api/speech/stream/route";
import { POST as speechStreamStop } from "@/app/api/speech/stream/[sessionId]/stop/route";
import { POST as accessGuest } from "@/app/api/access/guest/route";
import { POST as accessGuestDesktop } from "@/app/api/access/guest/desktop/route";
import { POST as accessByok } from "@/app/api/access/byok/route";
import { POST as accessSignout } from "@/app/api/access/signout/route";
import { installApp, login, session } from "./helpers/app";
import { getSessionCookieName } from "@/server/auth/sessions";

installApp();

const TOO_LARGE_MESSAGE = "Request body is too large.";
const OVERSIZE_BYTES = 2 * 1024 * 1024;
const CHUNK_BYTES = 16 * 1024;

function oversizeJson(): string {
  const padding = OVERSIZE_BYTES - 2;
  return `{${" ".repeat(padding)}}`;
}

function sameOrigin(extra: Record<string, string> = {}): Record<string, string> {
  const cookieName = getSessionCookieName(undefined, "localhost:3000");
  return {
    "content-type": "application/json",
    origin: "http://localhost:3000",
    host: "localhost:3000",
    "sec-fetch-site": "same-origin",
    ...(session.cookie ? { cookie: `${cookieName}=${encodeURIComponent(session.cookie)}` } : {}),
    ...extra,
  };
}

type Caller = (request: Request) => Promise<Response>;

function declaredRequest(url: string, headers: Record<string, string>): { request: Request; state: { pulls: number } } {
  const state = { pulls: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls += 1;
        controller.enqueue(new TextEncoder().encode(oversizeJson().slice(0, 1024)));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request(url, {
    method: "POST",
    headers: { ...headers, "content-length": String(OVERSIZE_BYTES) },
    body: stream as unknown as BodyInit,
    duplex: "half",
  } as RequestInit & { duplex: string });
  return { request, state };
}

function chunkedRequest(url: string, headers: Record<string, string>): { request: Request; state: { emitted: number; cancelled: boolean } } {
  const state = { emitted: 0, cancelled: false };
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const size = Math.min(CHUNK_BYTES, OVERSIZE_BYTES - sent);
        controller.enqueue(new Uint8Array(size).fill(97));
        sent += size;
        state.emitted += size;
        if (sent >= OVERSIZE_BYTES) controller.close();
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 } as QueuingStrategy<Uint8Array>,
  );
  const request = new Request(url, {
    method: "POST",
    headers,
    body: stream as unknown as BodyInit,
    duplex: "half",
  } as RequestInit & { duplex: string });
  return { request, state };
}

function smallRequest(url: string, headers: Record<string, string>): { request: Request; state: { emitted: number } } {
  const state = { emitted: 0 };
  const body = new TextEncoder().encode("{}");
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.emitted += body.byteLength;
        controller.enqueue(body);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request(url, {
    method: "POST",
    headers: { ...headers, "content-length": String(body.byteLength) },
    body: stream as unknown as BodyInit,
    duplex: "half",
  } as RequestInit & { duplex: string });
  return { request, state };
}

interface Case {
  name: string;
  url: string;
  call: Caller;
}

function learnerCases(): Case[] {
  const attempt = "00000000-0000-4000-8000-000000000001";
  const sess = "00000000-0000-4000-8000-000000000002";
  const sug = "00000000-0000-4000-8000-000000000003";
  return [
    { name: "POST /api/onboarding/level", url: "http://localhost:3000/api/onboarding/level", call: (r) => onboardingLevel(r) },
    { name: "POST /api/onboarding/word-check", url: "http://localhost:3000/api/onboarding/word-check", call: (r) => onboardingWordCheck(r) },
    { name: "POST /api/onboarding/complete", url: "http://localhost:3000/api/onboarding/complete", call: (r) => onboardingComplete(r) },
    {
      name: "POST /api/practice/attempts/[attemptId]",
      url: `http://localhost:3000/api/practice/attempts/${attempt}`,
      call: (r) => practiceAttempt(r, { params: Promise.resolve({ attemptId: attempt }) }),
    },
    {
      name: "POST /api/practice/sessions/[sessionId]/familiarity",
      url: `http://localhost:3000/api/practice/sessions/${sess}/familiarity`,
      call: (r) => familiarity(r, { params: Promise.resolve({ sessionId: sess }) }),
    },
    {
      name: "POST /api/practice/sessions/[sessionId]/feedback",
      url: `http://localhost:3000/api/practice/sessions/${sess}/feedback`,
      call: (r) => feedback(r, { params: Promise.resolve({ sessionId: sess }) }),
    },
    {
      name: "POST /api/practice/sessions/[sessionId]/reactions",
      url: `http://localhost:3000/api/practice/sessions/${sess}/reactions`,
      call: (r) => reactions(r, { params: Promise.resolve({ sessionId: sess }) }),
    },
    {
      name: "POST /api/practice/sessions/[sessionId]/answers",
      url: `http://localhost:3000/api/practice/sessions/${sess}/answers`,
      call: (r) => answers(r, { params: Promise.resolve({ sessionId: sess }) }),
    },
    {
      name: "POST /api/practice/sessions/[sessionId]/hint",
      url: `http://localhost:3000/api/practice/sessions/${sess}/hint`,
      call: (r) => hint(r, { params: Promise.resolve({ sessionId: sess }) }),
    },
    { name: "POST /api/practice/sessions", url: "http://localhost:3000/api/practice/sessions", call: (r) => practiceSessions(r) },
    { name: "POST /api/practice/tasks", url: "http://localhost:3000/api/practice/tasks", call: (r) => practiceTasks(r) },
    {
      name: "POST /api/suggestions/[id]",
      url: `http://localhost:3000/api/suggestions/${sug}`,
      call: (r) => suggestion(r, { params: Promise.resolve({ id: sug }) }),
    },
    { name: "POST /api/expressions", url: "http://localhost:3000/api/expressions", call: (r) => expressions(r) },
    { name: "POST /api/expressions/writing", url: "http://localhost:3000/api/expressions/writing", call: (r) => expressionsWriting(r) },
    { name: "POST /api/expressions/capture", url: "http://localhost:3000/api/expressions/capture", call: (r) => expressionsCapture(r) },
    { name: "POST /api/detect", url: "http://localhost:3000/api/detect", call: (r) => detect(r) },
    { name: "POST /api/learning", url: "http://localhost:3000/api/learning", call: (r) => learning(r) },
    { name: "POST /api/proofread", url: "http://localhost:3000/api/proofread", call: (r) => proofread(r) },
    {
      name: "POST /api/settings/translation-language",
      url: "http://localhost:3000/api/settings/translation-language",
      call: (r) => translationLanguage(r),
    },
    { name: "POST /api/speech/stream", url: "http://localhost:3000/api/speech/stream", call: (r) => speechStreamStart(r) },
    {
      name: "POST /api/speech/stream/[sessionId]/stop",
      url: `http://localhost:3000/api/speech/stream/${sess}/stop`,
      call: (r) => speechStreamStop(r, { params: Promise.resolve({ sessionId: sess }) }),
    },
  ];
}

function accessCases(): Case[] {
  return [
    { name: "POST /api/access/guest", url: "http://localhost:3000/api/access/guest", call: (r) => accessGuest(r) },
    {
      name: "POST /api/access/guest/desktop",
      url: "http://localhost:3000/api/access/guest/desktop",
      call: (r) => accessGuestDesktop(r),
    },
    { name: "POST /api/access/byok", url: "http://localhost:3000/api/access/byok", call: (r) => accessByok(r) },
    { name: "POST /api/access/signout", url: "http://localhost:3000/api/access/signout", call: (r) => accessSignout(r) },
  ];
}

async function expectTooLarge(response: Response): Promise<void> {
  expect(response.status).toBe(413);
  const body = await response.json();
  expect(body).toMatchObject({ error: { message: TOO_LARGE_MESSAGE } });
}

beforeEach(() => {
  session.cookie = undefined;
});

describe("request body size limits", () => {
  for (const c of learnerCases()) {
    describe(c.name, () => {
      it("accepts a small body without 413", async () => {
        login("judge");
        const { request, state } = smallRequest(c.url, sameOrigin());
        const response = await c.call(request);
        expect(response.status).not.toBe(413);
        expect(state.emitted).toBe(2);
      });

      it("rejects a declared oversize body without pulling the stream", async () => {
        login("judge");
        const { request, state } = declaredRequest(c.url, sameOrigin());
        const response = await c.call(request);
        expect(state.pulls).toBe(0);
        await expectTooLarge(response);
      });

      it("cancels an oversize chunked body early", async () => {
        login("judge");
        const { request, state } = chunkedRequest(c.url, sameOrigin());
        const response = await c.call(request);
        expect(state.emitted).toBeLessThan(OVERSIZE_BYTES);
        expect(state.cancelled).toBe(true);
        await expectTooLarge(response);
      });
    });
  }

  for (const c of accessCases()) {
    describe(c.name, () => {
      it("accepts a small body without 413", async () => {
        if (c.name.endsWith("/signout")) login("judge");
        const { request, state } = smallRequest(c.url, sameOrigin());
        const response = await c.call(request);
        expect(response.status).not.toBe(413);
        expect(state.emitted).toBe(2);
      });

      it("rejects a declared oversize body without pulling the stream", async () => {
        if (c.name.endsWith("/signout")) login("judge");
        const { request, state } = declaredRequest(c.url, sameOrigin());
        const response = await c.call(request);
        expect(state.pulls).toBe(0);
        await expectTooLarge(response);
      });

      it("cancels an oversize chunked body early", async () => {
        if (c.name.endsWith("/signout")) login("judge");
        const { request, state } = chunkedRequest(c.url, sameOrigin());
        const response = await c.call(request);
        expect(state.emitted).toBeLessThan(OVERSIZE_BYTES);
        expect(state.cancelled).toBe(true);
        await expectTooLarge(response);
      });
    });
  }

  it("uses a 2 MiB oversize fixture with 16 KiB chunks", () => {
    expect(oversizeJson().length).toBe(OVERSIZE_BYTES);
    expect(CHUNK_BYTES).toBe(16 * 1024);
  });
});
