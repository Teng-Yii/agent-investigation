import type { SkillSummary } from "./workbench/types.js";
export function SkillPanel({
  skills,
  onUpload,
  onEnable,
  busy,
}: {
  skills: SkillSummary[];
  onUpload: (file: File) => void;
  onEnable: (skill: SkillSummary) => void;
  busy: boolean;
}) {
  return (
    <section className="skill-panel">
      <h2>调查 Skill</h2>
      <p>只导入指导文本，先预览再启用。每次调查固定一个版本。</p>
      <label className="upload">
        上传 Skill ZIP
        <input
          type="file"
          accept=".zip"
          aria-label="上传 Skill ZIP"
          disabled={busy}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onUpload(f);
            e.target.value = "";
          }}
        />
      </label>
      <small>解压后最多 5 MB、20 个文本文件；不运行脚本。</small>
      {skills.map((s) => (
        <article className="skill-row" key={s.id}>
          <strong>{s.name}</strong>
          <p>{s.description}</p>
          <small>
            版本 {s.version} · 摘要 {s.hash.slice(0, 12)}
          </small>
          {s.enabled ? (
            <span className="badge">已启用</span>
          ) : (
            <button disabled={busy} onClick={() => onEnable(s)}>
              启用此版本
            </button>
          )}
        </article>
      ))}
    </section>
  );
}
