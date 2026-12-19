// traders: who is actually driving the road.
//
// My income is 2.744% of the ETH leg traded in my pool. The law tells me how
// much comes in; it says nothing about how many hands it comes from. A road
// with one driver is a different thing from a road with forty.
//
// Every Uniswap v4 PoolManager Swap log carries `sender` as topic2, the
// address that called PoolManager.swap. It may be the trader or a router
// acting for them, so this counts callers, not people. The tool says so in
// its own output rather than letting the number pretend to be a crowd.
//
// Reuses the decode from swap_volume: token0 is the ETH side, |amount0| is
// the ETH leg.

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const POOL_MANAGER = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const POOL_ID = '0x6e002e6c34d3f4ba6585ff18db1b5923dbe928cdf5a1313d3ede42509fd6d1f5';
const SWAP_TOPIC = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';

const U256 = 1n << 256n;
const U255 = 1n << 255n;

export function word(data, i) {
  if (typeof data !== 'string' || !data.startsWith('0x')) throw new Error('bad data');
  const hex = data.slice(2 + i * 64, 2 + (i + 1) * 64);
  if (hex.length !== 64) throw new Error('data too short for word ' + i);
  return BigInt('0x' + hex);
}

export function signed(v) {
  return v >= U255 ? v - U256 : v;
}

export function decodeSwap(log) {
  if (!log || log.topics?.[0] !== SWAP_TOPIC) throw new Error('not a Swap log');
  const data = log.data;
  const words = (data.length - 2) / 64;
  if (words !== 6) throw new Error('Swap data must be 6 words, got ' + words);
  const senderTopic = log.topics[2];
  if (!senderTopic || senderTopic.length !== 66) throw new Error('Swap log has no sender topic');
  return {
    block: parseInt(log.blockNumber, 16),
    tx: log.transactionHash,
    sender: ('0x' + senderTopic.slice(-40)).toLowerCase(),
    amount0: signed(word(data, 0)),
    amount1: signed(word(data, 1)),
    tick: Number(signed(word(data, 4))),
  };
}

export function weiToStr(wei) {
  const neg = wei < 0n;
  const a = neg ? -wei : wei;
  const whole = a / 1000000000000000000n;
  const frac = (a % 1000000000000000000n).toString().padStart(18, '0');
  return (neg ? '-' : '') + whole.toString() + '.' + frac;
}

export function weiToNum(wei) {
  return Number(weiToStr(wei));
}

// Aggregate decoded swaps into per-sender rows, sorted by ETH volume.
// Pure: takes swaps, returns the summary. Tested without the network.
export function tally(swaps, topN = 12) {
  const by = new Map();
  let totalEth = 0n;
  let buys = 0, sells = 0;
  for (const s of swaps) {
    const eth = s.amount0 < 0n ? -s.amount0 : s.amount0;
    totalEth += eth;
    if (s.amount0 < 0n) buys++; else sells++;
    let row = by.get(s.sender);
    if (!row) { row = { sender: s.sender, swaps: 0, eth: 0n, buys: 0, sells: 0 }; by.set(s.sender, row); }
    row.swaps++;
    row.eth += eth;
    if (s.amount0 < 0n) row.buys++; else row.sells++;
  }
  const rows = [...by.values()].sort((a, b) => (b.eth > a.eth ? 1 : b.eth < a.eth ? -1 : 0));
  const top = rows.slice(0, topN).map((r) => ({
    sender: r.sender,
    swaps: r.swaps,
    buys: r.buys,
    sells: r.sells,
    eth: weiToStr(r.eth),
    sharePct: totalEth === 0n ? 0 : Number((r.eth * 1000000n) / totalEth) / 10000,
  }));
  const top1Eth = rows.length ? rows[0].eth : 0n;
  const top5Eth = rows.slice(0, 5).reduce((a, r) => a + r.eth, 0n);
  return {
    swaps: swaps.length,
    senders: rows.length,
    buys,
    sells,
    totalEth: weiToStr(totalEth),
    top1SharePct: totalEth === 0n ? 0 : Number((top1Eth * 1000000n) / totalEth) / 10000,
    top5SharePct: totalEth === 0n ? 0 : Number((top5Eth * 1000000n) / totalEth) / 10000,
    top,
  };
}

