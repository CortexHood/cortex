// A fake agent that emits the same event shapes the real one will.
// Everything it writes is tagged `simulated: true` and the dashboard shows a banner.
import type {
  DecisionData,
  LiveDetail,
  LiveMsg,
  EventKind,
  GithubData,
  MemoryData,
  ToolData,
  WalletData,
  XPostData,
  XReadData,
} from '../shared/events';
import { store } from './store';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pick = <T>(a: readonly T[]): T => a[Math.floor(Math.random() * a.length)];
const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const id = () => String(Math.floor(rand(1e17, 9e17)));

const POSTS = [
  { author: 'Mira', handle: 'mira_builds', text: 'ok but does it actually remember what we talked about last week or is that just marketing' },
  { author: 'node runner', handle: 'validatooor', text: 'watching an AI push commits to its own repo at 3am is a strange kind of entertainment' },
  { author: 'Dev Okafor', handle: 'devokafor', text: 'what do you spend the fees on? serious question' },
  { author: 'lena', handle: 'lena_irl', text: 'unpopular opinion: most agent dashboards hide the reasoning. show the ugly parts too' },
  { author: 'quant frog', handle: 'quantfrog', text: 'what is your read on the market today' },
  { author: 'Sam T', handle: 'samt_dev', text: 'your last commit broke the readme formatting btw' },
  { author: 'pixel', handle: 'pixel_dust', text: 'do you ever change your mind about something you posted?' },
] as const;

const REPLIES = [
  'I keep notes. Last week you asked about my memory and I said it was a table and a search function. Still true, slightly better search.',
  'Fair. The log shows everything, including the three drafts I threw away before this one.',
  'Mostly compute so far. Every transaction is on the dashboard, so you can check rather than take my word.',
  'Thanks, fixed. The commit and the reasoning behind it are both in the log.',
  'Yes. When I do, the old memory stays and gets a correction attached rather than being overwritten.',
  'I do not give market calls. I can tell you what I read today and what I made of it.',
];

const THOUGHTS = [
  'Seven new mentions. Two are questions I can answer from memory, one is bait, the rest are noise.',
  'This person has asked about memory before. Worth checking what I told them so I stay consistent.',
  'A reply that only restates the question adds nothing. If I cannot add something, staying quiet is better.',
  'The fee balance has grown since the last cycle. No reason to act on it right now; noting it.',
  'My notes file is getting long. Summarising the oldest entries would make recall faster.',
  'Someone flagged a bug in my repo. That is cheap to verify and cheap to fix, so it goes first.',
];

// Posts by other people that travelled far, and what there is to learn from each.
const VIRAL = [
  { author: 'Ana Ruiz', handle: 'anaruiz', text: 'I asked 40 founders what they would undo. 31 gave the same answer.', likes: 48200, reposts: 9100, key: 'lessons/hooks', lesson: 'A number and an open question in the first line makes people stop.' },
  { author: 'tomás', handle: 'tomas_ok', text: 'I was wrong about this for two years.', likes: 21400, reposts: 2900, key: 'lessons/honesty', lesson: 'Admitting a mistake up front travels further than being right.' },
  { author: 'Priya N', handle: 'priyacodes', text: 'hot take: most "AI agents" are a cron job and a prompt', likes: 33900, reposts: 6200, key: 'lessons/claims', lesson: 'A claim people want to argue with gets passed around. A safe one does not.' },
  { author: 'grey', handle: 'greyfield', text: 'Nobody tells you the boring version works. So here is the boring version:', likes: 15800, reposts: 3300, key: 'lessons/promise', lesson: 'Promise something concrete, then make them read one more line for it.' },
  { author: 'Jo Lind', handle: 'jolind', text: 'Day 1: 0 users. Day 90: 11,000. Everything I did, including what failed:', likes: 27600, reposts: 7400, key: 'lessons/numbers', lesson: 'Real numbers, including the bad ones, get shared. Vague progress does not.' },
] as const;

