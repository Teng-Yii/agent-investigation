import { createJsonClient } from "../shared/request.js";
const client = createJsonClient("/api/team/");
export const setCsrf = client.setCsrf;
let localOwner: string | undefined;
let renewing: Promise<void> | undefined;
type SessionIdentity = { localPersonal?: boolean; user: User; csrf: string };
export function setTeamIdentity(identity: SessionIdentity | null) {
  localOwner = identity?.localPersonal ? identity.user.id : undefined;
  setCsrf(identity?.csrf ?? "");
}
async function reconnect(owner: string) {
  const { localPersonal } = await client.request<{ localPersonal: boolean }>(
    "local-session",
    { expectedOwner: owner },
  );
  if (!localPersonal) throw Error("工作台访问方式已更改，请刷新页面。");
  const identity = await client.request<SessionIdentity>("me");
  if (
    !identity.localPersonal ||
    identity.user.id !== owner ||
    owner !== localOwner
  )
    throw Error("工作台账号已更改，请刷新页面。");
  setCsrf(identity.csrf);
}
export async function api<T = unknown>(
  path: string,
  data?: unknown,
): Promise<T> {
  try {
    return await client.request<T>(path, data);
  } catch (error) {
    // The server marks only requests rejected before their business handler ran.
    if (
      !localOwner ||
      !(
        error instanceof Error &&
        "renewPersonalSession" in error &&
        error.renewPersonalSession
      )
    )
      throw error;
    renewing ??= reconnect(localOwner).finally(() => {
      renewing = undefined;
    });
    await renewing;
    return client.request<T>(path, data);
  }
}
export interface User {
  id: string;
  username: string;
  display_name: string;
  is_admin: boolean;
  disabled?: boolean;
}
export interface Project {
  id: string;
  name: string;
  role: string;
  repositorySourceId?: string;
  isPersonalDefault?: boolean;
}
export interface Action {
  id: string;
  title: string;
  kind: string;
  status: string;
  owner_name: string;
  result: string;
  evidence: string;
}
export interface Retrospective {
  created_at: string;
  scope_snapshot?: {
    environment: string;
    version: string;
    incidentRevision: number;
  } | null;
  investigation_id?: string | null;
  investigation_snapshot?: {
    status: string;
    scope: { environment: string; version: string };
  } | null;
  id: string;
  summary: string;
  cause_status: string;
  cause: string;
  lessons: string;
  revision: number;
}
export interface Incident {
  id: string;
  project_id: string;
  number: string;
  title: string;
  impact: string;
  service: string;
  environment: string;
  version: string;
  status: string;
  severity: string;
  revision: number;
  owner_id: string;
  owner_name: string;
  occurred_at: string;
  actions: Action[];
  retrospectives: Retrospective[];
  activities: {
    seq: string;
    actor_name: string;
    kind: string;
    detail: Record<string, unknown>;
    created_at: string;
  }[];
  materials: { id: string; name: string; source: string }[];
  investigations: {
    id: string;
    requestKey?: string | null;
    status: string;
    question: string;
    created_at: string;
  }[];
}
export const labels: Record<string, string> = {
  open: "待处理",
  in_progress: "处理中",
  verifying: "待验证",
  resolved: "已恢复",
  closed: "已关闭",
};
