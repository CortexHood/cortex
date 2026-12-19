import { useState } from 'react';
import type {
  AgentEvent,
  DecisionData,
  EventKind,
  GithubData,
  MemoryData,
  ToolData,
  WalletData,
  XPostData,
  XReadData,
} from '../../shared/events';

export const KIND_LABEL: Record<EventKind, string> = {
  thought: 'Thought',
  decision: 'Decision',
  x_read: 'Read on X',
  x_post: 'Posted on X',
  memory: 'Memory',
  github: 'GitHub',
  wallet: 'Wallet',
  tool: 'Tool call',
  error: 'Error',
  system: 'System',
};

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour12: false });
const short = (s: string, n = 6) => (s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);
const pretty = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

export function Decision({ d }: { d: DecisionData }) {
  const max = Math.max(...d.options.map((o) => o.score ?? 0), 0.0001);
  return (
    <>
      <p className="reason">{d.reasoning}</p>
      <ul className="options">
        {d.options.map((o) => (
          <li key={o.label} className={o.label === d.chosen ? 'chosen' : ''}>
            <div className="opt-head">
              <span>{o.label === d.chosen ? '✓ ' : ''}{o.label}</span>
              {o.score != null && <span className="mono">{o.score.toFixed(2)}</span>}
            </div>
            {o.score != null && (
              <div className="bar"><i style={{ width: `${(o.score / max) * 100}%` }} /></div>
            )}
            {o.note && <div className="note">{o.note}</div>}
          </li>
        ))}
      </ul>
    </>
  );
}

function Quote({ handle, author, text, meta }: { handle: string; author?: string; text: string; meta?: string }) {
  return (
    <blockquote className="tweet">
      <div className="tweet-head">
        {author && <b>{author}</b>} <span className="dim">@{handle}</span>
        {meta && <span className="dim right">{meta}</span>}
      </div>
      <div>{text}</div>
    </blockquote>
  );
}

function Body({ e }: { e: AgentEvent }) {
  const d = e.data as unknown;
  switch (e.kind) {
    case 'decision':
      return d ? <Decision d={d as DecisionData} /> : null;
    case 'x_read': {
      const x = d as XReadData;
      const m = x.metrics;
      return (
        <Quote
          handle={x.handle}
          author={x.author}
          text={x.text}
          meta={`${x.source}${m ? ` · ♥ ${m.likes ?? 0} · ↻ ${m.reposts ?? 0}` : ''}`}
        />
      );
    }
    case 'x_post': {
      const x = d as XPostData;
      return (
        <>
          {x.inReplyTo && <Quote handle={x.inReplyTo.handle} text={x.inReplyTo.text} meta="replying to" />}
          <p className="said">{x.text}</p>
          {x.dryRun && <span className="tag">dry run, not actually posted</span>}
        </>
      );
    }
    case 'memory': {
      const m = d as MemoryData;
      return (
        <>
          {m.query && <p className="dim">query: <span className="mono">{m.query}</span></p>}
          {m.content && <p><span className="mono key">{m.key}</span> {m.content}</p>}
          {m.results?.map((r) => (
            <p key={r.key} className="recall">
              <span className="mono key">{r.key}</span> {r.content}
              {r.score != null && <span className="dim mono"> {r.score.toFixed(2)}</span>}
            </p>
          ))}
        </>
      );
    }
    case 'github': {
      const g = d as GithubData;
      return (
        <>
          <p className="mono">{g.repo} · {g.sha.slice(0, 7)} · {g.message}</p>
          {g.files.map((f) => (
            <p key={f.path} className="mono file">
              {f.path} <span className="add">+{f.additions}</span> <span className="del">-{f.deletions}</span>
            </p>
          ))}
        </>
      );
    }
    case 'wallet': {
      const w = d as WalletData;
      return (
        <p className="mono">
          {w.amountEth != null && <span className="add">+{w.amountEth} ETH</span>}
          {w.balanceEth != null && <span> · balance {w.balanceEth} ETH</span>}
          {w.signature && <span className="dim"> · sig {short(w.signature)}</span>}
          {w.note && <span className="dim"> · {w.note}</span>}
        </p>
      );
    }
    case 'tool': {
      const t = d as ToolData;
      return (
        <div className="io">
          <pre><span className="dim">in  </span>{pretty(t.input)}</pre>
          {t.output !== undefined && <pre><span className="dim">out </span>{pretty(t.output)}</pre>}
          <span className="dim mono">{t.ok ? 'ok' : 'failed'}{t.durationMs != null ? ` · ${t.durationMs} ms` : ''}</span>
        </div>
      );
    }
    default:
      return e.body ? <p>{e.body}</p> : null;
  }
}

export function EventCard({ e, onCycle }: { e: AgentEvent; onCycle: (c: number) => void }) {
  const [raw, setRaw] = useState(false);
  return (
    <article className={`ev k-${e.kind}`}>
      <header>
        <span className="kind"><i />{KIND_LABEL[e.kind]}</span>
        <span className="title">{e.title}</span>
        <button className="link mono" onClick={() => onCycle(e.cycle)} title="Show only this cycle">
          cycle {e.cycle}
        </button>
        <time className="mono dim" title={new Date(e.ts).toLocaleString()}>{time(e.ts)}</time>
        <button className="link mono" onClick={() => setRaw((v) => !v)}>{raw ? 'hide' : 'raw'}</button>
      </header>
      <div className="ev-body">
        <Body e={e} />
        {raw && <pre className="raw">{JSON.stringify(e, null, 2)}</pre>}
      </div>
    </article>
  );
}
