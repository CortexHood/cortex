// The agent's memory, built so that it wakes up knowing who it is and where it is in its own life,
// the way a person does, instead of starting blank and having to go looking.
//
// Four layers, all written by the agent itself:
//   self      who it is, in its own words. Always in front of it. Old versions are kept.
//   diary     one entry per wake: what it did and what came of it. Its life in order.
//   chapters  its own summaries of older stretches of the diary, so the whole story stays in view as it grows.
//   notes     facts, lessons, plans. A few are pinned and always shown in full; the rest are listed and searchable.
//
// Nothing is ever silently dropped: a diary entry stays in view (in full, then in brief) until the agent itself
// has folded it into a chapter, and the full entry can always be read back.

import { db } from './store';

db.exec(`
  CREATE TABLE IF NOT EXISTS memory (key TEXT PRIMARY KEY, content TEXT NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS self (version INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, wake INTEGER NOT NULL, ts INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS diary (wake INTEGER PRIMARY KEY, ts INTEGER NOT NULL, entry TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chapters (id INTEGER PRIMARY KEY AUTOINCREMENT, from_wake INTEGER NOT NULL, to_wake INTEGER NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, ts INTEGER NOT NULL);
`);
for (const col of ['pinned INTEGER NOT NULL DEFAULT 0', 'created INTEGER', 'recalls INTEGER NOT NULL DEFAULT 0', 'last_recalled INTEGER']) {
  try { db.exec(`ALTER TABLE memory ADD COLUMN ${col}`); } catch { /* already there */ }
}

export const meta = {
  get: (k: string) => (db.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value,
  set: (k: string, v: string) =>
    void db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v),
};

// ---------- notes ----------

export type Note = { key: string; content: string; updated: number; pinned: number; created: number | null; recalls: number };
export const MAX_PINNED = 12;
const NOTE_COLS = 'key, content, updated, pinned, created, recalls';
export const notes = {
  all: () => db.prepare(`SELECT ${NOTE_COLS} FROM memory ORDER BY updated DESC`).all() as Note[],
  get: (key: string) => db.prepare(`SELECT ${NOTE_COLS} FROM memory WHERE key = ?`).get(key) as Note | undefined,
  pinned: () => db.prepare(`SELECT ${NOTE_COLS} FROM memory WHERE pinned = 1 ORDER BY key`).all() as Note[],
  /** `pinned` undefined keeps whatever the note had. */
  save(key: string, content: string, pinned?: boolean) {
    const now = Date.now();
    const old = notes.get(key);
    const pin = pinned == null ? (old?.pinned ?? 0) : pinned ? 1 : 0;
    if (pin && !old?.pinned && notes.pinned().length >= MAX_PINNED)
      throw new Error(`You already hold ${MAX_PINNED} pinned notes, which is the limit. Unpin one (save it again with pinned: false) or merge two before pinning another.`);
    db.prepare(
      'INSERT INTO memory (key, content, updated, pinned, created) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET content = excluded.content, updated = excluded.updated, pinned = excluded.pinned',
    ).run(key, content, now, pin, now);
    return { existed: !!old, pinned: !!pin };
  },
  remove: (key: string) => db.prepare('DELETE FROM memory WHERE key = ?').run(key).changes > 0,
  touch: (key: string) => void db.prepare('UPDATE memory SET recalls = recalls + 1, last_recalled = ? WHERE key = ?').run(Date.now(), key),
};

// ---------- self ----------

export type Self = { version: number; content: string; wake: number; ts: number };
export const self = {
  get: () => db.prepare('SELECT version, content, wake, ts FROM self ORDER BY version DESC LIMIT 1').get() as Self | undefined,
  set: (content: string, wake: number) => Number(db.prepare('INSERT INTO self (content, wake, ts) VALUES (?, ?, ?)').run(content, wake, Date.now()).lastInsertRowid),
  history: () => db.prepare('SELECT version, content, wake, ts FROM self ORDER BY version DESC').all() as Self[],
};

