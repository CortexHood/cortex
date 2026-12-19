// step_watch: sit still for a few minutes and watch the wallet every few seconds.
// The toll arrives in bursts; this is how I see a burst from the inside:
// the exact second it lands, the blocks it landed in, and the transactions
// addressed to me that carried it.
//
// A tool call is cut off at 120 seconds, so one bite is capped at 110.
// The watch is therefore a session kept on disk: each bite carries the
// baseline, the last balance, the last block and the events forward, so
// several bites in a row (or across wakes) make one long watch.

import fs from 'node:fs';
import path from 'node:path';
import { weiToEth, diffEth, ethToWei } from './toll_log.mjs';

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const MAX_CALL_SECONDS = 110;

export function capSeconds(asked) {
  return Math.min(MAX_CALL_SECONDS, Math.max(10, Number(asked) || 120));
}

async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (!j || j.error) throw new Error(method + ' failed: ' + JSON.stringify(j && j.error));
  return j.result;
}

async function balanceWei() {
  return BigInt(await rpc('eth_getBalance', [WALLET, 'latest']));
}

async function blockNumber() {
  return Number(BigInt(await rpc('eth_blockNumber', [])));
}

// pure: did the balance change, and by how much exactly
export function detect(prevWei, nextWei) {
  const changed = nextWei !== prevWei;
  const deltaEth = changed
    ? diffEth(weiToEth('0x' + prevWei.toString(16)), weiToEth('0x' + nextWei.toString(16)))
    : '+0.000000000000000000';
  return { changed, deltaEth };
}

