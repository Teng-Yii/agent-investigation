import { describe, expect, it, vi } from "vitest";
import {
  bindingKey,
  initialProject,
  projectPreferenceKey,
  readBinding,
  buildStart,
  startInvestigation,
  pendingStart,
  reconcileStart,
  abandonStart,
  continueInvestigation,
  workbenchUrl,
  bindExisting,
  createWorkbenchClient,
} from "../../packages/dsh-investigation/src/workbench.js";

const project = "00000000-0000-4000-a000-000000000001";
const incident = "00000000-0000-4000-a000-000000000002";
const run = "00000000-0000-4000-a000-000000000003";
const source = "00000000-0000-4000-a000-000000000004";
const origin = "http://127.0.0.1:4388";
const binding = { projectId: project, incidentId: incident, runId: run };
function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k),
    data,
  };
}
const form = {
  projectId: project,
  environment: "dev",
  version: "v2",
  timeStart: "2026-01-01T09:45:00Z",
  question: "private incident question",
  sources: [
    {
      id: source,
      revision: 3,
      name: "Source",
      environment: "dev",
      enabled: true,
    },
  ],
  period: "",
  budgetYuan: "",
};
const demo = { modelEnabled: true, modelMode: "demo" };
const workspace = {
  demoPeriod: "my-demo",
  projects: [{ id: project, role: "editor" }],
};
describe("DSH conversation workbench", () => {
  it("restores an explicit project only for the same address and actor or a sole accessible project", () => {
    const store = memoryStorage(),
      key = projectPreferenceKey(origin, "actor");
    const projects = [{ id: project }, { id: incident }];
    expect(initialProject(projects, store.getItem(key))).toBe("");
    store.setItem(key, incident);
    expect(initialProject(projects, store.getItem(key))).toBe(incident);
    expect(
      initialProject(
        projects,
        store.getItem(projectPreferenceKey(origin, "other")),
      ),
    ).toBe("");
    expect(
      initialProject(
        projects,
        store.getItem(projectPreferenceKey("http://127.0.0.1:4331", "actor")),
      ),
    ).toBe("");
    expect(
      initialProject([{ id: project }, { id: run }], store.getItem(key)),
    ).toBe("");
    expect(initialProject([{ id: project }], store.getItem(key))).toBe(project);
  });
  it("submits only the selected project background/rule versions", () => {
    const basis = [{ id: source, revision: 2 }];
    expect(
      buildStart({ ...form, basis }, demo, workspace).investigation.basis,
    ).toEqual(basis);
    expect(() =>
      buildStart(
        { ...form, basis: Array.from({ length: 21 }, () => basis[0]) },
        demo,
        workspace,
      ),
    ).toThrow(/20/);
  });
  it("uses only an enabled installer route and leaves currency and limits to the server", () => {
    const options = {
      ...workspace,
      modelCatalog: {
        defaultId: "team-gpt",
        routes: [
          { id: "team-gpt", available: true },
          { id: "team-qwen", available: true },
          { id: "offline", available: false, reason: "凭据未配置" },
        ],
      },
    };
    const identity = { modelEnabled: true, modelMode: "real" };
    const result = buildStart(
      { ...form, period: "override", budgetYuan: "99" },
      identity,
      options,
    );
    expect(result.investigation.routeId).toBe("team-gpt");
    expect(result.investigation).not.toHaveProperty("period");
    expect(result.investigation).not.toHaveProperty("budgetUnits");
    expect(
      buildStart({ ...form, routeId: "team-qwen" }, identity, options)
        .investigation.routeId,
    ).toBe("team-qwen");
    expect(() =>
      buildStart({ ...form, routeId: "offline" }, identity, options),
    ).toThrow("凭据未配置");
    expect(() =>
      buildStart({ ...form, routeId: "other" }, identity, options),
    ).toThrow();
  });
  it("binds a pasted authorized report or citation only after verifying its incident and run", async () => {
    const store = memoryStorage();
    const key = bindingKey(origin, "actor", "session");
    const href = workbenchUrl(origin, binding);
    const rpc = vi.fn().mockResolvedValue({
      id: incident,
      project_id: project,
      investigations: [{ id: run }],
    });
    for (const bad of [
      href.replace(origin, "http://127.0.0.1:9999"),
      href.replace("://", "://me@"),
      href + "?scope=1&next=anything",
      origin + "/other" + href.slice(origin.length),
    ]) {
      await expect(
        bindExisting(rpc, store, key, origin, workspace, bad),
      ).rejects.toThrow();
    }
    await expect(
      bindExisting(
        rpc,
        store,
        key,
        origin,
        { ...workspace, projects: [] },
        href,
      ),
    ).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
    for (const invalid of [
      { id: incident, project_id: run, investigations: [{ id: run }] },
      { id: incident, project_id: project, investigations: [] },
    ]) {
      rpc.mockResolvedValueOnce(invalid);
      await expect(
        bindExisting(rpc, store, key, origin, workspace, href),
      ).rejects.toThrow();
      expect(store.getItem(key)).toBeNull();
    }
    expect(
      await bindExisting(
        rpc,
        store,
        key,
        origin,
        workspace,
        href + "?scope=2&fact=0&ref=1",
      ),
    ).toEqual(binding);
    expect(rpc).toHaveBeenLastCalledWith("incidents/" + incident);
    expect(readBinding(store, key)).toEqual(binding);
  });
  it("restores only record IDs for the same actor, host and session", () => {
    const store = memoryStorage();
    const key = bindingKey(origin, "user-a", "chat");
    store.setItem(key, JSON.stringify(binding));
    expect(readBinding(store, key)).toEqual(binding);
    for (const other of [
      bindingKey(origin, "user-b", "chat"),
      bindingKey(origin, "user-a", "chat2"),
      bindingKey("http://127.0.0.1:4321", "user-a", "chat"),
    ])
      expect(readBinding(store, other)).toBeNull();
    expect(workbenchUrl(origin, binding)).toBe(
      origin + "/#investigation/" + [project, incident, run].join("/"),
    );
    store.setItem(key, JSON.stringify({ ...binding, runId: "../../me" }));
    expect(readBinding(store, key)).toBeNull();
  });
  it("pins source revisions and enforces real-mode budget before draft creation", () => {
    const { draft, investigation } = buildStart(form, demo, workspace);
    expect(draft).toMatchObject({
      question: form.question,
      timeStart: "2026-01-01T09:45:00.000Z",
    });
    expect(investigation).toMatchObject({
      sourceIds: [source],
      sourceBindings: [{ id: source, revision: 3 }],
      period: "my-demo",
      budgetUnits: "1000000",
      memoryEnabled: true,
      cooperationEnabled: true,
    });
    expect(
      buildStart(
        { ...form, memoryEnabled: false, cooperationEnabled: false },
        demo,
        workspace,
      ).investigation,
    ).toMatchObject({ memoryEnabled: false, cooperationEnabled: false });
    expect(
      buildStart({ ...form, question: "问".repeat(8000) }, demo, workspace)
        .draft.question.length,
    ).toBe(8000);
    expect(() =>
      buildStart({ ...form, question: "问".repeat(8001) }, demo, workspace),
    ).toThrow();
    const real = { modelEnabled: true, modelMode: "real" };
    expect(() => buildStart(form, real, workspace)).toThrow();
    expect(() =>
      buildStart(
        { ...form, period: "approved", budgetYuan: "0" },
        real,
        workspace,
      ),
    ).toThrow();
    expect(
      buildStart(
        { ...form, period: "approved", budgetYuan: "0.01" },
        real,
        workspace,
      ).investigation,
    ).toMatchObject({ period: "approved", budgetUnits: "10000" });
    expect(() =>
      buildStart(form, { modelEnabled: false, modelMode: "manual" }, workspace),
    ).toThrow();
    expect(() =>
      buildStart({ ...form, environment: "prod" }, demo, workspace),
    ).toThrow();
    expect(() =>
      buildStart(form, demo, {
        ...workspace,
        projects: [{ id: project, role: "viewer" }],
      }),
    ).toThrow();
  });
  it("recovers a committed run after losing its response and reloading without resubmitting or storing the question", async () => {
    const store = memoryStorage(),
      key = bindingKey(origin, "actor", "session");
    const submit = vi
      .fn()
      .mockResolvedValueOnce({ id: incident })
      .mockRejectedValueOnce(Error("disconnected"));
    await expect(
      startInvestigation(submit, store, key, buildStart(form, demo, workspace)),
    ).rejects.toThrow();
    const requestKey = submit.mock.calls[1][1].requestKey;
    expect([...store.data].flat().join(" ")).not.toContain(form.question);
    expect(pendingStart(store, key)).toEqual({
      projectId: project,
      incidentId: incident,
      requestKey,
    });
    const changed = buildStart(
      { ...form, timeStart: "2026-01-02T09:45:00Z" },
      demo,
      workspace,
    );
    const rpc = vi.fn();
    await expect(
      startInvestigation(rpc, store, key, changed),
    ).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({
      id: incident,
      project_id: project,
      investigations: [{ id: run }],
    });
    expect(await reconcileStart(rpc, store, key)).toBeNull();
    expect(pendingStart(store, key)).not.toBeNull();
    rpc.mockResolvedValueOnce({
      id: incident,
      project_id: project,
      investigations: [
        { id: source, requestKey: "someone-else" },
        { id: run, requestKey },
      ],
    });
    expect(await reconcileStart(rpc, store, key)).toEqual(binding);
    expect(rpc.mock.calls).toEqual([
      ["incidents/" + incident],
      ["incidents/" + incident],
    ]);
    expect(pendingStart(store, key)).toBeNull();
    expect(readBinding(store, key)).toEqual(binding);
  });
  it("releases a definite validation refusal, and requires explicit abandonment of an unknown submission", async () => {
    const store = memoryStorage(),
      key = bindingKey(origin, "actor", "session");
    const request = vi
      .fn()
      .mockResolvedValueOnce({ id: incident })
      .mockRejectedValueOnce(
        Object.assign(Error("source changed"), { code: "CONFLICT" }),
      )
      .mockResolvedValueOnce({ id: incident })
      .mockRejectedValueOnce(Error("lost"));
    const input = buildStart(form, demo, workspace);
    await expect(
      startInvestigation(request, store, key, input),
    ).rejects.toThrow("source changed");
    expect(pendingStart(store, key)).toBeNull();
    await expect(
      startInvestigation(request, store, key, input),
    ).rejects.toThrow("lost");
    const marker = pendingStart(store, key);
    expect(marker).not.toBeNull();
    abandonStart(store, key, marker.requestKey);
    expect(pendingStart(store, key)).toBeNull();
  });
  it("continues the bound record on the displayed revision using its existing scope and budget", async () => {
    const store = memoryStorage(),
      key = bindingKey(origin, "actor", "session");
    const rpc = vi
      .fn()
      .mockRejectedValueOnce(Error("retry"))
      .mockResolvedValueOnce({});
    const args = [rpc, store, key, binding, 4, "follow up"] as const;
    await expect(continueInvestigation(...args)).rejects.toThrow();
    await continueInvestigation(...args);
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1]);
    expect(rpc.mock.calls[1]).toEqual([
      `incidents/${incident}/investigations/${run}/continue`,
      {
        requestKey: expect.any(String),
        revision: 4,
        text: "follow up",
        materialIds: [],
        timeBudgetMs: 300000,
      },
    ]);
  });
  it("reads identity through the signed-in handle and drops expired auth", async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: { handle: "opaque", origin } })
      .mockResolvedValueOnce({
        ok: true,
        value: { user: { id: "actor" }, ...demo },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "UNAUTHENTICATED", message: "请重新登录" },
      });
    const client = createWorkbenchClient(call);
    await client.login("account", "password");
    expect(call.mock.calls[0]).toEqual([
      "/api",
      "investigationWorkbench/login",
      { args: { input: { username: "account", password: "password" } } },
    ]);
    expect(call.mock.calls[1][2].args.input).toEqual({
      handle: "opaque",
      path: "me",
    });
    const auth = client.snapshot();
    expect(auth).toMatchObject({ origin, identity: { user: { id: "actor" } } });
    await expect(auth.request("personal/workspace", {})).rejects.toThrow();
    expect(client.snapshot()).toBeNull();
  });
});
