import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, setTeamIdentity } from "./team/client.js";
import { errorMessage, type Identity } from "./personal/api.js";
import { field, Form, FormText, Icon, Submit } from "./personal/primitives.js";
import { PersonalWorkspace } from "./personal/workspace.js";
import "./personal/style.css";

function App() {
  const [identity, setIdentity] = useState<Identity | null>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    async function enter() {
      let localPersonal: boolean | undefined;
      try {
        ({ localPersonal } = await api<{ localPersonal: boolean }>(
          "local-session",
          {},
        ));
        const state = await api<Identity>("me");
        if (!active) return;
        setTeamIdentity(state);
        setIdentity(state);
      } catch (e) {
        if (!active) return;
        const message = errorMessage(e);
        if (localPersonal === false && message.includes("登录"))
          setIdentity(null);
        else setError(message);
      }
    }
    void enter();
    return () => {
      active = false;
    };
  }, [attempt]);
  const logout = async () => {
    await api("logout", {});
    setTeamIdentity(null);
    setIdentity(null);
  };
  if (identity === undefined)
    return (
      <main className="workspace-loading">
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button
              type="button"
              onClick={() => {
                setError("");
                setAttempt((n) => n + 1);
              }}
            >
              重新连接工作台
            </button>
          </>
        ) : (
          <p role="status">正在加载…</p>
        )}
      </main>
    );
  if (!identity)
    return (
      <main className="login">
        <div className="hero-symbol">
          <Icon name="search" />
        </div>
        <p className="helper">个人调查 · Investigation</p>
        <h1>让调查有据可查</h1>
        <p className="intro">使用已有工作台账号登录。</p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <Form
          onSubmit={async (data) => {
            await api("login", {
              username: field(data, "username"),
              password: String(data.get("password") ?? ""),
            });
            const state = await api<Identity>("me");
            setTeamIdentity(state);
            setError("");
            setIdentity(state);
          }}
        >
          <FormText
            name="username"
            label="账号"
            autoComplete="username"
            maxLength={80}
          />
          <FormText
            name="password"
            label="密码"
            type="password"
            autoComplete="current-password"
            maxLength={256}
          />
          <div className="modal-actions">
            <Submit>登录</Submit>
          </div>
        </Form>
      </main>
    );
  return (
    <PersonalWorkspace
      key={identity.user.id}
      identity={identity}
      onLogout={logout}
    />
  );
}

createRoot(document.getElementById("root")!).render(<App />);
