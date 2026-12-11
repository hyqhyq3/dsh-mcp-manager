// Copied into a disposable profile by scripts/verify-broker-dsh.mjs.
// Placeholders are replaced before this module is loaded by Cordis.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { until, sessionApi, visibleTools, callTool, runProgram, programValue } from __HARNESS__;

export const name = 'broker-verifier';
export const inject = ['agents', 'tools', 'systemPrompt', 'webServer', 'ptcRuntime'];
export function apply(ctx) {
  void verify(ctx);
}

async function verify(ctx) {
  const scratch = __SCRATCH__;
  const version = __VERSION__;
  // 0.2.2 moved the model-facing list to the registry, which keeps a deferred
  // definition in the wire list; older hosts drop it in the waterfall.
  const registryAssembly = __REGISTRY_ASSEMBLY__;
  // DSH 0.2.3 routes scoped contributions to a root registry: a PTC root lists
  // only `run_code`, so a program's bindings are not in the agent's catalog.
  const rootRegistry = typeof ctx.tools.schemas !== 'function';
  const record = __RECORD__;
  const handles = [];
  const calls = [];
  let sequence = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString());
    const owner = req.url.slice(1);
    let result = {};
    if (msg.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: owner, version: '1' } };
    if (msg.method === 'tools/list') result = {
      tools: Array.from({ length: owner === 'one' ? 35 : 34 }, (_, index) => ({
        name: `echo_${String(index).padStart(2, '0')}`,
        description: `Echo tool ${index} on ${owner}. ` + 'Deterministic mock MCP capability for presentation cost measurement. '.repeat(8),
        inputSchema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      })),
    };
    if (msg.method === 'tools/call') {
      calls.push({ owner, name: msg.params.name, arguments: msg.params.arguments });
      result = typeof msg.params.arguments.text === 'string'
        ? { content: [{ type: 'text', text: `${owner}:${msg.params.name}:${msg.params.arguments.text}` }] }
        : { isError: true, content: [{ type: 'text', text: 'mock MCP schema validation: text must be a string' }] };
    }
    res.writeHead(msg.id === undefined ? 202 : 200, { 'Content-Type': 'application/json' });
    res.end(msg.id === undefined ? undefined : JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  // DSH selects a presentation by mounting an executor in the agent scope. A
  // hoisted npm prefix puts the sibling package next to `dsh`; a nested install
  // keeps it under `dsh/node_modules`. Accept both layouts.
  const presentationFile = [
    join(__DSH_ROOT__, '..', 'dsh-agent-tool-presentation', 'lib', 'index.js'),
    join(__DSH_ROOT__, 'node_modules', '@deepseek-ai', 'dsh-agent-tool-presentation', 'lib', 'index.js'),
  ].find(candidate => existsSync(candidate));
  assert.ok(presentationFile, `cannot locate @deepseek-ai/dsh-agent-tool-presentation from ${__DSH_ROOT__}`);
  const presentation = await import(pathToFileURL(presentationFile).href);
  const metrics = [];
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const api = await sessionApi(ctx, scratch);
    const origin = api.origin;
    for (const name of ['one', 'two']) {
      const { server: added } = await api('POST', '/servers', { name, type: 'http', authMode: 'none', url: `http://127.0.0.1:${server.address().port}/${name}` });
      await api('POST', `/servers/${added.id}/connect`);
    }
    const create = async (mode, isolated = false, customSdk = false) => {
      const workspace = join(scratch, `ws-${mode}-${isolated}-${customSdk}`);
      mkdirSync(join(workspace, '.dsh/dshmm'), { recursive: true });
      writeFileSync(join(workspace, '.dsh/dshmm/mcp.json'), JSON.stringify({ mcpServers: {}, exclude: isolated ? ['two'] : [] }));
      const handle = await ctx.agents.create({
        sessionId: `broker-${++sequence}`, meta: { cwd: workspace },
        setup(agentCtx) {
          if (mode === 'ptc') agentCtx.plugin(presentation, { mode: 'ptc' });
          if (customSdk) agentCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
            const assembled = await next();
            return { ...assembled, sections: assembled.sections.map(section => section.name === 'tools:sdk' ? { ...section, text: '' } : section) };
          });
        },
      });
      handles.push(handle);
      return handle.agent;
    };
    const assemble = agent => ctx.systemPrompt.assemble({ agent, scope: agent });
    const call = (agent, name, args) => callTool(ctx, agent, name, args, `test-${++sequence}`);
    const run = (agent, body) => runProgram(ctx, agent, body, 'Verify mock MCP broker');
    const ok = result => { assert.equal(result.isError, false, JSON.stringify(result)); return result; };
    const text = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    const value = (mode, result) => mode === 'native' ? ok(result).value : programValue(ok(result));
    const brokerCall = async (agent, mode, name, args) => value(mode, mode === 'ptc'
      ? await run(agent, `await tools.${name}(${JSON.stringify(args)})`)
      : await call(agent, name, args));
    for (const mode of ['native', 'ptc']) {
      for (const enabled of [false, true]) {
        await api('POST', '/settings/on-demand', { enabled });
        const agent = await create(mode);
        const isolated = await create(mode, true);
        const assembly = await assemble(agent);
        await assemble(isolated);
        const sdk = assembly.sections.find(section => section.name === 'tools:sdk')?.text ?? '';
        const mcpNames = visibleTools(ctx.tools, agent).filter(tool => tool.name.startsWith('mcp__')).map(tool => tool.name);
        const catalogSize = mode === 'ptc' && rootRegistry ? 0 : 69;
        assert.equal(mcpNames.length, catalogSize);
        const isolatedNames = visibleTools(ctx.tools, isolated).filter(tool => tool.name.startsWith('mcp__')).map(tool => tool.name);
        assert.equal(isolatedNames.length, mode === 'ptc' && rootRegistry ? 0 : 35);
        const names = assembly.tools.map(tool => tool.name);
        const rawWireCount = names.filter(name => name.startsWith('mcp__')).length;
        // A PTC wire list is only `run_code`. A native wire list drops the direct
        // tools in the waterfall on <= 0.2.1 and keeps them deferred from 0.2.2.
        const expectedOnWire = mode === 'ptc' || (enabled && !registryAssembly) ? 0 : 69;
        assert.equal(rawWireCount, expectedOnWire);
        for (const name of mcpNames) assert.equal(sdk.includes(name + '(') || sdk.includes(name + ':'), mode !== 'native', name);
        // From 0.2.2 a program cannot dispatch through the broker: the registry
        // rejects a nested direct call that is not the program's own. A code
        // session there calls `mcp__*` directly, which the last block checks.
        if (enabled && !(mode === 'ptc' && registryAssembly)) {
          const found = await brokerCall(agent, mode, 'mcp_search_tools', { server: 'two', limit: 1 });
          assert.equal(found.total, 34);
          const name = found.matches[0].name;
          const detail = await brokerCall(agent, mode, 'mcp_describe_tool', { name });
          assert.deepEqual(detail.inputSchema.required, ['text']);
          const result = await brokerCall(agent, mode, 'mcp_execute_tool', { name, arguments: { text: 'broker' } });
          assert.match(result.content[0].text, /^two:echo_\d+:broker$/);
          const hidden = await brokerCall(isolated, mode, 'mcp_search_tools', { server: 'two' });
          assert.equal(hidden.total, 0);
          const denied = mode === 'ptc'
            ? await run(isolated, `tools.mcp_execute_tool({name:${JSON.stringify(name)},arguments:{text:'leak'}})`)
            : await call(isolated, 'mcp_execute_tool', { name, arguments: { text: 'leak' } });
          assert.equal(denied.isError, true);
          assert.match(text(denied), /not visible/);
          const before = calls.length;
          const invalid = mode === 'ptc'
            ? await run(agent, `await tools.mcp_execute_tool({name:${JSON.stringify(name)},arguments:{text:123}})`)
            : await call(agent, 'mcp_execute_tool', { name, arguments: { text: 123 } });
          assert.equal(invalid.isError, true, JSON.stringify(invalid));
          assert.match(text(invalid), /mock MCP schema validation/);
          assert.equal(calls.length, before + 1, 'raw registered tools delegate input validation to MCP');
          const disposeGuard = ctx.tools.guard(exec => exec.name === name ? 'fixture policy denial' : undefined);
          try {
            const deniedByPolicy = mode === 'ptc'
              ? await run(agent, `await tools.mcp_execute_tool({name:${JSON.stringify(name)},arguments:{text:'policy'}})`)
              : await call(agent, 'mcp_execute_tool', { name, arguments: { text: 'policy' } });
            assert.equal(deniedByPolicy.isError, true);
            assert.match(text(deniedByPolicy), /fixture policy denial/);
            assert.equal(calls.length, before + 1, 'broker must not bypass host policy');
          } finally { disposeGuard(); }
        }
        const direct = mode === 'ptc'
          ? await run(agent, "await tools.mcp__one__echo_00({text:'direct'})")
          : await call(agent, 'mcp__one__echo_00', { text: 'direct' });
        if (enabled && mode === 'native') {
          assert.equal(direct.isError, true);
          assert.match(text(direct), /use mcp_execute_tool/);
        } else assert.match(text(ok(direct)), /one:echo_00:direct/);
        const sdkBytes = Buffer.byteLength(sdk);
        metrics.push({ mode, enabled, catalog: 69, isolatedCatalog: 35, wireMcpSchemas: rawWireCount, brokerWireSchemas: names.filter(name => /^mcp_(search|describe|execute)/.test(name)).length, sdkMcpTools: mcpNames.filter(name => sdk.includes(name + '(') || sdk.includes(name + ':')).length, sdkBytes, mcpWireSchemaBytes: Buffer.byteLength(JSON.stringify(assembly.tools.filter(tool => tool.name.startsWith('mcp')))) });
      }
    }
    // Other waterfall participants can replace the SDK with a custom prompt.
    await api('POST', '/settings/on-demand', { enabled: true });
    const custom = await create('ptc', false, true);
    const customAssembly = await assemble(custom);
    assert.equal(customAssembly.sections.find(section => section.name === 'tools:sdk').text, '');
    assert.deepEqual(customAssembly.tools.map(tool => tool.name), ['run_code']);
    assert.match(text(ok(await run(custom, "await tools.mcp__one__echo_00({text:'custom'})"))), /one:echo_00:custom/);
    assert.equal(calls.some(call => ['leak', 'policy'].includes(call.arguments.text)), false);
    const observed = metrics.map(({ mode, enabled, wireMcpSchemas, brokerWireSchemas, sdkMcpTools }) => ({ mode, enabled, wireMcpSchemas, brokerWireSchemas, sdkMcpTools }));
    if (!record) assert.deepEqual(observed, __EXPECTED__[version]);
    // On a root-registry host the program SDK is rendered per model step by
    // the PTC root, not in the agent-scoped assembly this fixture reads.
    const sdkComparable = row => row.enabled && row.mode !== 'native' && !(row.mode === 'ptc' && rootRegistry);
    for (const row of metrics.filter(sdkComparable)) {
      assert.ok(row.sdkBytes > metrics.find(other => other.mode === row.mode && !other.enabled).sdkBytes, 'the broker adds SDK declarations; it does not compress the catalog');
    }
    const state = JSON.parse(readFileSync(join(scratch, '.dsh/mcp-manager.json')));
    assert.equal(state.servers.length, 2);
    writeFileSync(__RESULT__, JSON.stringify({ ok: true, dsh: version, node: process.versions.node, platform: process.platform, runtime: { language: ctx.ptcRuntime?.language, programFormat: ctx.ptcRuntime?.programFormat }, registryAssembly, rootRegistry, observed, metrics, customSdk: 'callable', validation: 'MCP schema error propagated (raw register does not validate input)', policy: 'blocked before MCP', isolation: 'server two excluded in second workspace', modelRequests: 0 }));
  } catch (error) {
    writeFileSync(__RESULT__, JSON.stringify({ ok: false, error: error.stack }));
  } finally {
    for (const handle of handles.reverse()) await handle.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
