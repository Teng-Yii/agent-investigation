import { withInvestigationKey } from "../../investigation/src/web/team/idempotency.ts";
import { startPolicy } from "../../investigation/src/web/personal/model-selection.tsx";
import { runPath } from "../../investigation/src/web/personal/api.ts";
import {
  matchesRecord,
  resolveWorkbenchLocation,
} from "../../investigation/src/web/personal/report-link.ts";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function bindingKey(origin, actor, session) {
  return "dsh-investigation:" + JSON.stringify([origin, actor, session]);
}
export function projectPreferenceKey(origin, actor) {
  return "dsh-investigation-project:" + JSON.stringify([origin, actor]);
}

export function initialProject(projects, remembered) {
  return (
    projects.find((p) => p.id === remembered)?.id ??
    (projects.length === 1 ? projects[0].id : "")
  );
}

export function readBinding(storage, key) {
  const item = storage.getItem(key);
  if (!item) return null;
  try {
    const { projectId, incidentId, runId } = JSON.parse(item);
    if ([projectId, incidentId, runId].every((id) => uuid.test(id))) {
      return { projectId, incidentId, runId };
    }
  } catch {
    // Discard malformed data written by another browser version.
  }
  return null;
}

export function workbenchUrl(origin, { projectId, incidentId, runId }) {
  if (
    !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin) ||
    ![projectId, incidentId, runId].every((id) => uuid.test(id))
  ) {
    throw Error("工作台记录地址无效。");
  }
  return origin + "/#investigation/" + [projectId, incidentId, runId].join("/");
}

export async function bindExisting(
  request,
  storage,
  key,
  origin,
  workspace,
  href,
) {
  const url = URL.parse(href.trim());
  if (
    !url ||
    url.origin !== new URL(origin).origin ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search
  )
    throw Error("请粘贴本机已登录工作台的完整调查报告链接。");
  const { projectId, selection, error } = resolveWorkbenchLocation(
    url.hash,
    workspace,
    null,
  );
  if (error || !selection?.runId) throw Error(error || "链接中缺少调查记录。");
  const item = await request("incidents/" + selection.incidentId);
  if (!matchesRecord(item, projectId, selection))
    throw Error("该报告与当前项目或调查记录不匹配。");
  if (pendingStart(storage, key)) throw Error("请先核对本会话上次提交的结果。");
  const record = {
    projectId,
    incidentId: selection.incidentId,
    runId: selection.runId,
  };
  storage.setItem(key, JSON.stringify(record));
  return record;
}

