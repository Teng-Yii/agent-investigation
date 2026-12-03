import { useEffect, useState } from "react";
import { api } from "../team/client.js";
import {
  errorMessage,
  scoped,
  sourcePath,
  type BasisRecord,
  type SourceEntry,
} from "./api.js";

type Selection = { sources: SourceEntry[]; basis: BasisRecord[] };
type InputScope = {
  projectId: string;
  environment: string;
  repositorySourceId?: string;
  useDefaults: boolean;
};

export function snapshotInputs(
  scope: InputScope,
  sources: SourceEntry[],
  basis: BasisRecord[],
  previous?: Selection,
) {
  const available = sources.filter(
    (row) => row.enabled && row.environment === scope.environment,
  );
  const applicable = basis.filter(
    (row) =>
      row.enabled &&
      row.projectId === scope.projectId &&
      row.environment === scope.environment,
  );
  const rules = applicable.filter((row) => row.kind === "procedure");
  const retain = <T extends { id: string; revision: number }>(
    available: T[],
    selected: T[],
  ) =>
    available.filter((row) =>
      selected.some(
        (item) => item.id === row.id && item.revision === row.revision,
      ),
    );
  const selectedSources = previous
    ? retain(available, previous.sources)
    : available.filter(
        (row) =>
          scope.useDefaults &&
          row.id === scope.repositorySourceId &&
          row.kind === "repository",
      );
  const selectedBasis = previous
    ? retain(applicable, previous.basis)
    : scope.useDefaults && rules.length <= 20
      ? rules
      : [];
  return {
    sources: selectedSources,
    basis: selectedBasis,
    ruleCount: rules.length,
    changed: Boolean(
      previous &&
        (previous.sources.length !== selectedSources.length ||
          previous.basis.length !== selectedBasis.length),
    ),
  };
}

function inputStatusMessage(
  environment: string,
  ready: boolean,
  error?: string,
  changed?: boolean,
) {
  if (!environment) return "请先填写调查环境。";
  if (error) return `项目资料读取失败：${error}`;
  if (!ready) return "正在核对本次读取和适用规则…";
  if (changed) return "已移除停用或修订过的条目，请重新核对本次选择。";
}

// Pin the visible revisions when opening a draft. Catalog refreshes may remove a
// stale selection, but adding a new source or rule always requires a new choice.
export function useDraftInputs(
  key: string,
  { projectId, environment, repositorySourceId, useDefaults }: InputScope,
) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    key: string;
    revision: number;
    data?: ReturnType<typeof snapshotInputs>;
    error?: string;
  }>();
  useEffect(() => {
    if (!key) return;
    let active = true;
    void Promise.all([
      api<SourceEntry[]>(sourcePath(projectId, environment)),
      api<BasisRecord[]>(`personal/basis?${scoped(projectId, environment)}`),
    ])
      .then(([sources, basis]) => {
        if (active)
          setState((previous) => ({
            key,
            revision,
            data: snapshotInputs(
              { projectId, environment, repositorySourceId, useDefaults },
              sources,
              basis,
              previous?.key === key ? previous.data : undefined,
            ),
          }));
      })
      .catch((error: unknown) => {
        if (active)
          setState((previous) => ({
            key,
            revision,
            error: errorMessage(error),
            data: previous?.key === key ? previous.data : undefined,
          }));
      });
    return () => {
      active = false;
    };
  }, [key, projectId, environment, repositorySourceId, useDefaults, revision]);
  const current = state?.key === key ? state : undefined;
  const update = (patch: Partial<Selection>) =>
    setState((previous) =>
      previous?.key === key && previous.data
        ? { ...previous, data: { ...previous.data, ...patch } }
        : previous,
    );
  const ready = Boolean(
    current?.data && current.revision === revision && !current.error,
  );
  return {
    ...current?.data,
    error: current?.error,
    ready,
    statusMessage: inputStatusMessage(
      environment,
      ready,
      current?.error,
      current?.data?.changed,
    ),
    refresh: () => setRevision((n) => n + 1),
    update,
  };
}
