// Which agent feeds the dashboard. Decided once at startup.
//   real      the Claude-driven agent in agent.ts (needs ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN)
//   external  nothing runs here; an agent elsewhere posts to /api
// With AGENT_MODE unset it is real. Without a key the agent waits and says so; nothing is ever made up.
try { process.loadEnvFile('.env'); } catch { /* no .env file */ }

const asked = process.env.AGENT_MODE;
export const MODE: 'real' | 'external' = asked === 'external' ? 'external' : 'real';
