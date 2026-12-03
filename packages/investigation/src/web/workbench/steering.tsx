import { useState } from "react";
import { api, readUploads, UPLOAD_ACCEPT } from "./client.js";
import type { Act, InvestigationDetail, UploadFile } from "./types.js";

/** Mid-run steering: raise budget, replace materials, correct scope, add requirements. */
export function SteeringPanel({
  detail,
  busy,
  act,
  input,
  defaultBudget,
  onDetail,
}: {
  detail: InvestigationDetail;
  busy: boolean;
  act: Act;
  input: (kind: string, payload: unknown) => Promise<void>;
  defaultBudget: string;
  onDetail: (detail: InvestigationDetail) => void;
}) {
  const id = detail.id;
  const [higherBudget, setHigherBudget] = useState(defaultBudget),
    [replacementFiles, setReplacementFiles] = useState<UploadFile[]>([]),
    [environment, setEnvironment] = useState(detail.scope.environment),
    [followup, setFollowup] = useState("");
  return (
    <section className="steering">
      <h2>补充与更正</h2>
      <label>
        新的总额度（微元）
        <input
          inputMode="numeric"
          value={higherBudget}
          onChange={(e) => setHigherBudget(e.target.value)}
        />
      </label>
      <button
        disabled={busy}
        onClick={() =>
          input("budget", {
            limitUnits: higherBudget,
            previousLimit: detail.limit_units,
          })
        }
      >
        确认增加额度并继续
      </button>
      <p className="muted">
        仅增加本调查额度；未知费用仍保留，实验总上限不变。
      </p>
      <label>
        替换调查材料
        <input
          type="file"
          multiple
          aria-label="替换调查材料"
          accept={UPLOAD_ACCEPT}
          onChange={(e) => {
            const selected = Array.from(e.target.files ?? []);
            void act(async () =>
              setReplacementFiles(await readUploads(selected)),
            );
          }}
        />
      </label>
      <p className="muted">
        替换整组材料，按当前环境与版本保存。旧来源仍保留审计，下一轮仅使用新选择。
      </p>
      <button
        disabled={busy || !replacementFiles.length}
        onClick={() =>
          act(async () => {
            await api("/investigations/" + id + "/materials", {
              files: replacementFiles,
              revision: detail.scope.revision,
            });
            setReplacementFiles([]);
            onDetail(await api("/investigations/" + id));
          })
        }
      >
        替换材料并继续
      </button>
      <div className="fields">
        <label>
          更正环境
          <input
            value={environment}
            onChange={(e) => setEnvironment(e.target.value)}
          />
        </label>
        <button
          disabled={busy}
          onClick={() =>
            input("correction", {
              scope: {
                ...detail.scope,
                environment,
                revision: detail.scope.revision + 1,
              },
            })
          }
        >
          应用范围更正
        </button>
      </div>
      <label>
        补充调查要求
        <textarea
          value={followup}
          onChange={(e) => setFollowup(e.target.value)}
          maxLength={8000}
        />
      </label>
      <button
        disabled={busy || !followup.trim()}
        onClick={() => input("message", { text: followup })}
      >
        提交补充并继续
      </button>
    </section>
  );
}
