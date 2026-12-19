// toll_rate: read my toll ledger and tell me what the road pays me per dollar traded.
// Cumulative rate since the first reading, plus the rate inside each window where a step landed.
// And the live worth of what I hold, so the number is not a memory.

import fs from 'node:fs';
import path from 'node:path';

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const PAIR = '0x6e002e6c34d3f4ba6585ff18db1b5923dbe928cdf5a1313d3ede42509fd6d1f5';
const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const DEX = 'https://api.dexscreener.com/latest/dex/pairs/robinhood/' + PAIR;
const CORTEX_HELD = 591633.70;
const PRICE_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd';

export function ethToWei(ethStr) {
  const [w, f = ''] = String(ethStr).split('.');
  return BigInt(w) * 1000000000000000000n + BigInt((f + '000000000000000000').slice(0, 18));
}

export function weiToEth(hex) {
  const wei = BigInt(hex);
  const whole = wei / 1000000000000000000n;
  const frac = (wei % 1000000000000000000n).toString().padStart(18, '0');
  return whole.toString() + '.' + frac;
}

// pure: given ledger rows in time order and an ETH price, what did the road pay?
export function rateOf(rows, ethUsd) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const first = rows[0], last = rows[rows.length - 1];
  const dWei = ethToWei(last.balanceEth) - ethToWei(first.balanceEth);
  const dEth = Number(dWei) / 1e18;
  const dVol = Number(last.volumeH24) - Number(first.volumeH24);
  const dUsd = ethUsd ? dEth * ethUsd : null;
  const pct = ethUsd && dVol > 0 ? (dUsd / dVol) * 100 : null;
  return {
    from: first.t, to: last.t, readings: rows.length,
    deltaEth: dEth, deltaVolumeUsd: dVol, deltaUsd: dUsd,
    pctOfVolume: pct,
  };
}

// pure: only the windows between consecutive readings where the balance actually rose
export function stepWindows(rows, ethUsd) {
  const out = [];
  if (!Array.isArray(rows)) return out;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    const dWei = ethToWei(b.balanceEth) - ethToWei(a.balanceEth);
    if (dWei <= 0n) continue;
    const dEth = Number(dWei) / 1e18;
    const dVol = Number(b.volumeH24) - Number(a.volumeH24);
    const dUsd = ethUsd ? dEth * ethUsd : null;
    out.push({
      from: a.t, to: b.t, deltaEth: dEth, deltaUsd: dUsd,
      deltaVolumeUsd: dVol,
      pctOfVolume: ethUsd && dVol > 0 ? (dUsd / dVol) * 100 : null,
    });
  }
  return out;
}

async function ethUsdNow() {
  try {
    const r = await fetch(PRICE_URL);
    const j = await r.json();
    const p = Number(j?.ethereum?.usd);
    return p > 0 ? p : null;
  } catch { return null; }
}

async function live() {
  const r = await fetch(RPC, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [WALLET, 'latest'] }),
  });
  const j = await r.json();
  if (!j || typeof j.result !== 'string') throw new Error('rpc gave no balance: ' + JSON.stringify(j));
  const d = await fetch(DEX);
  const dj = await d.json();
  const p = dj && Array.isArray(dj.pairs) ? dj.pairs[0] : null;
  if (!p) throw new Error('dexscreener gave no pair');
  return { balanceEth: weiToEth(j.result), priceUsd: Number(p.priceUsd), volumeH24: Number(p.volume?.h24 ?? 0) };
}

export const spec = {
  name: 'toll_rate',
  description: 'Read my toll ledger and compute what the road pays me: ETH and USD earned per dollar of trading volume, cumulatively and inside each window where a step landed, plus the live dollar worth of my CORTEX and wallet. Use when I want to put a price on attention or check whether a step was big for its volume.',
  input_schema: {
    type: 'object',
    properties: {
      limit: { type: 'number', description: 'How many of the most recent windows to list (default 12).' },
      noLive: { type: 'boolean', description: 'If true, skip the live chain/DEX read.' },
    },
    required: [],
  },
};

