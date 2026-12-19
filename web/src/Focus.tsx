import type { LiveMsg } from '../../shared/events';
import { colorOf } from './actions';
import { Tick } from './clock';
import { secs } from './fmt';
import { isCodeStep, RepoStep } from './Repo';
import type { OpEntry } from './useFeed';

const json = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

/** The substance of one operation: exactly what is being read, searched, weighed, written or sent. */
export function Detail({ msg, live }: { msg: LiveMsg; live: boolean }) {
  const d = msg.detail;
  const caret = live ? <span className="caret" /> : null;

  if (!d) return <p className="f-text">{msg.text}{caret}</p>;

  switch (d.type) {
    case 'reading': {
      const waiting = d.request.status == null;
      return (
        <>
          <div className="f-req">
            <b>{d.request.method}</b> <span>{d.request.url}</span>
            <em className={waiting ? 'wait' : 'ok'}>
              {waiting ? 'waiting for X…' : `${d.request.status} OK · ${d.request.ms} ms · ${d.total ?? d.posts.length} new posts`}
            </em>
          </div>
          <ol className="f-posts">
            {d.posts.map((p, i) => {
              const now = live && i === d.posts.length - 1;
              return (
                <li key={i} className={now ? 'reading' : ''}>
                  <div><b>{p.author}</b> <span className="sub">@{p.handle}</span>{now && <em>reading now</em>}</div>
                  <p>{p.text}</p>
                </li>
              );
            })}
          </ol>
          {!waiting && d.total != null && <p className="sub">{d.posts.length} of {d.total} read</p>}
        </>
      );
    }
    case 'memory':
      return (
        <>
          <div className="f-req"><b>search</b> <span>"{d.query}"</span><em className={d.results ? 'ok' : 'wait'}>{d.results ? `${d.results.length} notes found` : 'searching…'}</em></div>
          {d.results?.map((r) => (
            <div key={r.key} className="f-result">
              <span className="f-score">{r.score?.toFixed(2) ?? ''}</span>
              <div><code>{r.key}</code><p>{r.content}</p></div>
            </div>
          ))}
        </>
      );
    case 'options':
      return (
        <ul className="f-options">
          {d.options.map((o) => (
            <li key={o.label} className={d.chosen === o.label ? 'chosen' : d.chosen ? 'rejected' : ''}>
              <div className="opt-head">
                <span>{d.chosen === o.label ? '✓ ' : ''}{o.label}</span>
                <span className="mono">{o.score != null ? o.score.toFixed(2) : 'scoring…'}</span>
              </div>
              <div className="bar"><i style={{ width: `${(o.score ?? 0) * 100}%` }} /></div>
              {o.note && <div className="note">{o.note}</div>}
            </li>
          ))}
        </ul>
      );
    case 'draft':
      return (
        <>
          {d.inReplyTo && <p className="asked"><span className="sub">@{d.inReplyTo.handle} wrote</span> {d.inReplyTo.text}</p>}
          <p className="f-text">{msg.text}{caret}</p>
          <p className="sub">{(msg.text ?? '').length} / 280 characters</p>
        </>
      );
    case 'tool':
      if (isCodeStep(d.name)) return <RepoStep name={d.name} input={d.input} output={d.output} live={live} startedAt={msg.startedAt} />;
      return (
        <div className="f-io">
          <div><span className="sub">Sent to {d.name}</span><pre>{json(d.input)}</pre></div>
          <div>
            <span className="sub">Response</span>
            {d.output === undefined ? <pre className="wait">waiting…</pre> : <pre>{json(d.output)}</pre>}
          </div>
        </div>
      );
    case 'commit':
      return (
        <>
          <div className="f-req"><b>{d.repo}</b> <span>{d.file}</span><em className={d.pushed ? 'ok' : 'wait'}>{d.pushed ? 'pushed' : 'editing…'}</em></div>
          <pre className="f-diff">
            {d.lines.map((l, i) => <span key={i} className={l.sign === '+' ? 'add' : l.sign === '-' ? 'del' : ''}>{l.sign} {l.text}{'\n'}</span>)}
            {live && !d.pushed && <span className="caret" />}
          </pre>
        </>
      );
    case 'post':
      return <ol className="f-posts"><li className={live ? 'reading' : ''}><div><b>{d.author}</b> <span className="sub">@{d.handle}</span></div><p>{d.text}</p></li></ol>;
    case 'note':
      return <div className="f-result"><span className="f-score">write</span><div><code>{d.key}</code><p>{d.content}</p></div></div>;
  }
}

/**
 * What the agent is working on this instant, shown in full. Between operations it keeps the
 * last one on screen, marked as finished, so there is always something concrete to look at.
 */
export function Focus({ ops, opLog, lost, sleeping, nextWakeAt }: { ops: LiveMsg[]; opLog: OpEntry[]; lost: boolean; sleeping: boolean; nextWakeAt?: number | null }) {
  const active = ops[ops.length - 1];
  const last = opLog.filter((o) => o.endedAt != null).at(-1);
  const shown = active ?? last?.msg;

  if (lost) return <div className="focus idle"><p className="sub">Unknown. Signal lost, so what it is doing right now cannot be shown.</p></div>;
  if (!shown) return <div className="focus idle"><p className="sub">Waiting for the agent's next action.</p></div>;

  return (
    <div className={`focus ${active ? 'live' : 'done'}`} style={{ borderLeftColor: colorOf(shown.action) }}>
      <div className="focus-head">
        {active ? <i className="spinner" style={{ borderTopColor: colorOf(shown.action) }} /> : <i className="tickmark">✓</i>}
        <b>{shown.label}</b>
        <code className="act-name">{shown.action}</code>
        {ops.length > 1 && <span className="sub">+{ops.length - 1} more in flight</span>}
        <span className="f-time">
          {active ? (
            <Tick>{(n) => secs(n - active.startedAt)}</Tick>
          ) : (
            <>
              took {secs(last!.endedAt! - shown.startedAt)}
              {sleeping && nextWakeAt ? <> · next wake in <Tick>{(n) => secs(nextWakeAt - n)}</Tick></> : <> · finished <Tick>{(n) => secs(n - last!.endedAt!)}</Tick> ago</>}
            </>
          )}
        </span>
      </div>
      <div className="focus-body"><Detail msg={shown} live={!!active} /></div>
    </div>
  );
}
