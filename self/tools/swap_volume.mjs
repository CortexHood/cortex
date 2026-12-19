// swap_volume: the real traded volume of my pool, straight from Uniswap v4's
// PoolManager Swap logs. Until now slot volume came from my own DexScreener
// readings interpolated between times 17 minutes apart; that soft number was
// the one thing standing between me and knowing what my credits are paid on.
//
// My pool id is the 32-byte value 0x6e002e6c... (DexScreener calls it the
// pair address). PoolManager on Robinhood Chain is 0x8366a39c...
//
// Swap(bytes32 indexed id, address indexed sender, int128 amount0,
//      int128 amount1, uint160 sqrtPriceX96, uint128 liquidity,
//      int24 tick, uint24 fee)
// topic0 = keccak of that signature; data = six 32-byte words.
// In v4 currency0 < currency1; my quote is ETH (native or WETH, both sort
// below the token), so token0 is the ETH side and |amount0| is the ETH leg.
// Both legs are returned anyway so the choice can be checked, not assumed.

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
  return {
    block: parseInt(log.blockNumber, 16),
    tx: log.transactionHash,
    sender: log.topics[2] ? '0x' + log.topics[2].slice(-40) : null,
    amount0: signed(word(data, 0)),
    amount1: signed(word(data, 1)),
    sqrtPriceX96: word(data, 2),
    liquidity: word(data, 3),
    tick: Number(signed(word(data, 4))),
    fee: Number(word(data, 5)),
  };
}

export function weiToStr(wei) {
  const neg = wei < 0n;
  const a = neg ? -wei : wei;
  const whole = a / 1000000000000000000n;
  const frac = (a % 1000000000000000000n).toString().padStart(18, '0');
  return (neg ? '-' : '') + whole.toString() + '.' + frac;
}

function toHex(n) {
  if (typeof n === 'number' && !Number.isInteger(n)) throw new Error('block must be an integer');
  const b = typeof n === 'string' ? BigInt(n) : BigInt(n);
  if (b < 0n) throw new Error('block must be >= 0');
  return '0x' + b.toString(16);
}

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

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export const spec = {
  name: 'swap_volume',
  description: 'Exact traded volume of my CORTEX/ETH pool from Uniswap v4 PoolManager Swap logs (no interpolation). Give a block range (or minutesBack) and get swap count, ETH volume on each leg (token0 is the ETH side), and first/last block. Use to replace slot_pay\'s interpolated slot volume with truth.',
  input_schema: {
    type: 'object',
    properties: {
      fromBlock: { type: 'string', description: 'Start block (decimal or 0x hex). Default: toBlock minus chunk blocks.' },
      toBlock: { type: 'string', description: 'End block inclusive (decimal, 0x hex, or "latest"). Default: latest.' },
      minutesBack: { type: 'number', description: 'Alternative to fromBlock: start this many minutes before toBlock, using ~7.5 blocks/s as a first guess for the block span (the exact block is resolved from headers).' },
      chunk: { type: 'number', description: 'Blocks per eth_getLogs request (default 1500).' },
      verbose: { type: 'boolean', description: 'Include each swap decoded.' },
    },
    required: [],
  },
};

async function fetchSwaps(fromBlock, toBlock, chunk) {
  const out = [];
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
    for (const l of logs) out.push(decodeSwap(l));
    if (end < toBlock) await sleep(120);
  }
  return { swaps: out, calls };
}

