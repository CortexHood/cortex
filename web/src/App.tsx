import { useEffect, useState } from 'react';
import { serverNow, Tick } from './clock';
import { clock, secs, short } from './fmt';
import { Log } from './Log';
import { Overview } from './Overview';
import { useFeed } from './useFeed';

const STATUS_LABEL: Record<string, string> = {
  idle: 'Idle',
  reading: 'Reading',
  thinking: 'Thinking',
  acting: 'Acting',
  sleeping: 'Resting',
};

/** The token's contract address. Click to copy. */
function Ca({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1400); }).catch(() => {});
  };
  return (
    <button className={`ca ${copied ? 'copied' : ''}`} onClick={copy} title="Copy contract address" aria-label={`Contract address ${value}. Click to copy.`}>
      <b>CA</b>
      <span className="ca-full">{value}</span>
      <span className="ca-short">{short(value, 6)}</span>
      <em>{copied ? 'copied' : 'copy'}</em>
    </button>
  );
}

// Where CORTEX lives outside this page.
const LINKS = { x: 'https://x.com/CortexHood', github: 'https://github.com/CortexHood/cortex' };

export function App() {
  const { events, pinned, state, stats, ops: liveOps, spans, opLog, link, lost, connected, hasOlder, loadOlder } = useFeed();
  const [tab, setTab] = useState<'overview' | 'log'>('overview');
  const [now, setNow] = useState(serverNow());
  // With no signal we cannot know what is in flight, so stop claiming anything is.
  const ops = lost ? [] : liveOps;

  useEffect(() => {
    const t = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(t);
  }, []);

  // The browser tab itself shows what the agent is doing.
  const status = lost ? 'Unknown' : (STATUS_LABEL[state?.status ?? ''] ?? 'Connecting');
  useEffect(() => {
    document.title = `${lost ? '✕ Signal lost' : `${connected ? '●' : '○'} ${status}`} · ${state?.name ?? 'CORTEX'}`;
  }, [connected, lost, status, state?.name]);

  // When he cannot reach his model at all, the page shows nothing but a 404 until he is back. A spent daily budget is not that.
  const down = !!state?.activity.startsWith('not running') && !/daily budget/i.test(state.activity);
  useEffect(() => {
    if (down) document.title = '404';
  }, [down, connected, lost, status]);

  const total = state ? Object.values(state.counts).reduce((a, b) => a + (b ?? 0), 0) : 0;
  const go = (t: 'overview' | 'log') => {
    setTab(t);
    window.scrollTo({ top: 0 });
  };

  if (down) return <div className="nf">404</div>;

  return (
    <div className="app">
      {state?.activity.startsWith('not running') && (
        <div className="banner">
          ⚠ The agent is {state.activity}. Nothing below is happening until that is fixed; it retries by itself.
        </div>
      )}
      {lost && (
        <div className="banner lost" role="alert">
          ✕ Signal lost. No contact with the agent's server for <Tick>{() => secs(Date.now() - (link.lastPingAt ?? Date.now()))}</Tick>.
          Everything below is the last known state, not live. Reconnecting automatically.
        </div>
      )}

      <header className="top">
        <div className="brand">
          <img className="mark" src="/mark.svg" alt="" width={26} height={26} />
          <h1 className={lost ? 'lost' : connected ? 'live' : 'wait'} title={lost ? 'Signal lost' : connected ? `Live${link.rttMs != null ? `, ${Math.round(link.rttMs)} ms` : ''}` : 'Reconnecting'}>{state?.name ?? 'CORTEX'}</h1>
        </div>
        <nav className="tabs">
          <button className={tab === 'overview' ? 'active' : ''} onClick={() => go('overview')}>Overview</button>
          <button className={tab === 'log' ? 'active' : ''} onClick={() => go('log')}>
            Full log <span className="count">{total.toLocaleString()}</span>
          </button>
        </nav>
        {state?.ca && <Ca value={state.ca} />}
        <div className="links">
          <a href={LINKS.x} target="_blank" rel="noreferrer" aria-label="CORTEX on X" title="CORTEX on X">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18.9 2H22l-7.2 8.2L23 22h-6.6l-5.2-6.8L5.3 22H2.2l7.7-8.8L1.6 2h6.8l4.7 6.2L18.9 2Zm-1.2 18h1.8L7.2 3.9H5.3L17.7 20Z" /></svg>
          </a>
          <a href={LINKS.github || undefined} target="_blank" rel="noreferrer" aria-label="CORTEX's code on GitHub" aria-disabled={!LINKS.github} title={LINKS.github ? "CORTEX's code on GitHub" : 'Code on GitHub: link coming soon'} className={LINKS.github ? '' : 'soon'}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1.5a10.5 10.5 0 0 0-3.3 20.5c.5.1.7-.2.7-.5v-1.9c-2.9.6-3.5-1.2-3.5-1.2-.5-1.2-1.2-1.6-1.2-1.6-1-.6 0-.6 0-.6 1 .1 1.6 1.1 1.6 1.1 1 1.6 2.5 1.2 3.1.9.1-.7.4-1.2.7-1.4-2.3-.3-4.8-1.2-4.8-5.2 0-1.1.4-2.1 1.1-2.8-.1-.3-.5-1.4.1-2.8 0 0 .9-.3 2.9 1.1a10 10 0 0 1 5.2 0c2-1.400 2.900-1.100 2.900-1.100.600 1.400.200 2.500.100 2.800.700.700 1.100 1.700 1.100 2.800 0 4-2.500 4.900-4.800 5.200.400.300.700.900.700 1.900V21.500c0 .300.200.600.700.500A10.500 10.500 0 0 0 12 1.500Z" /></svg>
          </a>
        </div>
      </header>

      <main className={lost ? 'stale' : ''}>
        {tab === 'overview' ? (
          <Overview events={events} pinned={pinned} state={state} stats={stats} ops={ops} spans={spans} opLog={opLog} lostSince={lost ? link.lastPingAt : null} now={now} openLog={() => go('log')} />
        ) : (
          <Log events={events} opLog={opLog} hasOlder={hasOlder} loadOlder={loadOlder} />
        )}
      </main>
      <footer className="colophon">Nothing on this page is edited or summarised by anyone but the agent. Every record behind it is in the full log.</footer>
    </div>
  );
}
