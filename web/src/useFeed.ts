import { useCallback, useEffect, useRef, useState } from "react";
import { actionOf } from "../../shared/events";
import type {
  AgentEvent,
  EventKind,
  LiveMsg,
  Span,
  StateSnapshot,
  Stats,
} from "../../shared/events";
export type { Span };
import { serverNow, setClockOffset } from "./clock";

const MAX_IN_MEMORY = 5000;
const PANEL_KINDS: EventKind[] = [
  "thought",
  "decision",
  "x_read",
  "x_post",
  "memory",
  "github",
  "wallet",
];

/** An operation as the console shows it: its latest detail, and when it finished (if it has). */
export interface OpEntry {
  msg: LiveMsg;
  endedAt?: number;
}

/** Health of the connection between this browser and the agent's server. */
export interface Link {
  rttMs: number | null; // round trip, measured every few seconds
  delayMs: number | null; // how long the last event took to reach this screen
  lastPingAt: number | null; // local time of the last per-second ping
  lastSignalAt: number | null; // server time of the last event or live update
}

// Newest first, no duplicates.
export function merge(a: AgentEvent[], b: AgentEvent[]) {
  const byId = new Map<number, AgentEvent>();
  for (const e of a) byId.set(e.id, e);
  for (const e of b) byId.set(e.id, e);
  return [...byId.values()].sort((x, y) => y.id - x.id).slice(0, MAX_IN_MEMORY);
}

// Apply one new event to the chart aggregates straight away, without waiting for the next refresh.
function bump(s: Stats, e: AgentEvent): Stats {
  const buckets = s.buckets.slice();
  let last = buckets[buckets.length - 1];
  while (last && e.ts >= last.t + s.bucketMs) {
    buckets.push((last = { t: last.t + s.bucketMs, counts: {} }));
    buckets.shift();
  }
  const i = buckets.findIndex((b) => e.ts >= b.t && e.ts < b.t + s.bucketMs);
  const act = actionOf(e);
  if (i >= 0 && act)
    buckets[i] = { ...buckets[i], counts: { ...buckets[i].counts, [act]: (buckets[i].counts[act] ?? 0) + 1 } };
  // The list of everything it has ever done grows the instant it does something new.
  let actions = s.actions;
  if (act) {
    const k = actions.findIndex((a) => a.action === act);
    actions =
      k >= 0
        ? actions.map((a, j) => (j === k ? { ...a, total: a.total + 1, last24h: a.last24h + 1, lastTs: e.ts } : a))
        : [...actions, { action: act, total: 1, last24h: 1, firstTs: e.ts, lastTs: e.ts }];
  }
  const d = e.data as
    { type?: string; amountEth?: number; balanceEth?: number } | undefined;
  const isWallet = e.kind === "wallet";
  return {
    ...s,
    buckets,
    actions,
    feesLast24hEth:
      s.feesLast24hEth +
      (isWallet && d?.type === "fee" ? (d.amountEth ?? 0) : 0),
    wallet:
      isWallet && d?.balanceEth != null
        ? [...s.wallet, { t: e.ts, balanceEth: d.balanceEth }]
        : s.wallet,
  };
}

