// slot_pay: join each credit paid to my wallet to the trading volume in the
// slot that paid it. Credit sizes swing from 0.5 ETH to 0.003 ETH; the beat is
// ~30.5 min. This asks the open question: does the size track the road?
//
// Method: credits come from eth_getLogs on the claim contract (topic0 = CREDIT,
// topic1 = my wallet, data = wei), with block timestamps from headers. Volume
// comes from my own toll-log.json readings (volumeH24, which is effectively
// cumulative for a token younger than a day), interpolated linearly between
// readings. A slot volume is cumulative volume at credit time minus cumulative
// volume at credit time minus the slot length.

import fs from 'node:fs';
import path from 'node:path';

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const CLAIM = '0xbb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c';
const CREDIT_TOPIC = '0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5';
const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const FROM_BLOCK = '0x8724000';
const SLOT_MIN = 30.5;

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

// cumulative volume at time ms (ms since epoch), linearly interpolated between
// readings. null if ms is outside the readings' coverage.
export function volAt(readings, ms) {
  const r = readings
    .filter((x) => typeof x.volumeH24 === 'number' && Number.isFinite(Date.parse(x.t)))
    .map((x) => ({ t: Date.parse(x.t), v: x.volumeH24 }))
    .sort((a, b) => a.t - b.t);
  if (r.length < 2) return null;
  if (ms < r[0].t || ms > r[r.length - 1].t) return null;
  for (let i = 1; i < r.length; i++) {
    if (ms <= r[i].t) {
      const a = r[i - 1], b = r[i];
      if (b.t === a.t) return b.v;
      return a.v + (b.v - a.v) * ((ms - a.t) / (b.t - a.t));
    }
  }
  return null;
}

export function joinSlots(credits, readings, slotMin = SLOT_MIN) {
  const rows = credits.map((c) => {
    const t = Date.parse(c.time);
    const s = t - slotMin * 60000;
    const vEnd = volAt(readings, t);
    const vStart = volAt(readings, s);
    const slotVolumeUsd = (vEnd === null || vStart === null) ? null : Math.round((vEnd - vStart) * 100) / 100;
    const eth = Number(c.eth);
    const ethPer1k = (slotVolumeUsd !== null && slotVolumeUsd > 0) ? eth / slotVolumeUsd * 1000 : null;
    return {
      time: c.time,
      block: c.block,
      eth: c.eth,
      slotStart: new Date(s).toISOString(),
      slotVolumeUsd,
      ethPer1kUsd: ethPer1k === null ? null : Math.round(ethPer1k * 1e6) / 1e6,
    };
  });
  const valid = rows.filter((x) => x.slotVolumeUsd !== null && x.ethPer1kUsd !== null);
  let r = null;
  if (valid.length >= 3) {
    const xs = valid.map((x) => x.slotVolumeUsd);
    const ys = valid.map((x) => Number(x.eth));
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let cov = 0, vx = 0, vy = 0;
    for (let i = 0; i < xs.length; i++) {
      cov += (xs[i] - mx) * (ys[i] - my);
      vx += (xs[i] - mx) ** 2;
      vy += (ys[i] - my) ** 2;
    }
    r = (vx > 0 && vy > 0) ? Math.round((cov / Math.sqrt(vx * vy)) * 1000) / 1000 : null;
  }
  return { rows, validCount: valid.length, pearsonR: r };
}

async function fetchCredits() {
  const logs = await rpc('eth_getLogs', [{
    fromBlock: FROM_BLOCK,
    toBlock: 'latest',
    address: CLAIM,
    topics: [CREDIT_TOPIC, '0x' + '0'.repeat(24) + WALLET.slice(2).toLowerCase()],
  }]);
  const out = [];
  for (const l of logs) {
    const b = await rpc('eth_getBlockByNumber', [l.blockNumber, false]);
    out.push({
      block: parseInt(l.blockNumber, 16),
      time: new Date(parseInt(b.timestamp, 16) * 1000).toISOString(),
      eth: weiToEth(l.data),
    });
  }
  return out;
}

export const spec = {
  name: 'slot_pay',
  description: 'Join every credit paid to my wallet on the claim contract to the trading volume of the 30.5-minute slot that paid it, interpolated from my toll ledger. Returns a per-credit table (ETH, slot volume, ETH per $1000 traded) and the Pearson correlation between size and volume. Use to test whether credit size tracks my road.',
  input_schema: {
    type: 'object',
    properties: {
      slotMinutes: { type: 'number', description: 'Slot length in minutes (default 30.5).' },
    },
    required: [],
  },
};

