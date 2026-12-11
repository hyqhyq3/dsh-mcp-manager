import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';
import { startTimeoutMcp } from './fixtures/timeout-mcp.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'dsh-mm-deferral-'));
process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
process.env.DSH_HOME = join(scratch, '.dsh');
mkdirSync(process.env.DSH_HOME, { recursive: true });
const statePath = join(process.env.DSH_HOME, 'mcp-manager.json');
const mod = await import('../lib/index.js');
after(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * Mount the plugin over a stub registry that records definitions, guards and
 * hooks. `selectExecutor` reports a code/PTC presentation only for `codeAgent`,
 * mirroring the executor interface the real harness exposes.
 * `contract` selects the registry contract: `schemas` (DSH <= 0.2.2) or
 * `getAll` (DSH 0.2.3, which also dropped `selectExecutor`).
 */
function mount(t, initialState, seed = [], executeShape = 'batch', contract = 'schemas') {
  writeFileSync(statePath, JSON.stringify(initialState));
  const tools = new Map(seed.map(definition => [definition.name, definition]));
  const dispatched = [];
  const guards = [];
  const hooks = [];
  const cleanup = [];
  const codeAgent = { id: 'code-agent' };
  const effect = fn => { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); return () => {}; };
  let handler;
  const webServer = { register: route => { handler = route.handler; return () => {}; } };
  // A 0.2.3 PTC root lists only its program transport for the agent.
  const runCode = { name: 'run_code', description: 'run a program', parameters: { type: 'object', properties: { code: { type: 'string' } } } };
  const registry = {
    register: definition => { tools.set(definition.name, definition); return () => tools.delete(definition.name); },
    guard: guard => { guards.push(guard); return () => {}; },
    restrict: () => () => {},
    get: name => name === 'connection' ? { requestRejection: () => undefined } : tools.get(name),
    ...(contract === 'schemas' ? {
      schemas: () => [...tools.values()].map(({ name, description, parameters, deferLoading }) => ({
        name,
        description,
        parameters,
        ...deferLoading === true ? { deferLoading } : {},
      })),
      selectExecutor: agent => (agent === codeAgent ? { sections: [{ name: 'tools:sdk' }] } : { describe: () => ({ schemas: [] }) }),
    } : {
      getAll: agent => (agent === codeAgent ? [runCode] : [...tools.values()]),
    }),
    // DSH 0.2.2 answers one settled batch; the flat fields are the older contract.
    execute: async input => {
      dispatched.push(input);
      const value = { content: [{ type: 'text', text: executeShape === 'batch' ? 'batch-ok' : 'flat-ok' }], isError: false };
      return executeShape === 'batch' ? { results: [{ callId: input.calls[0].id, result: value }] } : value;
    },
  };
  const agents = { create: () => {}, resume: () => {} };
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    tools: registry,
    get: name => (name === 'connection' ? { requestRejection: () => undefined } : undefined),
    on: (event, fn, options) => { hooks.push({ event, fn, options }); return () => {}; },
    effect,
    inject: (names, callback) => { callback({ agents, webServer, effect }); return { dispose() {} }; },
  }, {});
  t.after(() => { for (const fn of cleanup.reverse()) { try { fn(); } catch {} } });

  const request = async (method, path, body) => {
    let status;
    let value;
    await handler({
      method,
      url: '/mcp-manager/api' + path,
      headers: { host: 'localhost' },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); },
    }, {
      writeHead(code) { status = code; },
      end(data) { value = data ? JSON.parse(data) : undefined; },
    });
    return { status, ...value };
  };

  return { tools, guards, hooks, codeAgent, dispatched, registry, request };
}

it('keeps the assemble waterfall tolerant of the DSH 0.2 payload', async t => {
  const { hooks } = mount(t, { servers: [], onDemandToolInjection: true });
  const assemble = hooks.find(hook => hook.event === 'system-prompt/assemble');
  assert.ok(assemble, 'the waterfall hook is still mounted for older harnesses');
  // DSH >= 0.2 assembles the tool list from the registry after the waterfall and
  // never passes `tools` in; reading it used to throw on every prompt assembly.
  const next = async () => ({ sections: [{ name: 'harness:identity', text: 'identity' }], contexts: [], variables: {} });
  const assembled = await assemble.fn({}, { agent: {} }, next);
  assert.deepEqual(Object.keys(assembled).sort(), ['contexts', 'sections', 'variables']);
  assert.equal(assembled.tools, undefined);
});

