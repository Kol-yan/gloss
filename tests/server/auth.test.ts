import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createLocalSession } from "@/server/auth/local-session";
import {
  findLearnerBySessionToken,
  getSessionCookieName,
  requireLearnerFromToken,
  renewSessionExpiry,
  SESSION_TTL_MS,
} from "@/server/auth/sessions";
import { hashToken } from "@/server/auth/tokens";
import { learnerScope } from "@/server/db";
import { UnauthorizedError } from "@/server/errors";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

let temp: TempDb;
beforeAll(() => {
  temp = createTempDb();
});
afterAll(() => temp.cleanup());

const T0 = new Date("2026-11-02T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

const signIn = (now = T0) => createLocalSession({ db: temp.db, now });

describe("sessions", () => {
  it("stores only the hash of a session token", () => {
    const { sessionToken } = signIn();
    const dump = JSON.stringify(temp.db.prepare("SELECT * FROM sessions").all());
    expect(dump).not.toContain(sessionToken);
    expect(dump).toContain(hashToken(sessionToken));
    expect(sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("lasts 365 days and then stops resolving", () => {
    const { sessionToken, sessionExpiresAt } = signIn();
    expect(sessionExpiresAt.getTime() - T0.getTime()).toBe(SESSION_TTL_MS);
    expect(findLearnerBySessionToken(sessionToken, { db: temp.db, now: at(SESSION_TTL_MS - 1) }))
      .not.toBeNull();
    expect(findLearnerBySessionToken(sessionToken, { db: temp.db, now: at(SESSION_TTL_MS) }))
      .toBeNull();
    expect(() =>
      requireLearnerFromToken(sessionToken, { db: temp.db, now: at(SESSION_TTL_MS + 1) }),
    ).toThrow(UnauthorizedError);
  });

  it("slides a live session expiry forward by 365 days", () => {
    const { sessionToken } = signIn();
    const renewedAt = at(SESSION_TTL_MS / 2);
    const expiresAt = renewSessionExpiry(sessionToken, { db: temp.db, now: renewedAt });
    expect(expiresAt).toEqual(at(SESSION_TTL_MS * 1.5));
    expect(temp.db.prepare("SELECT expires_at FROM sessions WHERE token_hash = ?")
      .get(hashToken(sessionToken))).toEqual({ expires_at: expiresAt?.toISOString() });
    expect(findLearnerBySessionToken(sessionToken, { db: temp.db, now: at(SESSION_TTL_MS) }))
      .not.toBeNull();
    expect(renewSessionExpiry(sessionToken, { db: temp.db, now: at(SESSION_TTL_MS * 1.5) }))
      .toBeNull();
  });

  it("scopes development cookie names by the actual request port", () => {
    expect(getSessionCookieName(new Request("http://localhost:3741/api/me")))
      .toBe("glossy_session_3741");
    expect(getSessionCookieName(undefined, "localhost:4872"))
      .toBe("glossy_session_4872");
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(getSessionCookieName(new Request("http://localhost:3741/api/me")))
        .toBe("glossy_session");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects missing, malformed and unknown tokens", () => {
    for (const token of [undefined, null, "", "short", "y".repeat(43)]) {
      expect(() => requireLearnerFromToken(token, { db: temp.db, now: T0 })).toThrow(
        UnauthorizedError,
      );
    }
  });

  it("does not resolve a deleted learner", () => {
    const { sessionToken, learner } = signIn();
    temp.db.prepare("UPDATE learners SET deleted_at = ? WHERE id = ?").run(T0.toISOString(), learner.id);
    expect(findLearnerBySessionToken(sessionToken, { db: temp.db, now: T0 })).toBeNull();
  });

  it("removes expired sessions at the next sign-in", () => {
    const old = signIn();
    signIn(at(SESSION_TTL_MS + 1));
    expect(
      temp.db.prepare("SELECT 1 FROM sessions WHERE token_hash = ?").get(hashToken(old.sessionToken)),
    ).toBeUndefined();
  });
});

describe("learner isolation", () => {
  it("resolves each session to its own learner only", () => {
    const a = signIn();
    const b = signIn();
    expect(requireLearnerFromToken(a.sessionToken, { db: temp.db, now: T0 }).id).toBe(a.learner.id);
    expect(requireLearnerFromToken(b.sessionToken, { db: temp.db, now: T0 }).id).toBe(b.learner.id);
    expect(a.learner.id).not.toBe(b.learner.id);
  });

  it("learnerScope never returns another learner's rows", () => {
    const a = insertLearner(temp.db, "pilot", "A");
    const b = insertLearner(temp.db, "pilot", "B");
    const now = T0.toISOString();
    const addRun = (learner: string, request: string) =>
      temp.db
        .prepare(
          `INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
           VALUES (?, ?, ?, 'h', 1, 'p', 'm', 'ok', ?)`,
        )
        .run(`${learner}-${request}`, learner, request, now);
    addRun(a, "1");
    addRun(a, "2");
    addRun(b, "1");

    const scopeA = learnerScope(a, temp.db);
    const scopeB = learnerScope(b, temp.db);
    expect(scopeA.select("check_runs").map((r) => r.id).sort()).toEqual([`${a}-1`, `${a}-2`]);
    expect(scopeB.select("check_runs").map((r) => r.id)).toEqual([`${b}-1`]);
    expect(scopeA.count("check_runs")).toBe(2);

    // B's row is invisible to A even when asked for by id.
    expect(scopeA.selectOne("check_runs", { where: "id = :id", params: { id: `${b}-1` } }))
      .toBeUndefined();
    // A caller condition cannot widen the learner filter.
    expect(
      scopeA.select("check_runs", { where: "status = 'nope' OR 1 = 1" }).every((r) => r.learner_id === a),
    ).toBe(true);
    expect(scopeA.count("check_runs", { where: "1 = 1 OR 1 = 1" })).toBe(2);
  });

  it("learnerScope rejects unsafe input", () => {
    const scope = learnerScope("someone", temp.db);
    expect(() => scope.select("learners" as "check_runs")).toThrow(TypeError);
    expect(() => scope.select("check_runs", { orderBy: "id; DROP TABLE learners" })).toThrow(TypeError);
    expect(() => scope.select("check_runs", { params: { scope_learner_id: "other" } })).toThrow(TypeError);
    expect(() => learnerScope("", temp.db)).toThrow(TypeError);
  });
});
