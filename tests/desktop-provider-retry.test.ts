import { it, expect } from "vitest";
import { CHECK_RETRY_EVENT } from "../desktop/src/automatic-check";
import { macCheck } from "./helpers/mac-check-harness";

it("marks only the first outgoing batch as an explicit provider retry", async () => {
  const mac = macCheck();
  const text = Array.from({ length: 10 }, (_, index) => `We saw a page numbered ${index}.`).join(" ");
  await mac.field(text, { origin: "focus" });
  await mac.advance(100);
  await mac.emit(CHECK_RETRY_EVENT, { token: 5, retryProvider: true });
  await mac.advance(5000);
  expect(mac.paid().flatMap(({ sentences }) => sentences)).toHaveLength(10);
  expect(mac.paid().map(({ reason }) => reason)).toEqual(["user-retry", "retry"]);
  mac.stop();
});