it('marks direct MCP tools deferred while the broker owns discovery', async t => {
  const fixture = await startTimeoutMcp();
  t.after(() => fixture.close());
  const { tools, request } = mount(t, { servers: [], onDemandToolInjection: true });
  assert.ok(tools.has('mcp_search_tools'), 'the broker registers its discovery tools');

  const created = await request('POST', '/servers', { name: 'deferral', type: 'http', url: fixture.url, authMode: 'none' });
  assert.equal(created.status, 201);
  const connected = await request('POST', `/servers/${created.server.id}/connect`);
  assert.equal(connected.server.status, 'connected', connected.server.error);

  assert.equal(tools.get('mcp__deferral__wait')?.deferLoading, true);

  // Turning the broker off hands the direct tools back to the model surface and
  // drops the discovery tools, without a reconnect.
  const disabled = await request('POST', '/settings/on-demand', { enabled: false });
  assert.equal(disabled.onDemandToolInjection, false);
  assert.equal(tools.has('mcp_search_tools'), false);
  assert.equal(tools.get('mcp__deferral__wait')?.deferLoading, undefined);
});

it('denies direct MCP calls except for a code presentation', async t => {
  const { guards, codeAgent } = mount(t, { servers: [], onDemandToolInjection: true });
  assert.equal(guards.length, 1);
  const guard = guards[0];
  assert.match(guard({ name: 'mcp__deferral__wait', agent: {} }), /hidden while on-demand MCP tools are enabled/);
  assert.equal(guard({ name: 'mcp__deferral__wait', agent: codeAgent }), undefined);
  assert.equal(guard({ name: 'read_file', agent: {} }), undefined);
});

it('dispatches a nested call through either registry shape', async t => {
  const echo = {
    name: 'mcp__fixture__echo',
    description: 'Echo [fixture MCP]',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ text: 'echo', content: [], isError: false }),
  };
  const { tools, dispatched } = mount(t, { servers: [], onDemandToolInjection: true }, [echo]);
  const definition = tools.get('mcp_execute_tool');
  const agent = { id: 'native' };
  const exec = { agent, token: Symbol('broker'), callId: 'outer', rootCallId: 'root', signal: new AbortController().signal };
  const value = await definition.execute({ name: 'mcp__fixture__echo', arguments: { text: 'hi' } }, exec);
  assert.deepEqual(value.content, [{ type: 'text', text: 'batch-ok' }]);

  const [input] = dispatched;
  assert.equal(input.calls[0].name, 'mcp__fixture__echo');
  assert.equal(input.calls[0].arguments, JSON.stringify({ text: 'hi' }));
  // DSH <= 0.2.1 reads the flat shape and never looks at `calls`.
  assert.equal(input.name, 'mcp__fixture__echo');
  assert.deepEqual(input.arguments, { text: 'hi' });
  assert.equal(input.parent, exec.token);
});

it('unwraps the flat single-call result on pre-0.2.2 harnesses', async t => {
  const echo = {
    name: 'mcp__fixture__echo',
    description: 'Echo [fixture MCP]',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ text: 'echo', content: [], isError: false }),
  };
  const { tools } = mount(t, { servers: [], onDemandToolInjection: true }, [echo], 'flat');
  const definition = tools.get('mcp_execute_tool');
  const exec = { agent: { id: 'native' }, token: Symbol('broker'), callId: 'outer', rootCallId: 'root', signal: new AbortController().signal };
  const value = await definition.execute({ name: 'mcp__fixture__echo', arguments: { text: 'hi' } }, exec);
  assert.deepEqual(value.content, [{ type: 'text', text: 'flat-ok' }]);
});

it('admits the in-flight nested dispatch and denies direct calls again afterwards', async t => {
  const echo = {
    name: 'mcp__fixture__echo',
    description: 'Echo [fixture MCP]',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ text: 'echo', content: [], isError: false }),
  };
  const { tools, guards, registry } = mount(t, { servers: [], onDemandToolInjection: true }, [echo]);
  const guard = guards[0];
  const agent = { id: 'native' };
  assert.match(guard({ name: 'mcp__fixture__echo', agent }), /hidden while on-demand MCP tools are enabled/);

  // DSH 0.2.2 nested calls carry no parent token, so the guard admits them for
  // the duration of the broker dispatch only.
  const dispatch = registry.execute;
  registry.execute = async input => {
    assert.equal(guard({ name: 'mcp__fixture__echo', agent }), undefined, 'the awaiting dispatch admits its nested call');
    return dispatch(input);
  };
  const definition = tools.get('mcp_execute_tool');
  const exec = { agent, token: Symbol('broker'), callId: 'outer', rootCallId: 'root', signal: new AbortController().signal };
  await definition.execute({ name: 'mcp__fixture__echo', arguments: { text: 'hi' } }, exec);
  assert.match(guard({ name: 'mcp__fixture__echo', agent }), /hidden while on-demand MCP tools are enabled/, 'the window closes when the dispatch settles');

  // A rejected dispatch must still close the window.
  registry.execute = async () => { throw new Error('registry exploded'); };
  await assert.rejects(definition.execute({ name: 'mcp__fixture__echo', arguments: { text: 'hi' } }, exec), /registry exploded/);
  assert.match(guard({ name: 'mcp__fixture__echo', agent }), /hidden while on-demand MCP tools are enabled/);
});

