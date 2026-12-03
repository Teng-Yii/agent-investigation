import React, { useCallback, useEffect, useRef, useState } from "react";

export function useAction() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(fn) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (error) {
      setError(error.message || "操作失败，请重试。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { busy, error, act };
}

// Serialize polls and ignore late responses when the user changes session or project.
export function useRead(load, keepPolling, opened = true) {
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState({ value: null, error: "" });
  const refresh = useCallback(() => setReload((n) => n + 1), []);
  useEffect(() => {
    if (!opened) return;
    let active = true;
    let timer;
    let retryDelay = 2000;
    async function read() {
      try {
        const value = await load();
        if (!active) return;
        setResult({ value, error: "" });
        retryDelay = 2000;
        if (keepPolling?.(value)) timer = setTimeout(read, 1750);
      } catch (e) {
        if (!active) return;
        setResult({ value: null, error: e.message || "读取失败。" });
        if (
          keepPolling &&
          (!e.code || e.code === "UNAVAILABLE" || e.code === "RATE_LIMITED")
        ) {
          timer = setTimeout(read, retryDelay);
          retryDelay = Math.min(30000, retryDelay * 2);
        }
      }
    }
    setResult({ value: null, error: "" });
    void read();
    if (keepPolling) window.addEventListener("focus", refresh);
    return () => {
      if (keepPolling) window.removeEventListener("focus", refresh);
      active = false;
      clearTimeout(timer);
    };
  }, [load, reload, keepPolling, opened, refresh]);
  return { ...result, refresh };
}

export function ReadState({ result, label }) {
  return result.error ? (
    <div role="alert">
      {result.error}{" "}
      <button type="button" onClick={result.refresh}>
        重试读取
      </button>
    </div>
  ) : (
    <p role="status">{label}</p>
  );
}

export function selectedQuestion(sessionId) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1)
    return "";
  const region = (node) => {
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    if (element?.closest('[data-conversation-region="composer"]')) return null;
    return element?.closest('[data-conversation-region="chat"]');
  };
  const start = region(selection.anchorNode),
    end = region(selection.focusNode);
  if (
    !start ||
    start !== end ||
    start.dataset.conversationSession !== sessionId
  )
    return "";
  return selection.toString().trim();
}
