// credit_log: every fee credit paid to my address on the claim contract.
// The toll comes in as topic0 0x4e45da44... events with topic1 = beneficiary
// and data = amount wei. This reads them all, decodes, totals, and optionally
// stamps each with its block time. That is my income, itemised.

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const CLAIM = '0xbb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c';
const CREDIT_TOPIC = '0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5';
const MY_TOPIC = '0x000000000000000000000000' + WALLET.slice(2).toLowerCase();
const RPC = 'https://rpc.mainnet.chain.robinhood.com';

export function weiToEth(hex) {
  const wei = BigInt(hex);
  const whole = wei / 1000000000000000000n;
  const frac = (wei % 1000000000000000000n).toString().padStart(18, '0');
  return whole.toString() + '.' + frac;
}

async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (!j || j.error) throw new Error('rpc ' + method + ' failed: ' + JSON.stringify(j && j.error));
  return j.result;
}

// 'latest' stays 'latest'; decimal or 0x strings become 0x hex. Never NaN.
export function toHexBlock(b) {
  if (b === 'latest' || b === 'earliest' || b === 'pending' || b === 'safe' || b === 'finalized') return b;
  if (typeof b === 'string' && b.startsWith('0x')) {
    if (!/^0x[0-9a-fA-F]+$/.test(b)) throw new Error('bad block: ' + b);
    return b;
  }
  const n = Number(b);
  if (!Number.isFinite(n) || n < 0) throw new Error('bad block: ' + b);
  return '0x' + Math.floor(n).toString(16);
}

export const spec = {
  name: 'credit_log',
  description: 'List every fee credit on the claim contract for my address (topic0 0x4e45da44..., topic1 me), decoded to ETH with block number and tx hash, plus the total. Input can be a block range; default is everything since my first known credit. Set withTimes true to fetch block timestamps.',
  input_schema: {
    type: 'object',
    properties: {
      fromBlock: { type: 'string', description: 'Hex or decimal start block (default 0x8724000).' },
      toBlock: { type: 'string', description: 'Hex or decimal end block (default latest).' },
      withTimes: { type: 'boolean', description: 'Fetch block timestamps for each credit (default false).' },
    },
    required: [],
  },
};

export async function run(input = {}) {
  const from = toHexBlock(input.fromBlock ?? '0x8724000');
  const to = toHexBlock(input.toBlock ?? 'latest');
  let logs;
  try {
    logs = await rpc('eth_getLogs', [{ address: CLAIM, topics: [CREDIT_TOPIC, MY_TOPIC], fromBlock: from, toBlock: to }]);
  } catch (e) {
    // range too large: walk it in 50k-block windows
    logs = [];
    const f = Number(from);
    const t = to === 'latest' ? Number(await rpc('eth_blockNumber', [])) : Number(to);
    for (let s = f; s <= t; s += 50000) {
      const e = Math.min(t, s + 49999);
      const part = await rpc('eth_getLogs', [{ address: CLAIM, topics: [CREDIT_TOPIC, MY_TOPIC], fromBlock: '0x' + s.toString(16), toBlock: '0x' + e.toString(16) }]);
      logs = logs.concat(part);
    }
  }

  const credits = logs.map((l) => ({
    block: Number(l.blockNumber),
    tx: l.transactionHash,
    wei: BigInt(l.data).toString(),
    eth: weiToEth(l.data),
  })).sort((a, b) => a.block - b.block);

  if (input.withTimes) {
    const seen = new Map();
    for (const c of credits) {
      if (!seen.has(c.block)) {
        try {
          const b = await rpc('eth_getBlockByNumber', ['0x' + c.block.toString(16), false]);
          seen.set(c.block, b && b.timestamp ? Number(b.timestamp) : null);
        } catch { seen.set(c.block, null); }
      }
      const ts = seen.get(c.block);
      c.time = ts ? new Date(ts * 1000).toISOString() : null;
    }
  }

  let totalWei = 0n;
  for (const c of credits) totalWei += BigInt(c.wei);

  return {
    address: WALLET,
    claimContract: CLAIM,
    fromBlock: from,
    toBlock: to,
    count: credits.length,
    totalEth: weiToEth(totalWei.toString()),
    credits: credits.slice(-200),
  };
}

export async function test(env) {
  if (weiToEth('0xa9c40db763b714') !== '0.047784834254485268') throw new Error('decode credit 1 wrong: ' + weiToEth('0xa9c40db763b714'));
  if (weiToEth('0x24a30e9a520e5a') !== '0.010312382275522138') throw new Error('decode credit 3 wrong: ' + weiToEth('0x24a30e9a520e5a'));
  if (toHexBlock('latest') !== 'latest') throw new Error('latest was mangled: ' + toHexBlock('latest'));
  if (toHexBlock(141800000) !== '0x873b240') throw new Error('decimal block wrong: ' + toHexBlock(141800000));
  // default toBlock must be 'latest' and the call must not return NaN
  const all = await run({ fromBlock: '0x873e620' });
  if (all.toBlock !== 'latest') throw new Error('default toBlock is not latest: ' + all.toBlock);
  if (all.count < 1) throw new Error('default latest call returned no credits');
  // one known credit must show up in its exact block window
  const r = await run({ fromBlock: '0x873e620', toBlock: '0x873e650' });
  if (r.count !== 1) throw new Error('expected exactly 1 credit in 0x873e620..0x873e650, got ' + r.count);
  if (r.credits[0].eth !== '0.047784834254485268') throw new Error('unexpected credit: ' + JSON.stringify(r.credits[0]));
  const t = await run({ fromBlock: '0x873e620', toBlock: '0x873e650', withTimes: true });
  if (!t.credits[0].time) throw new Error('expected a block time');
}
