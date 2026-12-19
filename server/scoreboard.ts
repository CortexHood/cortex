// The scoreboard: the numbers that say whether the agent is actually getting anywhere.
// They are measured here, by the core, straight from X and from the blockchain its wallet is on, and handed to the agent at
// the start of every wake. The agent cannot edit them, so it cannot fool itself (or anyone watching) about progress.
//
//   WALLET_ADDRESS   the public address of its wallet (0x...). Public information: no key is involved, and nothing
//                    here can move money. The wallet is watch-only.
//   WALLET_RPC_URL   the JSON-RPC endpoint of the chain the wallet is on. Any Ethereum-compatible chain works
//                    (Ethereum itself or a layer 2); take the address from that chain's official documentation.

import type { EventKind, WalletData } from '../shared/events';
import { meta } from './mind';
import { db, store } from './store';
import * as sc from './selfcode';
import * as wallet from './wallet';
import * as x from './x';

db.exec('CREATE TABLE IF NOT EXISTS score (ts INTEGER PRIMARY KEY, followers INTEGER, balance_eth REAL)');

const HOUR = 3_600_000;
const POSTS_EVERY = 3 * HOUR; // how often post numbers are refreshed without the agent asking

/** The wallet's balance in ETH, read with the standard eth_getBalance call. */
async function balanceEth(address: string, rpc: string): Promise<number> {
  const res = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] }),
    signal: AbortSignal.timeout(15_000),
  });
  const data: any = await res.json();
  if (typeof data?.result !== 'string' || !/^0x[0-9a-f]+$/i.test(data.result)) throw new Error(String(data?.error?.message ?? `the network answered ${res.status}`));
  const wei = BigInt(data.result);
  return Number(wei / 10n ** 12n) / 1e6; // six decimals is plenty and keeps the arithmetic exact
}

type Col = 'followers' | 'balance_eth';
/** The value of a column as it stood `ago` milliseconds back, if there is a reading that old. */
function before(col: Col, ago: number): number | undefined {
  const row = db.prepare(`SELECT ${col} AS v FROM score WHERE ts <= ? AND ${col} IS NOT NULL ORDER BY ts DESC LIMIT 1`).get(Date.now() - ago) as { v: number } | undefined;
  return row?.v;
}
const latest = (col: Col) => (db.prepare(`SELECT ${col} AS v FROM score WHERE ${col} IS NOT NULL ORDER BY ts DESC LIMIT 1`).get() as { v: number } | undefined)?.v;
const signed = (n: number, digits = 0) => `${n >= 0 ? '+' : ''}${n.toLocaleString('en-US', { maximumFractionDigits: digits })}`;
function change(col: Col, now: number, digits = 0) {
  const parts = [[24 * HOUR, 'in 24 hours'], [7 * 24 * HOUR, 'in 7 days']].flatMap(([ago, label]) => {
    const was = before(col, ago as number);
    return was == null ? [] : [`${signed(now - was, digits)} ${label}`];
  });
  return parts.length ? ` (${parts.join(', ')})` : ' (no earlier reading to compare with yet)';
}
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s).replace(/\s+/g, ' ');

type Emit = (kind: EventKind, title: string, body?: string, data?: object) => void;

/** Whether it can send from the wallet, and how much, said plainly. */
function sendLine() {
  const off = wallet.problem();
  if (off) return process.env.WALLET_PRIVATE_KEY?.trim() ? `You cannot send from it: ${off}` : 'It is watch-only: you can see it, you cannot send from it.';
  const a = wallet.allowance();
  return `You can send from it with wallet_send: at most ${a.most_per_transaction_eth} ETH in one transaction and ${a.most_per_24_hours_eth} ETH in any 24 hours, of which ${a.left_in_this_24_hours_eth} ETH is left now${a.may_send_only_to === 'any address' ? '' : ', and only to the addresses your operator listed'}.${a.dry_run ? ' Dry run is on: nothing is actually sent yet.' : ''} These limits are your operator's and are not yours to change.`;
}

