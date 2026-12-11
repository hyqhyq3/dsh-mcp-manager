// Real Loader smoke for issue #17: a workspace `mcp.json` entry whose server
// is down at startup, then connects on a manual reconnect. No model request.
// Usage: node scripts/verify-real-dsh.mjs <DSH npm prefix> [evidence.json]
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import loaderCheck from './lib/loader.mjs';

await loaderCheck({
  runtime: resolve(process.argv[2] ?? ''),
  label: 'real',
  async prepare({ scratch, workspace, version, resultPath, harness }) {
    assert.ok(/^0\.2\./.test(version), `The real-Loader smoke targets DSH 0.2.x; ${version} is not covered`);
    const verifier = join(scratch, 'verify.mjs');
    writeFileSync(verifier, `
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { until, sessionApi, visibleTools, trustWorkspace } from ${JSON.stringify(harness)};
export const name = 'issue17-verifier';
export const inject = ['agents', 'tools', 'webServer'];
export function apply(ctx) {
  void (async () => {
    let owned;
    let server;
    try {
      const api = await sessionApi(ctx, ${JSON.stringify(scratch)});
      // Pick a port, then release it so the first connection is refused.
      server = createServer((req, res) => {
        let text = ''; req.on('data', c => text += c); req.on('end', () => {
          const msg = JSON.parse(text);
          const result = msg.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'isolated', version: '1' } } : msg.method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } : {};
          res.writeHead(msg.id === undefined ? 202 : 200, { 'Content-Type': 'application/json' });
          res.end(msg.id === undefined ? undefined : JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        });
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const port = server.address().port;
      await new Promise(r => server.close(r));
      const ws = ${JSON.stringify(workspace)};
      mkdirSync(join(ws, '.dsh/dshmm'), { recursive: true });
      writeFileSync(join(ws, '.dsh/dshmm/mcp.json'), JSON.stringify({ mcpServers: { real: { type: 'http', authMode: 'none', url: 'http://127.0.0.1:' + port + '/mcp' } } }));
      owned = await ctx.agents.create({ sessionId: 'issue17-isolated', meta: { cwd: ws } });
      const view = async () => (await api('GET', '/workspaces')).workspaces.find(w => w.path === ws).servers[0];
      // Declared but unapproved (v0.18.0 trust gate): listed, never connected.
      assert.equal((await view()).status, 'untrusted');
      assert.equal(visibleTools(ctx.tools, owned.agent).some(t => t.name === 'mcp__real__echo'), false);
      await trustWorkspace(api, ws);
      assert.equal((await view()).status, 'error');
      assert.match((await view()).error, /ECONNREFUSED/);
      await new Promise(r => server.listen(port, '127.0.0.1', r));
      await until(() => visibleTools(ctx.tools, owned.agent).some(t => t.name === 'mcp__real__echo'), 'the tool did not register after reconnect');
      const connected = await view();
      assert.equal(connected.status, 'connected');
      const logs = await api.raw('GET', '/servers/' + connected.id + '/logs');
      assert.equal(logs.status, 200);
      assert.ok((await logs.json()).logs.some(x => /ECONNREFUSED/.test(x.detail)));
      const manual = await api('POST', '/servers/' + connected.id + '/connect');
      assert.equal(manual.server.status, 'connected');
      await owned.dispose(); owned = null;
      writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ ok: true, dsh: ${JSON.stringify(version)}, delayedStartup: 'connected', tool: 'mcp__real__echo', logs: 200, connect: 200, trustGate: 'untrusted until approved' }));
    } catch (error) { writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ ok: false, error: error.stack })); }
    finally { await owned?.dispose(); if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); } }
  })();
}
`);
    return { rows: [{ id: 'issue17-verifier', name: verifier }], timeoutMs: 60000 };
  },
  evidencePath: process.argv[3],
});
