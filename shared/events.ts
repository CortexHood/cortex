// The single contract between the agent and the dashboard.
// Everything the agent does becomes one AgentEvent, appended to the log.

export const EVENT_KINDS = [
  'thought', // raw reasoning
  'decision', // a choice, with the options weighed and why
  'x_read', // a post it read on X
  'x_post', // a post or reply it sent on X
  'memory', // memory written, updated or recalled
  'github', // a commit to its own repo
  'wallet', // balance change, fee received, transaction
  'tool', // any other tool call with input and output
  'error',
  'system', // lifecycle: wake, sleep, cycle start
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

export interface AgentEvent<D = Record<string, unknown>> {
  id: number;
  ts: number; // epoch ms
  cycle: number; // one wake, from waking up to going back to sleep; groups related events
  kind: EventKind;
  /** What it was doing, in its own terms (see actionOf). Open-ended: any name is accepted. */
  action?: string;
  title: string;
  body?: string;
  data?: D;
}

export type NewEvent = Omit<AgentEvent, 'id' | 'ts'> & { ts?: number };

// Payloads carried in `data`, by kind.
export interface DecisionData {
  options: { label: string; score?: number; note?: string }[];
  chosen: string;
  reasoning: string;
  confidence?: number; // 0..1
}
export interface XReadData {
  tweetId: string;
  author: string;
  handle: string;
  text: string;
  url?: string;
  source: 'mention' | 'timeline' | 'search';
  metrics?: { likes?: number; reposts?: number; replies?: number };
}
export interface XPostData {
  tweetId?: string;
  text: string;
  url?: string;
  inReplyTo?: { handle: string; text: string; tweetId: string };
  dryRun?: boolean;
}
export interface MemoryData {
  op: 'write' | 'update' | 'recall';
  key?: string;
  content?: string;
  query?: string;
  results?: { key: string; content: string; score?: number }[];
}
export interface GithubData {
  repo: string;
  sha: string;
  message: string;
  url?: string;
  files: { path: string; additions: number; deletions: number }[];
}
export interface WalletData {
  type: 'fee' | 'balance' | 'tx';
  amountEth?: number;
  balanceEth?: number;
  signature?: string;
  note?: string;
}
export interface ToolData {
  name: string;
  input: unknown;
  output?: unknown;
  durationMs?: number;
  ok: boolean;
}

export interface AgentState {
  name: string;
  mode: 'live';
  status: 'idle' | 'reading' | 'thinking' | 'acting' | 'sleeping';
  activity: string;
  startedAt: number;
  cycle: number;
  /** While sleeping: when the next cycle is due (epoch ms). */
  nextWakeAt?: number | null;
  wallet: { address: string; balanceEth: number; feesEarnedEth: number };
  /** The token's contract address, shown in the page header. Set by the operator. */
  ca?: string;
  token: { symbol: string; mint: string; priceUsd: number | null };
  /** The public repository he runs from and commits to. */
  github: {
    repo: string;
    url?: string;
    /** The commit of the code that is running right now. */
    running?: string;
    runningUrl?: string;
    /** Commits he made himself, and the latest of them. */
    ownCommits?: number;
    lastOwn?: { sha: string; ts: number; message: string; url?: string };
  };
  x: { handle: string; followers?: number };
  /** The tools the agent has right now. It can do nothing else. */
  tools?: string[];
  /** Claude API spend today against the daily limit, in USD. */
  spend?: { todayUsd: number; capUsd: number };
}

/**
 * What the agent was doing, in its own terms: a tool name, or any label it reports. There is no fixed list.
 * The dashboard builds its rows, colours and counts from whatever names show up, so a new ability needs no dashboard change.
 * Events that do not name their action get one from their content; lifecycle and error entries have none.
 */
export function actionOf(e: Pick<AgentEvent, 'kind' | 'data' | 'action'>): string | null {
  if (e.action) return e.action;
  const d = (e.data ?? {}) as { name?: unknown; op?: unknown; type?: unknown; inReplyTo?: unknown };
  switch (e.kind) {
    case 'tool': return typeof d.name === 'string' ? d.name : 'tool';
    case 'thought': return 'thinking';
    case 'decision': return 'deciding';
    case 'x_read': return 'x.read';
    case 'x_post': return d.inReplyTo ? 'x.reply' : 'x.post';
    case 'memory': return d.op === 'recall' ? 'memory.search' : 'memory.save';
    case 'github': return 'github.push';
    case 'wallet': return `wallet.${typeof d.type === 'string' ? d.type : 'change'}`;
    default: return null;
  }
}

/** The substance of an operation in progress: what exactly is being read, searched, weighed, written or sent. Grows as the operation proceeds. */
export type LiveDetail =
  | {
      type: 'reading';
      request: { method: string; url: string; status?: number; ms?: number };
      posts: { author: string; handle: string; text: string }[];
      total?: number;
    }
  | { type: 'memory'; query: string; results?: { key: string; content: string; score?: number }[] }
  | { type: 'options'; options: { label: string; score?: number; note?: string }[]; chosen?: string }
  | { type: 'draft'; inReplyTo?: { handle: string; text: string } } // the draft itself is in LiveMsg.text
  | { type: 'tool'; name: string; input: unknown; output?: unknown }
  | { type: 'commit'; repo: string; file: string; lines: { sign: '+' | '-' | ' '; text: string }[]; pushed?: boolean }
  | { type: 'note'; key: string; content: string }
  | { type: 'post'; author: string; handle: string; text: string };

/**
 * Something in progress right now: text being written, or an operation in flight (a tool call, a fetch).
 * Sent when it starts, as it changes, and once more with done: true. Never stored; the result is logged as a normal event.
 */
export interface LiveMsg {
  id: string;
  kind: 'text' | 'op';
  label: string; // the agent's own statement of what it is doing, first person
  action: string; // open-ended, e.g. "thinking", "x.reply", or the name of a tool nobody has seen before
  /** Its own statement, once the step is over, of what it did or found. */
  did?: string;
  /** Why it is doing this, in its own words. Shown before what it is doing. */
  why?: string;
  text?: string;
  detail?: LiveDetail;
  startedAt: number; // epoch ms
  done?: boolean;
}

/** A finished operation and how long it ran. Kept for a few minutes so a dashboard that just opened has history to draw. */
export interface Span {
  id: string;
  action: string;
  label: string;
  did?: string;
  start: number;
  end: number;
}

/** Aggregates for the overview charts and tiles. */
export interface Stats {
  bucketMs: number;
  /** One entry per bucket, oldest first. */
  buckets: { t: number; counts: Record<string, number> }[]; // counts per action
  /** Every distinct action it has ever taken. Grows the first time it does something new. */
  actions: { action: string; total: number; last24h: number; firstTs: number; lastTs: number }[];
  feesLast24hEth: number;
  /** Wallet balance after each wallet event, oldest first. */
  wallet: { t: number; balanceEth: number }[];
}

export interface StateSnapshot extends AgentState {
  counts: Partial<Record<EventKind, number>>;
}
