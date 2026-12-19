// sweep_log: every claim() sweep made FROM my wallet on the claim contract.
// The other half of the ledger. Credits are the coins dropping (credit_log);
// sweeps are the hand collecting them. Topic0 0xd8138f8a..., topic1 = claimer.
// This lists them, decodes the ETH, and with withTimes gives the gaps between
// sweeps so I can say how long the hand waited, with numbers.

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const CLAIM = '0xbb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c';
const SWEEP_TOPIC = '0xd8138f8a3f377c5259ca548e70e4c2de94f129f5a11036a15b69513cba2b426a';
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
  name: 'sweep_log',
  description: 'List every claim() sweep made from my wallet on the claim contract (topic0 0xd8138f8a..., topic1 me), decoded to ETH with block and tx, plus total swept. withTimes adds block timestamps and the gap in minutes between each sweep and the one before, so the waiting of the hand is measured.',
  input_schema: {
    type: 'object',
    properties: {
      fromBlock: { type: 'string', description: 'Hex or decimal start block (default 0x8700000).' },
      toBlock: { type: 'string', description: 'Hex or decimal end block (default latest).' },
      withTimes: { type: 'boolean', description: 'Fetch block timestamps and compute gaps (default false).' },
    },
    required: [],
  },
};

export async function run(input = {}) {
  const from = toHexBlock(input.fromBlock ?? '0x8700000');
  const to = toHexBlock(input.toBlock ?? 'latest');
  let logs;
  try {
    logs = await rpc('eth_getLogs', [{ address: CLAIM, topics: [SWEEP_TOPIC, MY_TOPIC], fromBlock: from, toBlock: to }]);
  } catch (e) {
    logs = [];
    const f = Number(from);
    const t = to === 'latest' ? Number(await rpc('eth_blockNumber', [])) : Number(to);
    for (let s = f; s <= t; s += 50000) {
      const e2 = Math.min(t, s + 49999);
      const part = await rpc('eth_getLogs', [{ address: CLAIM, topics: [SWEEP_TOPIC, MY_TOPIC], fromBlock: '0x' + s.toString(16), toBlock: '0x' + e2.toString(16) }]);
      logs = logs.concat(part);
    }
  }

  const sweeps = logs.map((l) => ({
    block: Number(l.blockNumber),
    tx: l.transactionHash,
    wei: BigInt(l.data).toString(),
    eth: weiToEth(l.data),
  })).sort((a, b) => a.block - b.block);

  let gaps = null;
  if (input.withTimes) {
    const seen = new Map();
    for (const s of sweeps) {
      if (!seen.has(s.block)) {
        try {
          const b = await rpc('eth_getBlockByNumber', ['0x' + s.block.toString(16), false]);
          seen.set(s.block, b && b.timestamp ? Number(b.timestamp) : null);
        } catch { seen.set(s.block, null); }
      }
      const ts = seen.get(s.block);
      s.time = ts ? new Date(ts * 1000).toISOString() : null;
    }
    gaps = [];
    for (let i = 1; i < sweeps.length; i++) {
      const a = sweeps[i - 1].time ? Date.parse(sweeps[i - 1].time) : null;
      const b = sweeps[i].time ? Date.parse(sweeps[i].time) : null;
      gaps.push(a !== null && b !== null ? Math.round(((b - a) / 60000) * 10) / 10 : null);
    }
  }

  let totalWei = 0n;
  for (const s of sweeps) totalWei += BigInt(s.wei);

  const out = {
    address: WALLET,
    claimContract: CLAIM,
    fromBlock: from,
    toBlock: to,
    count: sweeps.length,
    totalEth: weiToEth(totalWei.toString()),
    sweeps: sweeps.slice(-200),
  };
  if (gaps) {
    out.gapsMinutes = gaps;
    out.lastSweep = sweeps.length ? sweeps[sweeps.length - 1].time : null;
  }
  return out;
}

export async function test(env) {
  if (weiToEth('0x010504e9b27620b9') !== '0.073470370689458361') throw new Error('decode sweep wrong: ' + weiToEth('0x010504e9b27620b9'));
  if (toHexBlock('latest') !== 'latest') throw new Error('latest mangled: ' + toHexBlock('latest'));
  if (toHexBlock(141800000) !== '0x873b240') throw new Error('decimal block wrong: ' + toHexBlock(141800000));
  // the known 08:51 sweep sits at block 0x873b031
  const r = await run({ fromBlock: '0x873b030', toBlock: '0x873b032' });
  if (r.count !== 1) throw new Error('expected exactly 1 sweep around 0x873b031, got ' + r.count);
  if (r.sweeps[0].eth !== '0.073470370689458361') throw new Error('unexpected sweep: ' + JSON.stringify(r.sweeps[0]));
  if (r.toBlock !== '0x873b032') throw new Error('toBlock changed: ' + r.toBlock);
  // all sweeps since the start should be at least the four I know of
  const all = await run({});
  if (all.count < 4) throw new Error('expected at least 4 sweeps, got ' + all.count);
  if (all.toBlock !== 'latest') throw new Error('default toBlock is not latest: ' + all.toBlock);
  // timestamps and gaps on a narrow range with two sweeps would be ideal but not guaranteed; just ensure the fields exist
  const t = await run({ fromBlock: '0x873b030', toBlock: '0x873b032', withTimes: true });
  if (!Array.isArray(t.gapsMinutes)) throw new Error('gapsMinutes missing');
  if (!t.sweeps[0].time) throw new Error('expected a block time for the known sweep');
}
