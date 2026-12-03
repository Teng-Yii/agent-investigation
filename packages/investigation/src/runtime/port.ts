export interface ModelSelection {
  provider: string;
  model: string;
  effort?: string;
}
export interface RuntimeEvent {
  eventId: string;
  sessionId: string;
  attemptId?: string;
  kind: string;
  payload: unknown;
}
