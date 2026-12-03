import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { api } from "../team/client.js";
import { errorMessage } from "./api.js";

const shapes = {
  mark: "M5 4h10l4 4v12H5z M15 4v5h5 M8 13h8 M8 16h5 M10 8a1 1 0 1 0-2 0 1 1 0 1 0 2 0z",
  plus: "M12 5v14 M5 12h14",
  search: "M17 10.5a6.5 6.5 0 1 0-13 0 6.5 6.5 0 1 0 13 0z M16 16l4 4 M8 10h5",
  arrow: "M12 19V5m-5 5 5-5 5 5",
  chevron: "m9 5 7 7-7 7",
  attach: "m8 13 7-7a3 3 0 0 1 4 4L9 20a5 5 0 0 1-7-7L12 3 M5 15l9-9",
  file: "M6 3h8l4 4v14H6z M14 3v5h5 M9 12h6 M9 16h4",
  link: "m10 8 3-3a4 4 0 0 1 6 6l-3 3 M14 16l-3 3a4 4 0 0 1-6-6l3-3 M8 16l8-8",
  settings:
    "M4 7h3m4 0h9 M4 17h9m4 0h3 M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0z M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0z",
  close: "m6 6 12 12M6 18 18 6",
  check: "m5 12 4 4L19 6",
  clock: "M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0z M12 7v6l4 2",
  shield: "m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z M8 12l3 3 5-6",
  menu: "M4 6h16 M4 12h16 M4 18h16",
  stop: "M7 6h10q1 0 1 1v10q0 1-1 1H7q-1 0-1-1V7q0-1 1-1z",
  upload: "M12 16V3m-5 5 5-5 5 5 M4 15v6h16v-6",
  code: "m8 6-6 6 6 6m8-12 6 6-6 6m-3-14-2 16",
} as const;

export function Icon({ name }: { name: keyof typeof shapes }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={shapes[name]} />
    </svg>
  );
}

export function Modal({
  title,
  onClose,
  closeDisabled = false,
  children,
}: {
  title: string;
  onClose: () => void;
  closeDisabled?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const node = ref.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        if (!closeDisabled) onClose();
      }}
    >
      <div className="modal-head">
        <h2 id={id}>{title}</h2>
        <button
          className="icon-button"
          onClick={onClose}
          disabled={closeDisabled}
          aria-label="关闭弹窗"
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="modal-body">{children}</div>
    </dialog>
  );
}

export function Form({
  onSubmit,
  children,
}: {
  onSubmit: (data: FormData) => Promise<void>;
  children: ReactNode;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setError("");
    setBusy(true);
    try {
      await onSubmit(data);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={(event) => void submit(event)} aria-busy={busy}>
      <fieldset className="form-fields" disabled={busy}>
        {children}
      </fieldset>
      {error ? (
        <p role="alert" className="form-error">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function Submit({ children }: { children: ReactNode }) {
  return (
    <button type="submit" className="primary">
      {children}
    </button>
  );
}

export function FormText({
  label,
  name,
  initial,
  type = "text",
  required = true,
  maxLength,
  placeholder,
  autoComplete,
}: {
  label: string;
  name: string;
  initial?: string;
  type?: string;
  required?: boolean;
  maxLength?: number;
  placeholder?: string;
  autoComplete?: string;
}) {
  return (
    <label className="field">
      {label}
      <input
        name={name}
        type={type}
        required={required}
        maxLength={maxLength}
        placeholder={placeholder}
        defaultValue={initial}
        autoComplete={autoComplete}
      />
    </label>
  );
}

export function FieldArea({
  label,
  name,
  initial,
  required = true,
  maxLength,
  placeholder,
}: {
  label: string;
  name: string;
  initial?: string;
  required?: boolean;
  maxLength?: number;
  placeholder?: string;
}) {
  return (
    <label className="field">
      {label}
      <textarea
        name={name}
        defaultValue={initial}
        required={required}
        maxLength={maxLength}
        placeholder={placeholder}
      />
    </label>
  );
}

export const field = (data: FormData, name: string) =>
  String(data.get(name) ?? "").trim();

export function useResource<T>(path: string | null, reload = 0) {
  const [state, setState] = useState<{
    path: string;
    value?: T;
    error?: string;
  }>();
  useEffect(() => {
    if (!path) return;
    let active = true;
    void api<T>(path)
      .then((value) => {
        if (active) setState({ path, value });
      })
      .catch((error: unknown) => {
        if (active) setState({ path, error: errorMessage(error) });
      });
    return () => {
      active = false;
    };
  }, [path, reload]);
  return state?.path === path ? state : undefined;
}
