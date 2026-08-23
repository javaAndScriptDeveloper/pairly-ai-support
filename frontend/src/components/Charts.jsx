import React, { useId } from 'react';

/**
 * Hand-rolled inline-SVG chart primitives.
 *
 * No chart library: the desk only ever draws three shapes, and a dependency
 * would drag in its own font sizes, tooltip DOM and colour scale — all three
 * fight the iOS language the rest of the app is written in. Every fill reads a
 * CSS custom property instead of a literal, so the `support_config.theme`
 * override that repaints the desk repaints the charts too.
 */

const nf = new Intl.NumberFormat('uk-UA');

/**
 * Ukrainian has three plural forms and the tooltips read as sentences, so
 * "2 запити" cannot be spelled the same way as "5 запитів".
 */
const pr = new Intl.PluralRules('uk-UA');
const plural = (n, one, few, many) =>
  ({ one, few, many, other: many }[pr.select(n)] ?? many);

/** Quiet stand-in so an empty window renders as a statement, not a broken axis. */
export function ChartEmpty({ text = 'Немає даних за цей період' }) {
  return <div className="chart-empty">{text}</div>;
}

/** SVG text has no ellipsis, so long reasons are cut in JS; <title> keeps the full one. */
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const hhmm = (iso) =>
  new Date(iso).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });

const dayMonth = (iso) =>
  new Date(iso).toLocaleDateString('uk-UA', { day: 'numeric', month: 'short' });

const dayHhmm = (iso) =>
  new Date(iso).toLocaleString('uk-UA', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/* ---------- SparkArea: volume over time --------------------------------- */

const AREA_W = 720;
const AREA_H = 170;
const PAD_T = 12;
const PAD_B = 18;

/**
 * Filled area for total volume with an escalation line laid over it.
 *
 * The viewBox is stretched with preserveAspectRatio="none" so the plot fills
 * whatever column it lands in; every stroke carries vector-effect so the
 * horizontal stretch cannot fatten it.
 */
export function SparkArea({ data = [], title = 'Обсяг запитів' }) {
  // useId yields ':r0:'; the colons are legal in a URL fragment but trip up
  // anything that later feeds the id to a CSS selector, so strip them.
  const gradId = `spark${useId().replace(/:/g, '')}`;
  if (data.length < 2) return <ChartEmpty />;

  const peak = Math.max(1, ...data.map((d) => d.count ?? 0));
  const x = (i) => (i / (data.length - 1)) * AREA_W;
  const y = (v) => PAD_T + (1 - (v ?? 0) / peak) * (AREA_H - PAD_T - PAD_B);

  const line = (key) => data.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(d[key]).toFixed(1)}`).join(' ');
  const base = AREA_H - PAD_B;
  const totalArea = `${line('count')} L${AREA_W} ${base} L0 ${base} Z`;

  const anyEscalated = data.some((d) => (d.escalated ?? 0) > 0);
  const band = AREA_W / data.length;

  // Over the 7d window a bare HH:MM on both ends is ambiguous.
  const spanH = (new Date(data[data.length - 1].bucket) - new Date(data[0].bucket)) / 3600e3;
  const tick = spanH > 36 ? dayMonth : hhmm;

  return (
    <div className="spark">
      <svg
        className="spark-svg"
        viewBox={`0 0 ${AREA_W} ${AREA_H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={title}
      >
        <title>{`${title}: пік ${nf.format(peak)} за інтервал`}</title>
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--coral)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--coral)" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {/* Peak rule and baseline — the only two grid lines the eye needs. */}
        <line
          x1="0" y1={y(peak)} x2={AREA_W} y2={y(peak)}
          stroke="var(--hairline)" strokeWidth="1" strokeDasharray="3 5"
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1="0" y1={base} x2={AREA_W} y2={base}
          stroke="var(--hairline)" strokeWidth="1" vectorEffect="non-scaling-stroke"
        />

        <path d={totalArea} fill={`url(#${gradId})`} />
        <path
          d={line('count')}
          fill="none" stroke="var(--coral)" strokeWidth="2"
          strokeLinejoin="round" strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        {anyEscalated && (
          <path
            d={line('escalated')}
            fill="none" stroke="var(--amber)" strokeWidth="2"
            strokeLinejoin="round" strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        )}

        {/* Invisible hit bands: a native <title> is the whole tooltip layer. */}
        {data.map((d, i) => (
          <rect
            key={d.bucket ?? i}
            x={i * band} y="0" width={band} height={AREA_H}
            fill="transparent" className="spark-hit"
          >
            <title>
              {`${dayHhmm(d.bucket)} — ${nf.format(d.count ?? 0)} ${plural(d.count ?? 0, 'запит', 'запити', 'запитів')}, ${nf.format(d.escalated ?? 0)} ескальовано`}
            </title>
          </rect>
        ))}
      </svg>

      <div className="spark-axis">
        <span>{tick(data[0].bucket)}</span>
        <span>{tick(data[data.length - 1].bucket)}</span>
      </div>

      <div className="chart-legend">
        <span><i className="swatch" style={{ background: 'var(--coral)' }} />Усі запити</span>
        <span><i className="swatch" style={{ background: 'var(--amber)' }} />Ескальовані</span>
        <span className="chart-legend-peak">пік {nf.format(peak)}</span>
      </div>
    </div>
  );
}

