// One place that knows which values must never appear in public: on X, in the repository or on the dashboard.
// Anything in the environment whose name looks like a credential counts, plus everything handed to the agent
// (SELF_*), plus private service addresses (names ending in BASE_URL or RPC_URL), which are hidden host and all.

const LOOKS_SECRET = /(KEY|TOKEN|SECRET|PASSWORD|PRIVATE|SEED|MNEMONIC)/i;
const PRIVATE_ADDRESS = /(BASE_URL|RPC_URL)$/i;

function sensitive(): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (!value || value.length < 8) continue;
    if (name.startsWith('SELF_') || LOOKS_SECRET.test(name)) out.push([name, value]);
    else if (PRIVATE_ADDRESS.test(name)) {
      out.push([name, value]);
      try { const host = new URL(value).host; if (host.length >= 4) out.push([name, host]); } catch { /* not a URL */ }
    }
  }
  return out.sort((a, b) => b[1].length - a[1].length);
}

/** Replaces any credential value or private address in the text with its name in brackets. */
export function redact(text: string) {
  for (const [name, value] of sensitive()) text = text.split(value).join(`[${name}]`);
  return text;
}
/** True if the text contains the value of any credential or private address. */
export const leaks = (text: string) => sensitive().some(([, value]) => text.includes(value));
/** The same object with every credential value and private address blanked, however deep. */
export const scrub = <T>(value: T): T => (value == null ? value : (JSON.parse(redact(JSON.stringify(value))) as T));
