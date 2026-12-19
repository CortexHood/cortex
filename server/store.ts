import { DatabaseSync } from 'node:sqlite';
import { scrub } from './secrets';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MODE } from './mode';
import { actionOf } from '../shared/events';
import type { AgentEvent, AgentState, EventKind, LiveMsg, NewEvent, Span, StateSnapshot, Stats } from '../shared/events';

// The simulator and the real agent never share a log.
const DATA_DIR = process.env.DATA_DIR ?? 'data'; // on Railway: the mounted volume, so memory survives redeploys
const DB_PATH = process.env.DB_PATH ?? `${DATA_DIR}/${MODE === 'sim' ? 'sim.db' : 'live.db'}`;
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    cycle INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    data TEXT
  );
  CREATE INDEX IF NOT EXISTS events_kind ON events (kind, id);
  CREATE INDEX IF NOT EXISTS events_cycle ON events (cycle, id);
  CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

try { db.exec('ALTER TABLE events ADD COLUMN action TEXT'); } catch { /* already there */ }
db.exec('CREATE INDEX IF NOT EXISTS events_action ON events (action, id)');

type Row = { action: string | null; id: number; ts: number; cycle: number; kind: string; title: string; body: string | null; data: string | null };

const toEvent = (r: Row): AgentEvent => ({
  id: r.id,
  ts: r.ts,
  cycle: r.cycle,
  kind: r.kind as EventKind,
  title: r.title,
  ...(r.action != null ? { action: r.action } : {}),
  ...(r.body != null ? { body: r.body } : {}),
  ...(r.data != null ? { data: JSON.parse(r.data) } : {}),
});

const defaultState: AgentState = {
  name: process.env.AGENT_NAME ?? 'CORTEX',
  mode: 'live',
  status: 'idle',
  activity: 'waiting for the agent to connect',
  startedAt: Date.now(),
  cycle: 0,
  wallet: { address: '', balanceEth: 0, feesEarnedEth: 0 },
  token: { symbol: '', mint: '', priceUsd: null },
  github: { repo: '' },
  x: { handle: '' },
};

type Listener = (
  msg: { type: 'event'; event: AgentEvent } | { type: 'state'; state: StateSnapshot } | { type: 'live'; live: LiveMsg },
) => void;
const listeners = new Set<Listener>();

// What is in flight right now, and what recently finished: memory only, for dashboards that connect mid-stream.
const active = new Map<string, LiveMsg>();
let recent: Span[] = [];

const insert = db.prepare('INSERT INTO events (ts, cycle, kind, title, body, data, action) VALUES (?, ?, ?, ?, ?, ?, ?)');

// Entries logged before actions were named get theirs worked out once.
{
  const old = db.prepare("SELECT * FROM events WHERE action IS NULL AND kind NOT IN ('system', 'error')").all() as Row[];
  const set = db.prepare('UPDATE events SET action = ? WHERE id = ?');
  for (const r of old) set.run(actionOf(toEvent(r)), r.id);
}

let state: AgentState = (() => {
  const row = db.prepare("SELECT value FROM state WHERE key = 'agent'").get() as { value: string } | undefined;
  return row ? { ...defaultState, ...JSON.parse(row.value) } : defaultState;
})();