/* ---------- BarList: proportional horizontal bars ------------------------ */

const ROW_H = 32;

/**
 * Deliberately viewBox-less: user units then equal CSS pixels, so percentage
 * widths make the bars responsive while the labels keep one fixed type size
 * instead of growing with the column.
 */
export function BarList({ items = [], title = '', max = 8, labelChars = 44 }) {
  if (!items.length) return <ChartEmpty />;

  const rows = items.slice(0, max);
  const peak = Math.max(1, ...rows.map((r) => r.count ?? 0));

  return (
    <svg
      className="barlist"
      width="100%"
      height={rows.length * ROW_H}
      role="img"
      aria-label={title || 'Розподіл'}
    >
      <title>
        {rows.map((r) => `${r.label}: ${nf.format(r.count ?? 0)}`).join('; ')}
      </title>
      {rows.map((r, i) => {
        const top = i * ROW_H;
        return (
          <g key={r.label ?? i}>
            <text x="0" y={top + 12} className="barlist-label">
              {clip(String(r.label ?? '—'), labelChars)}
            </text>
            <text x="100%" y={top + 12} textAnchor="end" className="barlist-count">
              {nf.format(r.count ?? 0)}
            </text>
            <rect x="0" y={top + 19} width="100%" height="6" rx="3" className="barlist-track" />
            <rect
              x="0" y={top + 19}
              width={`${Math.max(2, ((r.count ?? 0) / peak) * 100)}%`}
              height="6" rx="3" className="barlist-bar"
            />
          </g>
        );
      })}
    </svg>
  );
}

/* ---------- Donut: sentiment mix ----------------------------------------- */

/**
 * Sentiment is a state, not an arbitrary series, so the tones are semantic and
 * fixed: neutral stays grey on purpose, anger owns the only red on the desk.
 */
const TONE = {
  neutral: 'var(--slate)',
  confused: 'var(--blue)',
  frustrated: 'var(--amber)',
  angry: 'var(--danger)',
};

const SENTIMENT_LABEL = {
  neutral: 'Нейтральні',
  confused: 'Розгублені',
  frustrated: 'Роздратовані',
  angry: 'Злі',
};

const R = 46;
const C = 2 * Math.PI * R;

export function Donut({ segments = [], title = 'Настрій' }) {
  const rows = segments.filter((s) => (s.count ?? 0) > 0);
  const total = rows.reduce((n, s) => n + (s.count ?? 0), 0);
  if (!total) return <ChartEmpty />;

  // Running offset in circumference units; a 2px gap keeps adjacent arcs from
  // reading as one shape when two tones sit close in value.
  let acc = 0;
  const arcs = rows.map((s) => {
    const len = (s.count / total) * C;
    const arc = { ...s, len: Math.max(0, len - 2), offset: acc };
    acc += len;
    return arc;
  });

  return (
    <div className="donut">
      <svg viewBox="0 0 120 120" role="img" aria-label={title} className="donut-svg">
        <title>
          {rows.map((s) => `${SENTIMENT_LABEL[s.tone ?? s.label] ?? s.label}: ${nf.format(s.count)}`).join('; ')}
        </title>
        <circle cx="60" cy="60" r={R} fill="none" stroke="var(--hairline)" strokeWidth="12" />
        {arcs.map((a) => (
          <circle
            key={a.label}
            cx="60" cy="60" r={R} fill="none"
            stroke={TONE[a.tone ?? a.label] ?? 'var(--slate)'}
            strokeWidth="12"
            strokeDasharray={`${a.len} ${C - a.len}`}
            strokeDashoffset={-a.offset}
            transform="rotate(-90 60 60)"
          />
        ))}
        <text x="60" y="58" textAnchor="middle" className="donut-total">
          {nf.format(total)}
        </text>
        <text x="60" y="73" textAnchor="middle" className="donut-caption">
          {plural(total, 'звернення', 'звернення', 'звернень')}
        </text>
      </svg>

      {/* Values are spelled out because the amber arc alone does not clear 3:1. */}
      <ul className="donut-legend">
        {rows.map((s) => (
          <li key={s.label}>
            <i className="swatch" style={{ background: TONE[s.tone ?? s.label] ?? 'var(--slate)' }} />
            <span className="donut-legend-label">
              {SENTIMENT_LABEL[s.tone ?? s.label] ?? s.label}
            </span>
            <span className="donut-legend-value">{nf.format(s.count)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