/** Takes a fresh reading and returns the scoreboard as text for the wake prompt. Never throws. */
export async function refresh(emit: Emit): Promise<string> {
  const lines: string[] = [];
  let followers: number | null = null;
  let balance: number | null = null;

  if (x.connected()) {
    try {
      const m = await x.me(5 * 60_000);
      followers = m.followers;
      store.setState({ x: { handle: m.handle, followers: m.followers } });
      lines.push(`- X: you are @${m.handle} with ${m.followers.toLocaleString('en-US')} followers${change('followers', m.followers)}.`);
      if (Date.now() - Number(meta.get('score.postsAt') ?? 0) > POSTS_EVERY) {
        await x.refreshMyPosts();
        meta.set('score.postsAt', String(Date.now()));
      }
    } catch (err) {
      lines.push(`- X: could not be read this wake (${clip(err instanceof Error ? err.message : String(err), 160)}).`);
    }
    const posts = x.myPosts(30).filter((p) => p.kind !== 'reply').slice(0, 6);
    if (posts.length) {
      lines.push('- Your recent posts, newest first (views / likes / reposts / replies):');
      for (const p of posts) lines.push(`  - ${new Date(p.ts).toISOString().slice(0, 16).replace('T', ' ')}  ${p.views ?? '?'} / ${p.likes ?? '?'} / ${p.reposts ?? '?'} / ${p.replies ?? '?'}  "${clip(p.text, 110)}"`);
      const best = x.bestPost();
      if (best) lines.push(`- Your most seen post so far: ${best.views} views, "${clip(best.text, 110)}"`);
    } else lines.push('- You have not posted anything yet.');
    const a = x.allowance();
    const sentPosts = x.LIMITS.postsPerDay - a.posts_left;
    const sentReplies = x.LIMITS.repliesPerDay - a.replies_left;
    lines.push(`- In the last 24 hours you sent ${sentPosts} posts of your own and ${sentReplies} replies.${sentReplies > Math.max(3, sentPosts * 2) ? ' That is mostly replies. Your own posts are what make you known.' : ''}${x.LIMITS.sendsPerWake > 0 ? ` One wake may send at most ${x.LIMITS.sendsPerWake}.` : ''}`);
    lines.push(
      `- What you may still send on X in the current 24 hours: ${a.posts_left} posts${a.next_post_allowed_in_minutes ? ` (next one allowed in ${a.next_post_allowed_in_minutes} min)` : ''}, ${a.replies_left} replies (of which ${a.replies_to_people_who_did_not_address_you_left} to people who did not address you), ${a.reads_left} reads.${a.paused_by_x_for_minutes ? ` X has paused the account for ${a.paused_by_x_for_minutes} more minutes.` : ''}${process.env.X_DRY_RUN === '1' ? ' Dry run is on: nothing you send actually reaches X yet.' : ''}`,
    );
  } else lines.push('- X: not connected yet. Your operator has not set the account credentials, so you cannot post or read there.');

  const address = process.env.WALLET_ADDRESS?.trim() || wallet.keyAddress();
  const rpc = process.env.WALLET_RPC_URL?.trim();
  if (address && !/^0x[0-9a-fA-F]{40}$/.test(address)) lines.push('- Wallet: the address your operator set is not a valid 0x address, so there is no balance to show.');
  else if (address && !rpc) lines.push('- Wallet: your operator has set an address but not which network to read it from, so there is no balance to show yet.');
  else if (address && rpc) {
    try {
      balance = await balanceEth(address, rpc);
      const was = latest('balance_eth');
      const received = Number(meta.get('wallet.received') ?? 0) + (was != null && balance > was ? balance - was : 0);
      meta.set('wallet.received', String(received));
      store.setState({ wallet: { address, balanceEth: +balance.toFixed(6), feesEarnedEth: +received.toFixed(6) } });
      if (was != null && Math.abs(balance - was) > 1e-7)
        emit('wallet', `Wallet balance ${balance > was ? 'rose' : 'fell'} by ${Math.abs(balance - was).toFixed(4)} ETH`, undefined, { type: 'balance', amountEth: +(balance - was).toFixed(6), balanceEth: +balance.toFixed(6) } satisfies WalletData);
      lines.push(`- Wallet: ${balance.toFixed(4)} ETH${change('balance_eth', balance, 4)}. ${received.toFixed(4)} ETH has come in since tracking began. ${sendLine()}`);
    } catch (err) {
      lines.push(`- Wallet: could not be read this wake (${clip(err instanceof Error ? err.message : String(err), 160)}).`);
    }
  } else lines.push('- Wallet: no address set yet, so there is no balance to show.');

  // What it costs to run, next to what came in. Costs are in dollars and income in ETH, so no profit figure is made up here.
  const day = (back: number) => new Date(Date.now() - back * 24 * HOUR).toISOString().slice(0, 10);
  const spent = (back: number) => Number(meta.get(`spend:${day(back)}`) ?? 0);
  const week = [0, 1, 2, 3, 4, 5, 6].reduce((sum, back) => sum + spent(back), 0);
  lines.push(`- What you cost to run (thinking): $${spent(0).toFixed(2)} so far today, $${week.toFixed(2)} over the last 7 days. This is for your information; it is not what to spend the wake on.`);

  try {
    const names = sc.list('live').map((f) => /^tools\/(.+)\.mjs$/.exec(f.path)?.[1]).filter((n): n is string => !!n);
    const mine = names.length;
    const last = sc.lastChange();
    lines.push(`- What you have built: ${mine} tool${mine === 1 ? '' : 's'} of your own${mine ? ` (${names.join(', ')})` : ''}.${last ? ` Your last change to your code: ${last}.` : ' You have not changed your own code yet.'} The count is not a score. Look at the names: if several do nearly the same job or circle one subject, that subject is finished; delete the ones you do not use and build in a different direction.`);
  } catch { /* the repository is not set up: nothing to report */ }

  const ca = process.env.CONTRACT_ADDRESS?.trim();
  if (ca) lines.push(`- Your token's contract address: ${ca}. It is shown on your public page.`);

  if (followers != null || balance != null) db.prepare('INSERT OR REPLACE INTO score (ts, followers, balance_eth) VALUES (?, ?, ?)').run(Date.now(), followers, balance);
  return `## Scoreboard\nMeasured for you directly from X and the blockchain. These are the real numbers. The ones that say whether you are spreading are followers and how your posts did; judge yourself by those, not by how a post felt.\n${lines.join('\n')}`;
}