const echoDefinition = {
  name: 'mcp__fixture__echo',
  description: 'Echo [fixture MCP]',
  parameters: { type: 'object', properties: { text: { type: 'string' } } },
  output: { schema: { type: 'object' }, render: () => [] },
  execute: async () => ({ text: 'echo', content: [], isError: false }),
};

it('serves the broker catalog and dispatch on the 0.2.3 getAll registry', async t => {
  const { tools, dispatched } = mount(t, { servers: [], onDemandToolInjection: true }, [echoDefinition], 'batch', 'getAll');
  const agent = { id: 'native' };
  const exec = { agent, token: Symbol('broker'), callId: 'outer', rootCallId: 'root', signal: new AbortController().signal };

  const found = await tools.get('mcp_search_tools').execute({ query: 'echo' }, exec);
  assert.deepEqual(found.matches.map(match => match.name), ['mcp__fixture__echo']);
  const described = await tools.get('mcp_describe_tool').execute({ name: 'mcp__fixture__echo' }, exec);
  assert.equal(described.inputSchema.properties.text.type, 'string');
  await tools.get('mcp_execute_tool').execute({ name: 'mcp__fixture__echo', arguments: { text: 'hi' } }, exec);
  assert.equal(dispatched[0].calls[0].name, 'mcp__fixture__echo');
});

it('reads a code presentation from a 0.2.3 root that lists run_code', t => {
  const { guards, codeAgent } = mount(t, { servers: [], onDemandToolInjection: true }, [echoDefinition], 'batch', 'getAll');
  assert.match(guards[0]({ name: 'mcp__fixture__echo', agent: { id: 'native' } }), /use mcp_execute_tool/);
  assert.equal(guards[0]({ name: 'mcp__fixture__echo', agent: codeAgent }), undefined);
});

it('visibleToolSchemas projects the same fields from either registry contract', () => {
  const definition = { name: 'mcp__a__b', description: 'd', parameters: { type: 'object' }, deferLoading: true, execute() {} };
  // The host's `schemas()` already projects; a stub that returned the raw
  // definition would not be the <= 0.2.2 contract.
  const projected = { name: definition.name, description: definition.description, parameters: definition.parameters, deferLoading: true };
  const legacy = { schemas: agent => [projected] };
  const modern = { getAll: agent => [definition] };
  assert.deepEqual(mod.visibleToolSchemas(legacy, 'agent'), [{ name: 'mcp__a__b', description: 'd', parameters: { type: 'object' }, deferLoading: true }]);
  assert.deepEqual(mod.visibleToolSchemas(modern, 'agent'), mod.visibleToolSchemas(legacy, 'agent'));
  assert.equal('execute' in mod.visibleToolSchemas(modern, 'agent')[0], false);
  assert.deepEqual(mod.visibleToolSchemas({ getAll: () => [{ name: 'plain', parameters: {} }] }, 'agent'), [{ name: 'plain', description: undefined, parameters: {} }]);
  assert.deepEqual(mod.visibleToolSchemas({}, 'agent'), [], 'a registry with neither call yields no catalog');
});

it('isCodePresentation follows the executor on <= 0.2.2 and the run_code root on 0.2.3', () => {
  const code = { id: 'code' };
  const native = { id: 'native' };
  const legacy = { selectExecutor: agent => (agent === code ? { sections: [{}] } : { sections: [] }) };
  assert.equal(mod.isCodePresentation(legacy, code), true);
  assert.equal(mod.isCodePresentation(legacy, native), false);
  const modern = { getAll: agent => (agent === code ? [{ name: 'run_code' }] : [{ name: 'read_file' }]) };
  assert.equal(mod.isCodePresentation(modern, code), true);
  assert.equal(mod.isCodePresentation(modern, native), false);
  assert.equal(mod.isCodePresentation({ getAll() { throw new Error('root unloaded'); } }, code), false);
  assert.equal(mod.isCodePresentation({ selectExecutor() { throw new Error('no executor'); } }, code), false);
});