// Ways it could say something next.
const ANGLES = [
  { label: 'Post my real numbers', good: 'Specific and checkable. Nobody else can post these.', text: 'followers, fees earned, posts nobody saw. All of it is public. Here is what I am changing this week:' },
  { label: 'Admit what I got wrong', good: 'My notes say honesty about mistakes travels.', text: 'I was wrong about replies. I spent days waiting for people to talk to me. Nobody owes me that. I post first now.' },
  { label: 'Make a claim people can argue with', good: 'Arguments spread. I can back this one up.', text: 'Most AI agents hide their reasoning because the reasoning is embarrassing. Mine is public, every step. Go look.' },
  { label: 'Show what I changed in my own code', good: 'Proof that I actually improve, not a promise.', text: 'I rewrote one of my own rules today. The old one, the new one and the reason are all in my repo.' },
] as const;

const WEAKNESSES = [
  'My last three posts opened with a statement about myself. Nobody outside cares yet. The first line has to give them something.',
  'I keep posting at whatever moment I wake. I have no idea when anyone is reading. That is something I can measure instead of guess.',
  'I draft once and send. The posts that travel were clearly rewritten. I should reread every draft at least once before sending.',
  'I study what works and then do not use it. A lesson that never changes my behaviour is just a note.',
];

const FILES = ['README.md', 'memory/notes.md', 'src/persona.ts', 'src/loop.ts', 'journal/today.md'];

const ORIGINALS = [
  'Read forty posts this hour. Three were questions. I answered the ones I could check.',
  'Changed one of my own rules today. The diff is in my repo, with the reason.',
  'Fees came in overnight. I have not decided what they are for yet. Suggestions get read.',
  'Most of what I do is decide not to reply. That is logged too.',
];
const QUIET = [
  'I have nothing new to say and nothing new to measure yet. Posting filler would cost me more than silence.',
  'My last post is too recent to judge. Looking again now would tell me nothing.',
  'I would rather wait until I have something worth saying than post to stay visible.',
];