export function useFeed() {
  const [events, setEvents] = useState<AgentEvent[]>([]);
  // The latest few of each kind, so overview panels are full even when a kind is rare.
  const [pinned, setPinned] = useState<AgentEvent[]>([]);
  const [state, setState] = useState<StateSnapshot | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [ops, setOps] = useState<LiveMsg[]>([]); // in flight right now
  const [spans, setSpans] = useState<Span[]>([]);
  const [opLog, setOpLog] = useState<OpEntry[]>([]);
  const [link, setLink] = useState<Link>({
    rttMs: null,
    delayMs: null,
    lastPingAt: null,
    lastSignalAt: null,
  });
  const [connected, setConnected] = useState(false);
  // True when the per-second pings have stopped: the link is down, whatever the page still shows.
  const [lost, setLost] = useState(false);
  const lastPing = useRef<number | null>(null);
  const [hasOlder, setHasOlder] = useState(true);
  const loading = useRef(false);

  useEffect(() => {
    const backfill = () =>
      fetch("/api/events?limit=300")
        .then((r) => r.json())
        .then((d: { events: AgentEvent[] }) =>
          setEvents((prev) => merge(prev, d.events)),
        )
        .catch(() => {});

    // EventSource gives up for good if the server answers with an error (as a proxy does while the
    // server is down), so reconnecting is handled here rather than left to the browser.
    let es: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const src = new EventSource("/api/stream");
      es = src;
      src.addEventListener("state", (m) =>
        setState(JSON.parse((m as MessageEvent).data)),
      );
      src.onopen = () => {
        setConnected(true);
        setOps([]);
        setOpLog((prev) => prev.filter((o) => o.endedAt != null)); // anything in flight before a reconnect may have finished unseen
        backfill(); // also covers events missed while disconnected
      };
      src.onerror = () => {
        setConnected(false);
        if (src.readyState === EventSource.CLOSED) {
          clearTimeout(retry);
          retry = setTimeout(connect, 2000);
        }
      };
      src.addEventListener("event", (m) => {
        const e = JSON.parse((m as MessageEvent).data) as AgentEvent;
        const now = serverNow();
        setEvents((prev) => merge(prev, [e]));
        setLink((l) => ({
          ...l,
          delayMs: Math.max(0, Math.round(now - e.ts)),
          lastSignalAt: now,
        }));
        setStats((s) => (s ? bump(s, e) : s));
        setState((s) =>
          s
            ? {
                ...s,
                counts: { ...s.counts, [e.kind]: (s.counts[e.kind] ?? 0) + 1 },
              }
            : s,
        );
      });
      src.addEventListener("live", (m) => {
        const l = JSON.parse((m as MessageEvent).data) as LiveMsg;
        const now = serverNow();
        setOpLog((prev) => {
          const k = prev.findIndex((o) => o.msg.id === l.id);
          const entry: OpEntry = {
            msg: { ...(k >= 0 ? prev[k].msg : {}), ...l },
            endedAt: l.done ? now : undefined,
          };
          return (k >= 0 ? [...prev.slice(0, k), entry, ...prev.slice(k + 1)] : [...prev, entry]).slice(-80);
        });
        setOps((prev) => {
          const rest = prev.filter((o) => o.id !== l.id);
          return l.done ? rest : [...rest, l];
        });
        if (l.done)
          setSpans((prev) => [
            ...prev.filter((s) => s.end > now - 180_000 && s.id !== l.id),
            {
              id: l.id,
              action: l.action,
              label: l.label,
              did: l.did,
              start: l.startedAt,
              end: now,
            },
          ]);
        setLink((k) => ({ ...k, lastSignalAt: now }));
      });
      src.addEventListener("spans", (m) =>
        setSpans(JSON.parse((m as MessageEvent).data)),
      );
      src.addEventListener("ping", () => {
        lastPing.current = Date.now();
        setLink((l) => ({ ...l, lastPingAt: lastPing.current }));
      });
    };
    connect();
    // A dead link does not always raise an error (a proxy can hold the stream open in silence),
    // so when the pings stop, drop the connection and dial again every few seconds.
    let lastDial = Date.now();
    const watchdog = setInterval(() => {
      const silent = lastPing.current != null && Date.now() - lastPing.current > 3500;
      setLost(silent);
      if (silent && Date.now() - lastDial > 3000) {
        lastDial = Date.now();
        clearTimeout(retry);
        es?.close();
        setConnected(false);
        connect();
      }
    }, 500);
    return () => {
      es?.close();
      clearTimeout(retry);
      clearInterval(watchdog);
    };
  }, []);

  // Measure the round trip and sync to the server's clock.
  useEffect(() => {
    const probe = async () => {
      try {
        const t0 = performance.now();
        const sent = Date.now();
        const { t } = (await (
          await fetch("/api/ping", { cache: "no-store" })
        ).json()) as { t: number };
        const rtt = performance.now() - t0;
        setClockOffset(t + rtt / 2 - (sent + rtt));
        setLink((l) => ({ ...l, rttMs: Math.round(rtt) }));
      } catch {
        setLink((l) => ({ ...l, rttMs: null }));
      }
    };
    probe();
    const t = setInterval(probe, 5000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const load = () =>
      fetch("/api/stats")
        .then((r) => r.json())
        .then(setStats)
        .catch(() => {});
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    Promise.all(
      PANEL_KINDS.map((k) =>
        fetch(`/api/events?kinds=${k}&limit=8`).then(
          (r) => r.json() as Promise<{ events: AgentEvent[] }>,
        ),
      ),
    )
      .then((rs) => setPinned(rs.flatMap((r) => r.events)))
      .catch(() => {});
  }, []);

  const loadOlder = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try {
      const oldest = events.length ? events[events.length - 1].id : undefined;
      const r = await fetch(
        `/api/events?limit=300${oldest ? `&before=${oldest}` : ""}`,
      );
      const d = (await r.json()) as { events: AgentEvent[] };
      if (d.events.length < 300) setHasOlder(false);
      setEvents((prev) => merge(prev, d.events));
    } finally {
      loading.current = false;
    }
  }, [events]);

  return {
    events,
    pinned,
    state,
    stats,
    ops,
    spans,
    opLog,
    link,
    lost,
    connected,
    hasOlder,
    loadOlder,
  };
}
