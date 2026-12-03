import type { Pool } from "pg";
import type { InvestigationInput, Report } from "../investigation/types.js";
import type { DshInvestigationRunner } from "../runtime/investigation-runner.js";
import { TaskBoard } from "../tasks/board.js";
import { CooperativeRunner } from "../tasks/coordinator.js";
import { partialReport } from "../report/render.js";
import { routingReasons } from "./reasons.js";
import type { RoutingService } from "./service.js";
export class RoutedRunner {
  constructor(
    private readonly pool: Pool,
    private readonly routing: RoutingService,
    private readonly runtime: DshInvestigationRunner,
  ) {}
  async run(input: InvestigationInput): Promise<Report> {
    const decision = await this.routing.choose(input);
    if (!decision.selection)
      return partialReport(
        routingReasons[decision.reasonCode] ?? decision.reasonCode,
      );
    if (decision.action === "split")
      return new CooperativeRunner(
        this.pool,
        new TaskBoard(this.pool),
        async (worker) => {
          const d = await this.routing.choose(worker);
          return d.selection
            ? this.runtime.run(worker, d.selection)
            : partialReport(routingReasons[d.reasonCode] ?? d.reasonCode);
        },
        (id) => this.runtime.cancelTask(id),
        decision.parallelism ?? 2,
        true,
      ).run(input);
    return this.runtime.run(input, decision.selection);
  }
}
