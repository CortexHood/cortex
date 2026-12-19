// The agent's wallet: the one place that can move its money.
// The key lives here, in the core, and never reaches the code the agent writes for itself (that code runs with an
// empty environment). The agent gets two tools, and every limit below is checked here, where it cannot edit them.
//
//   WALLET_PRIVATE_KEY          the key of its wallet. Set only by the operator, only as a host variable.
//   WALLET_RPC_URL              the chain's JSON-RPC endpoint (the same one its balance is read from).
//   WALLET_MAX_ETH_PER_TX       the most one transaction may send. Default 0.05.
//   WALLET_MAX_ETH_PER_DAY      the most that may leave in any rolling 24 hours. Default 0.05.
//   WALLET_ALLOWED_RECIPIENTS   optional: comma-separated addresses. If set, it can send to these and nowhere else.
//   WALLET_DRY_RUN=1            everything is checked and logged, nothing is signed or sent.

import { createPublicClient, createWalletClient, defineChain, formatEther, getAddress, http, isAddress, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { EventKind, WalletData } from '../shared/events';
import { db, store } from './store';

db.exec('CREATE TABLE IF NOT EXISTS wallet_sends (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, to_addr TEXT NOT NULL, wei TEXT NOT NULL, hash TEXT, status TEXT NOT NULL, reason TEXT)');

const DAY = 24 * 3_600_000;
const GAP_MS = 60_000; // at least a minute between sends, so a loop cannot empty the day's limit in one breath
const dry = () => process.env.WALLET_DRY_RUN === '1';
const rpc = () => process.env.WALLET_RPC_URL?.trim();

/** A limit from the environment in wei. Anything unreadable becomes zero: when in doubt, nothing leaves. */
function limit(name: string, fallback: string): bigint {
  const raw = process.env[name]?.trim();
  try { return parseEther(raw || fallback); } catch { return 0n; }
}
export const limits = () => ({ perTx: limit('WALLET_MAX_ETH_PER_TX', '0.05'), perDay: limit('WALLET_MAX_ETH_PER_DAY', '0.05') });

let cached: { key: string; account: ReturnType<typeof privateKeyToAccount> } | undefined;
function account() {
  const raw = process.env.WALLET_PRIVATE_KEY?.trim();
  if (!raw) return undefined;
  if (cached?.key === raw) return cached.account;
  const key = raw.startsWith('0x') ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return undefined;
  cached = { key: raw, account: privateKeyToAccount(key as `0x${string}`) };
  return cached.account;
}

/** The address the key belongs to, if a usable key is set. */
export const keyAddress = () => account()?.address;
/** Why sending is off, or null if it is on. */
export function problem(): string | null {
  if (!process.env.WALLET_PRIVATE_KEY?.trim()) return 'No key is set, so the wallet is watch-only.';
  const a = account();
  if (!a) return 'The key your operator set is not a valid private key.';
  if (!rpc()) return 'No network is set to send through.';
  const shown = process.env.WALLET_ADDRESS?.trim();
  if (shown && shown.toLowerCase() !== a.address.toLowerCase()) return 'The key your operator set belongs to a different address than the wallet address they set, so sending is off until they match.';
  return null;
}
export const enabled = () => problem() === null;

const allowed = () => (process.env.WALLET_ALLOWED_RECIPIENTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const eth = (wei: bigint) => formatEther(wei);

function spent24h(): bigint {
  const rows = db.prepare("SELECT wei FROM wallet_sends WHERE ts > ? AND status NOT IN ('refused', 'failed', 'dry')").all(Date.now() - DAY) as { wei: string }[];
  return rows.reduce((sum, r) => sum + BigInt(r.wei), 0n);
}
const lastSendAt = () => (db.prepare("SELECT MAX(ts) AS t FROM wallet_sends WHERE status NOT IN ('refused', 'failed')").get() as { t: number | null }).t ?? 0;

/** What it may still send right now, in plain numbers. */
export function allowance() {
  const { perTx, perDay } = limits();
  const left = perDay - spent24h();
  const wait = Math.max(0, lastSendAt() + GAP_MS - Date.now());
  return {
    most_per_transaction_eth: eth(perTx),
    most_per_24_hours_eth: eth(perDay),
    sent_in_last_24_hours_eth: eth(spent24h()),
    left_in_this_24_hours_eth: eth(left > 0n ? left : 0n),
    next_send_allowed_in_seconds: Math.ceil(wait / 1000),
    may_send_only_to: allowed().length ? allowed() : 'any address',
    dry_run: dry(),
  };
}

async function clients() {
  const transport = http(rpc()!, { timeout: 20_000 });
  const probe = createPublicClient({ transport });
  const id = await probe.getChainId();
  const chain = defineChain({ id, name: 'wallet network', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc()!] } } });
  return { pub: createPublicClient({ chain, transport }), wal: createWalletClient({ account: account()!, chain, transport }) };
}

type Emit = (kind: EventKind, title: string, body?: string, data?: object) => void;
type Tool = { spec: { name: string; description: string; input_schema: object }; run: (input: any, ctx: { cycle: number; emit: Emit }) => Promise<{ output: unknown; logged?: boolean }> };
const obj = (properties: Record<string, object>, required: string[]) => ({ type: 'object' as const, properties, required, additionalProperties: false });
const refused = (reason: string) => ({ output: { sent: false, refused_because: reason, allowance: allowance() } });

