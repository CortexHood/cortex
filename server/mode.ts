// Which agent feeds the dashboard. Decided once at startup.
//   sim       scripted fake data, free, for working on the dashboard
//   real      the Claude-driven agent in agent.ts (needs ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN)
//   external  nothing runs here; an agent elsewhere posts to /api
// With AGENT_MODE unset: real if a Claude key or token is set, or when deployed (a public page never shows made-up activity
// unless AGENT_MODE=sim is set on purpose); otherwise sim.
try { process.loadEnvFile('.env'); } catch { /* no .env file */ }

const asked = process.env.AGENT_MODE;
export const MODE: 'sim' | 'real' | 'external' =
  asked === 'sim' || asked === 'real' || asked === 'external' ? asked : process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.NODE_ENV === 'production' ? 'real' : 'sim';