export function buildStart(form, identity, workspace) {
  if (!identity.modelEnabled || !["demo", "real"].includes(identity.modelMode))
    throw Error("模型未启用。可在工作台查看已有记录。");
  const project = workspace.projects.find((p) => p.id === form.projectId);
  if (!project || project.role === "viewer")
    throw Error("此项目没有调查权限。");
  const question = form.question.trim();
  if (!question || question.length > 8000)
    throw Error("请填写 1 至 8000 字的调查问题。");
  const { environment, version } = form;
  const startAt = Date.parse(form.timeStart);
  if (
    !environment.trim() ||
    !version.trim() ||
    !Number.isFinite(startAt) ||
    startAt > Date.now()
  )
    throw Error("请核对环境、版本与调查起始时间。");
  if (
    form.sources.length > 3 ||
    form.sources.some(
      (s) =>
        !s.enabled ||
        s.environment !== environment ||
        !Number.isSafeInteger(s.revision) ||
        s.revision < 1,
    )
  )
    throw Error("请重新选择本环境已启用的调查对象，最多三个。");
  const sourceBindings = form.sources
    .map(({ id, revision }) => ({ id, revision }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const basis = form.basis ?? [];
  if (
    !Array.isArray(basis) ||
    basis.length > 20 ||
    basis.some(
      (b) =>
        !uuid.test(b?.id) ||
        !Number.isSafeInteger(b.revision) ||
        b.revision < 1,
    ) ||
    new Set(basis.map((b) => b.id.toLowerCase())).size !== basis.length
  )
    throw Error("每次最多选择 20 条不同的项目背景和规则，请核对版本。");
  const policy = startPolicy(identity, workspace, form);
  return {
    draft: {
      projectId: project.id,
      question,
      environment: environment.trim(),
      version: version.trim(),
      timeStart: new Date(startAt).toISOString(),
    },
    investigation: {
      question,
      sourceBindings,
      sourceIds: sourceBindings.map((s) => s.id),
      materialIds: [],
      basis: basis.map(({ id, revision }) => ({ id, revision })),
      memoryEnabled: form.memoryEnabled ?? true,
      cooperationEnabled: form.cooperationEnabled ?? true,
      ...policy,
    },
  };
}

export function pendingStart(storage, key) {
  const raw = storage.getItem(key + ":pending");
  if (raw === null) return null;
  try {
    const { projectId, incidentId, requestKey } = JSON.parse(raw);
    if ([projectId, incidentId, requestKey].every((id) => uuid.test(id)))
      return { projectId, incidentId, requestKey };
  } catch {
    // An unreadable receipt must still require an explicit local reset.
  }
  return { unreadable: true };
}

export function abandonStart(storage, key, requestKey) {
  const marker = pendingStart(storage, key);
  if (marker && marker.requestKey === requestKey)
    storage.removeItem(key + ":pending");
}

function finishStart(storage, key, marker, runId) {
  if (!uuid.test(runId))
    throw Error("工作台未返回有效调查编号，请核对先前的提交。");
  if (pendingStart(storage, key)?.requestKey !== marker.requestKey) {
    const bound = readBinding(storage, key);
    if (bound?.runId === runId) return bound;
    throw Error("本会话的提交记录已更改，请重新打开调查助手。");
  }
  const record = {
    projectId: marker.projectId,
    incidentId: marker.incidentId,
    runId,
  };
  storage.setItem(key, JSON.stringify(record));
  abandonStart(storage, key, marker.requestKey);
  return record;
}

export async function reconcileStart(request, storage, key) {
  const marker = pendingStart(storage, key);
  if (!marker || marker.unreadable) return null;
  const item = await request("incidents/" + marker.incidentId);
  if (item.id !== marker.incidentId || item.project_id !== marker.projectId)
    throw Error("先前的提交与当前调查记录不匹配。");
  const run = item.investigations.find(
    (r) => r.requestKey === marker.requestKey,
  );
  return run ? finishStart(storage, key, marker, run.id) : null;
}

export async function startInvestigation(
  request,
  storage,
  key,
  { draft, investigation },
) {
  function ensureAvailable() {
    if (pendingStart(storage, key))
      throw Error("请先核对本会话上次提交的结果。");
  }
  ensureAvailable();
  return withInvestigationKey(
    key,
    "draft",
    draft,
    async (draftKey) => {
      const { id: incidentId } = await request("personal/drafts", {
        ...draft,
        requestKey: draftKey,
      });
      if (!uuid.test(incidentId)) throw Error("工作台未返回有效草稿编号。");
      const marker = {
        projectId: draft.projectId,
        incidentId,
        requestKey: crypto.randomUUID(),
      };
      const reserve = () => {
        ensureAvailable();
        storage.setItem(key + ":pending", JSON.stringify(marker));
      };
      if (globalThis.navigator?.locks)
        await globalThis.navigator.locks.request(key + ":start", reserve);
      else reserve();
      let response;
      try {
        response = await request("personal/investigations", {
          ...investigation,
          incidentId,
          requestKey: marker.requestKey,
        });
      } catch (error) {
        // The workbench rejects validation and source-version conflicts before creating a run.
        if (["INVALID_INPUT", "CONFLICT", "INVALID_STATE"].includes(error.code))
          abandonStart(storage, key, marker.requestKey);
        throw error;
      }
      return finishStart(storage, key, marker, response.id);
    },
    storage,
  );
}

export function continueInvestigation(
  request,
  storage,
  key,
  binding,
  revision,
  question,
) {
  const path = runPath(binding.incidentId, binding.runId) + "/continue";
  const input = {
    text: question.trim(),
    revision,
    materialIds: [],
    timeBudgetMs: 300000,
  };
  if (
    !input.text ||
    input.text.length > 8000 ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    throw Error("请核对追问和当前范围版本。");
  return withInvestigationKey(
    key,
    path,
    input,
    (requestKey) => request(path, { ...input, requestKey }),
    storage,
  );
}

// Authentication is shared by this plugin instance. Nothing in this store is sent to the DSH session.
export function createWorkbenchClient(call) {
  let current = null;
  let handle = null;
  let generation = 0;
  const listeners = new Set();
  function reset() {
    generation++;
    current = null;
    handle = null;
    for (const listener of listeners) listener();
  }
  async function rpc(method, input) {
    let response;
    try {
      response = await call("/api", "investigationWorkbench/" + method, {
        args: { input },
      });
    } catch {
      throw Error("与 DSH 主机的连接中断，请重试。");
    }
    if (!response?.ok)
      throw Object.assign(
        Error(response?.error?.message || "工作台请求失败。"),
        { code: response?.error?.code },
      );
    return response.value;
  }
  let connecting = null;
  async function connect(method, input) {
    const ticket = ++generation;
    const session = await rpc(method, input);
    if (session === null) return false;
    try {
      const identity = await rpc("request", {
        handle: session.handle,
        path: "me",
      });
      if (ticket !== generation) throw Error("登录状态已更改，请重新登录。");
      const request = async (path, data) => {
        if (handle !== session.handle) throw Error("请重新登录工作台。");
        try {
          const value = await rpc("request", {
            handle: session.handle,
            path,
            ...(data === undefined ? {} : { data }),
          });
          if (handle !== session.handle) throw Error("登录状态已更改。");
          return value;
        } catch (error) {
          if (error.code === "UNAUTHENTICATED" && handle === session.handle)
            reset();
          throw error;
        }
      };
      handle = session.handle;
      current = { origin: session.origin, identity, request };
      for (const listener of listeners) listener();
    } catch (error) {
      await rpc("logout", { handle: session.handle }).catch(() => {});
      throw error;
    }
    return true;
  }
  return {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connectLocal() {
      if (!connecting) {
        connecting = connect("connectLocal", {}).finally(() => {
          connecting = null;
        });
      }
      return connecting;
    },
    login(username, password) {
      return connect("login", { username, password });
    },
    async logout() {
      const previous = handle;
      reset();
      if (previous) await rpc("logout", { handle: previous });
    },
  };
}