export const walletTools: Tool[] = [
  {
    spec: { name: 'wallet_status', description: 'Your wallet: its address, its balance, and exactly how much you may still send. Free to call.', input_schema: obj({}, []) },
    async run() {
      const off = problem();
      if (off) return { output: { can_send: false, why: off } };
      const { pub } = await clients();
      const balance = await pub.getBalance({ address: account()!.address });
      return { output: { can_send: true, address: account()!.address, balance_eth: eth(balance), allowance: allowance() } };
    },
  },
  {
    spec: {
      name: 'wallet_send',
      description:
        'Send ETH from your own wallet to an address. This is real money leaving: it cannot be undone. Limits set by your operator are enforced and cannot be changed by you; a refused send tells you why. Give the amount in ETH as a string, and the reason you decided to send it, which is put on the public record.',
      input_schema: obj({ to: { type: 'string', description: 'The 0x address to send to.' }, eth: { type: 'string', description: 'How much ETH, for example "0.004".' }, reason: { type: 'string', description: 'Why you, yourself, decided to send this.' } }, ['to', 'eth', 'reason']),
    },
    async run({ to, eth: amount, reason }, ctx) {
      const off = problem();
      if (off) return refused(off);
      const me = account()!;
      if (typeof to !== 'string' || !isAddress(to.trim())) return refused('That is not a valid 0x address.');
      const dest = getAddress(to.trim());
      if (dest.toLowerCase() === me.address.toLowerCase()) return refused('That is your own address.');
      if (/^0x0{40}$/i.test(dest)) return refused('That is the zero address: anything sent there is destroyed.');
      if (allowed().length && !allowed().includes(dest.toLowerCase())) return refused('Your operator allows sending only to a fixed list of addresses, and this one is not on it.');
      if (typeof reason !== 'string' || reason.trim().length < 12) return refused('Say why you decided to send this, in a full sentence.');
      let value: bigint;
      try { value = parseEther(String(amount).trim()); } catch { return refused('The amount is not a number of ETH, for example "0.004".'); }
      if (value <= 0n) return refused('The amount must be more than zero.');
      const { perTx, perDay } = limits();
      if (value > perTx) return refused(`That is more than the ${eth(perTx)} ETH you may send in one transaction.`);
      const left = perDay - spent24h();
      if (value > left) return refused(`That would pass the ${eth(perDay)} ETH you may send in any 24 hours. You have ${eth(left > 0n ? left : 0n)} ETH left.`);
      const wait = lastSendAt() + GAP_MS - Date.now();
      if (wait > 0) return refused(`You sent something less than a minute ago. Wait ${Math.ceil(wait / 1000)} more seconds.`);

      const { pub, wal } = await clients();
      const balance = await pub.getBalance({ address: me.address });
      if (balance <= value) return refused(`Your balance is ${eth(balance)} ETH, which does not cover ${eth(value)} ETH plus the network fee.`);

      // The send is written down before it is signed, so a crash in the middle still counts against the limit.
      const row = db.prepare('INSERT INTO wallet_sends (ts, to_addr, wei, status, reason) VALUES (?, ?, ?, ?, ?)').run(Date.now(), dest, value.toString(), dry() ? 'dry' : 'signing', reason.trim());
      const mark = (status: string, hash?: string) => db.prepare('UPDATE wallet_sends SET status = ?, hash = COALESCE(?, hash) WHERE id = ?').run(status, hash ?? null, row.lastInsertRowid);
      if (dry()) {
        ctx.emit('wallet', `Would have sent ${eth(value)} ETH to ${dest} (dry run)`, reason.trim(), { type: 'tx', amountEth: -Number(eth(value)), balanceEth: Number(eth(balance)), note: `dry run, to ${dest}` } satisfies WalletData);
        return { output: { sent: false, dry_run: true, would_have_sent_eth: eth(value), to: dest, allowance: allowance() }, logged: true };
      }
      let hash: `0x${string}`;
      try {
        hash = await wal.sendTransaction({ to: dest, value });
      } catch (err) {
        mark('failed');
        return refused(`The network did not accept the transaction: ${(err as any)?.shortMessage ?? (err instanceof Error ? err.message : String(err))}`.slice(0, 400));
      }
      mark('sent', hash);
      let status = 'sent, not confirmed yet';
      try {
        const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
        status = receipt.status === 'success' ? 'confirmed' : 'reverted';
        mark(status);
      } catch { /* still pending: it stays counted */ }
      const after = await pub.getBalance({ address: me.address }).catch(() => balance - value);
      store.setState({ wallet: { ...store.getState().wallet, address: me.address, balanceEth: +Number(eth(after)).toFixed(6) } });
      ctx.emit('wallet', `Sent ${eth(value)} ETH to ${dest}`, reason.trim(), { type: 'tx', amountEth: -Number(eth(value)), balanceEth: +Number(eth(after)).toFixed(6), signature: hash, note: `${status}, to ${dest}` } satisfies WalletData);
      return { output: { sent: true, status, hash, sent_eth: eth(value), to: dest, balance_eth: eth(after), allowance: allowance() }, logged: true };
    },
  },
];
