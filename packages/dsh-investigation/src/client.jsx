import React, {
  useCallback,
  useId,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { modelLabel } from "../../investigation/src/web/personal/api.ts";
import {
  bindExisting,
  pendingStart,
  abandonStart,
  reconcileStart,
  bindingKey,
  createWorkbenchClient,
  readBinding,
} from "./workbench.js";
import {
  ReadState,
  selectedQuestion,
  useAction,
  useRead,
} from "./controls.jsx";
import { Draft } from "./draft.jsx";
import { BoundResult } from "./result.jsx";
import { styles } from "./style.js";

function Connect({ client }) {
  const connect = useCallback(
    async () => ({ personal: await client.connectLocal() }),
    [client],
  );
  const result = useRead(connect);
  if (result.value?.personal === false) return <Login client={client} />;
  return <ReadState result={result} label="正在连接个人工作台…" />;
}

function Login({ client }) {
  const { busy, error, act } = useAction();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget,
          fields = new FormData(form);
        form.elements.password.value = "";
        void act(() =>
          client.login(
            String(fields.get("username")).trim(),
            String(fields.get("password")),
          ),
        );
      }}
    >
      <strong>登录调查工作台</strong>
      <div className="iw-grid">
        <label>
          用户名
          <input
            required
            name="username"
            autoComplete="username"
            maxLength={80}
          />
        </label>
        <label>
          密码
          <input
            required
            type="password"
            name="password"
            maxLength={256}
            autoComplete="current-password"
          />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="iw-actions">
        <button className="iw-primary" disabled={busy}>
          {busy ? "正在登录…" : "登录工作台"}
        </button>
      </div>
    </form>
  );
}

function ExistingReport({ auth, workspace, storageKey, onOpen, onBack }) {
  const [url, setUrl] = useState("");
  const { busy, error, act } = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void act(async () =>
          onOpen(
            await bindExisting(
              auth.request,
              localStorage,
              storageKey,
              auth.origin,
              workspace,
              url,
            ),
          ),
        );
      }}
    >
      <label>
        调查报告链接
        <input
          required
          autoFocus
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="从调查工作台复制完整的报告链接"
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="iw-actions">
        <button type="button" disabled={busy} onClick={onBack}>
          返回
        </button>
        <button className="iw-primary" disabled={busy || !url.trim()}>
          打开这条调查
        </button>
      </div>
    </form>
  );
}

