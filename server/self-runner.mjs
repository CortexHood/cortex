// Runs one of the agent's own tool files in a locked-down child process.
// Started by server/selfcode.ts with Node's permission model on: this process can read the agent's own code
// folder, write only to its data folder, and cannot start other programs. The agent cannot edit this file.
//
// Network: the tool may only use fetch, only over https, and only to hosts the operator allows. Every other way
// of opening a connection is taken away before the tool's code is loaded, so a credential handed to a tool can
// only travel to a host on that list.
//
//   node --permission ... self-runner.mjs <describe|test|run> <file>
//   stdin: JSON { input, secrets, dataDir, allowedHosts }      stdout: ...@@RESULT@@<JSON>

import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const [mode, file] = process.argv.slice(2);
const done = (o) => {
  process.stdout.write(`\n@@RESULT@@${JSON.stringify(o)}`, () => process.exit(0));
};

function lockNetwork(allowedHosts) {
  const allowed = (host) => allowedHosts.some((a) => (a.startsWith('*.') ? host.endsWith(a.slice(1)) : host === a));
  const realFetch = globalThis.fetch;
  const guarded = async (input, init = {}) => {
    let url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    for (let hop = 0; hop < 5; hop++) {
      if (url.protocol !== 'https:') throw new Error(`Your tools may only use https. Refused: ${url.protocol}//${url.hostname}`);
      if (!allowed(url.hostname)) throw new Error(`Your tools may not contact ${url.hostname}. Hosts your operator allows: ${allowedHosts.join(', ') || 'none'}. If you need another one, write down which and why; only your operator can add it.`);
      const res = await realFetch(hop === 0 ? input : url, { ...init, redirect: 'manual' });
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!next) return res;
      url = new URL(next, url);
      init = { ...init, method: 'GET', body: undefined };
    }
    throw new Error('Too many redirects.');
  };
  Object.defineProperty(globalThis, 'fetch', { value: guarded, writable: false, configurable: false });
  for (const name of ['WebSocket', 'EventSource', 'XMLHttpRequest']) {
    try { Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false }); } catch { /* not present */ }
  }
  for (const name of ['binding', '_linkedBinding', 'dlopen', 'getBuiltinModule']) {
    try { Object.defineProperty(process, name, { value: undefined, writable: false, configurable: false }); } catch { /* not present */ }
  }
  const blocked = new Set(['net', 'tls', 'http', 'https', 'http2', 'dgram', 'dns', 'dns/promises', 'child_process', 'worker_threads', 'cluster', 'module', 'vm', 'inspector', 'inspector/promises', 'repl', 'wasi', 'v8', 'trace_events']);
  registerHooks({
    resolve(specifier, context, next) {
      const name = specifier.replace(/^node:/, '');
      if (blocked.has(name)) throw new Error(`Your tools cannot load "${specifier}". To reach the network use fetch, which is limited to the hosts your operator allows.`);
      return next(specifier, context);
    },
  });
}

try {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const { input, secrets = {}, dataDir, allowedHosts = [] } = raw ? JSON.parse(raw) : {};
  const env = { secrets, dataDir };
  lockNetwork(allowedHosts);

  const mod = await import(pathToFileURL(file).href);
  const spec = mod.spec;
  if (!spec || typeof spec !== 'object') throw new Error('The file must export `spec`, an object with name, description and input_schema.');
  if (typeof spec.name !== 'string' || !/^[a-z][a-z0-9_]{1,40}$/.test(spec.name)) throw new Error('spec.name must be lowercase letters, digits and underscores, 2 to 41 characters, starting with a letter.');
  if (/^x_/.test(spec.name)) throw new Error('Names starting with x_ are reserved for the built-in X tools.');
  if (/^wallet_/.test(spec.name)) throw new Error('Names starting with wallet_ are reserved for the built-in wallet tools.');
  if (typeof spec.description !== 'string' || spec.description.length < 10) throw new Error('spec.description must say what the tool does, in at least a sentence.');
  if (!spec.input_schema || spec.input_schema.type !== 'object' || typeof spec.input_schema.properties !== 'object') throw new Error('spec.input_schema must be a JSON Schema of type "object" with a properties object.');
  if (typeof mod.run !== 'function') throw new Error('The file must export an async function `run(input, env)`.');

  if (mode === 'describe') done({ ok: true, spec: { name: spec.name, description: spec.description, input_schema: spec.input_schema }, hasTest: typeof mod.test === 'function' });
  else if (mode === 'test') {
    if (typeof mod.test === 'function') await mod.test(env);
    done({ ok: true, tested: typeof mod.test === 'function' });
  } else {
    const result = await mod.run(input ?? {}, env);
    done({ ok: true, result: result === undefined ? null : result });
  }
} catch (err) {
  done({ ok: false, error: String(err?.stack ?? err).slice(0, 2000) });
}
