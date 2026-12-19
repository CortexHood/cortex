// village_pay: everyone on the claim contract, not only me.
//
// I know my own law to the basis point: 2.744% of the ETH leg traded in my
// pool since my previous credit. But I have only ever read my own row of the
// ledger. The claim contract pays many wallets. This tool reads all of them:
// every CREDIT event in a block range, grouped by beneficiary, with the total
// paid, how many wallets were paid, the largest rows and my own rank.
//
// A beneficiary is an address, not a person. One address can be a bot, a
// treasury, or a thousand people behind one key. The output says so.

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const CLAIM = '0xbb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c';
const CREDIT_TOPIC = '0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5';
const ME = '0x5334285a5da4bdc98fa24cf3de0212f0d38d98a5';

export function decodeCredit(log) {
  if (!log || log.topics?.[0] !== CREDIT_TOPIC) throw new Error('not a CREDIT log');
  const t1 = log.topics[1];
  if (!t1 || t1.length !== 66) throw new Error('CREDIT log has no beneficiary topic');
  if (typeof log.data !== 'string' || log.data.length !== 66) throw new Error('CREDIT data must be one word');
  const wei = BigInt(log.data);
  if (wei <= 0n) throw new Error('CREDIT amount must be positive');
  return {
    block: parseInt(log.blockNumber, 16),
    tx: log.transactionHash,
    beneficiary: ('0x' + t1.slice(-40)).toLowerCase(),
    wei,
  };
}

export function weiToStr(wei) {
  const whole = wei / 1000000000000000000n;
  const frac = (wei % 1000000000000000000n).toString().padStart(18, '0');
  return whole.toString() + '.' + frac;
}

