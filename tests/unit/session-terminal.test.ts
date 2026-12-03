import { test, expect } from "vitest";
import * as terminal from "../../packages/investigation/src/runtime/session-recovery";
const msg = (text: string) => ({
  type: "assistant/message",
  data: { message: { content: [{ type: "text", text }] } },
});
const end = (kind = "completed") => ({
  type: "turn/end",
  data: { reason: { kind } },
});
const read = (events: unknown[]) =>
  (terminal as any).readSessionTerminal(events);
test("one terminal selector keeps report text raw for caller validation", () => {
  expect(read([msg('{"scope":{"environment":"wrong"}}'), end()])).toEqual({
    state: "completed",
    text: '{"scope":{"environment":"wrong"}}',
  });
});
test("an open new turn cannot reuse an earlier completed output", () => {
  expect(
    read([msg("old"), end(), { type: "turn/start", data: {} }, msg("new")])
      .state,
  ).toBe("incomplete");
});
test("latest completed turn cannot borrow a previous turn message", () => {
  expect(
    read([msg("old"), end(), { type: "turn/start", data: {} }, end()]).state,
  ).toBe("incomplete");
});
test("truncation and absent completion are not report success", () => {
  expect(read([msg("partial"), end("max-tokens")])).toMatchObject({
    state: "incomplete",
    reason: "max-tokens",
  });
  expect(read([msg("text")]).state).toBe("incomplete");
  expect(read([msg("old"), end(), msg("outside turn")]).state).toBe(
    "incomplete",
  );
});
test("legacy event slices without turn/start still cannot reuse the prior turn", () => {
  expect(read([msg("old"), end(), end()]).state).toBe("incomplete");
});