export const store = {
  /** Append one event to the permanent log and push it to every open dashboard. */
  append(e: NewEvent): AgentEvent {
    e = scrub(e); // everything stored here is public, so nothing private may pass
    const ts = e.ts ?? Date.now();
    const action = actionOf(e);
    const res = insert.run(ts, e.cycle, e.kind, e.title, e.body ?? null, e.data ? JSON.stringify(e.data) : null, action);
    const event: AgentEvent = { ...e, ...(action ? { action } : {}), id: Number(res.lastInsertRowid), ts };
    for (const l of listeners) l({ type: 'event', event });
    return event;
  },

  query(opts: { before?: number; kinds?: EventKind[]; cycle?: number; q?: string; limit?: number }): AgentEvent[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.before) (where.push('id < ?'), params.push(opts.before));
    if (opts.cycle != null) (where.push('cycle = ?'), params.push(opts.cycle));
    if (opts.kinds?.length) {
      where.push(`kind IN (${opts.kinds.map(() => '?').join(',')})`);
      params.push(...opts.kinds);
    }
    if (opts.q) {
      where.push('(title LIKE ? OR body LIKE ? OR data LIKE ?)');
      const like = `%${opts.q}%`;
      params.push(like, like, like);
    }
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${limit}`;
    return (db.prepare(sql).all(...params) as Row[]).map(toEvent);
  },

  maxCycle(): number {
    const r = db.prepare('SELECT MAX(cycle) AS c FROM events').get() as { c: number | null };
    return r.c ?? 0;
  },

  /** Push in-progress text to open dashboards without storing it. */
  live(live: LiveMsg) {
    live = scrub(live);
    if (live.done) {
      active.delete(live.id);
      const now = Date.now();
      recent = [...recent.filter((s) => s.end > now - 180_000), { id: live.id, action: live.action, label: live.label, did: live.did, start: live.startedAt, end: now }];
    } else active.set(live.id, live);
    for (const l of listeners) l({ type: 'live', live });
  },

  liveSnapshot: () => ({ ops: [...active.values()], spans: recent }),

  stats(bucketMs = 15_000, n = 40): Stats {
    const now = Date.now();
    const first = Math.floor(now / bucketMs) - n + 1;
    const rows = db
      .prepare('SELECT CAST(ts / ? AS INTEGER) AS b, action, COUNT(*) AS n FROM events WHERE ts >= ? AND action IS NOT NULL GROUP BY b, action')
      .all(bucketMs, first * bucketMs) as { b: number; action: string; n: number }[];
    const buckets: Stats['buckets'] = Array.from({ length: n }, (_, i) => ({ t: (first + i) * bucketMs, counts: {} }));
    for (const r of rows) {
      const slot = buckets[r.b - first];
      if (slot) slot.counts[r.action] = r.n;
    }
    const dayAgo = now - 86_400_000;
    const actions = db
      .prepare(
        'SELECT action, COUNT(*) AS total, SUM(ts >= ?) AS last24h, MIN(ts) AS firstTs, MAX(ts) AS lastTs FROM events WHERE action IS NOT NULL GROUP BY action ORDER BY firstTs',
      )
      .all(dayAgo) as Stats['actions'];
    const fees = db
      .prepare(
        "SELECT COALESCE(SUM(json_extract(data, '$.amountEth')), 0) AS s FROM events WHERE kind = 'wallet' AND json_extract(data, '$.type') = 'fee' AND ts >= ?",
      )
      .get(dayAgo) as { s: number };
    const wallet = (
      db
        .prepare(
          "SELECT ts AS t, json_extract(data, '$.balanceEth') AS balanceEth FROM events WHERE kind = 'wallet' AND json_extract(data, '$.balanceEth') IS NOT NULL ORDER BY id DESC LIMIT 200",
        )
        .all() as { t: number; balanceEth: number }[]
    ).reverse();
    return { bucketMs, buckets, actions, feesLast24hEth: fees.s, wallet };
  },

  snapshot(): StateSnapshot {
    const rows = db.prepare('SELECT kind, COUNT(*) AS n FROM events GROUP BY kind').all() as { kind: EventKind; n: number }[];
    return { ...state, counts: Object.fromEntries(rows.map((r) => [r.kind, r.n])) };
  },

  setState(patch: Partial<AgentState>) {
    patch = scrub(patch);
    state = { ...state, ...patch };
    db.prepare("INSERT INTO state (key, value) VALUES ('agent', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      JSON.stringify(state),
    );
    const snap = store.snapshot();
    for (const l of listeners) l({ type: 'state', state: snap });
  },

  getState: () => state,

  subscribe(l: Listener) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};
