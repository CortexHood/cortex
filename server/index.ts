import http from 'node:http';
import { existsSync, createReadStream, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { EVENT_KINDS, type EventKind, type LiveMsg, type NewEvent } from '../shared/events';
import { MODE } from './mode';
import { store } from './store';
import { startAgent } from './agent';
import { startSimulator } from './simulator';

// In production the host (Railway) chooses the port. In development the web dev server owns PORT, so it is ignored.
const PORT = Number(process.env.API_PORT ?? (process.env.NODE_ENV === 'production' ? process.env.PORT : undefined) ?? 8787);
// The agent process posts its events here with this token. Unset = HTTP ingest is off.
const INGEST_TOKEN = process.env.INGEST_TOKEN ?? '';
const DIST = resolve('web/dist');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

const json = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

const isKind = (k: string): k is EventKind => (EVENT_KINDS as readonly string[]).includes(k);

function authorized(req: http.IncomingMessage) {
  if (!INGEST_TOKEN) return false;
  const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
  const want = Buffer.from(INGEST_TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function readBody(req: http.IncomingMessage, max = 1_000_000) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new Error('body too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const path = url.pathname;

  try {
    if (path === '/api/events' && req.method === 'GET') {
      const p = url.searchParams;
      const kinds = (p.get('kinds') ?? '').split(',').filter(isKind);
      return json(res, 200, {
        events: store.query({
          before: Number(p.get('before')) || undefined,
          cycle: p.has('cycle') ? Number(p.get('cycle')) : undefined,
          kinds,
          q: p.get('q') || undefined,
          limit: Number(p.get('limit')) || undefined,
        }),
      });
    }

    if (path === '/api/state' && req.method === 'GET') return json(res, 200, store.snapshot());

    if (path === '/api/ping' && req.method === 'GET') return json(res, 200, { t: Date.now() });

    if (path === '/api/stats' && req.method === 'GET') return json(res, 200, store.stats());

    // Live feed: every new event and state change, as server-sent events.
    if (path === '/api/stream' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(`event: state\ndata: ${JSON.stringify(store.snapshot())}\n\n`);
      // Catch a new viewer up on what is in flight and what just finished.
      const snap = store.liveSnapshot();
      res.write(`event: spans\ndata: ${JSON.stringify(snap.spans)}\n\n`);
      for (const op of snap.ops) res.write(`event: live\ndata: ${JSON.stringify(op)}\n\n`);
      const off = store.subscribe((m) => {
        const payload = m.type === 'event' ? m.event : m.type === 'state' ? m.state : m.live;
        res.write(`event: ${m.type}\ndata: ${JSON.stringify(payload)}\n\n`);
      });
      // One ping a second carries the server clock, so a dashboard can tell a quiet agent from a dead link.
      const beat = setInterval(() => res.write(`event: ping\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`), 1000);
      req.on('close', () => (off(), clearInterval(beat)));
      return;
    }

    // Ingest from the agent process: one event, or a state patch.
    if ((path === '/api/events' || path === '/api/state' || path === '/api/live') && req.method === 'POST') {
      if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      if (path === '/api/state') return store.setState(body), json(res, 200, { ok: true });
      if (path === '/api/live') {
        const l = body as LiveMsg;
        if (typeof l.id !== 'string' || typeof l.action !== 'string' || !l.action || typeof l.startedAt !== 'number')
          return json(res, 400, { error: 'live needs id, action, startedAt' });
        store.live({
          id: l.id,
          kind: l.kind === 'text' ? 'text' : 'op',
          label: String(l.label ?? ''),
          action: l.action.slice(0, 80),
          did: typeof l.did === 'string' ? l.did.slice(0, 400) : undefined,
          why: typeof l.why === 'string' ? l.why.slice(0, 400) : undefined,
          text: l.text == null ? undefined : String(l.text),
          detail: l.detail && typeof l.detail === 'object' ? l.detail : undefined,
          startedAt: l.startedAt,
          done: !!l.done,
        });
        return json(res, 200, { ok: true });
      }
      const e = body as NewEvent;
      if (!isKind(e.kind) || typeof e.title !== 'string' || typeof e.cycle !== 'number')
        return json(res, 400, { error: 'event needs kind, title, cycle' });
      return json(res, 200, store.append({ cycle: e.cycle, kind: e.kind, action: typeof e.action === 'string' && e.action ? e.action.slice(0, 80) : undefined, title: e.title, body: e.body, data: e.data, ts: e.ts }));
    }

    if (path.startsWith('/api/')) return json(res, 404, { error: 'not found' });

    // Built dashboard (after `npm run build`); in dev, Vite serves it instead.
    if (req.method === 'GET' && existsSync(DIST)) {
      let file = normalize(join(DIST, decodeURIComponent(path)));
      if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
      return void createReadStream(file).pipe(res);
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 400, { error: err instanceof Error ? err.message : 'bad request' });
  }
});

server.listen(PORT, () => {
  console.log(`event log server on http://localhost:${PORT}`);
  console.log(`agent mode: ${MODE}`);
  if (MODE === 'sim') startSimulator();
  else if (MODE === 'external') store.setState({ mode: 'live' });
  else startAgent();
  // Public addresses the operator sets as variables on the host. They appear on the page as soon as they are set.
  if (MODE !== 'sim') {
    const address = process.env.WALLET_ADDRESS?.trim();
    store.setState({ ca: process.env.CONTRACT_ADDRESS?.trim() || undefined, ...(address ? { wallet: { ...store.getState().wallet, address } } : {}) });
  }
});
