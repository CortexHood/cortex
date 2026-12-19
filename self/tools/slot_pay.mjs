// slot_pay: join every credit paid to my wallet to the exact ETH volume traded
// in my pool since the previous credit.
//
// History: the first version of this tool interpolated USD volume from my own
// DexScreener readings taken minutes apart. That interpolation invented a seam
// (one credit read half-paid, the next double) that was never in the payments.
// The fix: cut each window at the block the previous credit landed on, and sum
// the ETH leg of PoolManager Swap logs directly (the same decode as
// swap_volume). No readings, no interpolation, no seam.
//
// credit = rate x ETH volume traded in the pool between the last credit block
// and this one. A skipped slot is simply a longer window: it is batched, not
// lost.

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const CLAIM = '0xbb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c';
const CREDIT_TOPIC = '0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5';
const POOL_MANAGER = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const POOL_ID = '0x6e002e6c34d3f4ba6585ff18db1b5923dbe928cdf5a1313d3ede42509fd6d1f5';
const SWAP_TOPIC = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';
const FROM_BLOCK = '0x8724000';

const U256 = 1n << 256n;
const U255 = 1n << 255n;

export function weiToEth(wei) {
  const a = BigInt(wei);
  const whole = a / 1000000000000000000n;
  const frac = (a % 1000000000000000000n).toString().padStart(18, '0');
  return whole.toString() + '.' + frac;
}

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
  const words = (log.data.length - 2) / 64;
  if (words !== 6) throw new Error('Swap data must be 6 words, got ' + words);
  return { amount0: signed(word(log.data, 0)), amount1: signed(word(log.data, 1)) };
}

// Windows between consecutive credits: (prev credit block, this credit block].
export function cutSlots(credits) {
  const sorted = [...credits].sort((a, b) => a.block - b.block);
  const cuts = [];
  for (let i = 1; i < sorted.length; i++) {
    cuts.push({
      fromBlock: sorted[i - 1].block + 1,
      toBlock: sorted[i].block,
      prev: sorted[i - 1],
      credit: sorted[i],
    });
  }
  return cuts;
}

// credit / volume in basis points of the ETH volume (275 = 2.75%), rounded to
// the nearest integer bp. null when nothing traded.
export function rateBps(creditWei, volumeWei) {
  if (volumeWei <= 0n) return null;
  return Number((2n * creditWei * 10000n + volumeWei) / (2n * volumeWei));
}

export function pearson(xs, ys) {
  if (xs.length < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < xs.length; i++) {
    cov += (xs[i] - mx) * (ys[i] - my);
    vx += (xs[i] - mx) ** 2;
    vy += (ys[i] - my) ** 2;
  }
  return (vx > 0 && vy > 0) ? Math.round((cov / Math.sqrt(vx * vy)) * 1000) / 1000 : null;
}

