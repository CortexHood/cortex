import { useState } from 'react';
import { clock, hhmm } from './fmt';

const niceMax = (v: number) => [2, 4, 10, 20, 40, 100, 200, 400, 1000, 2000, 4000].find((s) => s >= v) ?? Math.ceil(v / 1000) * 1000;

export interface Series {
  label: string;
  color: string; // CSS colour, usually a var(--s-N)
}

/** Stacked columns over time: one column per bucket, one segment per series. */
export function StackedColumns({ series, rows, labelEvery = 8 }: { series: Series[]; rows: { t: number; values: number[] }[]; labelEvery?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const totals = rows.map((r) => r.values.reduce((a, b) => a + b, 0));
  const max = niceMax(Math.max(1, ...totals));
  const h = hover != null ? rows[hover] : null;

  return (
    <div className="chart">
      <ul className="legend">
        {series.map((s) => (
          <li key={s.label}><i style={{ background: s.color }} />{s.label}</li>
        ))}
      </ul>
      <div className="plot-wrap">
        <div className="yaxis">
          <span>{max}</span><span>{max / 2}</span><span>0</span>
        </div>
        <div className="plot" onMouseLeave={() => setHover(null)}>
          <div className="gridlines"><i /><i /><i /></div>
          {rows.map((r, i) => (
            <div key={r.t} className={`col ${hover === i ? 'on' : ''} ${i === rows.length - 1 ? 'cur' : ''}`} onMouseEnter={() => setHover(i)}>
              <div className="stack">
                {r.values.map((v, s) =>
                  v > 0 ? <i key={s} style={{ height: `${(v / max) * 100}%`, background: series[s].color }} /> : null,
                )}
              </div>
            </div>
          ))}
          {h && hover != null && (
            <div className="tip" style={{ left: `${((hover + 0.5) / rows.length) * 100}%` }} data-side={hover > rows.length / 2 ? 'left' : 'right'}>
              <b>{clock(h.t)}</b>
              {series.map((s, i) => (
                <div key={s.label}><i style={{ background: s.color }} />{s.label}<span>{h.values[i]}</span></div>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="xaxis">
        {rows.map((r, i) => (
          <span key={r.t}>{i % labelEvery === 0 ? hhmm(r.t) : ''}</span>
        ))}
      </div>
      <details className="table-view">
        <summary>View as table</summary>
        <table>
          <thead><tr><th>From</th>{series.map((s) => <th key={s.label}>{s.label}</th>)}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.t}><td>{clock(r.t)}</td>{r.values.map((v, i) => <td key={i}>{v}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

/** Single-series line over time with a light area wash, end marker and crosshair. */
export function LineChart({ points, unit, color, digits = 2, label = 'Balance' }: { points: { t: number; v: number }[]; unit: string; color: string; digits?: number; label?: string }) {
  const [hover, setHover] = useState<number | null>(null);
  if (points.length < 2) return <p className="empty">Not enough history yet.</p>;

  const t0 = points[0].t;
  const t1 = points[points.length - 1].t;
  const lo = Math.min(...points.map((p) => p.v));
  const hi = Math.max(...points.map((p) => p.v));
  const pad = (hi - lo || 1) * 0.15;
  const y0 = lo - pad;
  const y1 = hi + pad;
  const x = (t: number) => ((t - t0) / (t1 - t0 || 1)) * 100;
  const y = (v: number) => 100 - ((v - y0) / (y1 - y0)) * 100;
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(2)} ${y(p.v).toFixed(2)}`).join(' ');
  const last = points[points.length - 1];
  const h = hover != null ? points[hover] : null;

  const onMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const t = t0 + ((e.clientX - box.left) / box.width) * (t1 - t0);
    let best = 0;
    points.forEach((p, i) => {
      if (Math.abs(p.t - t) < Math.abs(points[best].t - t)) best = i;
    });
    setHover(best);
  };

  return (
    <div className="chart">
      <div className="plot-wrap">
        <div className="yaxis"><span>{hi.toFixed(digits)}</span><span>{lo.toFixed(digits)}</span></div>
        <div className="plot line" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none">
            <path d={`${line} L100 100 L0 100 Z`} fill={color} opacity="0.1" />
            <path d={line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </svg>
          <i className="dot" style={{ left: `${x(last.t)}%`, top: `${y(last.v)}%`, background: color }} />
          {h && (
            <>
              <i className="cross" style={{ left: `${x(h.t)}%` }} />
              <i className="dot" style={{ left: `${x(h.t)}%`, top: `${y(h.v)}%`, background: color }} />
              <div className="tip" style={{ left: `${x(h.t)}%` }} data-side={x(h.t) > 50 ? 'left' : 'right'}>
                <b>{clock(h.t)}</b>
                <div>{h.v.toFixed(digits ? 4 : 0)} {unit}</div>
              </div>
            </>
          )}
        </div>
      </div>
      <div className="xaxis ends"><span>{hhmm(t0)}</span><span>{hhmm(t1)}</span></div>
      <details className="table-view">
        <summary>View as table</summary>
        <table>
          <thead><tr><th>Time</th><th>{label} ({unit})</th></tr></thead>
          <tbody>
            {points.map((p, i) => (
              <tr key={i}><td>{clock(p.t)}</td><td>{p.v.toFixed(4)}</td></tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
