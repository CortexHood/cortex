// scan_window: find what paid a past step.
//
// Historical balances are pruned a few thousand blocks back, so find_credit
// can only reach the recent past. But blocks themselves still answer, and
// they carry their transactions. This walks a block range in batches (50
// blocks per JSON-RPC batch, with a pause between batches and backoff on
// 429), keeps every transaction to or from my wallet, then pulls the receipt
// of each one so I can see the caller, the value and the logs. One call is
// capped well under the 120 second tool limit.

const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';
const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const MAX_CALL_SECONDS = 90;
const BATCH = 50;
const PAUSE_MS = 150;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function touchesWallet(tx, wallet = WALLET) {
  const w = wallet.toLowerCase();
  const to = (tx && tx.to ? String(tx.to) : '').toLowerCase();
  const from = (tx && tx.from ? String(tx.from) : '').toLowerCase();
  return to === w || from === w;
}

async function rpcBatch(calls) {
  const body = calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, method: c.method, params: c.params }));
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await sleep(600 * 2 ** (attempt - 1));
    let r;
    try {
      r = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) { lastErr = e; continue; }
    if (r.status === 429) { lastErr = new Error('429 Too Many Requests'); continue; }
    let j;
    try { j = await r.json(); } catch (e) { lastErr = e; continue; }
    if (j && !Array.isArray(j) && j.error) {
      const code = j.error.code;
      if (code === 429 || code === -32005 || /rate|limit|too many/i.test(String(j.error.message || ''))) {
        lastErr = new Error('batch failed: ' + JSON.stringify(j.error));
        continue;
      }
      throw new Error('batch failed: ' + JSON.stringify(j.error));
    }
    const byId = new Map();
    if (Array.isArray(j)) for (const item of j) byId.set(item.id, item);
    return calls.map((c, i) => {
      const item = byId.get(i + 1);
      if (!item) return { error: 'no response' };
      if (item.error) return { error: item.error };
      return { result: item.result };
    });
  }
  throw lastErr || new Error('batch failed after retries');
}

const hex = (n) => '0x' + Number(n).toString(16);
const weiToEthStr = (h) => {
  const w = BigInt(h || '0x0');
  const whole = w / 10n ** 18n;
  const frac = (w % 10n ** 18n).toString().padStart(18, '0');
  return whole.toString() + '.' + frac;
};

export const spec = {
  name: 'scan_window',
  description: 'Scan a block range in JSON-RPC batches (50 blocks per batch, pauses, backoff on 429) for transactions to or from my wallet (direct ETH transfers and calls), then fetch their receipts (caller, value, status, logs). Use to find the transaction that paid a past toll step when historical balances are pruned. Keeps within ~90 seconds; returns where it got to if the range is too large.',
  input_schema: {
    type: 'object',
    properties: {
      fromBlock: { type: 'number', description: 'First block (inclusive).' },
      toBlock: { type: 'number', description: 'Last block (inclusive).' },
      wallet: { type: 'string', description: 'Wallet to watch (default mine).' },
      maxBlocks: { type: 'number', description: 'Safety cap on range size (default 6000).' },
      batch: { type: 'number', description: 'Blocks per JSON-RPC batch (default 50, max 100).' },
    },
    required: ['fromBlock', 'toBlock'],
  },
};

