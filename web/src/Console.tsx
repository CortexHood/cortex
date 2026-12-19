import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  actionOf,
  type AgentEvent,
  type DecisionData,
  type GithubData,
  type LiveMsg,
  type MemoryData,
  type ToolData,
  type WalletData,
  type XReadData,
} from '../../shared/events';
import { colorOf } from './actions';
import { Tick } from './clock';
import { clockMs, secs } from './fmt';
import type { OpEntry } from './useFeed';

const one = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

// One line saying exactly what a logged event contains.
export function summary(e: AgentEvent): string {
  const d = e.data as unknown;
  switch (e.kind) {
    case 'x_read': {
      const x = d as XReadData;
      return `@${x.handle} via ${x.source}: "${x.text}"`;
    }
    case 'decision': {
      const x = d as DecisionData;
      if (!x?.options) return e.body ?? '';
      return `${x.options.map((o) => `${o.label} ${o.score?.toFixed(2) ?? ''}`).join(' | ')}  →  ${x.reasoning}`;
    }
    case 'memory': {
      const x = d as MemoryData;
      return x.op === 'recall' ? `search "${x.query}" → ${x.results?.length ?? 0} notes` : `${x.key} ← ${x.content}`;
    }
    case 'tool': {
      const x = d as ToolData;
      return `${x.name}(${one(x.input)}) → ${one(x.output)} in ${x.durationMs} ms`;
    }
    case 'github': {
      const x = d as GithubData;
      return `${x.repo}@${x.sha.slice(0, 7)} "${x.message}" ${x.files.map((f) => `${f.path} +${f.additions} -${f.deletions}`).join(', ')}`;
    }
    case 'wallet': {
      const x = d as WalletData;
      return `${x.amountEth != null ? `+${x.amountEth} ETH` : ''} → balance ${x.balanceEth} ETH${x.signature ? ` · sig ${x.signature.slice(0, 8)}…` : ''}`;
    }
    default:
      return e.body ?? '';
  }
}

// The lines under an operation: its request, what came back, what it is writing.
export function opLines(msg: LiveMsg, live: boolean): ReactNode[] {
  const d = msg.detail;
  const caret = live ? <span className="caret" /> : null;
  if (!d) return msg.text ? [<>{msg.text}{caret}</>] : [];
  switch (d.type) {
    case 'reading':
      return [
        <>{d.request.method} {d.request.url} → {d.request.status == null ? <em>waiting…</em> : `${d.request.status} in ${d.request.ms} ms, ${d.total} new posts`}</>,
        ...d.posts.map((p, i) => <>{live && i === d.posts.length - 1 ? '▸' : '·'} @{p.handle}: "{p.text}"</>),
      ];
    case 'memory':
      return [
        <>search "{d.query}" → {d.results ? `${d.results.length} notes` : <em>searching…</em>}</>,
        ...(d.results ?? []).map((r) => <>{r.score?.toFixed(2)}  {r.key}: {r.content}</>),
      ];
    case 'options':
      return [
        ...d.options.map((o) => <>{o.score != null ? o.score.toFixed(2) : <em>…   </em>}  {o.label}</>),
        ...(d.chosen ? [<>→ chose: {d.chosen}</>] : []),
      ];
    case 'draft':
      return [
        ...(d.inReplyTo ? [<>re @{d.inReplyTo.handle}: "{d.inReplyTo.text}"</>] : []),
        <>{msg.text}{caret}</>,
      ];
    case 'tool':
      return [<>{d.name}({one(d.input)})</>, <>→ {d.output === undefined ? <em>waiting for response…</em> : one(d.output)}</>];
    case 'commit':
      return [
        <>{d.repo} · {d.file}</>,
        ...d.lines.map((l) => <span className={l.sign === '+' ? 'add' : l.sign === '-' ? 'del' : ''}>{l.sign} {l.text}</span>),
        ...(d.pushed ? [<>→ pushed</>] : []),
      ];
    case 'note':
      return [<>{d.key} ← {d.content}</>];
    case 'post':
      return [<>@{d.handle}: "{d.text}"</>];
  }
}

type Row = { t: number; key: string; op?: OpEntry; e?: AgentEvent };

/**
 * A running transcript of everything the agent does, oldest at the top like a terminal.
 * "start" rows are operations, shown with their content while they run and their duration once done;
 * "log" rows are entries written to the permanent record.
 */
export function Console({ events, opLog }: { events: AgentEvent[]; opLog: OpEntry[] }) {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const [open, setOpen] = useState<number | null>(null);

  const rows = useMemo<Row[]>(
    () =>
      [
        ...events.slice(0, 150).map((e) => ({ t: e.ts, key: `e${e.id}`, e })),
        ...opLog.map((op) => ({ t: op.msg.startedAt, key: `o${op.msg.id}`, op })),
      ].sort((a, b) => a.t - b.t),
    [events, opLog],
  );

  // Follow the newest line unless the viewer has scrolled up to read.
  useLayoutEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  });

  return (
    <div className="console-wrap">
      <div
        className="console"
        ref={box}
        onScroll={(ev) => {
          const el = ev.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          setAway(!stick.current);
        }}
      >
        {rows.map(({ key, op, e }) => {
          if (op) {
            const live = op.endedAt == null;
            return (
              <div key={key} className={`c-row c-op ${live ? 'live' : ''}`}>
                <time>{clockMs(op.msg.startedAt)}</time>
                <span className="c-lane" title={op.msg.action}><i style={{ background: colorOf(op.msg.action) }} />{op.msg.action}</span>
                <div className="c-main">
                  <div className="c-title">
                    <span className="c-tag">{live ? 'running' : 'done'}</span>
                    <b>{op.msg.label}</b>
                    <span className="c-dur">{live ? <Tick>{(n) => secs(n - op.msg.startedAt)}</Tick> : secs(op.endedAt! - op.msg.startedAt)}</span>
                  </div>
                  {opLines(op.msg, live).map((l, i) => <div key={i} className="c-line">{l}</div>)}
                </div>
              </div>
            );
          }
          const lane = actionOf(e!);
          const isOpen = open === e!.id;
          return (
            <div key={key} className={`c-row c-ev k-${e!.kind}`} onClick={() => setOpen(isOpen ? null : e!.id)} title="Click to see the stored record">
              <time>{clockMs(e!.ts)}</time>
              <span className="c-lane" title={lane ?? undefined}>{lane && <i style={{ background: colorOf(lane) }} />}{lane ?? (e!.kind === 'error' ? 'error' : 'system')}</span>
              <div className="c-main">
                <div className="c-title"><span className="c-tag rec">log</span><b>{e!.title}</b></div>
                {summary(e!) && <div className={`c-line ${isOpen ? '' : 'one'}`}>{summary(e!)}</div>}
                {isOpen && <pre className="c-raw">{JSON.stringify(e, null, 2)}</pre>}
              </div>
            </div>
          );
        })}
      </div>
      {away && (
        <button
          className="jump"
          onClick={() => {
            stick.current = true;
            setAway(false);
            if (box.current) box.current.scrollTop = box.current.scrollHeight;
          }}
        >
          ↓ Jump to live
        </button>
      )}
    </div>
  );
}
