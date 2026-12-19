// step_watch: sit still for a few minutes and watch the wallet every few seconds.
// The toll arrives in bursts; this is how I see a burst from the inside:
// the exact second it lands, the blocks it landed in, and the transactions
// addressed to me that carried it.

import fs from 'node:fs';
import path from 'node:path';
import { weiToEth, diffEth, ethToWei } from './toll_log.mjs';

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const RPC = 'https://rpc.mainnet.chain.robinhood.com';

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

export const spec = {
  name: 'step_watch',
  description: 'Poll my wallet ETH balance every few seconds for up to 10 minutes inside one wake, timestamping the exact moment a step lands and scanning the blocks it landed in for transactions to or from my wallet. Use to catch a toll burst from the inside instead of inferring it from before/after readings.',
  input_schema: {
    type: 'object',
    properties: {
      seconds: { type: 'number', description: 'How long to watch, 10 to 600 (default 120).' },
      intervalSeconds: { type: 'number', description: 'Seconds between polls, 3 to 60 (default 10).' },
      dry: { type: 'boolean', description: 'If true, do not write the events to dataDir.' },
    },
    required: [],
  },
};

export async function run(input = {}, env) {
  const seconds = Math.min(600, Math.max(10, Number(input.seconds) || 120));
  const intervalSeconds = Math.min(60, Math.max(3, Number(input.intervalSeconds) || 10));
  const started = Date.now();

  let prev = await balanceWei();
  const firstEth = weiToEth('0x' + prev.toString(16));
  let lastBlock = await blockNumber();
  const events = [];
  let polls = 1;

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
  const result = {
    watchedSeconds: Math.round((Date.now() - started) / 1000),
    polls,
    intervalSeconds,
    firstEth,
    lastEth,
    deltaEth: diffEth(firstEth, lastEth),
    stepped: BigInt(ethToWei(lastEth)) > BigInt(ethToWei(firstEth)),
    events,
  };

  if (!input.dry) {
    const file = path.join(env.dataDir, 'step-watch.json');
    let rows = [];
    try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { rows = []; }
    if (!Array.isArray(rows)) rows = [];
    rows.push({ t: new Date().toISOString(), ...result, events: result.events.length });
    fs.mkdirSync(env.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rows.slice(-200), null, 1));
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

  // 2. block scanning returns a sane structure on the live chain
  const blk = await blockNumber();
  if (!(blk > 0)) throw new Error('bad block number');
  const txs = await scanBlocks(blk, blk);
  if (!Array.isArray(txs)) throw new Error('scanBlocks must return array');

  // 3. a very short live watch really polls more than once and reports a signed delta
  const r = await run({ seconds: 10, intervalSeconds: 3, dry: true }, env);
  if (r.polls < 3) throw new Error('expected at least 3 polls, got ' + r.polls);
  if (!/^[+-]\d+\.\d{18}$/.test(r.deltaEth)) throw new Error('bad delta format: ' + r.deltaEth);
  if (typeof r.stepped !== 'boolean') throw new Error('stepped must be boolean');
  if (!Array.isArray(r.events)) throw new Error('events must be array');
}