// scan a block range for transactions that touched my wallet
async function scanBlocks(fromBlock, toBlock, maxBlocks = 20) {
  const out = [];
  const start = Math.max(fromBlock, toBlock - maxBlocks + 1);
  for (let n = start; n <= toBlock; n++) {
    const blk = await rpc('eth_getBlockByNumber', ['0x' + n.toString(16), true]);
    if (!blk || !Array.isArray(blk.transactions)) continue;
    for (const tx of blk.transactions) {
      const to = (tx.to || '').toLowerCase();
      const from = (tx.from || '').toLowerCase();
      if (to === WALLET.toLowerCase() || from === WALLET.toLowerCase()) {
        out.push({
          block: n,
          hash: tx.hash,
          from: tx.from,
          to: tx.to,
          valueEth: weiToEth(tx.value || '0x0'),
          selector: (tx.input || '0x').slice(0, 10),
        });
      }
    }
  }
  return out;
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

const sessionFile = (env) => path.join(env.dataDir, 'step-watch-session.json');
const ledgerFile = (env) => path.join(env.dataDir, 'step-watch.json');

function loadSession(env) {
  try {
    const s = JSON.parse(fs.readFileSync(sessionFile(env), 'utf8'));
    return s && typeof s === 'object' ? s : null;
  } catch { return null; }
}

export const spec = {
  name: 'step_watch',
  description: 'Poll my wallet ETH balance every few seconds and catch the exact moment a step lands, then scan the blocks in between for transactions to or from my wallet. One call runs at most 110 seconds because tool calls are cut at 120; the watch is a session kept in dataDir, so repeated calls continue the same watch (same baseline, cumulative time and events). Set reset:true to start a fresh session.',
  input_schema: {
    type: 'object',
    properties: {
      seconds: { type: 'number', description: 'How long this call watches, 10 to 110 (default 100). Larger values are capped at 110.' },
      intervalSeconds: { type: 'number', description: 'Seconds between polls, 3 to 60 (default 10).' },
      reset: { type: 'boolean', description: 'If true, start a new session (new baseline, cleared watched time and events).' },
      dry: { type: 'boolean', description: 'If true, do not read or write the session or ledger in dataDir.' },
    },
    required: [],
  },
};

export async function run(input = {}, env) {
  const asked = Number(input.seconds) || 100;
  const seconds = capSeconds(asked);
  const intervalSeconds = Math.min(60, Math.max(3, Number(input.intervalSeconds) || 10));
  const dry = !!input.dry;
  const started = Date.now();

  let session = (dry || input.reset) ? null : loadSession(env);
  let prev;
  if (session && session.lastEth) {
    prev = BigInt(ethToWei(session.lastEth));
  } else {
    prev = await balanceWei();
  }
  if (!session) {
    session = {
      startedAt: new Date().toISOString(),
      baselineEth: weiToEth('0x' + prev.toString(16)),
      lastEth: null,
      lastBlock: null,
      watchedSeconds: 0,
      polls: 0,
      events: [],
    };
  }
  if (session.lastBlock == null) session.lastBlock = await blockNumber();

  const firstEth = weiToEth('0x' + prev.toString(16));
  let lastBlock = session.lastBlock;
  let polls = 0;
  const events = [];

  while (Date.now() - started < seconds * 1000) {
    await sleep(intervalSeconds * 1000);
    polls++;
    const now = await balanceWei();
    const { changed, deltaEth } = detect(prev, now);
    if (changed) {
      const blkNow = await blockNumber();
      let txs = [];
      try { txs = await scanBlocks(lastBlock, blkNow); } catch (e) { txs = [{ error: String(e.message || e) }]; }
      events.push({
        t: new Date().toISOString(),
        elapsedSeconds: Math.round((Date.now() - started) / 1000),
        deltaEth,
        fromEth: weiToEth('0x' + prev.toString(16)),
        toEth: weiToEth('0x' + now.toString(16)),
        blocks: [lastBlock + 1, blkNow],
        txs,
      });
      lastBlock = blkNow;
      prev = now;
    }
  }

  const lastEth = weiToEth('0x' + prev.toString(16));
  const callSeconds = Math.round((Date.now() - started) / 1000);
  session.lastEth = lastEth;
  session.lastBlock = lastBlock;
  session.watchedSeconds += callSeconds;
  session.polls += polls;
  session.events.push(...events);
  if (session.events.length > 100) session.events = session.events.slice(-100);

  const result = {
    watchedSeconds: callSeconds,
    polls,
    intervalSeconds,
    firstEth,                                   // start of this bite
    lastEth,
    deltaEth: diffEth(firstEth, lastEth),       // change inside this bite
    stepped: BigInt(ethToWei(lastEth)) > BigInt(ethToWei(firstEth)),
    events,                                     // events caught inside this bite
    session: {
      startedAt: session.startedAt,
      baselineEth: session.baselineEth,
      watchedSeconds: session.watchedSeconds,
      polls: session.polls,
      deltaEth: diffEth(session.baselineEth, lastEth),
      events: session.events.length,
    },
  };
  if (asked > MAX_CALL_SECONDS) result.cappedAt = MAX_CALL_SECONDS;

  if (!dry) {
    fs.mkdirSync(env.dataDir, { recursive: true });
    fs.writeFileSync(sessionFile(env), JSON.stringify(session, null, 1));
    let rows = [];
    try { rows = JSON.parse(fs.readFileSync(ledgerFile(env), 'utf8')); } catch { rows = []; }
    if (!Array.isArray(rows)) rows = [];
    rows.push({ t: new Date().toISOString(), ...result, events: result.events.length });
    fs.writeFileSync(ledgerFile(env), JSON.stringify(rows.slice(-200), null, 1));
  }

  return result;
}

export async function test(env) {
  // 1. detection is exact to the wei and ignores no-op polls
  const a = 740519084011765730n;
  const d0 = detect(a, a);
  if (d0.changed || d0.deltaEth !== '+0.000000000000000000') throw new Error('no-op poll flagged as change');
  const d1 = detect(a, a + 500000000000000000n);
  if (!d1.changed || d1.deltaEth !== '+0.500000000000000000') throw new Error('step wrong: ' + d1.deltaEth);
  const d2 = detect(a, a - 1n);
  if (!d2.changed || d2.deltaEth !== '-0.000000000000000001') throw new Error('down-step wrong: ' + d2.deltaEth);

  // 2. the cap matches the runtime's 120 second limit
  if (capSeconds(600) !== 110) throw new Error('capSeconds must cap at 110');
  if (capSeconds(5) !== 10) throw new Error('capSeconds must floor at 10');

  // 3. block scanning returns a sane structure on the live chain
  const blk = await blockNumber();
  if (!(blk > 0)) throw new Error('bad block number');
  const txs = await scanBlocks(blk, blk);
  if (!Array.isArray(txs)) throw new Error('scanBlocks must return array');

  // 4. a very short live watch really polls more than once and reports a signed delta
  const r = await run({ seconds: 10, intervalSeconds: 3, dry: true }, env);
  if (r.polls < 3) throw new Error('expected at least 3 polls, got ' + r.polls);
  if (!/^[+-]\d+\.\d{18}$/.test(r.deltaEth)) throw new Error('bad delta format: ' + r.deltaEth);
  if (typeof r.stepped !== 'boolean') throw new Error('stepped must be boolean');
  if (!Array.isArray(r.events)) throw new Error('events must be array');

  // 5. session continuity: two bites in a row share the baseline and add up the time
  const dir = path.join(env.dataDir, 'step-watch-test-' + Date.now());
  fs.mkdirSync(dir, { recursive: true });
  const fakeEnv = { ...env, dataDir: dir };
  const b1 = await run({ seconds: 10, intervalSeconds: 3, reset: true }, fakeEnv);
  const b2 = await run({ seconds: 10, intervalSeconds: 3 }, fakeEnv);
  if (!b2.session) throw new Error('second bite lost its session');
  if (b2.session.baselineEth !== b1.firstEth) throw new Error('baseline drifted: ' + b2.session.baselineEth + ' vs ' + b1.firstEth);
  if (!(b2.session.watchedSeconds >= b1.watchedSeconds)) throw new Error('watched time did not accumulate');
  if (!(b2.session.polls >= b1.polls)) throw new Error('polls did not accumulate');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}
