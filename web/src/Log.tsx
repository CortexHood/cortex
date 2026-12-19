import { Fragment, useMemo, useState } from 'react';
import type { AgentEvent } from '../../shared/events';
import type { OpEntry } from './useFeed';

/** Colours one line of JSON: keys, strings, numbers and literals. Nothing is reworded or left out. */
function Json({ text }: { text: string }) {
  const parts: JSX.Element[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(<Fragment key={i++}>{text.slice(last, m.index)}</Fragment>);
    if (m[1]) parts.push(<span key={i++} className={m[2] ? 'j-k' : 'j-s'}>{m[1]}</span>, <Fragment key={i++}>{m[2] ?? ''}</Fragment>);
    else if (m[3]) parts.push(<span key={i++} className="j-n">{m[3]}</span>);
    else parts.push(<span key={i++} className="j-l">{m[4]}</span>);
    last = re.lastIndex;
  }
  if (last < text.length) parts.push(<Fragment key={i++}>{text.slice(last)}</Fragment>);
  return <>{parts}</>;
}

/**
 * The full log: every record exactly as it is stored, one stream, newest first. Steps the agent announced and
 * events it logged are interleaved by time. No categories, no summaries.
 */
export function Log({ events, opLog, hasOlder, loadOlder }: {
  events: AgentEvent[];
  opLog: OpEntry[];
  hasOlder: boolean;
  loadOlder: () => void;
}) {
  const [q, setQ] = useState('');
  const [pretty, setPretty] = useState(false);
  const [frozenAt, setFrozenAt] = useState<number | null>(null);

  const records = useMemo(() => {
    const all = [
      ...events.map((e) => ({ t: e.ts, key: `e${e.id}`, rec: { record: 'event', ...e } as object })),
      ...opLog.map((o) => ({ t: o.msg.startedAt, key: `s${o.msg.id}`, rec: { record: 'step', ...o.msg, endedAt: o.endedAt ?? null } as object })),
    ].sort((a, b) => b.t - a.t);
    const needle = q.trim().toLowerCase();
    return all
      .map((r) => ({ ...r, text: JSON.stringify(r.rec, null, pretty ? 2 : undefined) }))
      .filter((r) => (!needle || r.text.toLowerCase().includes(needle)) && (frozenAt == null || r.t <= frozenAt));
  }, [events, opLog, q, pretty, frozenAt]);

  return (
    <div className="rawlog">
      <div className="raw-bar">
        <span className="raw-title">cortex.log</span>
        <span className="raw-count">{records.length.toLocaleString()} records, newest first, exactly as stored</span>
        <input placeholder="filter" value={q} onChange={(e) => setQ(e.target.value)} spellCheck={false} />
        <button className={pretty ? 'on' : ''} onClick={() => setPretty(!pretty)}>indent</button>
        <button className={frozenAt != null ? 'on' : ''} onClick={() => setFrozenAt(frozenAt == null ? Date.now() : null)}>
          {frozenAt == null ? 'pause' : 'resume'}
        </button>
      </div>
      <pre className={`raw-body ${pretty ? 'pretty' : ''}`}>
        {records.map((r) => (
          <code key={r.key}><Json text={r.text} /></code>
        ))}
        {!records.length && <code className="j-l">no records</code>}
      </pre>
      {hasOlder && <button className="raw-more" onClick={loadOlder}>load older records</button>}
    </div>
  );
}
