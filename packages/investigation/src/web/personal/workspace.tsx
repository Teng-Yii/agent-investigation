import { useCallback, useEffect, useState, useRef } from "react";
import { api, setCsrf, type Incident, type Project } from "../team/client.js";
import {
  errorMessage,
  modelLabel,
  projectDisplayName,
  type BasisRecord,
  type HistoryRow,
  type Identity,
  type SourceEntry,
  type WorkspaceData,
} from "./api.js";
import {
  DraftEditContext,
  defaultScope,
  startNewInvestigation,
  type Preferences,
  type ScopeDraft,
} from "./composer.js";
import { ConnectionsDialog } from "./connections.js";
import { DraftEditor, SavedDraft } from "./draft.js";
import {
  EvidencePanel,
  type EvidenceOpen,
  type PendingMaterial,
} from "./evidence.js";
import { Icon, useResource } from "./primitives.js";
import { matchesRecord } from "./report-link.js";
import {
  useReportHistory,
  useWorkspaceLocation,
  useDraftLeaveGuard,
} from "./workbench-navigation.js";
import { BasisDialog, MemoryDialog } from "./resources.js";
import { SettingsDialog } from "./settings.js";
import { ModelSetupDialog } from "./model-setup.js";
import {
  CreateProjectDialog,
  ProjectChooser,
  ProjectNavigation,
  ProjectResources,
} from "./projects.js";
import { useDraftInputs } from "./project-inputs.js";
import { EmptyModelSetup } from "./model-selection.js";
import { GlobalMemoryDialog } from "./global-memory.js";
import { Thread } from "./thread.js";

type DialogKind =
  | "settings"
  | "create-project"
  | "project-resources"
  | "global-memory"
  | "connections"
  | "basis"
  | "memory"
  | "model-setup";

export function PersonalWorkspace({
  identity,
  onLogout,
}: {
  identity: Identity;
  onLogout: () => Promise<void>;
}) {
  const [boot, setBoot] = useState<{
    workspace?: WorkspaceData;
    error?: string;
  }>();
  const [attempt, setAttempt] = useState(0);
  const [updatedIdentity, setUpdatedIdentity] = useState<Identity>();
  const { navigation, allowNavigation } = useReportHistory();
  useEffect(() => {
    let active = true;
    void api<WorkspaceData>("personal/workspace", {})
      .then((workspace) => {
        if (active) setBoot({ workspace });
      })
      .catch((e: unknown) => {
        if (active) setBoot({ error: errorMessage(e) });
      });
    return () => {
      active = false;
    };
  }, [attempt]);
  if (boot?.workspace)
    return (
      <Workbench
        key={navigation}
        allowNavigation={allowNavigation}
        onCreated={(project) =>
          setBoot((current) =>
            current?.workspace
              ? {
                  workspace: {
                    ...current.workspace,
                    projects: [
                      ...current.workspace.projects.filter(
                        (p) => p.id !== project.id,
                      ),
                      project,
                    ],
                  },
                }
              : current,
          )
        }
        identity={updatedIdentity ?? identity}
        workspace={boot.workspace}
        onRefreshModel={async () => {
          const account = await api<Identity>("me");
          if (account.user.id !== identity.user.id)
            throw Error("工作台身份已更改。");
          setCsrf(account.csrf);
          const data = await api<WorkspaceData>("personal/workspace", {});
          const route = data.modelCatalog?.routes.find(
            (r) => r.id === data.modelCatalog?.defaultId,
          );
          if (!route) return;
          setUpdatedIdentity(account);
          setBoot({ workspace: data });
          return {
            label: route.label,
            available: account.modelEnabled && route.available,
            reason: route.reason,
          };
        }}
        onLogout={onLogout}
      />
    );
  return (
    <main className="workspace-loading">
      <span className="brand-mark">
        <Icon name="mark" />
      </span>
      <h1>个人调查</h1>
      {boot?.error ? (
        <>
          <p role="alert" className="form-error">
            {boot.error}
          </p>
          <button
            className="primary"
            onClick={() => {
              setBoot(undefined);
              setAttempt((n) => n + 1);
            }}
          >
            重试
          </button>
        </>
      ) : (
        <p role="status" className="helper">
          正在加载项目…
        </p>
      )}
    </main>
  );
}

