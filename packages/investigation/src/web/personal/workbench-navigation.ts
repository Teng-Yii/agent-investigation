import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { WorkspaceData } from "./api.js";
import {
  rememberedProjectForEntry,
  resolveWorkbenchLocation,
  type RecordSelection,
} from "./report-link.js";

/** A browser history change remounts the view only after the current draft can be left. */
export function useReportHistory() {
  const [navigation, setNavigation] = useState(0);
  const allowNavigation = useRef(() => true);
  useEffect(() => {
    const changed = (event: HashChangeEvent) => {
      const touchesReport = [event.oldURL, event.newURL].some((url) =>
        new URL(url).hash.startsWith("#investigation"),
      );
      if (!touchesReport) return;
      if (allowNavigation.current()) setNavigation((n) => n + 1);
      else window.history.pushState(null, "", event.oldURL);
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  return { navigation, allowNavigation };
}

export function useWorkspaceLocation(
  actorId: string,
  workspace: WorkspaceData,
) {
  const storageKey = `personal-investigation:workspace:${actorId}`;
  const [view, setView] = useState(() =>
    resolveWorkbenchLocation(
      window.location.hash,
      workspace,
      rememberedProjectForEntry(
        window.history.state,
        actorId,
        localStorage.getItem(storageKey),
      ),
    ),
  );
  const { projectId } = view;
  const entryState = (id: string) => ({
    ...window.history.state,
    investigationProject: { actor: actorId, id },
  });
  const navigate = (nextProject: string, next?: RecordSelection) => {
    const hash = next?.runId
      ? `#investigation/${nextProject}/${next.incidentId}/${next.runId}`
      : "";
    const current = window.location.hash;
    if (hash !== current && (hash || current.startsWith("#investigation"))) {
      if (!current) window.history.replaceState(entryState(projectId), "");
      window.history.pushState(
        entryState(nextProject),
        "",
        window.location.pathname + window.location.search + hash,
      );
    } else if (!current) {
      window.history.replaceState(entryState(nextProject), "");
    }
    setView({ projectId: nextProject, selection: next });
  };
  const rememberProject = (id: string) => localStorage.setItem(storageKey, id);
  return { view, navigate, rememberProject };
}

export function useDraftLeaveGuard(
  allowNavigation: RefObject<() => boolean>,
  starting: boolean,
) {
  const [composerDirty, setComposerDirty] = useState(false);
  const [detailsEdited, setDetailsEdited] = useState(false);
  const dirty = composerDirty || detailsEdited;
  const confirmLeave = useCallback(
    () =>
      !dirty ||
      window.confirm("当前调查有未提交的修改。离开并放弃这些修改吗？"),
    [dirty],
  );
  const canLeaveDraft = useCallback(
    () => !starting && confirmLeave(),
    [starting, confirmLeave],
  );
  useEffect(() => {
    allowNavigation.current = canLeaveDraft;
    if (!dirty && !starting) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [allowNavigation, starting, canLeaveDraft, dirty]);
  function clearChanges() {
    setDetailsEdited(false);
    setComposerDirty(false);
  }
  return {
    setComposerDirty,
    markDetailsEdited: () => setDetailsEdited(true),
    clearChanges,
    confirmLeave,
    canLeaveDraft,
  };
}
