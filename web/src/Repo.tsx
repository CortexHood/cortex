import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AgentState } from '../../shared/events';
import { serverNow } from './clock';

/** The repository he runs from, so any step that touches his code can point at the real thing. */
export const RepoCtx = createContext<AgentState['github'] | undefined>(undefined);

/** Steps that work on his own repository. */
export const isCodeStep = (name: string) => /^code_(list|read|write|delete|check|adopt|undo)$/.test(name);

type Change = { path: string; change?: 'added' | 'changed' | 'removed'; additions?: number; deletions?: number };
type Problem = { path: string; error: string };

const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' ? (v as Record<string, any>) : {});

/** A string field out of tool input that may still be arriving, so a file can be shown while it is being written. */
function field(input: unknown, key: string): string | undefined {
  if (input && typeof input === 'object') {
    const v = (input as Record<string, unknown>)[key];
    return typeof v === 'string' ? v : undefined;
  }
  if (typeof input !== 'string') return undefined;
  const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(input);
  if (!m) return undefined;
  const raw = m[1].replace(/\\u[0-9a-fA-F]{0,3}$/, '');
  try { return JSON.parse(`"${raw}"`) as string; } catch { return raw; }
}

/** Where a file of his sits in the public repository. */
const inRepo = (path: string) => (path === 'front-page.md' ? 'README.md' : `self/${path}`);

/** Text that arrived whole is laid down over a few seconds when the step is fresh, so writing looks like writing. */
function useLaidDown(text: string, startedAt: number) {
  const fresh = useRef(serverNow() - startedAt < 12_000);
  const [n, setN] = useState(fresh.current ? 0 : Infinity);
  useEffect(() => {
    if (!fresh.current || n >= text.length) return;
    const perTick = Math.max(6, Math.ceil(text.length / 110)); // the whole file in about five and a half seconds
    const t = setTimeout(() => setN((x) => Math.min(text.length, (x === Infinity ? 0 : x) + perTick)), 50);
    return () => clearTimeout(t);
  }, [n, text]);
  return n >= text.length ? { shown: text, writing: false } : { shown: text.slice(0, n), writing: true };
}

const MAX_LINES = 400;

function File({ text, startedAt, animate, caret }: { text: string; startedAt: number; animate: boolean; caret: boolean }) {
  const laid = useLaidDown(text, startedAt);
  const shown = animate ? laid.shown : text;
  const writing = caret || (animate && laid.writing);
  const end = useRef<HTMLDivElement>(null);
  const lines = shown.split('\n');
  const from = writing ? Math.max(0, lines.length - MAX_LINES) : 0;
  const view = lines.slice(from, from + MAX_LINES);

  // While it is being written, the newest line stays in view inside the stage (never by scrolling the page).
  useLayoutEffect(() => {
    const box = end.current?.closest('.st-detail');
    if (writing && box) box.scrollTop = box.scrollHeight;
  }, [shown, writing]);

  return (
    <div className="gh-file" ref={end}>
      {view.map((l, i) => (
        <div key={from + i} className="gh-ln">
          <i>{from + i + 1}</i>
          <span>{l}{writing && i === view.length - 1 && <b className="caret" />}</span>
        </div>
      ))}
      {!writing && lines.length > from + MAX_LINES && <p className="gh-note">{lines.length - MAX_LINES} more lines</p>}
    </div>
  );
}

function Changes({ list }: { list?: Change[] }) {
  if (!list?.length) return null;
  const letter = { added: 'A', changed: 'M', removed: 'D' } as const;
  return (
    <ul className="gh-changes">
      {list.map((c) => (
        <li key={c.path} className={c.change ?? 'changed'}>
          <b>{letter[c.change ?? 'changed']}</b>
          <span>{inRepo(c.path)}</span>
          <em>{c.additions ? <span className="add">+{c.additions}</span> : null}{c.deletions ? <span className="del">-{c.deletions}</span> : null}</em>
        </li>
      ))}
    </ul>
  );
}

const STAGES = ['Draft', 'Tests', 'Commit', 'GitHub'] as const;

/**
 * A step on his own code, shown as what it is: work inside a public GitHub repository. The path he is in, the file
 * as he writes it, the tests he runs on it, and the commit that lands, each linked to the real page on GitHub.
 */