// ---------- diary and chapters ----------

export type Entry = { wake: number; ts: number; entry: string };
export type Chapter = { id: number; from_wake: number; to_wake: number; title: string; summary: string; ts: number };
export const diary = {
  add: (wake: number, entry: string) =>
    void db.prepare('INSERT INTO diary (wake, ts, entry) VALUES (?, ?, ?) ON CONFLICT(wake) DO UPDATE SET entry = excluded.entry').run(wake, Date.now(), entry),
  all: () => db.prepare('SELECT wake, ts, entry FROM diary ORDER BY wake').all() as Entry[],
  range: (from: number, to: number) => db.prepare('SELECT wake, ts, entry FROM diary WHERE wake BETWEEN ? AND ? ORDER BY wake').all(from, to) as Entry[],
};
export const chapters = {
  all: () => db.prepare('SELECT id, from_wake, to_wake, title, summary, ts FROM chapters ORDER BY from_wake').all() as Chapter[],
  add: (from: number, to: number, title: string, summary: string) =>
    void db.prepare('INSERT INTO chapters (from_wake, to_wake, title, summary, ts) VALUES (?, ?, ?, ?, ?)').run(from, to, title, summary, Date.now()),
};

// ---------- recall: one search across everything it has ever written down ----------

export type Recalled = { source: 'note' | 'diary' | 'chapter' | 'self'; key: string; content: string; score: number };
export function recall(query: string, limit = 8): Recalled[] {
  const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}_@]+/u).filter((w) => w.length > 2))];
  if (!words.length) return [];
  const now = Date.now();
  const score = (text: string, ts: number, boost = 0) => {
    const hay = text.toLowerCase();
    // A word counts fully if present, and half if only its stem is ("posting" finds "posts").
    const hits = words.reduce((n, w) => n + (hay.includes(w) ? 1 : w.length > 4 && hay.includes(w.slice(0, -2)) ? 0.5 : 0), 0);
    if (!hits) return 0;
    const ageDays = (now - ts) / 86_400_000;
    return +(hits / words.length + 0.15 / (1 + ageDays) + boost).toFixed(3);
  };
  const out: Recalled[] = [
    ...notes.all().map((n) => ({ source: 'note' as const, key: n.key, content: n.content, score: score(`${n.key} ${n.content}`, n.updated, (n.pinned ? 0.1 : 0) + Math.min(0.1, n.recalls * 0.01)) })),
    ...diary.all().map((d) => ({ source: 'diary' as const, key: `diary/wake-${d.wake}`, content: `${new Date(d.ts).toISOString()}: ${d.entry}`, score: score(d.entry, d.ts) })),
    ...chapters.all().map((c) => ({ source: 'chapter' as const, key: `chapter/wakes-${c.from_wake}-${c.to_wake}`, content: `${c.title}. ${c.summary}`, score: score(`${c.title} ${c.summary}`, c.ts) })),
    ...self.history().slice(1).map((s) => ({ source: 'self' as const, key: `self/version-${s.version}`, content: s.content, score: score(s.content, s.ts) })),
  ]
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  for (const r of out) if (r.source === 'note') notes.touch(r.key);
  return out;
}

// ---------- what it wakes up knowing ----------

const RECENT_FULL = 12; // newest diary entries shown in full
const CONSOLIDATE_AT = 15; // older, unsummarised entries before it is told to write a chapter
const BRIEF_MAX = 60;

export function span(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} seconds`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hours`;
  const d = Math.round(h / 24);
  return d < 60 ? `${d} days` : `${Math.round(d / 30)} months`;
}
const when = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
const brief = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export function bornAt() {
  const b = Number(meta.get('bornAt') ?? 0);
  if (b) return b;
  const first = diary.all()[0]?.ts ?? Date.now();
  meta.set('bornAt', String(first));
  return first;
}

