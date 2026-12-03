export interface ValidationIssue {
  code: string;
  path?: string;
  message: string;
}
export const issueErrors = (issues: ValidationIssue[]): string[] => [
  ...new Set(
    issues.flatMap((i) =>
      i.message === i.code
        ? [i.code]
        : [i.code, `${i.path ?? "/"}: ${i.message}`],
    ),
  ),
];
/** Adapt older validators at one boundary; path text comes from the validator, not model values. */
export function validationIssues(
  errors: string[],
  code: string,
): ValidationIssue[] {
  return errors.map((message) => {
    const m = /^(\/[A-Za-z0-9_/-]*):\s*(.*)$/s.exec(message);
    return { code, ...(m ? { path: m[1], message: m[2] } : { message }) };
  });
}
export function validationResult(issues: ValidationIssue[]) {
  return { valid: issues.length === 0, issues, errors: issueErrors(issues) };
}
export class ReportValidationError extends Error {
  constructor(
    readonly issues: ValidationIssue[],
    readonly repairAttempted = false,
  ) {
    super(issueErrors(issues).join("; "));
  }
}
export interface ExecutionFailure {
  role: string;
  stage: "validation" | "execution" | "budget";
  repairAttempted: boolean;
  taskId?: string;
  issues: ValidationIssue[];
}
export function executionFailure(
  error: unknown,
  role: string,
  taskId?: string,
  unknown = false,
): ExecutionFailure {
  return {
    role,
    stage: unknown
      ? "budget"
      : error instanceof ReportValidationError
        ? "validation"
        : "execution",
    repairAttempted:
      error instanceof ReportValidationError && error.repairAttempted,
    ...(taskId ? { taskId } : {}),
    issues:
      error instanceof ReportValidationError
        ? error.issues
        : [
            {
              code: unknown ? "UNKNOWN_COST" : "EXECUTION_FAILED",
              message: unknown
                ? "存在未知费用，等待对账"
                : "执行未完成，请核对任务及会话记录",
            },
          ],
  };
}
/** Only trusted validation diagnostics cross the isolated process boundary; other errors stay generic. */
export function workerErrorPayload(error: unknown) {
  return {
    error: "Isolated context worker failed; inspect task and budget state",
    ...(error instanceof ReportValidationError
      ? {
          validation: {
            issues: error.issues,
            repairAttempted: error.repairAttempted,
          },
        }
      : {}),
  };
}
export function restoreWorkerError(
  payload: ReturnType<typeof workerErrorPayload>,
): Error {
  return payload.validation
    ? new ReportValidationError(
        payload.validation.issues,
        payload.validation.repairAttempted,
      )
    : new Error(
        "Isolated context worker failed; inspect task and budget state",
      );
}