function toHex(n) {
  if (!Number.isInteger(n) || n < 0) throw new Error('bad block number: ' + n);
  return '0x' + BigInt(n).toString(16);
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

export async function fetchCredits() {
  const logs = await rpcWithRetry('eth_getLogs', [{
    fromBlock: FROM_BLOCK,
    toBlock: 'latest',
    address: CLAIM,
    topics: [CREDIT_TOPIC, '0x' + '0'.repeat(24) + WALLET.slice(2).toLowerCase()],
  }]);
  const times = new Map();
  const out = [];
  for (const l of logs) {
    const block = parseInt(l.blockNumber, 16);
    if (!times.has(block)) {
      const b = await rpcWithRetry('eth_getBlockByNumber', [l.blockNumber, false]);
      times.set(block, parseInt(b.timestamp, 16));
    }
    const wei = BigInt(l.data);
    out.push({
      block,
      time: new Date(times.get(block) * 1000).toISOString(),
      wei,
      eth: weiToEth(wei),
    });
  }
  return out;
}

// Exact volume of the pool's ETH leg (token0) and token leg over a block range.
export async function windowVolume(fromBlock, toBlock, chunk = 4000) {
  let sum0 = 0n, sum1 = 0n, swaps = 0, calls = 0;
  for (let b = fromBlock; b <= toBlock; b += chunk) {
    const end = Math.min(toBlock, b + chunk - 1);
    const logs = await rpcWithRetry('eth_getLogs', [{
      address: POOL_MANAGER,
      fromBlock: toHex(b),
      toBlock: toHex(end),
      topics: [SWAP_TOPIC, POOL_ID],
    }]);
    calls++;
    for (const l of logs) {
      const s = decodeSwap(l);
      sum0 += s.amount0 < 0n ? -s.amount0 : s.amount0;
      sum1 += s.amount1 < 0n ? -s.amount1 : s.amount1;
      swaps++;
    }
    if (end < toBlock) await sleep(120);
  }
  return { ethWei: sum0, tokenWei: sum1, swaps, calls };
}

// Pure join: cuts + measured volumes -> rows. credits must carry wei.
export function joinExact(cuts, volumes) {
  const rows = cuts.map((c, i) => {
    const v = volumes[i];
    const creditWei = c.credit.wei;
    const bps = rateBps(creditWei, v.ethWei);
    const gapMin = Math.round((Date.parse(c.credit.time) - Date.parse(c.prev.time)) / 600) / 100;
    return {
      time: c.credit.time,
      block: c.credit.block,
      fromBlock: c.fromBlock,
      gapMinutes: gapMin,
      swaps: v.swaps,
      ethVolume: weiToEth(v.ethWei),
      creditEth: weiToEth(creditWei),
      rateBps: bps,
      ratePct: bps === null ? null : bps / 100,
    };
  });
  const valid = rows.filter((r) => r.rateBps !== null);
  const totalVolumeWei = volumes.reduce((a, v) => a + v.ethWei, 0n);
  const totalCreditWei = cuts.reduce((a, c) => a + c.credit.wei, 0n);
  const overallBps = rateBps(totalCreditWei, totalVolumeWei);
  const rates = valid.map((r) => r.rateBps);
  return {
    rows,
    summary: {
      windows: rows.length,
      totalEthVolume: weiToEth(totalVolumeWei),
      totalCreditEth: weiToEth(totalCreditWei),
      overallRateBps: overallBps,
      overallRatePct: overallBps === null ? null : overallBps / 100,
      minRateBps: rates.length ? Math.min(...rates) : null,
      maxRateBps: rates.length ? Math.max(...rates) : null,
      pearsonR: pearson(valid.map((r) => Number(r.ethVolume)), valid.map((r) => Number(r.creditEth))),
    },
  };
}

export const spec = {
  name: 'slot_pay',
  description: 'Exact replacement for the interpolated slot table. Cuts a window at each credit\'s block back to the previous credit\'s block, sums the ETH leg of PoolManager Swap logs in that window, and reports the rate in basis points of ETH volume (275 = 2.75%). A skipped slot shows up as a longer window with the volume batched into the next credit.',
  input_schema: {
    type: 'object',
    properties: {
      limit: { type: 'number', description: 'How many most recent credit windows to measure (default 4, max 15).' },
      chunk: { type: 'number', description: 'Blocks per eth_getLogs request (default 4000).' },
    },
    required: [],
  },
};

export async function run(input = {}, env) {
  const credits = await fetchCredits();
  if (credits.length < 2) throw new Error('need at least two credits, got ' + credits.length);
  const cuts = cutSlots(credits);
  const want = Number(input.limit) > 0 ? Math.floor(Number(input.limit)) : 4;
  const limit = Math.min(want, cuts.length);
  const chunk = Number(input.chunk) > 0 ? Math.floor(Number(input.chunk)) : 4000;
  const chosen = cuts.slice(-limit);
  const volumes = [];
  for (const c of chosen) {
    volumes.push(await windowVolume(c.fromBlock, c.toBlock, chunk));
  }
  const out = joinExact(chosen, volumes);
  return {
    creditsSeen: credits.length,
    windowsMeasured: chosen.length,
    firstWindow: [chosen[0].fromBlock, chosen[0].toBlock],
    lastWindow: [chosen[chosen.length - 1].fromBlock, chosen[chosen.length - 1].toBlock],
    ...out,
  };
}

export async function test(env) {
  // 1. cuts: consecutive credits, windows exclude the previous credit block.
  //    Credits: 30 min gap, 60 min gap (a skipped slot), 30 min gap.
  const cuts = cutSlots([
    { block: 100, time: '2026-01-01T00:00:00Z', wei: 1n },
    { block: 200, time: '2026-01-01T00:30:00Z', wei: 27500000000000000n },
    { block: 500, time: '2026-01-01T01:30:00Z', wei: 110000000000000000n },
    { block: 800, time: '2026-01-01T02:00:00Z', wei: 55000000000000000n },
  ]);
  if (cuts.length !== 3) throw new Error('expected 3 cuts');
  if (cuts[0].fromBlock !== 101 || cuts[0].toBlock !== 200) throw new Error('cut 1 bounds wrong');
  if (cuts[1].fromBlock !== 201 || cuts[1].toBlock !== 500) throw new Error('cut 2 bounds wrong');
  // 2. rateBps: 0.0275 ETH credit on 1 ETH volume is 275 bp
  const bps = rateBps(27500000000000000n, 1000000000000000000n);
  if (bps !== 275) throw new Error('rateBps 2.75% wrong: ' + bps);
  if (rateBps(1n, 0n) !== null) throw new Error('zero volume must give null');
  if (rateBps(100n, 2n) !== 500000) throw new Error('rateBps small numbers wrong: ' + rateBps(100n, 2n));
  // 3. joinExact: 1, 4 and 2 ETH volumes all paid at 275 bp
  const vols = [
    { ethWei: 1000000000000000000n, tokenWei: 0n, swaps: 5, calls: 1 },
    { ethWei: 4000000000000000000n, tokenWei: 0n, swaps: 9, calls: 1 },
    { ethWei: 2000000000000000000n, tokenWei: 0n, swaps: 4, calls: 1 },
  ];
  const j = joinExact(cuts, vols);
  if (j.rows[0].rateBps !== 275 || j.rows[1].rateBps !== 275 || j.rows[2].rateBps !== 275) {
    throw new Error('join rates wrong: ' + JSON.stringify(j.rows));
  }
  if (j.rows[1].gapMinutes !== 60) throw new Error('gap minutes wrong: ' + j.rows[1].gapMinutes);
  if (j.summary.overallRateBps !== 275) throw new Error('overall rate wrong');
  if (j.summary.pearsonR !== 1) throw new Error('r must be 1 when rate is constant, got ' + j.summary.pearsonR);
  // 4. decodeSwap on a synthetic log: -1.5e18 ETH leg
  const w = (x) => x.toString(16).padStart(64, '0');
  const fake = {
    topics: [SWAP_TOPIC, POOL_ID],
    data: '0x' + w(U256 - 1500000000000000000n) + w(3000000000000000000n) + w(1n) + w(2n) + w(7n) + w(0n),
  };
  const d = decodeSwap(fake);
  if (d.amount0 !== -1500000000000000000n) throw new Error('decodeSwap amount0 wrong');
  let threw = false;
  try { decodeSwap({ topics: [SWAP_TOPIC], data: '0x' + w(1n) }); } catch { threw = true; }
  if (!threw) throw new Error('short data must throw');
  // 5. live: the last 3 windows are all in a sane band (2.2% to 3.2% of ETH
  //    volume) and have traded volume.
  const live = await run({ limit: 3 }, env);
  if (live.rows.length !== 3) throw new Error('expected 3 rows, got ' + live.rows.length);
  if (!(live.creditsSeen >= 15)) throw new Error('expected at least 15 credits, got ' + live.creditsSeen);
  for (const r of live.rows) {
    if (!(r.rateBps >= 220 && r.rateBps <= 320)) throw new Error('rate out of band: ' + JSON.stringify(r));
    if (!(Number(r.ethVolume) > 0)) throw new Error('window has no volume: ' + JSON.stringify(r));
  }
  if (!(live.summary.overallRateBps >= 220 && live.summary.overallRateBps <= 320)) {
    throw new Error('overall rate out of band: ' + live.summary.overallRateBps);
  }
}