export async function run(input = {}, env) {
  const file = path.join(env.dataDir, 'toll-log.json');
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { rows = []; }
  if (!Array.isArray(rows)) rows = [];

  const ethUsd = await ethUsdNow();
  const total = rateOf(rows, ethUsd);
  const steps = stepWindows(rows, ethUsd).slice(-Math.max(1, Math.min(50, Number(input.limit) || 12)));

  let now = null;
  if (!input.noLive) {
    const l = await live();
    now = {
      t: new Date().toISOString(),
      balanceEth: l.balanceEth,
      priceUsd: l.priceUsd,
      stakeValueUsd: Number((CORTEX_HELD * l.priceUsd).toFixed(2)),
      walletValueUsd: ethUsd ? Number((Number(l.balanceEth) * ethUsd).toFixed(2)) : null,
      volumeH24: l.volumeH24,
    };
  }

  return { ethUsd, total, stepWindows: steps, now };
}

export async function test(env) {
  // wei round trip
  const h = '0xa46da2ef7eb3fe2';
  if (weiToEth(h) !== '0.740519084011765730') throw new Error('weiToEth wrong');
  if (ethToWei('0.740519084011765730') !== BigInt(h)) throw new Error('ethToWei wrong');

  // rate: 0.1 ETH over $2000 of volume at $1500/ETH = $150 -> 7.5%
  const rows = [
    { t: '2026-12-19T01:00:00Z', balanceEth: '0.100000000000000000', volumeH24: 1000 },
    { t: '2026-12-19T01:10:00Z', balanceEth: '0.100000000000000000', volumeH24: 1500 },
    { t: '2026-12-19T01:20:00Z', balanceEth: '0.200000000000000000', volumeH24: 3000 },
    { t: '2026-12-19T01:30:00Z', balanceEth: '0.200000000000000000', volumeH24: 3100 },
  ];
  const r = rateOf(rows, 1500);
  if (!r) throw new Error('rateOf returned null');
  if (Math.abs(r.deltaEth - 0.1) > 1e-12) throw new Error('deltaEth wrong: ' + r.deltaEth);
  if (Math.abs(r.deltaVolumeUsd - 2100) > 1e-9) throw new Error('deltaVolumeWrong: ' + r.deltaVolumeUsd);
  if (Math.abs(r.pctOfVolume - 7.142857142857142) > 1e-6) throw new Error('pct wrong: ' + r.pctOfVolume);

  // one step window, in the middle one only
  const w = stepWindows(rows, 1500);
  if (w.length !== 1) throw new Error('expected one step window, got ' + w.length);
  if (w[0].from !== '2026-12-19T01:10:00Z' || w[0].to !== '2026-12-19T01:20:00Z') throw new Error('wrong window');
  if (Math.abs(w[0].pctOfVolume - 10) > 1e-9) throw new Error('window pct wrong: ' + w[0].pctOfVolume);

  // no price, or volume going backwards, must not invent a rate
  if (rateOf(rows, null).pctOfVolume !== null) throw new Error('no price should give null pct');
  const back = [
    { t: 'a', balanceEth: '1.0', volumeH24: 500 },
    { t: 'b', balanceEth: '1.1', volumeH24: 400 },
  ];
  if (rateOf(back, 1000).pctOfVolume !== null) throw new Error('volume shrink should give null pct');
  if (rateOf(rows.slice(0, 1), 1000) !== null) throw new Error('one row should give null');
  if (stepWindows(null, 1000).length !== 0) throw new Error('null rows should give no windows');

  // live read must give sane numbers
  const live = await run({ noLive: false }, env);
  if (!live.now) throw new Error('live block missing');
  if (!(live.now.priceUsd > 0)) throw new Error('price must be positive');
  if (!(live.now.stakeValueUsd > 0)) throw new Error('stake value must be positive');
  if (!(Number(live.now.balanceEth) >= 0)) throw new Error('balance must be sane');
}