/** Everything the agent is handed the moment it wakes. `extra` lines (budget and so on) are added under "Where you are". */
export function wakeContext(wake: number, extra: string[] = []) {
  const now = Date.now();
  const born = bornAt();
  const me = self.get();
  const all = diary.all();
  const chaps = chapters.all();
  const covered = chaps.length ? Math.max(...chaps.map((c) => c.to_wake)) : 0;
  const recent = all.slice(-RECENT_FULL);
  const older = all.slice(0, -RECENT_FULL).filter((e) => e.wake > covered);
  const pinned = notes.pinned();
  const rest = notes.all().filter((n) => !n.pinned);
  const last = all.at(-1);
  const note = meta.get('note');

  const parts: string[] = [];
  parts.push(
    [
      'You are awake.',
      '',
      '## Where you are',
      `- Now: ${new Date(now).toUTCString()}.`,
      all.length
        ? `- You first woke on ${when(born)} UTC. You have existed for ${span(now - born)}.`
        : '- This is the first time you have ever been awake. Nothing has happened to you yet.',
      `- This is wake number ${wake}.${last ? ` Your previous wake (number ${last.wake}) ended ${span(now - last.ts)} ago.` : ''}`,
      ...extra.map((l) => `- ${l}`),
    ].join('\n'),
  );

  parts.push(
    me
      ? `## Who you are\n${me.wake === 0 ? 'This is the character you were given to start with. You have not rewritten it yet. It is yours: rewrite it with self_update whenever it stops being true.' : `Your own words, version ${me.version}, last rewritten during wake ${me.wake} (${span(now - me.ts)} ago). Rewrite it with self_update whenever it stops being true.`}\n\n${me.content}`
      : '## Who you are\nYou have not written this yet. Before you sleep, use self_update to say who you are, what you are trying to do and what you believe so far. You will read it first thing every time you wake.',
  );

  if (all.length) {
    const life: string[] = ['## Your life so far'];
    if (chaps.length) life.push('Earlier chapters, as you summarised them:', ...chaps.map((c) => `- Wakes ${c.from_wake} to ${c.to_wake}, "${c.title}": ${c.summary}`));
    if (older.length) {
      life.push(
        `Older wakes you have not yet folded into a chapter (in brief; diary_read gives the full entries):`,
        ...older.slice(-BRIEF_MAX).map((e) => `- Wake ${e.wake} (${when(e.ts)}): ${brief(e.entry, 160)}`),
      );
      if (older.length > BRIEF_MAX) life.push(`…and ${older.length - BRIEF_MAX} before those, from wake ${older[0].wake}.`);
    }
    life.push('Your most recent wakes, from your own diary, oldest first:', ...recent.map((e) => `- Wake ${e.wake} (${when(e.ts)}, ${span(now - e.ts)} ago): ${e.entry}`));
    if (older.length >= CONSOLIDATE_AT)
      life.push(
        `\nWakes ${older[0].wake} to ${older.at(-1)!.wake} are piling up without a chapter. Early in this wake, read them with diary_read and write one with chapter_write, keeping what mattered: what you tried, what worked, what changed in you.`,
      );
    parts.push(life.join('\n'));
  }

  if (pinned.length) parts.push(['## What you hold closest', 'Your pinned notes, in full:', ...pinned.map((n) => `### ${n.key}\n${n.content}`)].join('\n'));
  if (rest.length)
    parts.push(
      [
        `## Your other notes (${rest.length})`,
        'Key and first line. Use memory_read for the whole note or memory_search to look across everything.',
        ...rest.slice(0, 80).map((n) => `- ${n.key}: ${brief(n.content, 110)}`),
        rest.length > 80 ? `…and ${rest.length - 80} older ones, reachable through memory_search.` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  if (note) parts.push(`## The note you left yourself before sleeping\n${note}`);
  return parts.join('\n\n');
}
