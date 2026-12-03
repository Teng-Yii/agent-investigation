/**
 * Visual primitives shared by both workbenches. Colors come from CSS tokens in
 * shared/base.css; every mark is paired with visible text so state never relies
 * on color alone.
 */

export type Tone = "default" | "waiting" | "stopped";

export interface TrackStep {
  key: string;
  label: string;
}

/** Horizontal lifecycle: completed steps, the current step, then upcoming ones. */
export function LifecycleTrack({
  steps,
  current,
  tone = "default",
  label,
  note,
}: {
  steps: TrackStep[];
  current: string;
  tone?: Tone;
  label: string;
  note?: string;
}) {
  const index = Math.max(
    0,
    steps.findIndex((s) => s.key === current),
  );
  return (
    <div className="lifecycle" data-tone={tone}>
      <ol aria-label={label}>
        {steps.map((s, i) => {
          const state =
            i < index ? "done" : i === index ? "current" : "upcoming";
          return (
            <li
              key={s.key}
              data-step={state}
              data-key={s.key}
              aria-current={state === "current" ? "step" : undefined}
            >
              <span className="lifecycle-node" aria-hidden="true" />
              <span className="lifecycle-label">{s.label}</span>
            </li>
          );
        })}
      </ol>
      {note && <p className="lifecycle-note">{note}</p>}
    </div>
  );
}

export interface Segment {
  key: string;
  label: string;
  value: number;
  /** CSS color or var(); the legend swatch uses the same value. */
  color: string;
  /** Diagonal hatch for values that are uncertain. */
  hatched?: boolean;
  /** Text shown in the legend after the label; defaults to the value. */
  display?: string;
}

/** Thin part-to-whole bar with a legend that carries every name and value. */
export function SegmentedBar({
  segments,
  label,
  className = "",
}: {
  segments: Segment[];
  label: string;
  className?: string;
}) {
  const total = segments.reduce((n, s) => n + Math.max(0, s.value), 0);
  const summary = segments
    .map((s) => `${s.label} ${s.display ?? s.value}`)
    .join("，");
  return (
    <figure className={"segmented " + className}>
      <div
        className="segmented-bar"
        role="img"
        aria-label={`${label}：${summary}`}
      >
        {total > 0 ? (
          segments
            .filter((s) => s.value > 0)
            .map((s) => (
              <span
                key={s.key}
                className="segmented-part"
                data-hatched={s.hatched ? "" : undefined}
                title={`${s.label} ${s.display ?? s.value}（${Math.round((s.value / total) * 100)}%）`}
                style={{
                  flexGrow: s.value,
                  ["--part" as string]: s.color,
                }}
              />
            ))
        ) : (
          <span className="segmented-empty" />
        )}
      </div>
      <figcaption className="segmented-legend">
        {segments.map((s) => (
          <span key={s.key}>
            <i
              aria-hidden="true"
              data-hatched={s.hatched ? "" : undefined}
              style={{ ["--part" as string]: s.color }}
            />
            {s.label}
            <b>{s.display ?? s.value}</b>
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
