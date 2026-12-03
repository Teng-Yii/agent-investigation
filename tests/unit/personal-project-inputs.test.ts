import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DraftEditor } from "../../packages/investigation/src/web/personal/draft.js";
import { defaultScope } from "../../packages/investigation/src/web/personal/composer.js";
import { snapshotInputs } from "../../packages/investigation/src/web/personal/project-inputs.js";
import {
  ProjectResources,
  repositoryName,
} from "../../packages/investigation/src/web/personal/projects.js";
import {
  projectDisplayName,
  type BasisRecord,
  type SourceEntry,
} from "../../packages/investigation/src/web/personal/api.js";

const source: SourceEntry = {
  id: "repo",
  revision: 4,
  name: "仓库",
  kind: "repository",
  environment: "local",
  enabled: true,
  capabilities: { operation: "read" },
};
const rule: BasisRecord = {
  id: "r",
  revision: 2,
  name: "核对时间",
  environment: "local",
  projectId: "p",
  enabled: true,
  kind: "procedure",
  content: "使用日志时区",
};
describe("project draft inputs", () => {
  it("gives read-only members a way to inspect sources without starting an investigation", () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(DraftEditor, {
        project: { id: "p", name: "课堂", role: "viewer" },
        scope: defaultScope(),
        starting: false,
        draftCounter: 0,
        changeScope: noop,
        canWrite: false,
        canStart: false,
        modelEnabled: true,
        routeId: "",
        onRoute: noop,
        sources: [],
        basis: [],
        onConnections: noop,
        onRemoveSource: noop,
        onRemoveBasis: noop,
        onEvidence: noop,
        onSubmit: async () => {},
      }),
    );
    expect(html).toContain("查看项目读取来源");
    expect(html).not.toContain("开始调查");
  });
  it("keeps repository selection out of the project materials menu", () => {
    const menu = renderToStaticMarkup(
      createElement(ProjectResources, {
        projectName: "订单",
        environment: "local",
        onOpen: () => {},
        onClose: () => {},
      }),
    );
    expect(menu).not.toContain("调查对象");
    expect(menu).toContain("仓库外的背景与排查约定");
    expect(menu).toContain("项目记忆");
  });
  it("preselects only the primary enabled repository and enabled procedures in the exact scope", () => {
    const resources = snapshotInputs(
      {
        projectId: "p",
        environment: "local",
        repositorySourceId: "repo",
        useDefaults: true,
      },
      [
        source,
        { ...source, id: "other" },
        { ...source, id: "remote", environment: "dev" },
      ],
      [
        rule,
        { ...rule, id: "disabled", enabled: false },
        { ...rule, id: "ctx", kind: "context" },
        { ...rule, id: "wrong", projectId: "q" },
      ],
    );
    expect(resources.sources).toEqual([source]);
    expect(resources.basis).toEqual([rule]);
    expect(resources.ruleCount).toBe(1);
  });
  it("keeps saved drafts empty and never silently adopts newly added or revised resources on refresh", () => {
    const scope = {
      projectId: "p",
      environment: "local",
      repositorySourceId: "repo",
      useDefaults: false,
    };
    expect(snapshotInputs(scope, [source], [rule]).basis).toEqual([]);
    expect(snapshotInputs(scope, [source], [rule]).sources).toEqual([]);
    const previous = { sources: [source], basis: [rule] };
    const next = snapshotInputs(
      { ...scope, useDefaults: true },
      [{ ...source, revision: 5 }],
      [{ ...rule, id: "new" }],
      previous,
    );
    expect(next.sources).toEqual([]);
    expect(next.basis).toEqual([]);
    expect(next.changed).toBe(true);
    expect(
      snapshotInputs({ ...scope, useDefaults: true }, [source], [rule], {
        sources: [],
        basis: [],
      }).basis,
    ).toEqual([]);
  });
  it("leaves the choice explicit when enabled rules exceed the 20 material limit", () => {
    const rules = Array.from({ length: 21 }, (_, i) => ({
      ...rule,
      id: String(i),
    }));
    const selection = snapshotInputs(
      { projectId: "p", environment: "local", useDefaults: true },
      [],
      rules,
    );
    expect(selection.ruleCount).toBe(21);
    expect(selection.basis).toHaveLength(0);
  });
  it("infers a name from local folders or HTTPS git URLs and only aliases mapped legacy projects", () => {
    expect(repositoryName("/Users/me/projects/orders/")).toBe("orders");
    expect(repositoryName("https://example.org/me/orders.git")).toBe("orders");
    expect(
      projectDisplayName({
        id: "p",
        name: "个人工作区",
        role: "admin",
        isPersonalDefault: true,
      }),
    ).toBe("个人项目");
    expect(
      projectDisplayName({ id: "p", name: "个人工作区", role: "admin" }),
    ).toBe("个人工作区");
    expect(
      projectDisplayName({
        id: "p",
        name: "我自己的项目",
        role: "admin",
        isPersonalDefault: true,
      }),
    ).toBe("我自己的项目");
  });
});
