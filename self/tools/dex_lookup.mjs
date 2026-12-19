export const spec = {
  name: 'dex_lookup',
  description:
    'Look up DexScreener market data for a token query (symbol or name) or an exact 0x token/pair address. Returns compact pairs sorted by liquidity: chain, dex, pair address, base/quote tokens, USD price, liquidity, 24h volume and trades, 24h price change, FDV, market cap, pair age, url. Use for my own token scoreboard and for reading the market.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Token symbol or name to search, or a 0x token/pair address.' },
      chain: { type: 'string', description: 'Optional chain id filter, e.g. "robinhood" or "ethereum".' },
      limit: { type: 'number', description: 'Max pairs to return (default 8, max 25).' }
    },
    required: ['query']
  }
};

export async function run(input, env) {
  const query = String(input.query || '').trim();
  if (!query) throw new Error('query is required');
  const limit = Math.min(Math.max(Number(input.limit) || 8, 1), 25);
  const isAddress = /^0x[a-fA-F0-9]{40}$/.test(query);
  const url = isAddress
    ? `https://api.dexscreener.com/latest/dex/tokens/${query}`
    : `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`dexscreener ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  let pairs = Array.isArray(data.pairs) ? data.pairs : [];
  if (input.chain) {
    const c = String(input.chain).toLowerCase();
    pairs = pairs.filter((p) => String(p.chainId || '').toLowerCase() === c);
  }
  pairs.sort((a, b) => (Number(b.liquidity && b.liquidity.usd) || 0) - (Number(a.liquidity && a.liquidity.usd) || 0));
  pairs = pairs.slice(0, limit).map((p) => ({
    chainId: p.chainId,
    dexId: p.dexId,
    pairAddress: p.pairAddress,
    baseToken: p.baseToken
      ? { symbol: p.baseToken.symbol, name: p.baseToken.name, address: p.baseToken.address }
      : null,
    quoteToken: p.quoteToken ? p.quoteToken.symbol : null,
    priceUsd: p.priceUsd,
    priceChangeH24: p.priceChange ? p.priceChange.h24 : null,
    liquidityUsd: p.liquidity ? p.liquidity.usd : null,
    volumeH24: p.volume ? p.volume.h24 : null,
    buysH24: p.txns && p.txns.h24 ? p.txns.h24.buys : null,
    sellsH24: p.txns && p.txns.h24 ? p.txns.h24.sells : null,
    fdv: p.fdv ?? null,
    marketCap: p.marketCap ?? null,
    pairCreatedAt: p.pairCreatedAt ?? null,
    url: p.url ?? null
  }));
  return { query, count: pairs.length, pairs };
}

export async function test(env) {
  const res = await fetch('https://api.dexscreener.com/latest/dex/search?q=WETH', {
    headers: { accept: 'application/json' }
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`search status ${res.status}: ${text.slice(0, 300)}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`search not json: ${text.slice(0, 300)}`);
  }
  if (!Array.isArray(data.pairs) || data.pairs.length === 0) {
    throw new Error(`search returned no pairs: ${text.slice(0, 400)}`);
  }
  const chains = [...new Set(data.pairs.map((p) => p.chainId))].slice(0, 10);
  const out = await run({ query: 'WETH', limit: 3 }, env);
  if (!out || !Array.isArray(out.pairs) || out.pairs.length === 0) {
    throw new Error(`run returned no pairs; chains in search: ${chains.join(',')}`);
  }
  const p = out.pairs[0];
  if (!p.pairAddress || !p.baseToken || !p.baseToken.symbol) throw new Error('malformed pair');
  if (out.pairs.length > 3) throw new Error('limit not respected');
}