function Workbench({
  identity,
  workspace,
  onCreated,
  allowNavigation,
  onRefreshModel,
  onLogout,
}: {
  identity: Identity;
  workspace: WorkspaceData;
  onCreated: (project: Project) => void;
  allowNavigation: React.RefObject<() => boolean>;
  onRefreshModel: React.ComponentProps<typeof ModelSetupDialog>["onRefresh"];
  onLogout: () => Promise<void>;
}) {
  const { view, navigate, rememberProject } = useWorkspaceLocation(
    identity.user.id,
    workspace,
  );
  const { projectId, selection } = view;
  const [draftCounter, setDraftCounter] = useState(0);
  const [scope, setScope] = useState(defaultScope);
  const [preferences, setPreferences] = useState<Preferences>({
    memoryEnabled: true,
    cooperationEnabled: true,
    routeId: workspace.modelCatalog?.defaultId ?? "",
    period: "",
    budgetYuan: "",
  });
  const [historyReload, setHistoryReload] = useState(0);
  const [incidentReload, setIncidentReload] = useState(0);
  const [memoryReload, setMemoryReload] = useState(0);
  const [dialog, setDialog] = useState<DialogKind>();
  const [menu, setMenu] = useState(false);
  const [narrow, setNarrow] = useState(
    () => matchMedia("(max-width:800px)").matches,
  );
  const [openEvidence, setEvidence] = useState<EvidenceOpen>();
  const [expanded, setExpanded] = useState(
    () => new Set(projectId ? [projectId] : []),
  );
  const [automaticInputs, setAutomaticInputs] = useState(true);
  const [manualCount, setManualCount] = useState(0);
  const [starting, setStarting] = useState(false);
  const {
    setComposerDirty,
    markDetailsEdited,
    clearChanges,
    confirmLeave,
    canLeaveDraft,
  } = useDraftLeaveGuard(allowNavigation, starting);
  const content = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const restoreTrigger = useRef(false);
  const record = useResource<Incident>(
    selection ? `incidents/${selection.incidentId}` : null,
    incidentReload,
  );
  const incident =
    record?.value &&
    selection &&
    !matchesRecord(record.value, projectId, selection)
      ? { value: undefined, error: "调查报告与链接中的项目或记录不匹配。" }
      : record;
  const evidence = selection && !incident?.value ? undefined : openEvidence;
  const project = workspace.projects.find(({ id }) => id === projectId);
  const canWrite = Boolean(project && project.role !== "viewer");
  const environment = selection
    ? incident?.value?.environment
    : scope.environment.trim();
  const refreshHistory = useCallback(() => setHistoryReload((n) => n + 1), []);
  const refreshRecord = useCallback(() => {
    setIncidentReload((n) => n + 1);
    refreshHistory();
  }, [refreshHistory]);
  const savedDraft =
    selection?.isDraft &&
    incident?.value &&
    !incident.value.investigations.length
      ? incident.value
      : undefined;
  const editing = Boolean(
    (!selection || savedDraft) && canWrite && !view.error && environment,
  );
  const inputs = useDraftInputs(
    editing
      ? JSON.stringify([
          projectId,
          environment,
          selection?.incidentId,
          draftCounter,
        ])
      : "",
    {
      projectId,
      environment: environment ?? "",
      repositorySourceId: project?.repositorySourceId,
      useDefaults: !selection && automaticInputs,
    },
  );
  const sources = inputs.sources ?? [];
  const basis = inputs.basis ?? [];
  const chooseSources = (sources: SourceEntry[]) => {
    markDetailsEdited();
    inputs.update({ sources });
  };
  const chooseBasis = (basis: BasisRecord[]) => {
    markDetailsEdited();
    inputs.update({ basis });
  };
  const close = () => {
    if (editing && (dialog === "basis" || dialog === "connections"))
      inputs.refresh();
    setDialog(undefined);
  };
  const open = (kind: DialogKind) => {
    if (menu) restoreTrigger.current = true;
    setDialog(kind);
    setMenu(false);
  };

  useEffect(() => {
    const query = matchMedia("(max-width:800px)");
    const measure = () => {
      setNarrow(query.matches);
      if (!query.matches) setMenu(false);
    };
    query.addEventListener("change", measure);
    return () => query.removeEventListener("change", measure);
  }, []);
  useEffect(() => {
    if (narrow && menu) sidebar.current?.focus();
    if (!menu && !dialog && restoreTrigger.current) {
      restoreTrigger.current = false;
      if (narrow) menuTrigger.current?.focus();
    }
  }, [narrow, menu, dialog]);
  const hideMenu = () => {
    restoreTrigger.current = true;
    setMenu(false);
  };
  const showEvidence = (target?: EvidenceOpen) => {
    if (selection?.citation)
      navigate(projectId, { ...selection, citation: undefined });
    setEvidence(target);
  };
  const resetDraft = () => {
    setScope(defaultScope());
    clearChanges();
    setAutomaticInputs(true);
    setManualCount(0);
    setDraftCounter((n) => n + 1);
    setEvidence(undefined);
    if (menu) hideMenu();
    if (content.current) content.current.scrollTop = 0;
  };
  const enterProject = (id: string) => {
    resetDraft();
    setExpanded((previous) => new Set(previous).add(id));
    navigate(id);
    if (id) rememberProject(id);
  };
  const newInvestigation = (id = projectId) => {
    if (canLeaveDraft()) enterProject(id);
  };
  const selectRecord = (
    idOfProject: string,
    { id, question, title, investigation_id, is_draft }: HistoryRow,
  ) => {
    if (!canLeaveDraft()) return;
    resetDraft();
    rememberProject(idOfProject);
    navigate(idOfProject, {
      incidentId: id,
      title: question ?? title,
      runId: investigation_id ?? undefined,
      isDraft: is_draft && !investigation_id,
    });
  };
  const changeScope = (next: ScopeDraft) => {
    if (starting) return;
    markDetailsEdited();
    setAutomaticInputs(false);
    inputs.update({ basis: [], sources: [] });
    setScope(next);
  };
  const mode = modelLabel(identity);
  const selectedTitle =
    incident?.value?.investigations.find(({ id }) => id === selection?.runId)
      ?.question ??
    selection?.title ??
    (view.error ? "调查报告" : "新调查");
  const availableResources = Boolean(!view.error && projectId && environment);
  const routeId =
    preferences.routeId || workspace.modelCatalog?.defaultId || "";
  const onSetup =
    identity.canSetupModel &&
    identity.user.is_admin &&
    !workspace.modelCatalog?.routes.length
      ? () => open("model-setup")
      : undefined;
  const canStart =
    identity.modelEnabled &&
    (workspace.modelCatalog
      ? workspace.modelCatalog.routes.some(
          (r) => r.id === routeId && r.available,
        )
      : identity.modelMode === "real" || Boolean(workspace.demoPeriod));
  const selectResources = editing && inputs.ready && !starting;
  const draftActions = {
    canWrite,
    canStart,
    inputsReady: inputs.ready,
    availableRules: inputs.ruleCount,
    resourceStatus: inputs.statusMessage,
    onRetryInputs: inputs.error ? inputs.refresh : undefined,
    onMaterialCount: setManualCount,
    onEdited: markDetailsEdited,
    modelEnabled: identity.modelEnabled,
    catalog: workspace.modelCatalog,
    routeId,
    onRoute: (routeId: string) => setPreferences((p) => ({ ...p, routeId })),
    onSetup,
    installer: identity.user.is_admin,
    sources,
    basis,
    onEvidence: showEvidence,
    onConnections:
      availableResources && !starting ? () => open("connections") : undefined,
    onBasis: selectResources ? () => open("basis") : undefined,
    onRemoveSource: (id: string) =>
      chooseSources(sources.filter((row) => row.id !== id)),
    onRemoveBasis: (id: string) =>
      chooseBasis(basis.filter((row) => row.id !== id)),
    onSubmit: async (
      question: string,
      pending: PendingMaterial[],
      saved: Map<string, string>,
      existing?: { incidentId: string; materialIds: string[] },
    ) => {
      if (!inputs.ready) throw Error("请先核对项目资料后开始调查。");
      setStarting(true);
      const draftAddress = window.location.href;
      try {
        const result = await startNewInvestigation({
          identity,
          workspace,
          projectId,
          scope:
            existing && savedDraft
              ? {
                  environment: savedDraft.environment,
                  version: savedDraft.version,
                  timeStart: savedDraft.occurred_at,
                }
              : scope,
          question,
          pending,
          saved,
          sources,
          basis,
          preferences,
          existing,
        });
        if (!content.current || window.location.href !== draftAddress) return;
        clearChanges();
        navigate(projectId, { ...result, title: question });
        setEvidence(undefined);
        refreshRecord();
        if (content.current) content.current.scrollTop = 0;
      } catch (error) {
        refreshHistory();
        throw error;
      } finally {
        setStarting(false);
      }
    },
  };
  return (
    <DraftEditContext.Provider value={setComposerDirty}>
      <div
        className="app"
        onKeyDown={(e) => {
          if (e.key !== "Escape" || dialog) return;
          if (menu) hideMenu();
          else if (evidence && !document.querySelector("dialog[open]"))
            showEvidence();
        }}
      >
        <button
          className={`screen-mask ${menu ? "visible" : ""}`}
          aria-label="关闭历史导航"
          onClick={hideMenu}
          tabIndex={-1}
        />
        <aside
          className={`sidebar ${menu ? "open" : ""}`}
          aria-label="调查历史导航"
          id="history-nav"
          ref={sidebar}
          tabIndex={-1}
          inert={narrow && !menu}
        >
          <div className="brand">
            <span className="brand-mark">
              <Icon name="mark" />
            </span>
            Investigation
          </div>
          <div className="projects-heading">
            <strong>项目</strong>
            {identity.user.is_admin && (
              <button
                className="icon-button"
                title="新建项目"
                aria-label="添加项目"
                disabled={starting}
                onClick={() => open("create-project")}
              >
                <Icon name="plus" />
              </button>
            )}
          </div>
          <ProjectNavigation
            projects={workspace.projects}
            projectId={projectId}
            expanded={expanded}
            selectedId={selection?.incidentId}
            reload={historyReload}
            busy={starting}
            onToggle={(id) =>
              setExpanded((previous) => {
                const next = new Set(previous);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })
            }
            onGroup={(id) => {
              if (id !== projectId || view.error) newInvestigation(id);
              else {
                setExpanded((previous) => new Set(previous).add(id));
                if (menu) hideMenu();
              }
            }}
            onNew={newInvestigation}
            onSelect={selectRecord}
          />
          <div className="sidebar-bottom">
            <button
              className="nav-button"
              disabled={starting}
              onClick={() => open("settings")}
            >
              <Icon name="settings" />
              设置
            </button>
          </div>
        </aside>
        <section className="stage" inert={narrow && menu}>
          <header className="topbar">
            <div className="top-title">
              <button
                ref={menuTrigger}
                className="icon-button mobile-menu"
                aria-label="打开调查历史"
                aria-controls="history-nav"
                aria-expanded={menu}
                onClick={() => setMenu(true)}
              >
                <Icon name="menu" />
              </button>
              <div className="project-breadcrumb">
                <span
                  className="current-project"
                  title={project && projectDisplayName(project)}
                >
                  {project ? projectDisplayName(project) : "项目"}
                </span>
                {project && (
                  <>
                    <span className="slash" aria-hidden="true">
                      /
                    </span>
                    <strong>{selectedTitle}</strong>
                  </>
                )}
              </div>
            </div>
            <div className="header-actions">
              {!workspace.modelCatalog && (
                <span className="mode-badge" data-mode={identity.modelMode}>
                  <span className="dot" aria-hidden="true" />
                  {mode}
                </span>
              )}
              {project && (
                <button
                  className="soft-button"
                  disabled={!availableResources || starting}
                  onClick={() => open("project-resources")}
                >
                  <Icon name="file" />
                  项目资料
                </button>
              )}
            </div>
          </header>
          <main className="main">
            <div
              className="content"
              ref={content}
              inert={narrow && Boolean(evidence)}
            >
              {(view.error || (selection && incident?.error)) && (
                <div className="thread">
                  <p role="alert" className="form-error">
                    {view.error ?? incident?.error}
                  </p>
                  {view.error ? (
                    <button
                      className="text-button"
                      onClick={() => newInvestigation()}
                    >
                      返回项目
                    </button>
                  ) : (
                    <button
                      className="text-button"
                      onClick={() => setIncidentReload((value) => value + 1)}
                    >
                      重试读取
                    </button>
                  )}
                </div>
              )}
              {selection && !incident && (
                <div className="thread">
                  <p className="helper" role="status">
                    正在读取调查历史…
                  </p>
                </div>
              )}
              {selection && incident?.value && !savedDraft && (
                <Thread
                  key={selection.incidentId}
                  item={incident.value}
                  runId={selection.runId}
                  citationPosition={selection.citation}
                  onLinkedEvidence={setEvidence}
                  identity={identity}
                  modelCatalog={workspace.modelCatalog}
                  canWrite={canWrite}
                  onRunSelect={(runId) => {
                    if (runId === selection.runId || !confirmLeave()) return;
                    navigate(projectId, {
                      ...selection,
                      runId,
                      citation: undefined,
                      title:
                        incident.value?.investigations.find(
                          (row) => row.id === runId,
                        )?.question ?? selection.title,
                    });
                    setEvidence(undefined);
                  }}
                  onEvidence={showEvidence}
                  onRefreshed={refreshRecord}
                  memoryReload={memoryReload}
                />
              )}
              {savedDraft && (
                <SavedDraft
                  key={savedDraft.id}
                  item={savedDraft}
                  title={selectedTitle}
                  project={project}
                  {...draftActions}
                />
              )}
              {!project && !view.error && (
                <>
                  <ProjectChooser
                    projects={workspace.projects}
                    onSelect={newInvestigation}
                    onCreate={
                      identity.user.is_admin
                        ? () => open("create-project")
                        : undefined
                    }
                  />
                  {workspace.modelCatalog?.routes.length === 0 && (
                    <div className="chooser-model">
                      <EmptyModelSetup
                        onSetup={onSetup}
                        installer={identity.user.is_admin}
                        reason={workspace.modelCatalog.reason}
                      />
                    </div>
                  )}
                </>
              )}
              {project && !selection && !view.error && (
                <DraftEditor
                  project={{ ...project, name: projectDisplayName(project) }}
                  scope={scope}
                  starting={starting}
                  draftCounter={draftCounter}
                  changeScope={changeScope}
                  {...draftActions}
                />
              )}
            </div>
            {evidence && (
              <EvidencePanel
                key={
                  "local" in evidence
                    ? evidence.local.key
                    : `${evidence.materialId}:${evidence.citation?.startLine ?? "top"}`
                }
                target={evidence}
                onClose={() => showEvidence()}
              />
            )}
          </main>
        </section>
        {dialog === "settings" && (
          <SettingsDialog
            identity={identity}
            workspace={workspace}
            onGlobalMemory={() => open("global-memory")}
            preferences={preferences}
            onPreferences={setPreferences}
            onClose={close}
            onLogout={async () => {
              if (confirmLeave()) await onLogout();
            }}
            onSetup={onSetup}
          />
        )}
        {dialog === "create-project" && (
          <CreateProjectDialog
            identity={identity}
            confirmLeave={confirmLeave}
            onClose={close}
            onCreated={(created) => {
              onCreated(created);
              enterProject(created.id);
              close();
            }}
          />
        )}
        {dialog === "global-memory" && (
          <GlobalMemoryDialog
            onClose={close}
            onChanged={() => setMemoryReload((n) => n + 1)}
          />
        )}
        {dialog === "project-resources" && project && environment && (
          <ProjectResources
            projectName={projectDisplayName(project)}
            environment={environment}
            onOpen={open}
            onClose={close}
          />
        )}
        {dialog === "model-setup" && (
          <ModelSetupDialog onClose={close} onRefresh={onRefreshModel} />
        )}
        {project && environment && dialog === "connections" && (
          <ConnectionsDialog
            key={`${projectId}:${environment}`}
            project={projectId}
            environment={environment}
            canWrite={canWrite}
            canManage={identity.user.is_admin && project.role === "admin"}
            simulated={identity.modelMode === "demo"}
            selected={sources}
            onSelection={selectResources ? chooseSources : undefined}
            onClose={close}
          />
        )}
        {project && environment && dialog === "basis" && (
          <BasisDialog
            key={`${projectId}:${environment}`}
            projectId={projectId}
            environment={environment}
            canWrite={canWrite}
            selected={basis}
            maxSelected={Math.max(0, 20 - manualCount)}
            onSelection={selectResources ? chooseBasis : undefined}
            onClose={close}
          />
        )}
        {project && environment && dialog === "memory" && (
          <MemoryDialog
            key={`${projectId}:${environment}`}
            projectId={projectId}
            environment={environment}
            canWrite={canWrite}
            onClose={close}
            onChanged={() => {
              setMemoryReload((n) => n + 1);
              refreshHistory();
            }}
          />
        )}
      </div>
    </DraftEditContext.Provider>
  );
}
