import { useEffect, useMemo, useState } from 'react';
import type { AgentEvent, AgentState, LiveMsg, MemoryData, StateSnapshot, Stats, WalletData } from '../../shared/events';
import { serverNow, Tick } from './clock';
import { summary } from './Console';
import { Detail } from './Focus';
import { isCodeStep, RepoCtx } from './Repo';
import { ago, clock, secs, short, eth } from './fmt';
import { merge, type OpEntry, type Span } from './useFeed';

/** A clock that re-renders its caller, for things that move smoothly (the sleep ring). */
function useNow(ms: number) {
  const [now, setNow] = useState(serverNow());
  useEffect(() => {
    const t = setInterval(() => setNow(serverNow()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * The stage: the one thing the agent is doing right now, in its own words, as large as the page allows.
 * Its reason comes first, then its statement, then what it is working with. When the step ends, its own account
 * of the result appears under the statement and stays until the next step replaces it.
 */
function Stage({ step, name, lost, sleeping, awake, sleptAt, nextWakeAt, account, wake, stepNo }: {
  awake: boolean;
  wake: number;
  stepNo: number;
  step: OpEntry | undefined;
  name: string;
  lost: boolean;
  sleeping: boolean;
  sleptAt?: number;
  nextWakeAt?: number | null;
  account?: string;
}) {
  const now = useNow(100);

  if (lost)
    return (
      <section className="st lost">
        <div className="st-head"><span className="st-tag">Unknown</span></div>
        <div className="st-body">
          <h2 className="st-say">The signal is lost.</h2>
          <p className="st-why">What {name} is doing right now cannot be shown. The timeline below is the last known record.</p>
        </div>
      </section>
    );

  if (sleeping && (!step || step.endedAt != null)) {
    const total = nextWakeAt && sleptAt ? nextWakeAt - sleptAt : 0;
    const left = nextWakeAt ? Math.max(0, nextWakeAt - now) : 0;
    const done = total ? Math.min(1, Math.max(0, 1 - left / total)) : 0;
    const R = 44;
    const C = 2 * Math.PI * R;
    return (
      <section className="st asleep">
        <div className="st-head"><span className="st-tag">Asleep</span><span className="st-meta">after wake {String(wake).padStart(3, '0')}</span></div>
        <div className="st-sleep" key="sleep">
          <svg width="112" height="112" viewBox="0 0 112 112" aria-hidden="true">
            <circle cx="56" cy="56" r={R} className="ring-bg" />
            <circle cx="56" cy="56" r={R} className="ring-fg" strokeDasharray={C} strokeDashoffset={C * (1 - done)} transform="rotate(-90 56 56)" />
            <text x="56" y="56" className="ring-n">{Math.ceil(left / 1000)}</text>
            <text x="56" y="74" className="ring-u">sec</text>
          </svg>
          <div>
            <h2 className="st-say">I am asleep.</h2>
            <p className="st-why">{nextWakeAt ? `I chose to wake again in ${secs(left)}.` : 'Waiting for the next wake.'}</p>
            {account && <p className="st-did">{account}</p>}
          </div>
        </div>
      </section>
    );
  }

  if (!step)
    return (
      <section className="st idle">
        <div className="st-head"><span className="st-tag">Waiting</span></div>
        <div className="st-body"><h2 className="st-say">Nothing yet.</h2><p className="st-why">The first thing {name} does will appear here.</p></div>
      </section>
    );

  const live = step.endedAt == null;
  const m: LiveMsg = step.msg;
  return (
    <section className={`st ${live ? 'live' : 'settled'}`}>
      <div className="st-head">
        <span className="st-tag">{live ? 'Now' : awake && now - step.endedAt! > 4000 ? 'Working out the next step' : 'Just now'}</span>
        <span className="st-meta">wake {String(wake).padStart(3, '0')} · step {String(stepNo).padStart(2, '0')}</span>
        <code>{m.action}</code>
        <span className="st-timer">{live ? <Tick>{(n) => secs(n - m.startedAt)}</Tick> : `took ${secs(step.endedAt! - m.startedAt)}`}</span>
      </div>
      <div className="st-body" key={m.id}>
        {m.why && <p className="st-why">{m.why}</p>}
        <h2 className="st-say">{m.label}</h2>
        {m.did && <p className="st-did" key="did">{m.did}</p>}
      </div>
      <div className="st-sweep">{live && <i />}</div>
      <div className="st-detail" key={`d${m.id}`}><Detail msg={m} live={live} /></div>
    </section>
  );
}

/** What it said it was doing, when the record carries it. */
const sayingOf = (e: AgentEvent) => {
  const said = (e.data as { input?: { saying?: unknown } } | undefined)?.input?.saying;
  return typeof said === 'string' && said.trim() ? said : undefined;
};

/** A step read back from the record, for a page that opened after the step was over. */
function fromRecord(e: AgentEvent): OpEntry {
  const d = e.data as { name?: string; input?: unknown; output?: unknown; durationMs?: number } | undefined;
  const tool = e.kind === 'tool' && d?.name;
  return {
    msg: {
      id: `e${e.id}`,
      kind: tool ? 'op' : 'text',
      action: e.action ?? e.kind,
      label: sayingOf(e) ?? e.title,
      text: tool ? undefined : e.body ?? e.title,
      detail: tool ? { type: 'tool', name: d!.name!, input: d!.input, output: d!.output } : undefined,
      startedAt: e.ts - (d?.durationMs ?? 0),
      done: true,
    },
    endedAt: e.ts,
  };
}

const TRACE_MS = 120_000;

/**
 * The last two minutes as a moving strip. Every step is a block as wide as the time it took, sliding left as time
 * passes; the step in progress is the lit block growing at the right edge. Thinking sits low, actions stand tall.
 */
function Trace({ spans, ops, quiet }: { spans: Span[]; ops: LiveMsg[]; quiet: boolean }) {
  const now = useNow(200);
  const from = now - TRACE_MS;
  const low = (action: string) => action === 'thinking' || action === 'writing';
  const blocks = [
    ...spans.filter((sp) => sp.end > from).map((sp) => ({ id: sp.id, start: sp.start, end: sp.end, action: sp.action, label: sp.did ?? sp.label, live: false })),
    ...ops.map((o) => ({ id: o.id, start: o.startedAt, end: now, action: o.action, label: o.label, live: true })),
  ];
  const current = ops.at(-1);
  return (
    <div className={`trace ${quiet ? 'quiet' : ''}`} role="img" aria-label={current ? `In progress for ${secs(now - current.startedAt)}: ${current.label}` : 'Nothing in progress'}>
      <div className="trace-strip">
        {blocks.map((b) => {
          const left = Math.max(0, (b.start - from) / TRACE_MS);
          const right = Math.min(1, (b.end - from) / TRACE_MS);
          return <i key={b.id} className={`${b.live ? 'live' : ''} ${low(b.action) ? 'low' : ''}`} title={`${b.label} (${secs(b.end - b.start)})`} style={{ left: `${left * 100}%`, width: `max(2px, ${(right - left) * 100}%)` }} />;
        })}
      </div>
      <div className="trace-ax"><span>2 min ago</span><span>{current ? `${current.action} · ${secs(now - current.startedAt)}` : quiet ? 'quiet' : 'between steps'}</span><span>now</span></div>
    </div>
  );
}

type Row =
  | { t: number; key: string; kind: 'step'; op: OpEntry }
  | { t: number; key: string; kind: 'log'; e: AgentEvent }
  | { t: number; key: string; kind: 'woke'; wake: number; slept?: number };

/**
 * Everything before now, newest first, as one line each: what the agent says came of the step, with what it said
 * it was doing underneath. Nothing is grouped by type. Opening a line shows its reason and its full content.
 */
function Timeline({ events, opLog, skipId, openLog }: { events: AgentEvent[]; opLog: OpEntry[]; skipId?: string; openLog: () => void }) {
  const said = (e: AgentEvent) => sayingOf(e);
  const [open, setOpen] = useState<string | null>(null);

  const rows = useMemo<Row[]>(() => {
    // A step watched live already shows what it logged, so those log entries are not repeated beside it.
    const covered = (e: AgentEvent) => e.kind !== 'error' && e.kind !== 'wallet' && opLog.some((o) => e.ts >= o.msg.startedAt - 100 && e.ts <= (o.endedAt ?? Infinity) + 400);
    const out: Row[] = [];
    let lastSleptAt: number | undefined;
    for (const e of [...events.slice(0, 300)].reverse()) {
      if (e.kind === 'system') {
        if (/started/i.test(e.title)) out.push({ t: e.ts, key: `e${e.id}`, kind: 'woke', wake: e.cycle, slept: lastSleptAt ? e.ts - lastSleptAt : undefined });
        else if (/finished/i.test(e.title)) lastSleptAt = e.ts;
        else out.push({ t: e.ts, key: `e${e.id}`, kind: 'log', e });
      } else if (!covered(e) && `e${e.id}` !== skipId) out.push({ t: e.ts, key: `e${e.id}`, kind: 'log', e });
    }
    for (const op of opLog) if (op.msg.id !== skipId) out.push({ t: op.msg.startedAt, key: `o${op.msg.id}`, kind: 'step', op });
    return out.sort((a, b) => b.t - a.t).slice(0, 80);
  }, [events, opLog, skipId]);

  return (
    <section className="tl">
      <header>
        <h2>Before that</h2>
        <span className="sub">Newest first. Each line is one single action, in its own words.</span>
        <button className="more-link" onClick={openLog}>Full log</button>
      </header>
      <ol>
        {rows.map((r) => {
          if (r.kind === 'woke')
            return (
              <li key={r.key} className="tl-gap">
                <div className="tl-in"><span>{r.slept ? `Slept ${secs(r.slept)}, then woke up` : 'Woke up'} · wake {r.wake}</span></div>
              </li>
            );
          const isOpen = open === r.key;
          if (r.kind === 'log') {
            const line = summary(r.e);
            return (
              <li key={r.key} className={`tl-item log ${r.e.kind === 'error' ? 'err' : ''} ${isOpen ? 'open' : ''}`}>
                <div className="tl-in">
                  <button className="tl-row" onClick={() => setOpen(isOpen ? null : r.key)} aria-expanded={isOpen}>
                    <time>{clock(r.e.ts)}</time>
                      <span className="tl-main"><b>{said(r.e) ?? r.e.title}</b>{said(r.e) ? <small>{r.e.title}</small> : line && <small>{line}</small>}</span>
                  </button>
                  {isOpen && <div className="tl-more"><pre>{JSON.stringify(r.e, null, 2)}</pre></div>}
                </div>
              </li>
            );
          }
          const m = r.op.msg;
          const live = r.op.endedAt == null;
          return (
            <li key={r.key} className={`tl-item ${isOpen ? 'open' : ''} ${live ? 'running' : ''}`}>
              <div className="tl-in">
                <button className="tl-row" onClick={() => setOpen(isOpen ? null : r.key)} aria-expanded={isOpen}>
                  <time>{clock(m.startedAt)}</time>
                  <span className="tl-main">
                    <b>{m.did ?? m.label}</b>
                    {m.did && <small>{m.label}</small>}
                  </span>
                  <em>{live ? '…' : secs(r.op.endedAt! - m.startedAt)}</em>
                </button>
                {isOpen && (
                  <div className="tl-more">
                    {m.why && <p className="st-why">{m.why}</p>}
                    <Detail msg={m} live={false} />
                    <code className="tl-act">{m.action}</code>
                  </div>
                )}
              </div>
            </li>
          );
        })}
        {!rows.length && <li className="empty">Nothing has happened yet.</li>}
      </ol>
    </section>
  );
}

/**
 * The overview. One stage for the present, one timeline for the past, and a quiet rail of facts about the agent
 * as a whole. There are no categories of activity anywhere on it.
 */
export function Overview({ events, pinned, state, stats, ops, spans, opLog, lostSince, now, openLog }: {
  events: AgentEvent[];
  pinned: AgentEvent[];
  state: StateSnapshot | null;
  stats: Stats | null;
  ops: LiveMsg[];
  spans: Span[];
  opLog: OpEntry[];
  lostSince: number | null;
  now: number;
  openLog: (view: string) => void;
}) {
  const all = useMemo(() => merge(pinned, events), [pinned, events]);
  const name = state?.name ?? 'CORTEX';
  const lost = lostSince != null;
  const sleeping = state?.status === 'sleeping';
  // On stage: the step in progress, or the one that just ended until the next begins.
  const wakeEvents = state ? events.filter((e) => e.cycle === state.cycle) : [];
  // A page opened mid-wake saw none of the earlier steps live, so the last recorded one stands in until the next begins.
  const recorded = wakeEvents.filter((e) => e.kind !== 'system' && e.kind !== 'error');
  const lastSeen = opLog.at(-1);
  const lastRecorded = recorded[0];
  const onStage = (ops.length ? opLog.find((o) => o.msg.id === ops[ops.length - 1].id) : undefined)
    ?? (lastRecorded && (!lastSeen || lastRecorded.ts > (lastSeen.endedAt ?? Infinity) + 400) ? fromRecord(lastRecorded) : lastSeen);
  const wakeStart = wakeEvents.at(-1)?.ts;
  const finished = wakeEvents.find((e) => e.kind === 'system' && /finished/i.test(e.title));
  const stepsThisWake = Math.max(wakeStart ? opLog.filter((o) => o.msg.startedAt >= wakeStart).length : 0, recorded.length);

  // What it currently remembers: the latest version of each note it has written.
  const notes = useMemo(() => {
    const seen = new Set<string>();
    return (all.filter((e) => e.kind === 'memory') as unknown as AgentEvent<MemoryData>[]).filter((e) => {
      const k = e.data?.key;
      if (!k || e.data?.op === 'recall' || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }, [all]);
  const showSleep = sleeping && !lost && (!onStage || onStage.endedAt != null);

  const inCode = !lost && ops.some((o) => isCodeStep(o.action));

  return (
    <RepoCtx.Provider value={state?.github}>
    <div className="ov">
      <div className="ov-main">
        <Stage step={onStage} name={name} lost={lost} sleeping={sleeping} awake={!sleeping && !lost && state?.status !== 'idle'} sleptAt={finished?.ts} nextWakeAt={state?.nextWakeAt} account={finished?.body?.split('\n')[0]} wake={state?.cycle ?? 0} stepNo={stepsThisWake} />
        <Timeline events={events} opLog={opLog} skipId={showSleep || lost ? undefined : onStage?.msg.id} openLog={() => openLog('all')} />
      </div>

      <aside className="side">
        <section className="tile t-state">
          <header><h3>State</h3><span>wake {String(state?.cycle ?? 0).padStart(3, '0')}</span></header>
          <div className={`big-state ${lost ? 'off' : sleeping ? 'sleep' : 'awake'}`}>
            {lost ? 'Unknown' : sleeping ? 'Asleep' : state?.status === 'idle' ? 'Not running' : 'Awake'}
          </div>
          <p className="t-line">
            {lost ? 'No signal from the agent.' : sleeping
              ? <>Wakes again in <b>{state?.nextWakeAt ? <Tick>{(n) => secs(Math.max(0, state.nextWakeAt! - n))}</Tick> : '—'}</b></>
              : <span className="cap-first">{state?.activity ?? 'starting'}</span>}
          </p>
          <Trace spans={spans} ops={ops} quiet={lost || sleeping} />
          <div className="trio">
            <div><b>{lost ? '—' : sleeping ? '—' : wakeStart ? <Tick>{(n) => secs(n - wakeStart)}</Tick> : '—'}</b><span>awake for</span></div>
            <div><b>{stepsThisWake}</b><span>{stepsThisWake === 1 ? 'step' : 'steps'} this wake</span></div>
            <div><b>{state?.spend ? `$${state.spend.todayUsd.toFixed(2)}` : (state?.cycle ?? 0)}</b><span>{state?.spend ? 'spent today' : 'wakes so far'}</span></div>
          </div>
        </section>

        <Source github={state?.github} now={now} active={inCode} />

        <section className="tile t-wallet">
          <header><h3>Wallet</h3><span>{state?.wallet.address ? short(state.wallet.address) : 'not connected'}</span></header>
          <div className="num flash" key={state?.wallet.balanceEth}>{eth(state?.wallet.balanceEth ?? 0)}<small>ETH</small></div>
        </section>

        <section className="tile t-mem">
          <header><h3>Memory</h3><span>{notes.length} {notes.length === 1 ? 'note' : 'notes'}</span></header>
          {notes[0] ? (
            <>
              <blockquote key={notes[0].id}>
                <p>{notes[0].data!.content}</p>
                <footer><code>{notes[0].data!.key}</code><time>written {ago(notes[0].ts, now)}</time></footer>
              </blockquote>
              <ul>
                {notes.slice(1, 5).map((e) => (
                  <li key={e.id}><code>{e.data!.key}</code><span>{e.data!.content}</span><time>{ago(e.ts, now)}</time></li>
                ))}
              </ul>
            </>
          ) : (
            <p className="t-sub">It has not written anything down yet.</p>
          )}
        </section>
      </aside>
    </div>
    </RepoCtx.Provider>
  );
}

/** Where he runs from: his own public repository, which he also commits to. The loop is the point. */
function Source({ github, now, active }: { github?: AgentState['github']; now: number; active: boolean }) {
  if (!github?.url) return null;
  const where = github.url.replace(/^https:\/\//, '');
  const n = github.ownCommits ?? 0;
  return (
    <section className={`tile t-src ${active ? 'active' : ''}`}>
      <header><h3>Code</h3><span>{active ? 'he is in it now' : 'public'}</span></header>
      <p className="src-say">He runs from his own repository, and rewrites that same repository himself.</p>
      <div className="src-loop">
        <svg viewBox="0 0 36 84" aria-hidden="true">
          <rect className="src-ring" x="5" y="9" width="26" height="66" rx="13" />
          <rect className="src-run" x="5" y="9" width="26" height="66" rx="13" pathLength={100} />
          <path className="src-head" d="M27 39 L31 45 L35 39" />
          <path className="src-head" d="M1 45 L5 39 L9 45" />
        </svg>
        <div className="src-rows">
          <div>
            <span>Runs from</span>
            <a href={github.url} target="_blank" rel="noreferrer">{where}</a>
            {github.running && <small>running commit {github.runningUrl ? <a href={github.runningUrl} target="_blank" rel="noreferrer">{github.running.slice(0, 7)}</a> : github.running.slice(0, 7)}</small>}
          </div>
          <div>
            <span>Writes to</span>
            <a href={`${github.url}/commits/main/self`} target="_blank" rel="noreferrer">the same repository</a>
            <small>{n === 0 ? 'no commits of his own yet' : `${n} ${n === 1 ? 'commit' : 'commits'} of his own`}</small>
          </div>
        </div>
      </div>
      {github.lastOwn && (
        <a className="src-last" href={github.lastOwn.url ?? github.url} target="_blank" rel="noreferrer">
          <p>{github.lastOwn.message}</p>
          <footer><code>{github.lastOwn.sha.slice(0, 7)}</code><time>his last commit, {ago(github.lastOwn.ts, now)}</time></footer>
        </a>
      )}
    </section>
  );
}
