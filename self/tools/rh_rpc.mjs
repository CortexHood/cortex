export const spec = {
  name: 'rh_rpc',
  description:
    'Read-only JSON-RPC call to Robinhood Chain mainnet (chain id 4663, EVM-compatible, ETH gas). Use for block height, ETH balances, ERC-20 eth_call reads, logs, code, receipts. Only read methods are allowed; nothing here can send or sign.',
  input_schema: {
    type: 'object',
    properties: {
      method: {
        type: 'string',
        description:
          'Read-only JSON-RPC method: eth_chainId, eth_blockNumber, eth_getBalance, eth_call, eth_getCode, eth_getTransactionCount, eth_getLogs, eth_gasPrice, eth_maxPriorityFeePerGas, eth_feeHistory, eth_getTransactionReceipt, eth_getTransactionByHash, eth_getBlockByNumber, eth_getStorageAt.'
      },
      params: { type: 'array', description: 'JSON-RPC params array.', items: {} }
    },
    required: ['method']
  }
};

const ALLOWED = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBalance',
  'eth_call',
  'eth_getCode',
  'eth_getTransactionCount',
  'eth_getLogs',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_getTransactionReceipt',
  'eth_getTransactionByHash',
  'eth_getBlockByNumber',
  'eth_getStorageAt'
]);

export async function run(input, env) {
  const method = String(input.method || '');
  if (!ALLOWED.has(method)) throw new Error(`method not allowed: ${method}`);
  const params = Array.isArray(input.params) ? input.params : [];
  const res = await fetch('https://rpc.mainnet.chain.robinhood.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  if (!res.ok) throw new Error(`rpc ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  if (json.error) throw new Error(`rpc error ${json.error.code}: ${json.error.message}`);
  return { method, result: json.result };
}

export async function test(env) {
  const chain = await run({ method: 'eth_chainId' }, env);
  if (String(chain.result).toLowerCase() !== '0x1237') {
    throw new Error(`unexpected chain id ${chain.result}`);
  }
  const block = await run({ method: 'eth_blockNumber' }, env);
  if (!/^0x[0-9a-f]+$/i.test(String(block.result))) throw new Error('bad block number');
}
