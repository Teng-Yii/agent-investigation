import { test, expect } from "vitest";
import { DshInvestigationRunner } from "../../packages/investigation/src/runtime/investigation-runner";
import { IsolatedWorker } from "../../packages/investigation/src/runtime/isolated-worker";
test("late cancellation only cancels the recorded run, not a newer run", async () => {
  const runner = new DshInvestigationRunner(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const cancelled: string[] = [];
  for (const run of ["old", "new"])
    (runner as any).active.set(run, {
      investigationId: "inv",
      runId: run,
      handle: {
        agent: { cancel: () => cancelled.push(run), whenIdle: async () => {} },
      },
    });
  await runner.cancelInvestigation("inv", "old");
  expect(cancelled).toEqual(["old"]);
});
test("isolated worker ignores foreign investigation and old-run cancellation", async () => {
  const worker = new IsolatedWorker("/tmp/fixture", "/tmp/fixture", "unused");
  let closes = 0;
  (worker as any).binding = { id: "inv", runId: "new" };
  (worker as any).harness = {
    close: async () => {
      closes++;
    },
  };
  await worker.cancelInvestigation("foreign", "new");
  await worker.cancelInvestigation("inv", "old");
  expect(closes).toBe(0);
  await worker.cancelInvestigation("inv", "new");
  expect(closes).toBe(1);
});
