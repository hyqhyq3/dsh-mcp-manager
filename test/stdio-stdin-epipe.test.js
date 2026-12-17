import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';

const scratch = mkdtempSync(join(tmpdir(), 'dsh-mm-stdio-epipe-'));
process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
process.env.DSH_HOME = join(scratch, '.dsh');
mkdirSync(process.env.DSH_HOME);
const statePath = join(process.env.DSH_HOME, 'mcp-manager.json');
const mod = await import('../lib/index.js');
after(() => rmSync(scratch, { recursive: true, force: true }));

function mount(t) {
  writeFileSync(statePath, JSON.stringify({ servers: [] }));
  const workspace = mkdtempSync(join(scratch, 'workspace-'));
  const cleanup = [];
  const effect = fn => { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); return () => {}; };
  const registry = {
    register: () => () => {},
    restrict: () => () => {},
    schemas: () => [],
    get: () => undefined,
    execute: async () => ({}),
  };
  const agent = { session: { header: { cwd: workspace } }, ctx: { tools: registry } };
  const agents = { create: options => options.setup({ effect }, agent), resume: options => options.setup({ effect }, agent) };
  let handler;
  const webServer = { register: route => { handler = route.handler; return () => {}; } };
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    tools: registry,
    get: name => name === 'connection' ? { requestRejection: () => undefined } : name === 'workspaceRegistry' ? { list: () => [{ path: workspace }] } : undefined,
    on: () => () => {},
    effect,
    inject: (names, callback) => { callback({ agents, webServer, effect }); return { dispose() {} }; },
  });
  t.after(() => { for (const fn of cleanup.reverse()) { try { fn(); } catch {} } });
  const request = async (method, path, body) => {
    let status, value;
    await handler({
      method,
      url: '/mcp-manager/api' + path,
      headers: { host: 'localhost' },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); },
    }, {
      writeHead(code) { status = code; },
      end(data) { value = data ? JSON.parse(data) : undefined; },
    });
    return { status, ...value };
  };
  return { request };
}

it('does not crash with uncaught EPIPE when a stdio server exits right after initialize', { timeout: 15000 }, async t => {
  // Child closes fd 0 (stdin read end) before replying to `initialize` so the
  // subsequent `notifications/initialized` write deterministically hits EPIPE
  // while `child` has not yet emitted `close`.
  const script = join(scratch, 'exit-after-init.mjs');
  writeFileSync(script, [
    "import { closeSync } from 'node:fs';",
    "let buf = '';",
    "process.stdin.on('data', (chunk) => {",
    "  buf += chunk.toString('utf8');",
    "  const idx = buf.indexOf('\\n');",
    '  if (idx < 0) return;',
    '  const msg = JSON.parse(buf.slice(0, idx));',
    "  if (msg.method === 'initialize') {",
    '    process.stdin.pause();',
    '    try { closeSync(0); } catch {}',
    '    process.stdout.write(JSON.stringify({',
    "      jsonrpc: '2.0',",
    '      id: msg.id,',
    "      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'epipe-repro', version: '1.0.0' } },",
    "    }) + '\\n');",
    '    setTimeout(() => process.exit(1), 50);',
    '  }',
    '});',
  ].join('\n'));

  const h = mount(t);
  const created = await h.request('POST', '/servers', {
    name: 'epipe-repro',
    type: 'stdio',
    command: process.execPath,
    args: [script],
  });
  assert.equal(created.status, 201);

  // Repeat a few times because the race between child exit and
  // `notifications/initialized` write is timing-sensitive.
  for (let i = 0; i < 5; i++) {
    const res = await h.request('POST', `/servers/${created.server.id}/connect`);
    assert.equal(res.server.status, 'error');
  }
});