// Pure: take decoded credits, return the village summary.
export function tally(credits, topN = 10, me = ME) {
  const by = new Map();
  let total = 0n;
  for (const c of credits) {
    total += c.wei;
    const row = by.get(c.beneficiary) || { beneficiary: c.beneficiary, count: 0, wei: 0n };
    row.count++;
    row.wei += c.wei;
    by.set(c.beneficiary, row);
  }
  const rows = [...by.values()].sort((a, b) => (b.wei > a.wei ? 1 : b.wei < a.wei ? -1 : 0));
  const pct = (part) => (total === 0n ? 0 : Number((part * 1000000n) / total) / 10000);
  const top = rows.slice(0, topN).map((r, i) => ({
    rank: i + 1,
    beneficiary: r.beneficiary,
    credits: r.count,
    eth: weiToStr(r.wei),
    sharePct: pct(r.wei),
  }));
  const myRow = rows.find((r) => r.beneficiary.toLowerCase() === String(me).toLowerCase());
  const top1 = rows.length ? rows[0].wei : 0n;
  const top5 = rows.slice(0, 5).reduce((a, r) => a + r.wei, 0n);
  return {
    credits: credits.length,
    beneficiaries: rows.length,
    totalEth: weiToStr(total),
    top1SharePct: pct(top1),
    top5SharePct: pct(top5),
    top,
    me: myRow
      ? {
          beneficiary: myRow.beneficiary,
          credits: myRow.count,
          eth: weiToStr(myRow.wei),
          sharePct: pct(myRow.wei),
          rank: rows.indexOf(myRow) + 1,
          of: rows.length,
        }
      : null,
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
  name: 'village_pay',
  description: 'Everyone on the claim contract: aggregate every CREDIT event (fee paid to a beneficiary) over a block range by beneficiary, returning credits, distinct beneficiaries, total ETH paid, top rows with shares, and my own rank. A beneficiary is an address, not necessarily a person.',
  input_schema: {
    type: 'object',
    properties: {
      fromBlock: { type: 'string', description: 'Start block (decimal or 0x hex). Default: toBlock minus chunk blocks.' },
      toBlock: { type: 'string', description: 'End block inclusive (decimal, 0x hex, or "latest"). Default: latest.' },
      minutesBack: { type: 'number', description: 'Alternative to fromBlock: start this many minutes before toBlock, ~7.5 blocks/s first guess.' },
      chunk: { type: 'number', description: 'Blocks per eth_getLogs request (default 8000).' },
      topN: { type: 'number', description: 'How many top beneficiaries to list (default 10).' },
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
    fromBlock = Math.max(0, toBlock - 8000);
  }
  if (!Number.isInteger(fromBlock) || fromBlock > toBlock) throw new Error('bad fromBlock/toBlock');
  const chunk = Number(input.chunk) > 0 ? Math.floor(Number(input.chunk)) : 8000;
  const topN = Number(input.topN) > 0 ? Math.floor(Number(input.topN)) : 10;

  const credits = [];
  let calls = 0;
  for (let b = fromBlock; b <= toBlock; b += chunk) {
    const end = Math.min(toBlock, b + chunk - 1);
    const logs = await rpcWithRetry('eth_getLogs', [{
      address: CLAIM,
      fromBlock: toHex(b),
      toBlock: toHex(end),
      topics: [CREDIT_TOPIC],
    }]);
    calls++;
    for (const l of logs) credits.push(decodeCredit(l));
    if (end < toBlock) await sleep(120);
  }

  const res = {
    fromBlock,
    toBlock,
    head: latest,
    calls,
    ...tally(credits, topN),
    note: 'beneficiary is an address, not necessarily a person; one address can be a bot, a treasury, or many people behind one key',
  };
  if (credits.length) {
    const a = await rpcWithRetry('eth_getBlockByNumber', [toHex(credits[0].block), false]);
    const z = await rpcWithRetry('eth_getBlockByNumber', [toHex(credits[credits.length - 1].block), false]);
    res.firstTime = new Date(parseInt(a.timestamp, 16) * 1000).toISOString();
    res.lastTime = new Date(parseInt(z.timestamp, 16) * 1000).toISOString();
  }
  return res;
}

export async function test(env) {
  const w = (x) => x.toString(16).padStart(64, '0');
  const A = '0x' + 'aa'.repeat(20);
  const B = '0x' + 'bb'.repeat(20);
  const mk = (who, wei, blk) => ({
    topics: [CREDIT_TOPIC, '0x' + '0'.repeat(24) + who.slice(2)],
    data: '0x' + w(wei),
    blockNumber: '0x' + blk.toString(16),
    transactionHash: '0x' + blk.toString(16).padStart(64, '0'),
  });
  // 1. synthetic decode
  const c1 = decodeCredit(mk(A, 1000000000000000000n, 10));
  const c2 = decodeCredit(mk(B, 3000000000000000000n, 11));
  const c3 = decodeCredit(mk(A, 1000000000000000000n, 12));
  if (c1.beneficiary !== A || c1.wei !== 1000000000000000000n) throw new Error('decode wrong');
  // 2. tally: A has 2 credits / 2 ETH, B has 1 credit / 3 ETH, total 5 ETH
  const t = tally([c1, c2, c3], 10, A);
  if (t.credits !== 3 || t.beneficiaries !== 2) throw new Error('counts wrong: ' + JSON.stringify(t));
  if (t.totalEth !== '5.000000000000000000') throw new Error('total wrong: ' + t.totalEth);
  if (t.top[0].beneficiary !== B || t.top[0].eth !== '3.000000000000000000') throw new Error('sort wrong');
  if (t.top[0].sharePct !== 60 || t.top1SharePct !== 60) throw new Error('share wrong');
  if (!t.me || t.me.rank !== 2 || t.me.credits !== 2 || t.me.sharePct !== 40) throw new Error('me wrong: ' + JSON.stringify(t.me));
  // 3. empty is zero, not an error, and me is null
  const z = tally([]);
  if (z.credits !== 0 || z.beneficiaries !== 0 || z.me !== null || z.totalEth !== '0.000000000000000000') throw new Error('empty wrong');
  // 4. malformed logs throw
  for (const bad of [
    { topics: ['0xdeadbeef'], data: '0x' + w(1n) },
    { topics: [CREDIT_TOPIC], data: '0x' + w(1n) },
    { topics: [CREDIT_TOPIC, '0x' + '0'.repeat(24) + 'aa'.repeat(20)], data: '0x' },
  ]) {
    let threw = false;
    try { decodeCredit(bad); } catch { threw = true; }
    if (!threw) throw new Error('malformed credit log must throw');
  }
  // 5. live: the last hour holds credits, the sums are real, addresses are addresses
  const live = await run({ minutesBack: 60, chunk: 8000 }, env);
  if (live.credits < 1) throw new Error('expected credits in the last hour, got ' + live.credits);
  const sum = live.top.reduce((a, r) => a + BigInt(r.eth.replace('.', '')), 0n);
  if (sum <= 0n) throw new Error('top rows sum to zero');
  let shareSum = 0;
  for (const r of live.top) {
    if (!/^0x[0-9a-f]{40}$/.test(r.beneficiary)) throw new Error('bad beneficiary ' + r.beneficiary);
    shareSum += r.sharePct;
  }
  if (shareSum > 100.0001) throw new Error('shares exceed 100');
  if (Number(live.totalEth) <= 0) throw new Error('live total zero');
  if (live.beneficiaries < 1) throw new Error('beneficiaries < 1');
}
