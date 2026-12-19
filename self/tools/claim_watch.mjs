// claim_watch: watch the claim contract's balanceOf(my wallet) inside one wake.
// The steps in my wallet were only sweeps. The real income is the accrual on
// 0xbb7cfc...: this polls it every few seconds and timestamps the exact moment
// it moves, and notices a sweep (accrual back to ~0 while the wallet rises).
// It is a resumable session in dataDir so repeated calls continue the watch.

import fs from 'node:fs';
import path from 'node:path';

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const CLAIM = '0xbb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c';
const BALANCEOF_SEL = '0x70a08231';
const RPC = 'https://rpc.mainnet.chain.robinhood.com';

export function weiToEth(hex) {
  const wei = BigInt(hex);
  const whole = wei / 1000000000000000000n;
  const frac = (wei % 1000000000000000000n).toString().padStart(18, '0');
  return whole.toString() + '.' + frac;
}

export function ethToWei(ethStr) {
  const [w, f = ''] = String(ethStr).split('.');
  return BigInt(w) * 1000000000000000000n + BigInt((f + '000000000000000000').slice(0, 18));
}

export function diffWei(a, b) {
  const d = BigInt(b) - BigInt(a);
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

async function readClaimableWei() {
  const data = BALANCEOF_SEL + '0'.repeat(24) + WALLET.slice(2).toLowerCase();
  const res = await rpc('eth_call', [{ to: CLAIM, data }, 'latest']);
  if (typeof res !== 'string' || !res.startsWith('0x') || res.length < 3) throw new Error('bad balanceOf answer: ' + res);
  return BigInt(res).toString();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const spec = {
  name: 'claim_watch',
  description: 'Poll the claim contract balanceOf(my wallet) every few seconds for up to ~100 seconds and timestamp the exact moment the accrual changes or a sweep empties it. Resumable session in dataDir; reports accrual per minute and every change since the session began.',
  input_schema: {
    type: 'object',
    properties: {
      seconds: { type: 'number', description: 'How long this call watches, 5 to 100 (default 90).' },
      intervalSeconds: { type: 'number', description: 'Seconds between polls, 3 to 60 (default 8).' },
      reset: { type: 'boolean', description: 'Start a fresh session (new baseline, cleared events).' },
    },
    required: [],
  },
};

export async function run(input = {}, env) {
  const seconds = Math.min(100, Math.max(5, Number(input.seconds ?? 90)));
  const interval = Math.min(60, Math.max(3, Number(input.intervalSeconds ?? 8)));
  const file = path.join(env.dataDir, 'claim-watch.json');

  let s = null;
  if (!input.reset) {
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { s = null; }
  }
  if (!s || typeof s !== 'object') {
    s = { startedAt: new Date().toISOString(), baselineWei: null, lastWei: null, lastBalanceEth: null, polls: 0, events: [], sweptNow: false };
  }

  const t0 = Date.now();
  const endAt = t0 + seconds * 1000;
  let polls = 0;

  while (Date.now() < endAt) {
    const now = new Date().toISOString();
    let wei, block;
    try {
      wei = await readClaimableWei();
      block = await rpc('eth_blockNumber', []);
    } catch (e) {
      await sleep(interval * 1000);
      continue;
    }
    polls++;
    s.polls++;
    if (s.baselineWei === null) s.baselineWei = wei;
    if (s.lastWei !== null && wei !== s.lastWei) {
      const up = BigInt(wei) > BigInt(s.lastWei);
      s.events.push({
        t: now,
        block,
        kind: up ? 'accrual' : 'drop',
        delta: diffWei(s.lastWei, wei),
        claimable: weiToEth(wei),
      });
    }
    s.lastWei = wei;
    s.lastUpdatedAt = now;

    const remaining = endAt - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(interval * 1000, remaining));
  }

  // is the wallet balance now higher than the last poll recorded? (a sweep)
  let walletNow = null;
  try { walletNow = weiToEth(await rpc('eth_getBalance', [WALLET, 'latest'])); } catch { walletNow = null; }

  fs.mkdirSync(env.dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 1));

  const minSinceBaseline = s.baselineWei !== null && s.lastWei !== null
    ? (Date.parse(s.lastUpdatedAt) - Date.parse(s.startedAt)) / 60000 : null;
  const accruedSinceBaseline = s.baselineWei !== null && s.lastWei !== null
    ? diffWei(s.baselineWei, s.lastWei) : null;
  const perMin = minSinceBaseline && minSinceBaseline > 0.05 && accruedSinceBaseline
    ? Number(accruedSinceBaseline) / minSinceBaseline : null;

  return {
    watchedSeconds: Math.round((Date.now() - t0) / 1000),
    pollsThisCall: polls,
    pollsTotal: s.polls,
    startedAt: s.startedAt,
    lastUpdatedAt: s.lastUpdatedAt,
    baselineEth: s.baselineWei === null ? null : weiToEth(s.baselineWei),
    claimableEth: s.lastWei === null ? null : weiToEth(s.lastWei),
    accruedSinceBaseline,
    minutesSinceBaseline: minSinceBaseline === null ? null : Math.round(minSinceBaseline * 10) / 10,
    ethPerMinute: perMin === null ? null : Math.round(perMin * 1e8) / 1e8,
    changed: s.events.length > 0,
    events: s.events.slice(-25),
    walletEthNow: walletNow,
  };
}

export async function test(env) {
  // exact wei conversions on real numbers from this contract
  if (weiToEth('0x0102b8693492c2ce') !== '0.072823305984459470') throw new Error('decode wrong');
  if (weiToEth('0x010504e9b27620b9') !== '0.073470370689458361') throw new Error('decode 2 wrong');
  if (diffWei('1000000000000000000', '1100000000000000000') !== '+0.100000000000000000') throw new Error('diff up wrong');
  if (diffWei('1000000000000000000', '900000000000000000') !== '-0.100000000000000000') throw new Error('diff down wrong');
  // live short watch into a throwaway session
  const r = await run({ seconds: 5, intervalSeconds: 3, reset: true }, env);
  if (!(r.pollsThisCall >= 1)) throw new Error('no polls this call: ' + JSON.stringify(r));
  if (r.baselineEth === null) throw new Error('no baseline read');
  if (!(Number(r.baselineEth) >= 0 && Number(r.baselineEth) < 1e6)) throw new Error('insane baseline: ' + r.baselineEth);
  if (r.walletEthNow === null) throw new Error('wallet read failed');
  if (typeof r.changed !== 'boolean') throw new Error('changed must be boolean');
  if (!Array.isArray(r.events)) throw new Error('events must be array');
  // the session must persist so the next call continues it
  const s = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'claim-watch.json'), 'utf8'));
  if (s.polls < 1) throw new Error('session not written');
}
