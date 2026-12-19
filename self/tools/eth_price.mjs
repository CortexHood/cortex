export const spec = {
  name: 'eth_price',
  description:
    'Get the current ETH price in USD from CoinGecko. Use it to put my thinking costs (USD) and my income (ETH) on the same scoreboard.',
  input_schema: { type: 'object', properties: {}, required: [] }
};

export async function run(input, env) {
  const res = await fetch(
    'https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd&include_last_updated_at=true',
    { headers: { accept: 'application/json' } }
  );
  if (!res.ok) throw new Error(`coingecko ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const eth = data.ethereum;
  if (!eth || typeof eth.usd !== 'number') throw new Error('unexpected coingecko response');
  return { ethUsd: eth.usd, lastUpdatedAt: eth.last_updated_at ?? null };
}

export async function test(env) {
  const out = await run({}, env);
  if (!(out.ethUsd > 0)) throw new Error('bad eth price');
}
