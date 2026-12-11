// Helpers for the test-only verifier plugin each scripts/verify-*-dsh.mjs
// launcher loads into a disposable DSH profile. Import it through the
// `__HARNESS__` placeholder, replaced with this file's absolute path.
//
// Everything here works on both registry contracts: DSH <= 0.2.2
// (`tools.schemas`, `tools.selectExecutor`) and 0.2.3 (`tools.getAll`).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const until = async (predicate, message = 'condition timed out', attempts = 400) => {
  for (let index = 0; index < attempts; index += 1) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(message);
};

/** `GET <origin>/connect?token=…` turns the launcher token into the API session cookie the fenced admin API needs. */
export const sessionCookie = async (origin, token) => fetch(`${origin}/connect?token=${encodeURIComponent(token.trim())}`, { redirect: 'manual' })
  .then(response => response.headers.get('set-cookie')?.split(';')[0] ?? '');

/**
 * Waits for the webserver and the launcher token, exchanges it, and returns an
 * authenticated `api(method, path, body)` over `/mcp-manager/api`. `api.raw`
 * returns the Response instead of asserting on it.
 */
export async function sessionApi(ctx, scratch) {
  const origin = () => `http://127.0.0.1:${ctx.webServer.port}`;
  const tokenPath = join(scratch, 'launch-token.txt');
  let cookie = '';
  await until(async () => {
    if (!ctx.webServer.port || !existsSync(tokenPath)) return false;
    cookie = await sessionCookie(origin(), readFileSync(tokenPath, 'utf8'));
    return cookie !== '' && (await fetch(origin() + '/mcp-manager/api/ping', { headers: { cookie } })).ok;
  }, 'the launcher token must exchange for an API session cookie');
  const call = (method, path, body) => fetch(origin() + '/mcp-manager/api' + (path.startsWith('/') ? '' : '/') + path, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const api = async (method, path, body) => {
    const response = await call(method, path, body);
    const text = await response.text();
    const value = text === '' ? undefined : JSON.parse(text);
    if (!response.ok) throw new Error(`API ${method} ${path}: HTTP ${response.status} ${JSON.stringify(value)}`);
    return value;
  };
  api.raw = call;
  api.origin = origin;
  return api;
}

/** Model-facing tool schemas a scope can see, on either registry contract. */
export function visibleTools(tools, agent) {
  if (typeof tools?.schemas === 'function') return tools.schemas(agent);
  if (typeof tools?.getAll !== 'function') return [];
  return tools.getAll(agent).map(definition => ({ name: definition?.name, description: definition?.description, parameters: definition?.parameters, ...definition?.deferLoading === true ? { deferLoading: true } : {} }));
}

/**
 * Approve every entry a workspace `mcp.json` declares. The v0.18.0 trust gate
 * keeps them untrusted until approved, and one call covers the whole file. The
 * workspace must already be known to the plugin (an agent was created in it).
 */
export async function trustWorkspace(api, path) {
  const { workspaces } = await api('POST', '/workspaces/trust', { path, trusted: true });
  return workspaces.find(entry => entry.path === path);
}

/** The names of the `mcp__*` tools an agent can see. */
export const mcpNames = (tools, agent) => visibleTools(tools, agent).filter(tool => tool.name.startsWith('mcp__')).map(tool => tool.name);

/**
 * One tool call in the dual shape the plugin itself sends: the 0.2.2+ batch
 * (`calls`) and the flat pre-0.2.2 fields. Resolves to the settled result.
 */
export async function callTool(ctx, agent, name, args, callId = `harness-${Math.random().toString(36).slice(2)}`) {
  const settled = await ctx.tools.execute({
    calls: [{ id: callId, name, arguments: JSON.stringify(args ?? {}) }],
    callId,
    name,
    arguments: args ?? {},
    agent,
    signal: new AbortController().signal,
  });
  return Array.isArray(settled?.results) ? settled.results[0]?.result : settled;
}

export const resultText = result => (result?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');

/**
 * Run a `run_code` program. A function-body runtime returns the value of
 * `body`; a statement runtime rejects a top-level `return` and shows it with
 * `inspect(...)`, so the call is retried in that form.
 */
export async function runProgram(ctx, agent, body, description = 'verifier program') {
  const first = await callTool(ctx, agent, 'run_code', { code: `return ${body};`, description });
  if (!first.isError || !/Return statement is not allowed/.test(resultText(first))) return { ...first, programFormat: 'function-body' };
  const second = await callTool(ctx, agent, 'run_code', { code: `inspect(${body});`, description });
  return { ...second, programFormat: 'statements' };
}

/** The value a `run_code` call produced, whichever syntax the runtime used. */
export const programValue = result => result.value?.result ?? result.value;
