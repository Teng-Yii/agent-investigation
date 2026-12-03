import { useEffect, useRef } from "react";
import type { OpenEvidence } from "./workbench/types.js";

/**
 * Inline source excerpt. It renders below the report, away from the citation
 * that opened it, so focus moves here on open and returns to the citation on close.
 */
export function EvidencePanel({
  evidence,
  onClose,
}: {
  evidence: OpenEvidence | null;
  onClose: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!evidence) return;
    if (!panel.current?.contains(document.activeElement))
      opener.current = document.activeElement as HTMLElement | null;
    panel.current?.focus();
  }, [evidence]);
  if (!evidence) return null;
  const close = () => {
    onClose();
    if (opener.current?.isConnected) opener.current.focus();
    opener.current = null;
  };
  return (
    <section
      className="evidence"
      aria-label="来源证据"
      ref={panel}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === "Escape") close();
      }}
    >
      <div className="section-title">
        <h3>来源证据</h3>
        <button onClick={close}>收起证据</button>
      </div>
      <p>
        材料 {evidence.ref.materialId.slice(0, 8)} · 第 {evidence.ref.startLine}
        –{evidence.ref.endLine} 行
      </p>
      <pre data-testid="evidence-text">{evidence.text}</pre>
      <small>引用固定了来源版本与内容摘要；引用有效不等于因果结论成立。</small>
    </section>
  );
}
