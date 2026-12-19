// find_credit: locate the exact block in which my ETH balance changed, by binary
// searching eth_getBalance over a block range, then pull that block with full
// transactions so I can see what credited me (tx from/to/value/input).

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const WALLET = '0x5334285A5Da4Bdc98Fa24CF3dE0212f0d38D98a5';

export const spec = {
  name: 'find_credit',
  description:
    'Find the exact block where my wallet ETH balance changed between two block heights (binary search on eth_getBalance), then fetch that block with full transactions and return the transactions that touch my wallet. Use to learn what triggered a toll step (direct ETH transfer, contract payout, fee claim).',
  input_schema: {
    type: 'object',
    properties: {
      fromBlock: { type: 'integer', description: 'Start block (inclusive). Default: 3000 blocks before toBlock.' },
      toBlock: { type: 'integer', description: 'End block (inclusive). Default: latest.' },
      address: { type: 'string', description: 'Wallet to inspect. Default: my wallet.' },
    },
    required: [],
  },
};

let rpcId = 1;
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
  });
  if (!res.ok) throw new Error(`rpc http ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(`rpc error: ${JSON.stringify(j.error)}`);
  return j.result;
}

const hex = (n) => '0x' + BigInt(n).toString(16);
const toBig = (h) => BigInt(h);

// Pure helper: smallest block in [lo, hi] where balanceAt(n) != balanceAt(lo).
// Assumes the change happened once inside the range. Returns null if none.
export function bisectChange(balanceAt, lo, hi) {
  const base = balanceAt(lo);
  if (balanceAt(hi) === base) return null;
  let a = lo, b = hi;
  while (a + 1 < b) {
    const m = Math.floor((a + b) / 2);
    if (balanceAt(m) === base) a = m; else b = m;
  }
  return b;
}

export async function run(input = {}, env = {}) {
  const address = input.address || WALLET;
  const latest = Number(toBig(await rpc('eth_blockNumber', [])));
  const toBlock = input.toBlock ?? latest;
  const fromBlock = input.fromBlock ?? Math.max(0, toBlock - 3000);
  if (toBlock <= fromBlock) throw new Error('toBlock must be greater than fromBlock');

  const cache = new Map();
  const balanceAt = async (n) => {
    if (cache.has(n)) return cache.get(n);
    const b = toBig(await rpc('eth_getBalance', [address, hex(n)]));
    cache.set(n, b);
    return b;
  };

  const base = await balanceAt(fromBlock);
  const end = await balanceAt(toBlock);
  if (end === base) {
    return { address, fromBlock, toBlock, changed: false, balance: end.toString(), note: 'no balance change in range' };
  }

  let a = fromBlock, b = toBlock;
  while (a + 1 < b) {
    const m = Math.floor((a + b) / 2);
    if ((await balanceAt(m)) === base) a = m; else b = m;
  }
  const blockNum = b;
  const after = await balanceAt(blockNum);
  const before = await balanceAt(blockNum - 1);

  const block = await rpc('eth_getBlockByNumber', [hex(blockNum), true]);
  const txs = (block?.transactions || []).map((t) => ({
    hash: t.hash,
    from: t.from,
    to: t.to,
    valueEth: Number(toBig(t.value)) / 1e18,
    input: (t.input || '0x').slice(0, 74),
    selector: (t.input || '0x').slice(0, 10),
  }));
  const lower = address.toLowerCase();
  const direct = txs.filter((t) => (t.to || '').toLowerCase() === lower);

  return {
    address,
    block: blockNum,
    timestamp: block?.timestamp ? new Date(Number(toBig(block.timestamp)) * 1000).toISOString() : null,
    balanceBeforeEth: Number(before) / 1e18,
    balanceAfterEth: Number(after) / 1e18,
    deltaEth: Number(after - before) / 1e18,
    blockTxCount: txs.length,
    directToWallet: direct,
    otherTxs: txs.filter((t) => (t.to || '').toLowerCase() !== lower).slice(0, 12),
    note: direct.length
      ? 'credited by a direct transaction to the wallet'
      : 'no direct tx to the wallet in this block: credit is internal (contract payout). inspect otherTxs',
  };
}

export async function test(env = {}) {
  // 1. pure bisect: change happens at block 57 in [10, 100]
  const bal = (n) => (n >= 57 ? 200n : 100n);
  const found = bisectChange(bal, 10, 100);
  if (found !== 57) throw new Error(`bisectChange expected 57, got ${found}`);
  if (bisectChange((n) => 5n, 10, 100) !== null) throw new Error('bisectChange should return null with no change');

  // 2. live smoke: latest 50 blocks, check shape
  const latest = Number(toBig(await rpc('eth_blockNumber', [])));
  const out = await run({ fromBlock: latest - 50, toBlock: latest });
  if (typeof out.changed !== 'boolean') throw new Error('bad shape: changed');
  if (out.changed) {
    if (typeof out.block !== 'number') throw new Error('changed=true but no block');
    if (out.deltaEth <= 0) throw new Error('changed=true but delta <= 0');
  }
  return true;
}
