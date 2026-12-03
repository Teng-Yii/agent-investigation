export const styles = `
.iw-dock .investigation-billing{border-block:1px solid var(--dsw-alias-border-l2,currentColor);padding:8px 0;margin-block:8px}
.iw-dock .investigation-billing h3{font-size:13px;margin:0 0 5px}
.iw-dock .billing-summary{display:flex;gap:12px 22px;flex-wrap:wrap}
.iw-dock .billing-summary>div{display:grid;gap:2px}.iw-dock .billing-summary span,.iw-dock .billing-note{font-size:12px}
.iw-dock .model-picker{display:grid;gap:3px}
.iw-dock{box-sizing:border-box;width:min(calc(100% - 32px),var(--dsh-chat-content-width,860px));margin:0 auto;min-width:0;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:1.5;text-align:start}
.iw-dock *{box-sizing:border-box}
.iw-dock p,.iw-dock ul{margin:4px 0}
.iw-dock ul{padding-inline-start:1.4em}
.iw-dock a,.iw-dock .iw-link{color:var(--dsw-alias-link);text-decoration:underline;text-underline-offset:2px}
.iw-dock button,.iw-dock input,.iw-dock textarea,.iw-dock select{font:inherit;color:inherit}
.iw-dock button{background:var(--dsw-alias-button-elevated-fill,transparent);border:1px solid var(--dsw-alias-border-l2,currentColor);border-radius:7px;padding:3px 10px;cursor:pointer}
.iw-dock button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.iw-dock .iw-link{border:0;background:transparent;padding:2px}
.iw-dock button:disabled{cursor:default;opacity:.55}
.iw-dock :is(button,textarea,input,select,a):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.iw-dock .iw-toggle{display:inline-flex;align-items:center;gap:7px;font-weight:550;border-radius:20px;background:var(--dsw-alias-bg-base)}
.iw-dock .iw-toggle span{font-size:12px}
.iw-dock .iw-panel{margin-top:6px;border:1px solid var(--dsw-alias-border-l2,currentColor);border-radius:12px;background:var(--dsw-alias-bg-base);padding:12px 16px;max-height:min(48dvh,430px);overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere}
.iw-dock .iw-panel[hidden]{display:none}
.iw-dock form,.iw-dock fieldset,.iw-dock .iw-fields{display:grid;gap:7px}
.iw-dock fieldset{min-width:0;border:0;padding:0;margin:0}
.iw-dock label{display:grid;gap:3px;min-width:0}
.iw-dock input:not([type=checkbox]),.iw-dock textarea,.iw-dock select{width:100%;max-width:100%;padding:4px 7px;border:1px solid var(--dsw-alias-border-l2,currentColor);border-radius:6px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base))}
.iw-dock textarea{resize:vertical;min-height:42px;max-height:140px}
.iw-dock .iw-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,135px),1fr));gap:8px}
.iw-dock .iw-actions,.iw-dock .iw-line,.iw-dock .iw-options,.iw-dock .iw-sources{display:flex;gap:6px 12px;align-items:center;flex-wrap:wrap}
.iw-dock .iw-line{justify-content:space-between}.iw-dock .iw-actions{justify-content:flex-end}
.iw-dock .iw-sources label,.iw-dock .iw-options label{display:inline-flex;align-items:center;gap:5px}
.iw-dock .iw-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted);border-color:transparent}
.iw-dock .iw-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.iw-dock .iw-review,.iw-dock .iw-result{padding:6px 10px;border-inline-start:2px solid var(--dsw-alias-brand-primary);margin-block:6px}
.iw-dock small{display:block;color:var(--dsw-alias-label-secondary);font-size:12px}
.iw-dock [role=alert]{color:var(--dsw-alias-status-error,var(--dsw-alias-label-primary))}
.iw-dock .iw-title{font-weight:600;white-space:pre-wrap}
`;