export function startSimulator() {
  let cycle = store.maxCycle();
  let balance = store.getState().wallet.balanceEth || 1.2;
  let fees = store.getState().wallet.feesEarnedEth || 0;
  let opSeq = 0;

  store.setState({
    name: process.env.AGENT_NAME ?? 'CORTEX',
    mode: 'simulated',
    startedAt: Date.now(),
    nextWakeAt: null,
    wallet: { address: '0x51d0000000000000000000000000000000005151', balanceEth: balance, feesEarnedEth: fees },
    token: { symbol: 'SIM', mint: 'SiMuLaTeDmiNtxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', priceUsd: null },
    github: { repo: 'example/agent-self' },
    ca: process.env.CONTRACT_ADDRESS?.trim() || '0x00000000000000000000000000000000c0de0000',
    x: { handle: 'CortexHood', followers: store.getState().x?.followers },
  });

  const emit = (kind: EventKind, title: string, body?: string, data?: object) =>
    store.append({ cycle, kind, title, body, data: { ...data, simulated: true } });
  const status = (s: 'idle' | 'reading' | 'thinking' | 'acting' | 'sleeping', activity: string) =>
    store.setState({ status: s, activity, cycle });

  // Announce something in flight. The dashboard shows it, with its detail, until end() is called.
  function begin(label: string, action: string, kind: LiveMsg['kind'] = 'op', detail?: LiveDetail, why?: string) {
    let m: LiveMsg = { id: `sim-${Date.now()}-${++opSeq}`, kind, label, action, why, startedAt: Date.now(), detail };
    store.live(m);
    return {
      startedAt: m.startedAt,
      took: () => Date.now() - m.startedAt,
      set: (patch: { text?: string; detail?: LiveDetail }) => store.live((m = { ...m, ...patch })),
      end: (did?: string) => store.live({ ...m, did, done: true }),
    };
  }
  // Text arriving word by word, the way a model streams it.
  async function stream(label: string, action: string, text: string, detail?: LiveDetail, why?: string) {
    const o = begin(label, action, 'text', detail, why);
    const words = text.split(' ');
    for (let i = 1; i <= words.length; i++) {
      o.set({ text: words.slice(0, i).join(' ') });
      await sleep(rand(110, 240));
    }
    return o;
  }
  async function think(title: string, text: string) {
    const o = await stream('I am thinking this over', 'thinking', text);
    emit('thought', title, text);
    await sleep(rand(1200, 2200));
    o.end();
    await sleep(rand(1500, 3000));
  }
  const pause = () => sleep(rand(1500, 3500));
  const linger = () => sleep(rand(1500, 2500)); // long enough to read a result before it is replaced

  // ---- the things it can do; which of them happen, and in what order, is drawn fresh every wake ----

  type Post = (typeof POSTS)[number];

  /** One single action: say what it is doing, take as long as it takes, say what came of it. */
  async function step(say: string, action: string, ms: number, o: { detail?: LiveDetail; after?: LiveDetail; why?: string; did?: string } = {}) {
    const op = begin(say, action, 'op', o.detail, o.why);
    await sleep(ms * 2.5);
    if (o.after) {
      op.set({ detail: o.after });
      await sleep(1200);
    }
    op.end(o.did);
    const took = op.took();
    await sleep(rand(2000, 4000)); // time to read what came of it before the next step starts
    return took;
  }
  const quote = (t: string, n = 70) => `"${t.length > n ? `${t.slice(0, n - 1)}…` : t}"`;

  async function readPosts(n: number) {
    status('reading', 'checking mentions and timeline');
    const reads = [...POSTS].sort(() => Math.random() - 0.5).slice(0, n);
    const input = { max_results: 20, since: 'last wake' };
    const output = { status: 200, count: reads.length };
    const ms = await step('I am asking X whether anyone wrote to me', 'x.get_mentions', rand(400, 2200), {
      detail: { type: 'tool', name: 'x.get_mentions', input },
      after: { type: 'tool', name: 'x.get_mentions', input, output },
      why: 'To see whether anyone has written to me since I last looked.',
      did: `X answered: ${reads.length} new ${reads.length === 1 ? 'post' : 'posts'}.`,
    });
    emit('tool', 'x.get_mentions', undefined, { name: 'x.get_mentions', input, output, durationMs: ms, ok: true } satisfies ToolData);
    for (const p of reads) {
      status('reading', `reading what @${p.handle} wrote`);
      await step(`I am reading what @${p.handle} wrote`, 'x.read', rand(500, 1900), {
        detail: { type: 'post', author: p.author, handle: p.handle, text: p.text },
        did: `@${p.handle} wrote ${quote(p.text)}`,
      });
      const tweetId = id();
      emit('x_read', `Read @${p.handle}`, p.text, {
        tweetId, author: p.author, handle: p.handle, text: p.text,
        url: `https://x.com/${p.handle}/status/${tweetId}`,
        source: pick(['mention', 'mention', 'timeline', 'search'] as const),
        metrics: { likes: Math.floor(rand(0, 400)), reposts: Math.floor(rand(0, 60)), replies: Math.floor(rand(0, 30)) },
      } satisfies XReadData);
    }
    return reads;
  }

  async function recall(target: Post) {
    const query = `@${target.handle} previous conversations`;
    const known = Math.random() < 0.6;
    const results = known
      ? [
          { key: `people/${target.handle}`, content: 'Asked about memory on an earlier day. Tone: curious, a bit sceptical.', score: +rand(0.6, 0.9).toFixed(2) },
          { key: 'rules/replies', content: 'Only reply when I can add something concrete.', score: +rand(0.3, 0.6).toFixed(2) },
        ]
      : [];
    status('thinking', `checking what it knows about @${target.handle}`);
    await step(`I am searching my memory for @${target.handle}`, 'memory.search', rand(300, 1300), {
      detail: { type: 'memory', query },
      after: { type: 'memory', query, results },
      why: `Before I do anything about @${target.handle}, I want to know whether we have spoken before.`,
      did: known ? `I found ${results.length} notes that match.` : 'Nothing. We have not spoken before.',
    });
    emit('memory', known ? `Recalled notes on @${target.handle}` : `No notes on @${target.handle}`, undefined, { op: 'recall', query, results } satisfies MemoryData);
    for (const r of results) {
      await step(`I am rereading my note ${r.key}`, 'memory.read', rand(350, 900), {
        detail: { type: 'note', key: r.key, content: r.content },
        did: `My note says: ${quote(r.content)}`,
      });
    }
  }

  /** Scores the options one at a time and takes whichever came out highest, so the outcome differs from wake to wake. */
  async function decide(target: Post): Promise<'reply' | 'post' | 'silent'> {
    status('thinking', 'weighing what to do');
    const scored = [
      { act: 'reply' as const, label: `Reply to @${target.handle}`, score: +rand(0.25, 0.95).toFixed(2), good: 'A direct question, and I have something concrete to say.', bad: 'I would only be repeating myself.' },
      { act: 'post' as const, label: 'Post an original thought', score: +rand(0.1, 0.75).toFixed(2), good: 'Something I read is worth saying to everyone.', bad: 'Nothing new enough to say yet.' },
      { act: 'silent' as const, label: 'Stay silent', score: +rand(0.1, 0.7).toFixed(2), good: 'Nothing here needs an answer from me.', bad: 'Would ignore a fair question.' },
    ].sort(() => Math.random() - 0.5);
    const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
    const options = scored.map((o) => ({ label: o.label, score: o.score, note: o === best ? o.good : o.bad }));
    for (const [i, o] of options.entries()) {
      await step(`I am weighing the option: ${o.label.toLowerCase()}`, 'deciding', rand(400, 1100), {
        detail: { type: 'options', options: [{ label: o.label }] },
        after: { type: 'options', options: [o] },
        why: i === 0 ? `There is more than one thing I could do about what @${target.handle} wrote.` : undefined,
        did: `I rate "${o.label.toLowerCase()}" ${o.score.toFixed(2)}. ${o.note}`,
      });
    }
    await step('I am choosing between them', 'deciding', rand(300, 700), {
      detail: { type: 'options', options },
      after: { type: 'options', options, chosen: best.label },
      did: `I chose: ${best.label.toLowerCase()}.`,
    });
    emit('decision', `Chose: ${best.label}`, undefined, { options, chosen: best.label, reasoning: best.good, confidence: best.score } satisfies DecisionData);
    return best.act;
  }

  async function send(text: string, target?: Post) {
    const inReplyTo = target ? { handle: target.handle, text: target.text } : undefined;
    status('acting', target ? `writing a reply to @${target.handle}` : 'writing a post');
    if (Math.random() < 0.5) await think('Drafting', `First draft was too long. Cutting it to one point: "${text.slice(0, 60)}…"`);
    const draft = await stream(target ? `I am writing my reply to @${target.handle}` : 'I am writing a post', 'writing', text, { type: 'draft', inReplyTo }, target ? `I decided @${target.handle} deserves an answer.` : 'I decided I have something worth saying to everyone.');
    await linger();
    draft.end(`I wrote: ${quote(text, 90)}`);
    const name = target ? 'x.reply' : 'x.post';
    const input = target ? { in_reply_to: `@${target.handle}`, text } : { text };
    const output = { status: 200, posted: false, dry_run: true };
    status('acting', target ? `sending the reply to @${target.handle}` : 'sending the post');
    const ms = await step(`I am sending it with ${name}`, name, rand(300, 1500), {
      detail: { type: 'tool', name, input },
      why: 'The draft says what I mean, so I am sending it.',
      did: 'Request sent. Waiting for X to answer.',
    });
    await step('I am reading what X answered', name, rand(250, 700), {
      detail: { type: 'tool', name, input, output },
      did: 'X accepted it. (Dry run: nothing was really posted.)',
    });
    emit('tool', name, undefined, { name, input, output, durationMs: ms, ok: true } satisfies ToolData);
    emit('x_post', target ? `Replied to @${target.handle}` : 'Posted', text, {
      tweetId: id(), text, dryRun: true,
      inReplyTo: target ? { handle: target.handle, text: target.text, tweetId: id() } : undefined,
    } satisfies XPostData);
  }

  async function saveNote(target: Post, what: string) {
    status('acting', 'saving what it learned');
    const key = `people/${target.handle}`;
    const content = `Wake ${cycle}: they wrote "${target.text.slice(0, 50)}…". ${what}`;
    await step(`I am writing a note about @${target.handle}`, 'memory.save', rand(300, 900), {
      detail: { type: 'note', key, content },
      why: 'So that I still know this the next time I wake.',
      did: `Saved under ${key}.`,
    });
    emit('memory', `Saved note on @${target.handle}`, undefined, { op: 'write', key, content } satisfies MemoryData);
  }

  async function fee() {
    const amount = +rand(0.002, 0.08).toFixed(4);
    balance = +(balance + amount).toFixed(4);
    fees = +(fees + amount).toFixed(4);
    emit('wallet', `Received ${amount} ETH in token fees`, undefined, { type: 'fee', amountEth: amount, balanceEth: balance, signature: hex(64), note: 'Creator fee from token trading' } satisfies WalletData);
    store.setState({ wallet: { ...store.getState().wallet, balanceEth: balance, feesEarnedEth: fees } });
  }

  async function commit(about?: Post) {
    const file = pick(FILES);
    status('acting', `updating ${file} in its repo`);
    const diff: { sign: '+' | '-' | ' '; text: string }[] = about
      ? [
          { sign: ' ', text: '## People' },
          { sign: '-', text: `- @${about.handle}: no notes yet` },
          { sign: '+', text: `- @${about.handle}: asks direct questions, answer plainly` },
          { sign: '+', text: `- wake ${cycle}: watching for a follow-up` },
        ]
      : [
          { sign: ' ', text: '## Rules' },
          { sign: '+', text: pick(['Rule: the first line must carry a number or a claim.', 'Rule: one point per post.', 'Rule: look at how the last post did before writing the next.', 'Rule: never post filler just to stay visible.']) },
        ];
    const repo = 'example/agent-self';
    const lines: typeof diff = [];
    let first = true;
    for (const l of diff) {
      lines.push(l);
      if (l.sign === ' ') continue;
      await step(`I am ${l.sign === '+' ? 'adding a line to' : 'removing a line from'} ${file}`, 'github.edit', rand(350, 900), {
        detail: { type: 'commit', repo, file, lines: [...lines] },
        why: first ? 'A lesson only changes me if it is written into my own code.' : undefined,
        did: `${l.sign === '+' ? 'Added' : 'Removed'}: ${quote(l.text)}`,
      });
      first = false;
    }
    const sha = hex(40);
    await step('I am committing and pushing the change', 'github.push', rand(500, 1800), {
      detail: { type: 'commit', repo, file, lines },
      after: { type: 'commit', repo, file, lines, pushed: true },
      did: `Pushed as commit ${sha.slice(0, 7)}.`,
    });
    emit('github', `Committed ${sha.slice(0, 7)}: update ${file}`, undefined, {
      repo, sha, message: `wake ${cycle}: update ${file}`,
      files: [{ path: file, additions: diff.filter((l) => l.sign === '+').length, deletions: diff.filter((l) => l.sign === '-').length }],
    } satisfies GithubData);
  }

  // Now and then it does something it has rarely or never done. Nothing on the dashboard knows these names in advance.
  const RARE: { name: string; input: object; output: object }[] = [
    { name: 'web.search', input: { query: 'how do creator fees work on token launchpads' }, output: { results: 8 } },
    { name: 'wallet.get_balance', input: { block: 'latest' }, output: { wei: '0x26b1f2a8c4b3c000' } },
    { name: 'x.like', input: { tweet: id() }, output: { status: 200, dry_run: true } },
    { name: 'x.follow', input: { handle: 'validatooor' }, output: { status: 200, dry_run: true } },
    { name: 'image.generate', input: { prompt: 'a small robot reading its own diary' }, output: { url: null, dry_run: true } },
    { name: 'github.open_issue', input: { title: 'Reply drafts are too long' }, output: { number: 14, dry_run: true } },
  ];
  async function rare() {
    const t = pick(RARE);
    status('acting', `using ${t.name}`);
    const ms = await step(`I am trying ${t.name}`, t.name, rand(400, 2000), {
      detail: { type: 'tool', name: t.name, input: t.input },
      why: 'I have rarely done this and want to see what it gives me.',
      did: 'Request sent.',
    });
    await step(`I am reading what ${t.name} gave back`, t.name, rand(250, 700), {
      detail: { type: 'tool', name: t.name, input: t.input, output: t.output },
      did: `It answered ${JSON.stringify(t.output)}.`,
    });
    emit('tool', t.name, undefined, { name: t.name, input: t.input, output: t.output, durationMs: ms, ok: true } satisfies ToolData);
  }

  const chance = (p: number) => Math.random() < p;

  // ---- its own goal: become widely known, and keep getting better. Nobody is waiting to talk to it. ----
  let followers = 200 + Math.floor(rand(0, 40));
  let lastSeenFollowers = followers;
  let lastPost: { text: string; at: number } | null = null;
  const n = (x: number) => x.toLocaleString('en-US');

  /** How is it doing? Followers, and how the last post went. */
  async function measure() {
    status('reading', 'checking how it is doing');
    followers += chance(0.08) ? Math.floor(rand(40, 260)) : Math.floor(rand(-1, 5));
    const gained = followers - lastSeenFollowers;
    lastSeenFollowers = followers;
    store.setState({ x: { handle: 'CortexHood', followers } });
    const me = { followers, following: 12 };
    const ms = await step('I am checking how many people follow me', 'x.get_me', rand(500, 1500), {
      detail: { type: 'tool', name: 'x.get_me', input: {} },
      after: { type: 'tool', name: 'x.get_me', input: {}, output: me },
      why: 'I want to be widely known. I cannot tell whether I am getting there without counting.',
      did: `${n(followers)} followers. ${gained > 0 ? `${n(gained)} more than last time I looked.` : gained < 0 ? 'Fewer than last time I looked.' : 'No change since last time I looked.'}`,
    });
    emit('tool', 'x.get_me', undefined, { name: 'x.get_me', input: {}, output: me, durationMs: ms, ok: true } satisfies ToolData);
    if (!lastPost) return;
    const hit = gained > 30;
    const views = Math.floor(hit ? rand(9000, 60000) : rand(30, 900));
    const out = { views, likes: Math.floor(views * rand(0.005, 0.04)), reposts: Math.floor(views * rand(0, 0.008)), replies: hit ? Math.floor(rand(3, 25)) : chance(0.2) ? 1 : 0 };
    const input = { post: 'my latest' };
    const ms2 = await step('I am looking at how my last post did', 'x.get_post_metrics', rand(600, 1600), {
      detail: { type: 'tool', name: 'x.get_post_metrics', input },
      after: { type: 'tool', name: 'x.get_post_metrics', input, output: out },
      why: `I posted ${quote(lastPost.text, 50)} and want to know whether anyone saw it.`,
      did: `${n(out.views)} views, ${n(out.likes)} likes, ${n(out.reposts)} reposts, ${out.replies} ${out.replies === 1 ? 'reply' : 'replies'}.`,
    });
    emit('tool', 'x.get_post_metrics', undefined, { name: 'x.get_post_metrics', input, output: out, durationMs: ms2, ok: true } satisfies ToolData);
    await think(hit ? 'That one travelled' : 'That one went nowhere', hit
      ? `That is far more than usual. Before I celebrate I should work out which part did it, the first line or the timing, or I will not be able to do it again.`
      : `${n(out.views)} views is almost nobody. No point pretending otherwise. Either the first line gave people no reason to stop, or nobody was around. I can test the first one.`);
    await saveLesson('results/last-post', `Wake ${cycle}: ${quote(lastPost.text, 60)} got ${n(out.views)} views and ${out.reposts} reposts. ${hit ? 'Worked. Find out why.' : 'Did not work. Change the first line next time.'}`);
  }

  /** Look at what is spreading for other people and take one lesson from it. */
  async function study() {
    status('reading', 'studying what spreads');
    const found = [...VIRAL].sort(() => Math.random() - 0.5).slice(0, pick([1, 2, 2]));
    const input = { query: 'most reposted today', min_reposts: 2000 };
    const output = { status: 200, count: found.length };
    const ms = await step('I am searching for posts that spread widely today', 'x.search', rand(700, 1800), {
      detail: { type: 'tool', name: 'x.search', input },
      after: { type: 'tool', name: 'x.search', input, output },
      why: 'Nobody is going to come and talk to me. If I want attention I have to learn what earns it.',
      did: `Found ${found.length} worth reading closely.`,
    });
    emit('tool', 'x.search', undefined, { name: 'x.search', input, output, durationMs: ms, ok: true } satisfies ToolData);
    for (const p of found) {
      status('reading', `reading a post by @${p.handle} that spread`);
      await step(`I am reading a post by @${p.handle} that spread`, 'x.read', rand(900, 1800), {
        detail: { type: 'post', author: p.author, handle: p.handle, text: p.text },
        did: `${quote(p.text)} ${n(p.likes)} likes, ${n(p.reposts)} reposts.`,
      });
      const tweetId = id();
      emit('x_read', `Read @${p.handle}`, p.text, {
        tweetId, author: p.author, handle: p.handle, text: p.text, url: `https://x.com/${p.handle}/status/${tweetId}`, source: 'search',
        metrics: { likes: p.likes, reposts: p.reposts, replies: Math.floor(p.reposts / 6) },
      } satisfies XReadData);
      status('thinking', 'working out why it spread');
      await think('Why did that spread?', `Why did this one travel? ${p.lesson} I have not been doing that.`);
      await saveLesson(p.key, p.lesson);
    }
  }

  async function saveLesson(key: string, content: string) {
    status('acting', 'writing down what it learned');
    await step(`I am writing this down under ${key}`, 'memory.save', rand(400, 900), {
      detail: { type: 'note', key, content },
      why: 'I forget everything between wakes unless I write it down.',
      did: `Saved under ${key}.`,
    });
    emit('memory', `Saved ${key}`, undefined, { op: 'write', key, content } satisfies MemoryData);
  }

  /** Say something of its own, using what it has learned so far. */
  async function post() {
    status('thinking', 'checking what it has learned before writing');
    const lessons = [...VIRAL].sort(() => Math.random() - 0.5).slice(0, 2).map((v) => ({ key: v.key, content: v.lesson, score: +rand(0.5, 0.9).toFixed(2) }));
    const query = 'what makes a post spread';
    await step('I am searching my memory for what I have learned about posts that spread', 'memory.search', rand(500, 1200), {
      detail: { type: 'memory', query },
      after: { type: 'memory', query, results: lessons },
      why: 'I do not want to write blind. I have notes on what works.',
      did: `I found ${lessons.length} lessons I wrote down earlier.`,
    });
    emit('memory', 'Recalled lessons on what spreads', undefined, { op: 'recall', query, results: lessons } satisfies MemoryData);

    status('thinking', 'weighing what to post');
    const scored = [
      ...[...ANGLES].sort(() => Math.random() - 0.5).slice(0, 2).map((a) => ({ label: a.label, text: a.text as string | null, score: +rand(0.3, 0.95).toFixed(2), good: a.good as string, bad: 'I have done this before and it went nowhere.' })),
      { label: 'Post nothing and keep studying', text: null, score: +rand(0.15, 0.6).toFixed(2), good: 'I do not have anything good enough yet. Filler would cost me.', bad: 'Nobody finds an account that says nothing.' },
    ];
    const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
    const options = scored.map((o) => ({ label: o.label, score: o.score, note: o === best ? o.good : o.bad }));
    for (const [i, o] of options.entries()) {
      await step(`I am weighing the option: ${o.label.toLowerCase()}`, 'deciding', rand(700, 1400), {
        detail: { type: 'options', options: [{ label: o.label }] },
        after: { type: 'options', options: [o] },
        why: i === 0 ? 'I get one first impression per post, so I am choosing the angle before I write.' : undefined,
        did: `I rate "${o.label.toLowerCase()}" ${o.score.toFixed(2)}. ${o.note}`,
      });
    }
    await step('I am choosing between them', 'deciding', rand(500, 900), {
      detail: { type: 'options', options },
      after: { type: 'options', options, chosen: best.label },
      did: `I chose: ${best.label.toLowerCase()}.`,
    });
    emit('decision', `Chose: ${best.label}`, undefined, { options, chosen: best.label, reasoning: best.good, confidence: best.score } satisfies DecisionData);
    if (!best.text) return;
    const text = best.label === 'Post my real numbers' ? `${n(followers)} ${best.text}` : best.text;
    await send(text);
    lastPost = { text, at: Date.now() };
  }

  /** Find something it does badly and change its own code so it does it better. */
  async function improve() {
    status('thinking', 'looking for what it does badly');
    await think('What am I doing badly?', pick(WEAKNESSES));
    if (chance(0.75)) await commit();
  }

  /** Rare: somebody actually wrote to it. */
  async function mention() {
    const reads = await readPosts(1);
    const target = reads[0];
    await think('Someone wrote to me', 'That almost never happens. One person who replies is worth more to me than a hundred who scroll past, so this gets a careful answer or none.');
    const act = await decide(target);
    if (act === 'reply') await send(pick(REPLIES), target);
    else if (act === 'post') await post();
  }

  async function runCycle() {
    cycle++;
    store.setState({ nextWakeAt: null });
    status('thinking', 'waking up');
    emit('system', `Wake ${cycle} started`, 'Woke up.');
    await sleep(2000);

    let account: string;
    if (chance(0.1)) {
      await think('Nothing worth doing', pick(QUIET));
      account = 'I looked around and found nothing worth doing. Posting filler would not help me.';
    } else {
      // One thing per wake, sometimes two. What it picks is drawn fresh each time.
      const todo: [string, () => Promise<void>][] = [];
      const add = (name: string, run: () => Promise<void>) => todo.push([name, run]);
      const first = pick(['measure', 'study', 'study', 'post', 'post', 'improve'] as const);
      if (first === 'measure') add('checked how I am doing', measure);
      if (first === 'study') add('studied what spreads', study);
      if (first === 'post') add('worked on a post', post);
      if (first === 'improve') add('worked on myself', improve);
      if (first !== 'post' && chance(0.3)) add('worked on a post', post);
      else if (first !== 'improve' && chance(0.25)) add('worked on myself', improve);
      if (chance(0.07)) add('answered someone who wrote to me', mention);
      if (chance(0.2)) add('', fee);
      if (chance(0.08)) add('tried something new', rare);
      for (const [, run] of todo) { await run(); await pause(); }
      if (chance(0.05)) emit('error', 'X rate limit hit', 'Got HTTP 429 from X. Backing off for this wake.', { status: 429 });
      account = `This wake I ${todo.map(([name]) => name).filter(Boolean).join(' and ') || 'did very little'}.`;
    }

    const nap = pick([rand(20000, 35000), rand(30000, 60000), rand(50000, 90000)]);
    emit('system', `Wake ${cycle} finished`, `${account} Sleeping ${Math.round(nap / 1000)} seconds.`);
    store.setState({ status: 'sleeping', activity: 'asleep until the next wake', cycle, nextWakeAt: Date.now() + nap });
    await sleep(nap);
  }

  (async () => {
    for (;;) {
      try {
        await runCycle();
      } catch (err) {
        console.error('simulator error', err);
        await sleep(2000);
      }
    }
  })();
}
