import type { ReactNode } from 'react';
import type { AgentEvent, LiveMsg, StateSnapshot } from '../../shared/events';
import { Tick } from './clock';
import { secs } from './fmt';
import type { Link } from './useFeed';

function Vital({ label, tone, children, hint }: { label: string; tone?: 'ok' | 'warn' | 'bad'; children: ReactNode; hint: string }) {
  return (
    <div className={`vital ${tone ?? ''}`} title={hint}>
      <div className="vital-label">{tone && <i />}{label}</div>
      <div className="vital-value">{children}</div>
    </div>
  );
}

// Events per second for the last minute, as 60 thin bars.
function RateBars({ events, now }: { events: AgentEvent[]; now: number }) {
  const bins = new Array<number>(60).fill(0);
  for (const e of events) {
    const age = now - e.ts;
    if (age >= 60_000) break; // newest first
    if (age >= 0) bins[59 - Math.floor(age / 1000)]++;
  }
  const max = Math.max(3, ...bins);
  return (
    <div className="ratebars" aria-hidden>
      {bins.map((n, i) => <i key={i} style={{ height: `${Math.max(n ? 18 : 6, (n / max) * 100)}%`, opacity: n ? 1 : 0.25 }} />)}
    </div>
  );
}

export function Vitals({ events, state, ops, link, lost }: { events: AgentEvent[]; state: StateSnapshot | null; ops: LiveMsg[]; link: Link; lost: boolean }) {
  const cycleStart = state ? events.filter((e) => e.cycle === state.cycle).at(-1)?.ts : undefined;
  const writing = ops.find((o) => o.kind === 'text' && o.text);

  return (
    <div className={`vitals ${lost ? 'stale' : ''}`}>
      <Vital label="Link" tone={lost ? 'bad' : link.rttMs == null ? 'warn' : 'ok'} hint="Round trip between this browser and the agent's server, measured every 5 seconds">
        {lost ? 'Lost' : link.rttMs == null ? '…' : <>{link.rttMs}<small> ms</small></>}
      </Vital>
      <Vital label="Stream delay" hint="How long the most recent event took to get from the agent to this screen">
        {link.delayMs == null ? '…' : <>{link.delayMs}<small> ms</small></>}
      </Vital>
      <Tick>
        {(now) => {
          const quiet = link.lastSignalAt == null ? null : now - link.lastSignalAt;
          return (
            <Vital label="Last signal" tone={quiet == null ? undefined : lost ? 'bad' : quiet > 30_000 && state?.status !== 'sleeping' ? 'warn' : 'ok'} hint="Time since the agent last sent anything">
              {quiet == null ? '…' : <>{secs(quiet)}<small> ago</small></>}
            </Vital>
          );
        }}
      </Tick>
      <Tick ms={1000}>
        {(now) => (
          <Vital label="Events, last minute" hint="Each bar is one second">
            <span>{events.filter((e) => e.ts > now - 60_000).length}</span>
            <RateBars events={events} now={now} />
          </Vital>
        )}
      </Tick>
      <Tick>
        {(now) =>
          lost ? (
            <Vital label={`Wake ${state?.cycle ?? 0}`} hint="Unknown while the signal is lost"><small>unknown</small></Vital>
          ) : state?.status === 'sleeping' && state.nextWakeAt ? (
            <Vital label="Next wake in" hint="It chose this wake time itself">{secs(state.nextWakeAt - now)}</Vital>
          ) : state?.status === 'idle' ? (
            <Vital label="Agent" hint="The agent is not in a wake right now"><small>not running</small></Vital>
          ) : (
            <Vital label={`Wake ${state?.cycle ?? 0} running`} hint="Time since it woke up">
              {cycleStart ? secs(now - cycleStart) : '…'}
            </Vital>
          )
        }
      </Tick>
      <Tick ms={250}>
        {(now) => {
          const words = writing?.text?.split(/\s+/).length ?? 0;
          const rate = writing ? words / Math.max(0.3, (now - writing.startedAt) / 1000) : 0;
          return (
            <Vital label="Writing speed" hint="Words per second of the text being written right now">
              {writing ? <>{rate.toFixed(1)}<small> words/s</small></> : <small>not writing</small>}
            </Vital>
          );
        }}
      </Tick>
    </div>
  );
}
