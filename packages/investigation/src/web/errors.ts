import { ExperienceConflict } from "../memory/version.js";

/** A failure the client caused or can act on; its message is safe to show. */
export class WorkbenchError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Domain services report invalid input with plain `Error` messages, so those
 * stay 400 for compatibility. Programming errors and database failures are
 * server faults: they become 500 and their messages are never echoed back.
 */
export function classifyError(error: unknown): {
  status: number;
  internal: boolean;
} {
  if (error instanceof WorkbenchError)
    return { status: error.status, internal: false };
  if (error instanceof ExperienceConflict)
    return { status: 409, internal: false };
  if (
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    isDatabaseError(error) ||
    !(error instanceof Error)
  )
    return { status: 500, internal: true };
  return { status: 400, internal: false };
}

function isDatabaseError(error: unknown): boolean {
  return (
    error instanceof Error &&
    typeof (error as { severity?: unknown }).severity === "string" &&
    typeof (error as { code?: unknown }).code === "string"
  );
}