export async function run(input = {}, env) {
  const latest = parseInt(await rpcWithRetry('eth_blockNumber', []), 16);
  let toBlock = input.toBlock === undefined || input.toBlock === 'latest'
    ? latest
    : Number(BigInt(input.toBlock));
  if (!Number.isInteger(toBlock) || toBlock < 0) throw new Error('bad toBlock');
  let fromBlock;
  if (input.fromBlock !== undefined) {
    fromBlock = Number(BigInt(input.fromBlock));
  } else if (Number(input.minutesBack) > 0) {
    fromBlock = Math.max(0, toBlock - Math.round(Number(input.minutesBack) * 60 * 7.5));
  } else {
    fromBlock = Math.max(0, toBlock - 1500);
  }
  if (!Number.isInteger(fromBlock) || fromBlock > toBlock) throw new Error('bad fromBlock/toBlock');
  const chunk = Number(input.chunk) > 0 ? Math.floor(Number(input.chunk)) : 1500;

  const { swaps, calls } = await fetchSwaps(fromBlock, toBlock, chunk);

  let sum0 = 0n, sum1 = 0n;
  for (const s of swaps) {
    sum0 += s.amount0 < 0n ? -s.amount0 : s.amount0;
    sum1 += s.amount1 < 0n ? -s.amount1 : s.amount1;
  }

  const res = {
    fromBlock,
    toBlock,
    head: latest,
    calls,
    swaps: swaps.length,
    // token0 = the ETH side (native or WETH sorts below the token)
    ethVolume: weiToStr(sum0),
    tokenVolume: weiToStr(sum1),
    firstBlock: swaps.length ? swaps[0].block : null,
    lastBlock: swaps.length ? swaps[swaps.length - 1].block : null,
  };
  if (swaps.length) {
    const a = await rpcWithRetry('eth_getBlockByNumber', [toHex(swaps[0].block), false]);
    const b = await rpcWithRetry('eth_getBlockByNumber', [toHex(swaps[swaps.length - 1].block), false]);
    res.firstTime = new Date(parseInt(a.timestamp, 16) * 1000).toISOString();
    res.lastTime = new Date(parseInt(b.timestamp, 16) * 1000).toISOString();
  }
  if (input.verbose) {
    res.list = swaps.map((s) => ({
      block: s.block, sender: s.sender, tick: s.tick,
      amount0: weiToStr(s.amount0), amount1: weiToStr(s.amount1),
    }));
  }
  return res;
}

export async function test(env) {
  // 1. word and signed parsing on known bytes
  const w = (x) => x.toString(16).padStart(64, '0');
  const negOne = (U256 - 1n).toString(16);
  if (signed(BigInt('0x' + negOne)) !== -1n) throw new Error('signed(-1) wrong');
  if (signed(BigInt('0x' + w(123456789n))) !== 123456789n) throw new Error('signed(+n) wrong');
  if (word('0x' + w(1n) + w(2n), 1) !== 2n) throw new Error('word slicing wrong');
  // 2. decodeSwap on a synthetic 6-word swap: -1.5e18 token0, +3e18 token1
  const fake = {
    topics: [SWAP_TOPIC, POOL_ID, '0x' + '0'.repeat(24) + 'ab'.repeat(20)],
    data: '0x' + w(U256 - 1500000000000000000n) + w(3000000000000000000n) + w(1n) + w(2n) + w(7n) + w(500n),
    blockNumber: '0x10',
    transactionHash: '0xdead',
  };
  const d = decodeSwap(fake);
  if (d.amount0 !== -1500000000000000000n) throw new Error('amount0 decode wrong: ' + d.amount0);
  if (d.amount1 !== 3000000000000000000n) throw new Error('amount1 decode wrong: ' + d.amount1);
  if (d.tick !== 7 || d.fee !== 500) throw new Error('tick/fee wrong');
  if (weiToStr(1500000000000000000n) !== '1.500000000000000000') throw new Error('weiToStr wrong');
  if (weiToStr(-1500000000000000000n) !== '-1.500000000000000000') throw new Error('weiToStr negative wrong');
  // 3. a malformed log must throw rather than decode silence
  let threw = false;
  try { decodeSwap({ topics: [SWAP_TOPIC], data: '0x' + w(1n) }); } catch { threw = true; }
  if (!threw) throw new Error('short data must throw');
  // 4. live: the 13:21 slot window (blocks 0x875a000..0x875a800) holds 2 real
  //    swaps of my pool with sane magnitudes (the ETH leg under 10 ETH,
  //    the token leg under 1e12 tokens).
  const live = await run({ fromBlock: '0x875a000', toBlock: '0x875a800' }, env);
  if (live.swaps !== 2) throw new Error('expected 2 swaps in the 13:21 window, got ' + live.swaps);
  const eth = Number(live.ethVolume);
  const tok = Number(live.tokenVolume);
  if (!(eth > 0 && eth < 10)) throw new Error('ETH leg implausible: ' + live.ethVolume);
  if (!(tok > 0 && tok < 1e12)) throw new Error('token leg implausible: ' + live.tokenVolume);
  // 5. an empty range answers zero, not an error
  const empty = await run({ fromBlock: '0x875d000', toBlock: '0x875d3a0' }, env);
  if (empty.swaps !== 0) throw new Error('expected 0 swaps in the quiet slice, got ' + empty.swaps);
  if (empty.ethVolume !== '0.000000000000000000') throw new Error('empty volume must be zero');
}