function PendingRun({
  auth,
  storageKey,
  marker,
  feedback,
  opened,
  onOpen,
  onAbandon,
}) {
  const [confirming, setConfirming] = useState(false);
  const load = useCallback(
    async () => ({
      record: await reconcileStart(auth.request, localStorage, storageKey),
    }),
    [auth, storageKey],
  );
  const result = useRead(load, undefined, opened);
  const recovered = result.value?.record;
  useEffect(() => {
    if (recovered) onOpen(recovered);
  }, [recovered, onOpen]);
  return (
    <div className="iw-fields">
      <strong>核对上次提交</strong>
      {feedback && <p role="status">{feedback}</p>}
      {result.value ? (
        <p>
          工作台暂未返回与上次请求匹配的调查。可在工作台首页查看调查历史，再次核对结果。
        </p>
      ) : (
        <ReadState result={result} label="正在核对提交记录…" />
      )}
      <div className="iw-actions">
        <button type="button" onClick={result.refresh}>
          重新核对
        </button>
        {!confirming && (
          <button type="button" onClick={() => setConfirming(true)}>
            放弃待核对记录
          </button>
        )}
      </div>
      {confirming && (
        <>
          <p>
            原调查可能仍在执行或计费。清除本会话的待核对记录后，再次发起可能产生第二笔费用。
          </p>
          <div className="iw-actions">
            <button type="button" onClick={() => setConfirming(false)}>
              保留记录
            </button>
            <button
              type="button"
              onClick={() => {
                abandonStart(localStorage, storageKey, marker.requestKey);
                onAbandon();
              }}
            >
              确认放弃待核对记录
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function Workspace({ auth, sessionId, storageKey, initialSelection, opened }) {
  const load = useCallback(
    () => auth.request("personal/workspace", {}),
    [auth],
  );
  const workspace = useRead(load);
  const [record, setRecord] = useState(() =>
    readBinding(localStorage, storageKey),
  );
  const [view, setView] = useState("current");
  const [feedback, setFeedback] = useState("");
  const [marker, setMarker] = useState(() =>
    pendingStart(localStorage, storageKey),
  );
  const open = useCallback((item) => {
    setFeedback("");
    setRecord(item);
    setMarker(null);
    setView("current");
  }, []);
  const sync = useCallback(() => {
    setRecord(readBinding(localStorage, storageKey));
    setMarker(pendingStart(localStorage, storageKey));
    setView("current");
  }, [storageKey]);
  useEffect(() => {
    const changed = (e) => {
      if (e.key === storageKey || e.key === storageKey + ":pending") sync();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [storageKey, sync]);
  if (!workspace.value)
    return <ReadState result={workspace} label="正在读取项目…" />;
  if (marker)
    return (
      <PendingRun
        {...{ auth, storageKey, marker, opened, feedback }}
        onOpen={open}
        onAbandon={sync}
      />
    );
  if (view === "attach")
    return (
      <ExistingReport
        auth={auth}
        workspace={workspace.value}
        storageKey={storageKey}
        onOpen={open}
        onBack={() => setView("current")}
      />
    );
  const onPick = () => setView("attach");
  if (record && view === "current")
    return (
      <BoundResult
        {...{ auth, record, storageKey, opened, onPick }}
        workspace={workspace.value}
        onNew={() => setView("draft")}
      />
    );
  return (
    <Draft
      {...{ auth, storageKey, sessionId, initialSelection, onPick }}
      workspace={workspace.value}
      onStarted={open}
      onUncertain={(message) => {
        setFeedback(message);
        sync();
      }}
      onBack={record ? () => setView("current") : undefined}
    />
  );
}

function SessionDock({ client, sessionId }) {
  const auth = useSyncExternalStore(
    client.subscribe,
    client.snapshot,
    client.snapshot,
  );
  const [opened, setOpened] = useState(false);
  const [visited, setVisited] = useState(false);
  const selection = useRef("");
  const panelId = useId();
  const key = auth
    ? bindingKey(auth.origin, auth.identity.user.id, sessionId)
    : "";
  const { error, act } = useAction();
  return (
    <section
      className="iw-dock"
      aria-label="工作台调查"
      onKeyDown={(e) => e.stopPropagation()}
      onPaste={(e) => e.stopPropagation()}
    >
      <style>{styles}</style>
      <button
        type="button"
        className="iw-toggle"
        aria-expanded={opened}
        aria-controls={panelId}
        onMouseDown={(e) => {
          if (!opened && window.getSelection()?.type === "Range")
            e.preventDefault();
        }}
        onClick={() => {
          if (!opened) {
            selection.current = selectedQuestion(sessionId);
            setVisited(true);
          }
          setOpened(!opened);
        }}
      >
        调查助手 <span aria-hidden="true">{opened ? "▴" : "▾"}</span>
      </button>
      <div id={panelId} className="iw-panel" hidden={!opened}>
        {visited &&
          (auth ? (
            <div className="iw-fields">
              <div className="iw-line">
                <small>
                  {auth.identity.user.display_name}
                  {auth.identity.modelMode === "demo" &&
                    " · " + modelLabel(auth.identity)}
                </small>
                <div className="iw-options">
                  <a
                    target="_blank"
                    rel="noopener noreferrer"
                    href={auth.origin}
                  >
                    工作台首页 ↗
                  </a>
                  {!auth.identity.localPersonal && (
                    <button
                      type="button"
                      className="iw-link"
                      onClick={() => void act(() => client.logout())}
                    >
                      退出登录
                    </button>
                  )}
                </div>
              </div>
              <Workspace
                key={key}
                {...{ auth, sessionId, opened }}
                storageKey={key}
                initialSelection={selection.current}
              />
            </div>
          ) : (
            <Connect client={client} />
          ))}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}

function Dock({ investigationSession, workbenchClient }) {
  return (
    <SessionDock
      key={investigationSession}
      sessionId={investigationSession}
      client={workbenchClient}
    />
  );
}

export const inject = ["slots", "connection"];
export function apply(ctx) {
  const client = createWorkbenchClient((...args) =>
    ctx.connection.rpc.call(...args),
  );
  const disconnect = () => {
    void client.logout().catch(() => {});
  };
  ctx.on("connection/reset", disconnect);
  ctx.effect(() => disconnect);
  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.input.dock",
        id: "investigation-workbench",
        order: 25,
        inject: (sessionId) => ({
          investigationSession: sessionId,
          workbenchClient: client,
        }),
      },
      Dock,
    ),
  );
}