export function RepoStep({ name, input, output, live, startedAt }: { name: string; input: unknown; output?: unknown; live: boolean; startedAt: number }) {
  const github = useContext(RepoCtx);
  const url = github?.url;
  const repo = github?.repo ?? 'his repository';
  const out = obj(output);
  const failed = typeof output === 'string'; // a refused or broken call comes back as plain text
  const waiting = output === undefined;
  const path = field(input, 'path');
  const pending: Change[] | undefined = out.pending_changes ?? out.changes;

  let stage = 0;
  let status: ReactNode = 'working copy';
  let body: ReactNode = null;
  let crumbs = path ? inRepo(path) : 'self';

  switch (name) {
    case 'code_list': {
      const files: { path: string; bytes: number }[] = out.files ?? [];
      status = waiting ? 'opening…' : `${files.length} files${out.where === 'live' ? ', as running' : ', working copy'}`;
      const changed = new Map((pending ?? []).map((c) => [c.path, c.change]));
      body = (
        <ul className="gh-tree">
          {files.map((f) => (
            <li key={f.path} className={changed.get(f.path) ?? ''}>
              <span>{inRepo(f.path)}</span>
              {changed.has(f.path) && <b>{changed.get(f.path) === 'added' ? 'new' : 'edited'}</b>}
              <em>{f.bytes < 1024 ? `${f.bytes} B` : `${(f.bytes / 1024).toFixed(1)} KB`}</em>
            </li>
          ))}
        </ul>
      );
      break;
    }
    case 'code_read': {
      status = waiting ? 'opening…' : live ? 'reading' : 'read';
      body = typeof out.content === 'string' ? <File text={out.content} startedAt={startedAt} animate={false} caret={false} /> : null;
      break;
    }
    case 'code_write': {
      const content = field(input, 'content') ?? '';
      const lines = content ? content.split('\n').length : 0;
      status = waiting ? 'writing…' : failed ? 'not saved' : `${lines} lines, saved to the working copy`;
      body = (
        <>
          <File text={content} startedAt={startedAt} animate caret={live && waiting} />
          {!waiting && <Changes list={pending} />}
        </>
      );
      break;
    }
    case 'code_delete': {
      status = waiting ? 'deleting…' : failed ? 'not deleted' : 'deleted from the working copy';
      body = <><p className="gh-gone">{path ? inRepo(path) : ''}</p><Changes list={pending} /></>;
      break;
    }
    case 'code_check': {
      stage = 1;
      crumbs = 'self';
      const problems: Problem[] = out.problems ?? [];
      const tools: string[] = out.tools ?? [];
      status = waiting ? 'running every test…' : failed ? 'could not run' : out.ok ? `all ${tools.length} tools pass` : `${problems.length} failing`;
      body = (
        <>
          {waiting && <p className="gh-note">Every tool he wrote is loaded and run against its own test.</p>}
          <ul className="gh-checks">
            {problems.map((p, i) => <li key={`p${i}`} className="bad"><b>fail</b><span>{inRepo(p.path)}<small>{p.error}</small></span></li>)}
            {tools.map((t) => <li key={t}><b>pass</b><span>{t}</span></li>)}
          </ul>
          <Changes list={pending} />
        </>
      );
      break;
    }
    case 'code_adopt': {
      stage = waiting || !out.adopted ? 2 : out.pushed_to_public_repository === false ? 2 : 3;
      crumbs = 'self';
      const message = field(input, 'message') ?? '';
      const sha: string | undefined = out.commit;
      const problems: Problem[] = out.problems ?? [];
      status = waiting ? 'testing, then committing…' : failed ? 'refused' : !out.adopted ? 'refused: tests failed' : out.pushed_to_public_repository === false ? 'committed, not yet on GitHub' : 'pushed to GitHub';
      body = (
        <>
          <div className="gh-commit">
            <p>{message}</p>
            <footer>
              <span>{waiting ? 'CORTEX is committing this' : sha ? 'CORTEX committed' : 'not committed'}</span>
              {sha && (url ? <a href={`${url}/commit/${sha}`} target="_blank" rel="noreferrer">{sha}</a> : <code>{sha}</code>)}
              {sha && url && <a href={`${url}/commit/${sha}`} target="_blank" rel="noreferrer">see it on GitHub</a>}
            </footer>
          </div>
          {problems.length > 0 && <ul className="gh-checks">{problems.map((p, i) => <li key={i} className="bad"><b>fail</b><span>{inRepo(p.path)}<small>{p.error}</small></span></li>)}</ul>}
          {Array.isArray(out.tools_available_next_wake) && <p className="gh-note">{out.tools_available_next_wake.length} tools of his own from the next wake</p>}
        </>
      );
      break;
    }
    case 'code_undo': {
      stage = waiting ? 2 : 3;
      crumbs = 'self';
      status = waiting ? 'reverting…' : failed ? 'not undone' : 'last commit reverted';
      body = (
        <div className="gh-commit">
          <p>{field(input, 'reason') ?? ''}</p>
          {typeof out.undone === 'string' && <footer><span>undid</span><code>{out.undone}</code></footer>}
        </div>
      );
      break;
    }
  }

  const parts = crumbs.split('/');
  const hrefFor = (i: number) => (url ? `${url}/${i === parts.length - 1 && /\.\w+$/.test(parts[i]) ? 'blob' : 'tree'}/main/${parts.slice(0, i + 1).join('/')}` : undefined);

  return (
    <div className={`gh ${live ? 'live' : ''}`}>
      <div className="gh-bar">
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="3" r="1.6" /><circle cx="4" cy="13" r="1.6" /><circle cx="12" cy="5" r="1.6" /><path d="M4 4.6v6.8M12 6.6c0 3-8 1.6-8 4.8" /></svg>
        <span className="gh-path">
          {url ? <a href={url} target="_blank" rel="noreferrer">github.com/{repo}</a> : <span>{repo}</span>}
          {parts.map((p, i) => <span key={i}><i>/</i>{hrefFor(i) ? <a href={hrefFor(i)} target="_blank" rel="noreferrer">{p}</a> : p}</span>)}
        </span>
        <em className={waiting ? 'wait' : failed || (name === 'code_check' && out.ok === false) || (name === 'code_adopt' && out.adopted === false) ? 'bad' : 'ok'}>{status}</em>
      </div>
      <ol className="gh-stages" aria-label={`Stage: ${STAGES[stage]}`}>
        {STAGES.map((s, i) => <li key={s} className={i < stage ? 'past' : i === stage ? 'here' : ''}>{s}</li>)}
      </ol>
      {failed ? <p className="gh-refused">{output as string}</p> : body}
    </div>
  );
}
