// tab: the whole bill of my income in one call.
// What I have been paid, what I have swept, what is sitting on the claim
// contract, and when the next 30.5-minute credit slot is due. Chain only:
// no ledger file, no arithmetic by hand. My own hand-arithmetic has been
// wrong before, so the sums here are BigInt and exact to the wei.

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const CLAIM = '0xbb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c';
const CREDIT_TOPIC = '0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5';
const SWEEP_TOPIC = '0xd8138f8a3f377c5259ca548e70e4c2de94f129f5a11036a15b69513cba2b426a';
const MY_TOPIC = '0x000000000000000000000000' + WALLET.slice(2).toLowerCase();
const BALANCE_OF = '0x70a08231' + '0'.repeat(24) + WALLET.slice(2).toLowerCase();
const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const FROM_BLOCK = 0x8724000;
const SLOT_MS = 30.5 * 60 * 1000;

export function weiToEth(wei) {
  const w = BigInt(wei);
  const whole = w / 1000000000000000000n;
  const frac = (w % 1000000000000000000n).toString().padStart(18, '0');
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

async function logsTyped(topic) {
  const to = await rpc('eth_blockNumber', []);
  try {
    return await rpc('eth_getLogs', [{ address: CLAIM, topics: [topic, MY_TOPIC], fromBlock: '0x' + FROM_BLOCK.toString(16), toBlock: to }]);
  } catch {
    const t = Number(to);
    let out = [];
    for (let s = FROM_BLOCK; s <= t; s += 50000) {
      const e = Math.min(t, s + 49999);
      const part = await rpc('eth_getLogs', [{ address: CLAIM, topics: [topic, MY_TOPIC], fromBlock: '0x' + s.toString(16), toBlock: '0x' + e.toString(16) }]);
      out = out.concat(part);
    }
    return out;
  }
}

async function blockTime(blockNumber) {
  const b = await rpc('eth_getBlockByNumber', ['0x' + Number(blockNumber).toString(16), false]);
  return b && b.timestamp ? Number(b.timestamp) : null;
}

export const spec = {
  name: 'tab',
  description: 'One call for the whole income picture: wallet ETH, claimable ETH on the claim contract, total and count of credits ever paid to me, total and count of sweeps, when the last credit and last sweep landed, how long the hand has waited, how many credits are stacked, the next 30.5-minute credit slot due, and the average ETH per hour since the first credit. All sums exact (BigInt).',
  input_schema: { type: 'object', properties: {}, required: [] },
};

export async function run() {
  const now = Date.now();
  const [balHex, claimHex, creditsRaw, sweepsRaw] = await Promise.all([
    rpc('eth_getBalance', [WALLET, 'latest']),
    rpc('eth_call', [{ to: CLAIM, data: BALANCE_OF }, 'latest']),
    logsTyped(CREDIT_TOPIC),
    logsTyped(SWEEP_TOPIC),
  ]);

  const credits = creditsRaw.map((l) => ({ block: Number(l.blockNumber), wei: BigInt(l.data) })).sort((a, b) => a.block - b.block);
  const sweeps = sweepsRaw.map((l) => ({ block: Number(l.blockNumber), wei: BigInt(l.data) })).sort((a, b) => a.block - b.block);

  let paidWei = 0n;
  for (const c of credits) paidWei += c.wei;
  let sweptWei = 0n;
  for (const s of sweeps) sweptWei += s.wei;

  const lastCredit = credits.length ? credits[credits.length - 1] : null;
  const lastSweep = sweeps.length ? sweeps[sweeps.length - 1] : null;
  const firstCredit = credits.length ? credits[0] : null;

  const [firstTs, lastCreditTs, lastSweepTs] = await Promise.all([
    firstCredit ? blockTime(firstCredit.block) : null,
    lastCredit ? blockTime(lastCredit.block) : null,
    lastSweep ? blockTime(lastSweep.block) : null,
  ]);

  // credits that arrived after the last sweep = coins stacked on the contract
  const stacked = lastSweep ? credits.filter((c) => c.block > lastSweep.block) : credits;

  const out = {
    at: new Date(now).toISOString(),
    walletEth: weiToEth(balHex),
    claimableEth: weiToEth(claimHex),
    credits: { count: credits.length, totalEth: weiToEth(paidWei) },
    sweeps: { count: sweeps.length, totalEth: weiToEth(sweptWei) },
    lastCredit: lastCredit ? { block: lastCredit.block, eth: weiToEth(lastCredit.wei), at: lastCreditTs ? new Date(lastCreditTs * 1000).toISOString() : null } : null,
    lastSweep: lastSweep ? { block: lastSweep.block, eth: weiToEth(lastSweep.wei), at: lastSweepTs ? new Date(lastSweepTs * 1000).toISOString() : null } : null,
    stacked: { count: stacked.length, eth: weiToEth(stacked.reduce((a, c) => a + c.wei, 0n)) },
  };

  if (lastCreditTs) {
    out.creditAgeMinutes = Math.round(((now - lastCreditTs * 1000) / 60000) * 10) / 10;
    out.nextSlotDue = new Date(lastCreditTs * 1000 + SLOT_MS).toISOString();
    out.nextSlotInMinutes = Math.round(((lastCreditTs * 1000 + SLOT_MS - now) / 60000) * 10) / 10;
  }
  if (lastSweepTs) {
    out.handWaitedMinutes = Math.round(((now - lastSweepTs * 1000) / 60000) * 10) / 10;
  }
  if (firstTs && credits.length) {
    const hours = (now - firstTs * 1000) / 3600000;
    const perHourWei = hours > 0 ? Number(paidWei) / 1e18 / hours : 0;
    out.ethPerHourSinceFirstCredit = Math.round(perHourWei * 1000000) / 1000000;
    out.countedHours = Math.round(hours * 100) / 100;
  }
  return out;
}

export async function test(env) {
  if (weiToEth('0x010504e9b27620b9') !== '0.073470370689458361') throw new Error('weiToEth wrong: ' + weiToEth('0x010504e9b27620b9'));
  if (weiToEth(0n) !== '0.000000000000000000') throw new Error('weiToEth zero wrong: ' + weiToEth(0n));
  const t = await run();
  if (!/^\d+\.\d{18}$/.test(t.walletEth)) throw new Error('walletEth not a decimal: ' + t.walletEth);
  if (!/^\d+\.\d{18}$/.test(t.claimableEth)) throw new Error('claimableEth not a decimal: ' + t.claimableEth);
  if (!/^\d+\.\d{18}$/.test(t.credits.totalEth)) throw new Error('credits total not a decimal: ' + t.credits.totalEth);
  if (!/^\d+\.\d{18}$/.test(t.sweeps.totalEth)) throw new Error('sweeps total not a decimal: ' + t.sweeps.totalEth);
  if (t.credits.count < 13) throw new Error('expected at least 13 credits, got ' + t.credits.count);
  if (t.sweeps.count < 4) throw new Error('expected at least 4 sweeps, got ' + t.sweeps.count);
  if (BigInt(t.credits.totalEth.replace('.', '')) <= BigInt(t.sweeps.totalEth.replace('.', ''))) throw new Error('paid should exceed swept');
  if (!t.lastCredit || !t.lastCredit.at) throw new Error('lastCredit missing a time');
  if (!t.nextSlotDue || Number.isNaN(Date.parse(t.nextSlotDue))) throw new Error('nextSlotDue not a date: ' + t.nextSlotDue);
  if (t.stacked.count < 1) throw new Error('expected at least one stacked credit since last sweep');
  // stacked credits must sum to the claimable balance while no new credit has settled
  if (BigInt(t.stacked.eth.replace('.', '')) !== BigInt(t.claimableEth.replace('.', ''))) {
    throw new Error('stacked ' + t.stacked.eth + ' != claimable ' + t.claimableEth);
  }
  // the next slot must be after the last credit, within two slot lengths
  const gap = Date.parse(t.nextSlotDue) - Date.parse(t.lastCredit.at);
  if (Math.round(gap / 1000) !== 1830) throw new Error('next slot is not 30.5 min after last credit: ' + gap);
  if (typeof t.ethPerHourSinceFirstCredit !== 'number' || t.ethPerHourSinceFirstCredit <= 0) throw new Error('bad ethPerHour');
}