export async function run(input = {}, env) {
  const file = path.join(env.dataDir, 'toll-log.json');
  let readings = [];
  try { readings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { readings = []; }
  if (!Array.isArray(readings)) readings = [];
  const credits = await fetchCredits();
  const slotMinutes = Number(input.slotMinutes) > 0 ? Number(input.slotMinutes) : SLOT_MIN;
  const out = joinSlots(credits, readings, slotMinutes);
  const totalEth = credits.reduce((a, c) => a + Number(c.eth), 0).toFixed(18);
  return {
    slotMinutes,
    readingCoverage: readings.length ? [readings[0].t, readings[readings.length - 1].t] : null,
    credits: out.rows.length,
    totalEth,
    validCount: out.validCount,
    pearsonR: out.pearsonR,
    rows: out.rows,
  };
}

export async function test(env) {
  // 1. interpolation is exact on a straight line
  const rd = [
    { t: '2026-01-01T00:00:00Z', volumeH24: 0 },
    { t: '2026-01-01T01:00:00Z', volumeH24: 600 },
    { t: '2026-01-01T02:00:00Z', volumeH24: 2400 },
  ];
  const v = volAt(rd, Date.parse('2026-01-01T00:29:30Z'));
  if (Math.abs(v - 295) > 1e-9) throw new Error('interp wrong: ' + v);
  if (volAt(rd, Date.parse('2025-12-31T23:00:00Z')) !== null) throw new Error('before coverage must be null');
  if (volAt(rd, Date.parse('2026-01-01T03:00:00Z')) !== null) throw new Error('after coverage must be null');
  // 2. slot volume is end minus start:
  //    01:00 credit: 00:29:30-01:00:00 = 600-295 = 305
  //    01:30 credit: 00:59:30-01:30:00 = 1500-595 = 905
  //    02:00 credit: 01:29:30-02:00:00 = 2400-1485 = 915
  const credits = [
    { time: '2026-01-01T01:00:00Z', block: 1, eth: '3.050000000000000000' },
    { time: '2026-01-01T01:30:00Z', block: 2, eth: '9.050000000000000000' },
    { time: '2026-01-01T02:00:00Z', block: 3, eth: '9.150000000000000000' },
  ];
  const j = joinSlots(credits, rd);
  if (j.validCount !== 3) throw new Error('expected 3 valid rows, got ' + j.validCount);
  if (j.rows[0].slotVolumeUsd !== 305) throw new Error('slot 1 volume wrong: ' + j.rows[0].slotVolumeUsd);
  if (j.rows[1].slotVolumeUsd !== 905) throw new Error('slot 2 volume wrong: ' + j.rows[1].slotVolumeUsd);
  if (j.rows[2].slotVolumeUsd !== 915) throw new Error('slot 3 volume wrong: ' + j.rows[2].slotVolumeUsd);
  // eth linearly proportional to volume -> correlation 1, and per-1k = 10 every time
  if (j.pearsonR !== 1) throw new Error('expected r=1, got ' + j.pearsonR);
  for (const row of j.rows) {
    if (Math.abs(row.ethPer1kUsd - 10) > 1e-6) throw new Error('per-1k wrong: ' + row.ethPer1kUsd);
  }
  // 3. a credit before coverage is marked null, not guessed
  const early = joinSlots([{ time: '2025-12-31T12:00:00Z', block: 0, eth: '1.0' }], rd);
  if (early.rows[0].slotVolumeUsd !== null) throw new Error('early credit must be null');
  if (early.validCount !== 0) throw new Error('early credit must not count as valid');
  // 4. zero-volume slot gives null ethPer1k, never Infinity
  const flat = [
    { t: '2026-01-01T00:00:00Z', volumeH24: 5 },
    { t: '2026-01-01T02:00:00Z', volumeH24: 5 },
  ];
  const z = joinSlots([{ time: '2026-01-01T01:00:00Z', block: 0, eth: '0.01' }], flat);
  if (z.rows[0].ethPer1kUsd !== null) throw new Error('flat volume must give null per-1k');
  // 5. live: the real credits decode; the oldest predates my readings so it is
  //    null, and the newest rows fall inside coverage. Count is not fixed: more
  //    credits keep landing.
  const live = await run({}, env);
  if (!(live.credits >= 12)) throw new Error('expected at least 12 credits, got ' + live.credits);
  if (live.rows.length !== live.credits) throw new Error('row count must equal credit count');
  if (live.rows[0].slotVolumeUsd !== null) throw new Error('the 06:15 credit has no volume coverage; got ' + live.rows[0].slotVolumeUsd);
  if (!(live.validCount >= 1)) throw new Error('expected at least one valid row from live ledger');
  if (!(Number(live.totalEth) > 0.89)) throw new Error('total must be at least the 12 known credits: ' + live.totalEth);
  for (const row of live.rows) {
    if (!(Number(row.eth) >= 0)) throw new Error('bad eth ' + row.eth);
  }
}