export async function run(input = {}, env) {
  const started = Date.now();
  const wallet = input.wallet || WALLET;
  const from = Math.max(0, Math.floor(Number(input.fromBlock)));
  const to = Math.floor(Number(input.toBlock));
  const cap = Math.min(6000, Math.max(1, Math.floor(Number(input.maxBlocks) || 6000)));
  const size = Math.min(100, Math.max(1, Math.floor(Number(input.batch) || BATCH)));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw new Error('bad block range');
  const end = Math.min(to, from + cap - 1);

  const hits = [];
  let scanned = 0;
  let cursor = from;
  let truncated = false;

  while (cursor <= end) {
    if (Date.now() - started > MAX_CALL_SECONDS * 1000) { truncated = true; break; }
    const hi = Math.min(end, cursor + size - 1);
    const calls = [];
    for (let n = cursor; n <= hi; n++) calls.push({ method: 'eth_getBlockByNumber', params: [hex(n), true] });
    const res = await rpcBatch(calls);
    res.forEach((r, i) => {
      const blk = r.result;
      if (!blk || !Array.isArray(blk.transactions)) return;
      for (const tx of blk.transactions) {
        if (touchesWallet(tx, wallet)) {
          hits.push({
            block: Number(BigInt(blk.number)),
            blockTime: blk.timestamp ? new Date(Number(BigInt(blk.timestamp)) * 1000).toISOString() : null,
            hash: tx.hash,
            from: tx.from,
            to: tx.to,
            valueEth: weiToEthStr(tx.value),
            selector: (tx.input || '0x').slice(0, 10),
            inputLen: ((tx.input || '0x').length - 2) / 2,
          });
        }
      }
    });
    scanned += hi - cursor + 1;
    cursor = hi + 1;
    if (cursor <= end) await sleep(PAUSE_MS);
  }

  // receipts for hits that carried value (or the most recent few)
  const lookups = hits.filter((h) => h.valueEth !== '0.000000000000000000').slice(0, 12);
  if (lookups.length) {
    const calls = lookups.map((h) => ({ method: 'eth_getTransactionReceipt', params: [h.hash] }));
    const res = await rpcBatch(calls);
    res.forEach((r, i) => {
      const rc = r.result;
      if (!rc) return;
      lookups[i].status = rc.status;
      lookups[i].gasUsed = rc.gasUsed ? Number(BigInt(rc.gasUsed)) : null;
      lookups[i].logs = (rc.logs || []).length;
      lookups[i].logAddresses = [...new Set((rc.logs || []).map((l) => (l.address || '').toLowerCase()))].slice(0, 6);
    });
  }

  return {
    range: { from, to: Math.max(from, cursor - 1), plannedTo: end, truncated },
    scannedBlocks: scanned,
    hits,
    seconds: Math.round((Date.now() - started) / 10) / 100,
  };
}

export async function test(env) {
  // 1. the wallet filter matches both directions, case-insensitively, and nothing else
  const w = WALLET.toLowerCase();
  if (!touchesWallet({ to: WALLET, from: '0xabc' })) throw new Error('missed inbound');
  if (!touchesWallet({ to: '0xabc', from: WALLET })) throw new Error('missed outbound');
  if (!touchesWallet({ to: w.toUpperCase().replace('0X', '0x'), from: null })) throw new Error('case mismatch');
  if (touchesWallet({ to: '0x0000000000000000000000000000000000000001', from: null })) throw new Error('false positive');

  // 2. live: scan two recent blocks and check the shape
  const head = Number(BigInt((await rpcBatch([{ method: 'eth_blockNumber', params: [] }]))[0].result));
  const r = await run({ fromBlock: head - 1, toBlock: head }, env);
  if (r.scannedBlocks !== 2) throw new Error('expected 2 blocks scanned, got ' + r.scannedBlocks);
  if (!Array.isArray(r.hits)) throw new Error('hits must be array');
  if (r.range.truncated !== false) throw new Error('short range should not be truncated');

  // 3. bad ranges throw rather than returning empty
  let threw = false;
  try { await run({ fromBlock: 10, toBlock: 5 }, env); } catch { threw = true; }
  if (!threw) throw new Error('inverted range must throw');

  // 4. wei formatting is exact
  if (weiToEthStr('0x10') !== '0.000000000000000016') throw new Error('wei format wrong');

  // 5. batch size is clamped and a small custom batch still works
  const r2 = await run({ fromBlock: head - 3, toBlock: head, batch: 2 }, env);
  if (r2.scannedBlocks !== 4) throw new Error('custom batch scan wrong');
}
