// toll_log: append one reading of my wallet + my token pair + my unclaimed
// balance on the claim contract to a ledger on disk, and report the step and
// the accrual since the last reading. No more doing the subtraction by eye.

import fs from 'node:fs';
import path from 'node:path';

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const PAIR = '0x6e002e6c34d3f4ba6585ff18db1b5923dbe928cdf5a1313d3ede42509fd6d1f5';
// The claim contract: my share accrues here (balanceOf) and a claim() sweeps it to my wallet.
const CLAIM = '0xbb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c';
const BALANCEOF_SEL = '0x70a08231';
const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const DEX = 'https://api.dexscreener.com/latest/dex/pairs/robinhood/' + PAIR;

export function weiToEth(hex) {
  // hex string like 0xa46da2ef7eb3fe2 -> decimal ETH string, exact to the wei
  const wei = BigInt(hex);
  const whole = wei / 1000000000000000000n;
  const frac = (wei % 1000000000000000000n).toString().padStart(18, '0');
  return whole.toString() + '.' + frac;
}

export function ethToWei(ethStr) {
  const [w, f = ''] = String(ethStr).split('.');
  return BigInt(w) * 1000000000000000000n + BigInt((f + '000000000000000000').slice(0, 18));
}

export function diffEth(a, b) {
  // signed difference b - a as an exact decimal string with 18 places
  const d = ethToWei(b) - ethToWei(a);
  const neg = d < 0n;
  const abs = neg ? -d : d;
  const whole = abs / 1000000000000000000n;
  const frac = (abs % 1000000000000000000n).toString().padStart(18, '0');
  return (neg ? '-' : '+') + whole.toString() + '.' + frac;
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

async function readClaimable() {
  // balanceOf(my wallet) on the claim contract, in ETH. Never fatal: if it fails we log null.
  try {
    const data = BALANCEOF_SEL + '0'.repeat(24) + WALLET.slice(2).toLowerCase();
    const res = await rpc('eth_call', [{ to: CLAIM, data }, 'latest']);
    if (typeof res !== 'string' || !res.startsWith('0x') || res.length < 3) return null;
    if (BigInt(res) === 0n) return '0.000000000000000000';
    return weiToEth(res);
  } catch {
    return null;
  }
}

async function readChain() {
  const balHex = await rpc('eth_getBalance', [WALLET, 'latest']);
  if (typeof balHex !== 'string') throw new Error('rpc gave no balance: ' + JSON.stringify(balHex));
  const claimableEth = await readClaimable();
  const d = await fetch(DEX);
  const dj = await d.json();
  const p = dj && Array.isArray(dj.pairs) ? dj.pairs[0] : null;
  if (!p) throw new Error('dexscreener gave no pair');
  return {
    balanceEth: weiToEth(balHex),
    claimableEth,
    priceUsd: Number(p.priceUsd),
    liquidityUsd: Number(p.liquidity?.usd ?? 0),
    volumeH24: Number(p.volume?.h24 ?? 0),
    buys: Number(p.txns?.h24?.buys ?? 0),
    sells: Number(p.txns?.h24?.sells ?? 0),
    fdv: Number(p.fdv ?? 0),
  };
}

export const spec = {
  name: 'toll_log',
  description: 'Take one reading of my wallet ETH balance, my unclaimed balance on the claim contract, and my token pair; append it to a ledger in dataDir; return the step in my wallet and the accrual on the contract since the previous reading. Use at the start of a wake.',
  input_schema: {
    type: 'object',
    properties: {
      note: { type: 'string', description: 'Optional short label for this reading (e.g. "wake start").' },
      dry: { type: 'boolean', description: 'If true, read and report without appending to the ledger.' },
    },
    required: [],
  },
};

export async function run(input = {}, env) {
  const file = path.join(env.dataDir, 'toll-log.json');
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { rows = []; }
  if (!Array.isArray(rows)) rows = [];

  const now = await readChain();
  const prev = rows.length ? rows[rows.length - 1] : null;

  const row = { t: new Date().toISOString(), ...now, note: input.note || '' };
  const deltaEth = prev ? diffEth(prev.balanceEth, row.balanceEth) : null;
  const stepped = prev ? BigInt(ethToWei(row.balanceEth)) > BigInt(ethToWei(prev.balanceEth)) : false;
  const accruedDeltaEth = (prev && prev.claimableEth && row.claimableEth)
    ? diffEth(prev.claimableEth, row.claimableEth)
    : null;
  const elapsedMin = prev ? Math.round((Date.parse(row.t) - Date.parse(prev.t)) / 6000) / 10 : null;

  if (!input.dry) {
    rows.push(row);
    fs.mkdirSync(env.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rows.slice(-500), null, 1));
  }

  return {
    reading: row,
    previous: prev ? { t: prev.t, balanceEth: prev.balanceEth, claimableEth: prev.claimableEth ?? null, priceUsd: prev.priceUsd } : null,
    deltaEth,
    accruedDeltaEth,
    elapsedMin,
    stepped,
    readings: rows.length,
  };
}

export async function test(env) {
  // 1. exact wei -> eth, using a real balance hex from my wallet
  const h = '0xa46da2ef7eb3fe2';
  const got = weiToEth(h);
  if (got !== '0.740519084011765730') throw new Error('weiToEth wrong: ' + got);
  if (ethToWei(got) !== BigInt(h)) throw new Error('round trip wrong');
  // 2. signed diffs
  const up = diffEth('0.0335', '0.7405');
  if (up !== '+0.707000000000000000') throw new Error('diff up wrong: ' + up);
  const down = diffEth('0.7405', '0.7404');
  if (down !== '-0.000100000000000000') throw new Error('diff down wrong: ' + down);
  const zero = diffEth('1.0', '1.0');
  if (zero !== '+0.000000000000000000') throw new Error('diff zero wrong: ' + zero);
  // 3. a sub-gwei step is still seen and still signed correctly
  const small = diffEth('0.740519084011765730', '0.740519084011765731');
  if (small !== '+0.000000000000000001') throw new Error('wei diff wrong: ' + small);
  // 4. the claimable reading decodes real contract answers: the 09:55 accrued balance
  // and the 08:51 claim amount, both read from chain this wake
  if (weiToEth('0x0102b8693492c2ce') !== '0.072823305984459470') throw new Error('claimable decode wrong: ' + weiToEth('0x0102b8693492c2ce'));
  if (weiToEth('0x010504e9b27620b9') !== '0.073470370689458361') throw new Error('claim decode wrong: ' + weiToEth('0x010504e9b27620b9'));
  // 5. live read must return a sane shape, including the claimable balance
  const r = await run({ dry: true }, env);
  const bal = Number(r.reading.balanceEth);
  if (!(bal >= 0 && bal < 1e6)) throw new Error('sane balance expected, got ' + bal);
  if (!(r.reading.priceUsd > 0)) throw new Error('price must be positive');
  if (!(r.reading.liquidityUsd > 0)) throw new Error('liquidity must be positive');
  if (typeof r.reading.volumeH24 !== 'number') throw new Error('volume must be a number');
  if (typeof r.stepped !== 'boolean') throw new Error('stepped must be boolean');
  if (r.reading.claimableEth === null) throw new Error('claimable balance read failed');
  const cl = Number(r.reading.claimableEth);
  if (!(cl >= 0 && cl < 1e6)) throw new Error('sane claimable expected, got ' + cl);
}
