// Small SVG charts for the Insights page. Colors are the theme's CSS variables, resolved at paint time, so a theme
// switch recolors them without a re-render. Each chart scales to its container through its viewBox.

const W = 600;
const FONT = { fontFamily: "var(--font-sans)", fontSize: 11, fill: "var(--color-ink-faint)" } as const;

/** A round upper bound for the axis: 1, 2 or 5 × a power of ten, at least `max`. */
function niceMax(max: number): number {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 2.5, 5, 10].map((m) => m * p).find((v) => v >= max) ?? 10 * p);
}

export interface Bar {
  label: string;
  value: number;
  /** Exact value shown on hover. */
  title: string;
  /** A `--color-*` token name for this bar (default `draft`). */
  tone?: string;
}

/** Vertical bars with a baseline and three gridlines. */
export function BarChart({ data, format, ariaLabel, height = 180 }: { data: Bar[]; format: (v: number) => string; ariaLabel: string; height?: number }) {
  const left = 52;
  const bottom = 22;
  const top = 8;
  const plotH = height - top - bottom;
  const max = niceMax(Math.max(0, ...data.map((d) => d.value)));
  const step = (W - left) / Math.max(1, data.length);
  const barW = Math.max(2, Math.min(48, step * 0.7));
  // Thin out the labels when there are many bars.
  const every = Math.ceil(data.length / 12);
  const y = (v: number) => top + plotH - (v / max) * plotH;
  return (
    <svg viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={ariaLabel} className="block">
      {[1 / 3, 2 / 3, 1].map((f) => (
        <g key={f}>
          <line x1={left} x2={W} y1={y(max * f)} y2={y(max * f)} stroke="var(--color-rule)" strokeDasharray="2 3" />
          <text x={left - 6} y={y(max * f) + 4} textAnchor="end" style={FONT}>
            {format(max * f)}
          </text>
        </g>
      ))}
      {data.map((d, i) => {
        const x = left + i * step + (step - barW) / 2;
        const h = (d.value / max) * plotH;
        return (
          <g key={i}>
            <title>{d.title}</title>
            {/* A full-height hit area so small bars still show their value. */}
            <rect x={left + i * step} y={top} width={step} height={plotH} fill="transparent" />
            <rect x={x} y={top + plotH - h} width={barW} height={h} rx={2} fill={`var(--color-${d.tone ?? "draft"})`} />
            {i % every === 0 && (
              <text x={x + barW / 2} y={height - 6} textAnchor="middle" style={FONT}>
                {d.label}
              </text>
            )}
          </g>
        );
      })}
      <line x1={left} x2={W} y1={top + plotH} y2={top + plotH} stroke="var(--color-rule)" />
    </svg>
  );
}

export interface HBar {
  label: string;
  value: number;
  /** Text after the bar, e.g. "$6.00 · 60%". */
  note: string;
  title: string;
}

/** Horizontal bars, one row per item, with a label before and a note after each bar. */
export function HBarChart({ data, ariaLabel }: { data: HBar[]; ariaLabel: string }) {
  const row = 26;
  const left = 130;
  const right = 120;
  const height = data.length * row + 6;
  const max = Math.max(0, ...data.map((d) => d.value)) || 1;
  const plotW = W - left - right;
  return (
    <svg viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={ariaLabel} className="block">
      {[1 / 3, 2 / 3, 1].map((f) => (
        <line key={f} x1={left + plotW * f} x2={left + plotW * f} y1={0} y2={height - 3} stroke="var(--color-rule)" strokeDasharray="2 3" />
      ))}
      {data.map((d, i) => {
        const yy = i * row + 4;
        const w = (d.value / max) * plotW;
        return (
          <g key={d.label}>
            <title>{d.title}</title>
            <rect x={0} y={yy} width={W} height={row - 2} fill="transparent" />
            <text x={left - 8} y={yy + row / 2 + 2} textAnchor="end" style={{ ...FONT, fontSize: 12, fill: "var(--color-ink-soft)" }}>
              {d.label}
            </text>
            <rect x={left} y={yy + 4} width={Math.max(w, d.value > 0 ? 2 : 0)} height={row - 10} rx={2} fill="var(--color-draft)" />
            <text x={left + w + 6} y={yy + row / 2 + 2} style={FONT}>
              {d.note}
            </text>
          </g>
        );
      })}
      <line x1={left} x2={left} y1={0} y2={height - 3} stroke="var(--color-rule)" />
    </svg>
  );
}

export interface RangePoint {
  label: string;
  low: number;
  high: number;
  actual: number;
  title: string;
}

const RANGE_TONE = (p: RangePoint) => (p.actual < p.low ? "wait" : p.actual > p.high ? "fail" : "pass");

/** One row per item: its estimated range as a bar and its actual value as a dot (green within, amber below, red above). */
export function RangeChart({ points, format, ariaLabel }: { points: RangePoint[]; format: (v: number) => string; ariaLabel: string }) {
  const row = 18;
  const left = 170;
  const top = 4;
  const bottom = 20;
  const height = points.length * row + top + bottom;
  const max = niceMax(Math.max(0, ...points.flatMap((p) => [p.high, p.actual])));
  const plotW = W - left - 10;
  const x = (v: number) => left + (v / max) * plotW;
  const short = (s: string) => (s.length > 28 ? `${s.slice(0, 27)}…` : s);
  return (
    <svg viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={ariaLabel} className="block">
      {[1 / 3, 2 / 3, 1].map((f) => (
        <g key={f}>
          <line x1={x(max * f)} x2={x(max * f)} y1={top} y2={height - bottom} stroke="var(--color-rule)" strokeDasharray="2 3" />
          <text x={x(max * f)} y={height - 6} textAnchor="middle" style={FONT}>
            {format(max * f)}
          </text>
        </g>
      ))}
      {points.map((p, i) => {
        const cy = top + i * row + row / 2;
        return (
          <g key={i}>
            <title>{p.title}</title>
            <rect x={0} y={cy - row / 2} width={W} height={row} fill="transparent" />
            <text x={left - 8} y={cy + 4} textAnchor="end" style={FONT}>
              {short(p.label)}
            </text>
            <rect x={x(p.low)} y={cy - 4} width={Math.max(1, x(p.high) - x(p.low))} height={8} fill="var(--color-draft-soft)" />
            <line x1={x(p.low)} x2={x(p.low)} y1={cy - 5} y2={cy + 5} stroke="var(--color-draft)" strokeWidth={1.5} />
            <line x1={x(p.high)} x2={x(p.high)} y1={cy - 5} y2={cy + 5} stroke="var(--color-draft)" strokeWidth={1.5} />
            <circle cx={x(p.actual)} cy={cy} r={4} fill={`var(--color-${RANGE_TONE(p)})`} stroke="var(--color-card)" strokeWidth={1} />
          </g>
        );
      })}
      <line x1={left} x2={left} y1={top} y2={height - bottom} stroke="var(--color-rule)" />
    </svg>
  );
}