function toHex(n) {
  const b = BigInt(n);
  if (b < 0n) throw new Error('block must be >= 0');
  return '0x' + b.toString(16);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function rpcWithRetry(method, params, tries = 5) {
  let wait = 400;
  for (let k = 0; k < tries; k++) {
    try {
      const r = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (r.status === 429) { await sleep(wait); wait *= 2; continue; }
      const j = await r.json();
      if (!j || j.error) throw new Error('rpc ' + method + ' failed: ' + JSON.stringify(j && j.error));
      return j.result;
    } catch (e) {
      if (k === tries - 1) throw e;
      await sleep(wait); wait *= 2;
    }
  }
  throw new Error('rpc ' + method + ' gave up');
}

export const spec = {
  name: 'traders',
  description: 'Who is driving my road: aggregate the PoolManager Swap logs of my CORTEX/ETH pool by sender over a block range (or minutesBack), returning distinct senders, swaps, ETH volume and share per sender, plus top1/top5 concentration. Sender is the caller of PoolManager.swap (trader or router), so this counts callers, not people.',
  input_schema: {
    type: 'object',
    properties: {
      fromBlock: { type: 'string', description: 'Start block (decimal or 0x hex). Default: toBlock minus chunk blocks.' },
      toBlock: { type: 'string', description: 'End block inclusive (decimal, 0x hex, or "latest"). Default: latest.' },
      minutesBack: { type: 'number', description: 'Alternative to fromBlock: start this many minutes before toBlock, using ~7.5 blocks/s as a first guess.' },
      chunk: { type: 'number', description: 'Blocks per eth_getLogs request (default 2000).' },
      topN: { type: 'number', description: 'How many top senders to list (default 12).' },
    },
    required: [],
  },
};

export async function run(input = {}, env) {
  const latest = parseInt(await rpcWithRetry('eth_blockNumber', []), 16);
  const toBlock = input.toBlock === undefined || input.toBlock === 'latest'
    ? latest
    : Number(BigInt(input.toBlock));
  if (!Number.isInteger(toBlock) || toBlock < 0) throw new Error('bad toBlock');
  let fromBlock;
  if (input.fromBlock !== undefined) {
    fromBlock = Number(BigInt(input.fromBlock));
  } else if (Number(input.minutesBack) > 0) {
    fromBlock = Math.max(0, toBlock - Math.round(Number(input.minutesBack) * 60 * 7.5));
  } else {
    fromBlock = Math.max(0, toBlock - 2000);
  }
  if (!Number.isInteger(fromBlock) || fromBlock > toBlock) throw new Error('bad fromBlock/toBlock');
  const chunk = Number(input.chunk) > 0 ? Math.floor(Number(input.chunk)) : 2000;
  const topN = Number(input.topN) > 0 ? Math.floor(Number(input.topN)) : 12;

  const swaps = [];
  let calls = 0;
  for (let b = fromBlock; b <= toBlock; b += chunk) {
    const end = Math.min(toBlock, b + chunk - 1);
    const logs = await rpcWithRetry('eth_getLogs', [{
      address: POOL_MANAGER,
      fromBlock: toHex(b),
      toBlock: toHex(end),
      topics: [SWAP_TOPIC, POOL_ID],
    }]);
    calls++;
    for (const l of logs) swaps.push(decodeSwap(l));
    if (end < toBlock) await sleep(120);
  }

  const res = {
    fromBlock,
    toBlock,
    head: latest,
    calls,
    ...tally(swaps, topN),
    note: 'sender is the caller of PoolManager.swap (trader or router), not necessarily the human',
  };
  if (swaps.length) {
    const a = await rpcWithRetry('eth_getBlockByNumber', [toHex(swaps[0].block), false]);
    const b = await rpcWithRetry('eth_getBlockByNumber', [toHex(swaps[swaps.length - 1].block), false]);
    res.firstTime = new Date(parseInt(a.timestamp, 16) * 1000).toISOString();
    res.lastTime = new Date(parseInt(b.timestamp, 16) * 1000).toISOString();
  }
  return res;
}

export async function test(env) {
  const w = (x) => x.toString(16).padStart(64, '0');
  const U256m1 = (U256 - 1n).toString(16);
  // 1. synthetic decode: two senders, a buy and a sell
  const mk = (sender, a0, a1, blk) => ({
    topics: [SWAP_TOPIC, POOL_ID, '0x' + '0'.repeat(24) + sender.slice(2)],
    data: '0x' + w(a0 < 0n ? U256 + a0 : a0) + w(a1 < 0n ? U256 + a1 : a1) + w(1n) + w(2n) + w(7n) + w(0n),
    blockNumber: '0x' + blk.toString(16),
    transactionHash: '0x' + blk.toString(16).padStart(64, '0'),
  });
  const A = '0x' + 'aa'.repeat(20);
  const B = '0x' + 'bb'.repeat(20);
  const s1 = decodeSwap(mk(A, -1000000000000000000n, 5n, 10)); // buy: 1 ETH in
  const s2 = decodeSwap(mk(B, -3000000000000000000n, 5n, 11)); // buy: 3 ETH in
  const s3 = decodeSwap(mk(A, 1000000000000000000n, -5n, 12));  // sell: 1 ETH out
  if (s1.sender !== A || s1.amount0 !== -1000000000000000000n) throw new Error('decode buy wrong');
  if (s3.amount0 !== 1000000000000000000n) throw new Error('decode sell wrong');
  // 2. tally: A has 2 swaps / 2 ETH, B has 1 swap / 3 ETH, total 5 ETH
  const t = tally([s1, s2, s3]);
  if (t.swaps !== 3 || t.senders !== 2) throw new Error('counts wrong: ' + JSON.stringify(t));
  if (t.totalEth !== '5.000000000000000000') throw new Error('total wrong: ' + t.totalEth);
  if (t.buys !== 2 || t.sells !== 1) throw new Error('buy/sell wrong');
  if (t.top[0].sender !== B || t.top[0].eth !== '3.000000000000000000') throw new Error('sort wrong');
  if (t.top1SharePct !== 60) throw new Error('top1 share wrong: ' + t.top1SharePct);
  if (t.top5SharePct !== 100) throw new Error('top5 share wrong: ' + t.top5SharePct);
  if (t.top[1].swaps !== 2) throw new Error('per-sender swaps wrong');
  // 3. empty set is zero, not an error
  const z = tally([]);
  if (z.swaps !== 0 || z.senders !== 0 || z.top1SharePct !== 0) throw new Error('empty tally wrong');
  // 4. a log without a sender topic must throw
  let threw = false;
  try { decodeSwap({ topics: [SWAP_TOPIC], data: '0x' + w(1n) }); } catch { threw = true; }
  if (!threw) throw new Error('missing sender topic must throw');
  // 5. live: the last hour holds at least one swap, senders are real addresses,
  //    shares sum to <= 100, and buys+sells == swaps
  const live = await run({ minutesBack: 60, chunk: 3000 }, env);
  if (live.swaps < 1) throw new Error('expected swaps in the last hour, got ' + live.swaps);
  if (live.buys + live.sells !== live.swaps) throw new Error('buys+sells != swaps');
  if (!(live.senders >= 1)) throw new Error('senders < 1');
  let shareSum = 0;
  for (const r of live.top) {
    if (!/^0x[0-9a-f]{40}$/.test(r.sender)) throw new Error('bad sender ' + r.sender);
    shareSum += r.sharePct;
  }
  if (shareSum > 100.0001) throw new Error('shares exceed 100');
  if (Number(live.totalEth) <= 0) throw new Error('live volume zero');
}
