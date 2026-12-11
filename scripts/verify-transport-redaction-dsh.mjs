// Keyless shipping-host verification through a real DSH Loader and web API.
// Usage: node scripts/verify-transport-redaction-dsh.mjs <DSH npm prefix> [evidence.json]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import loaderCheck from './lib/loader.mjs';

// This function is serialized into a test-only Loader plugin below.
async function verify(ctx) {
  const logs = [];
  // Observe the real structured logger; the web profile does not print host
  // warnings to stdout. An exporter also avoids depending on the UI log view.
  const disposeExporter = ctx.logger.exporter({
    levels: { default: 3 },
    export(message) { logs.push(message.args.map(String).join(' ')); },
  });
  const token = `synthetic-credential-prefix-${'x'.repeat(700)}-end`;
  let stream;
  let refresh = false;
  let refreshRequests = 0;
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      stream = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ready\n\n');
      return;
    }
    let raw = '';
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      const msg = JSON.parse(raw);
      const bearer = String(req.headers.authorization).replace(/^Bearer /, '');
      assert.equal(bearer, token);
      const reason = JSON.stringify({ access_token: bearer, reason: 'rejected' });
      res.writeHead(req.url === '/bad' ? 400 : 200, { 'Content-Type': 'application/json' });
      if (req.url === '/bad') return res.end(reason);
      if (msg.method === 'tools/list' && refresh) {
        refreshRequests++;
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: reason } }));
      }
      const result = msg.method === 'initialize'
        ? { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'redaction', version: '1' } }
        : { tools: [] };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const ids = [];
  let api;
  try {
    api = await sessionApi(ctx, __SCRATCH__);
    process.env.DSH_REDACTION_TEST_TOKEN = token;
    for (const name of ['bad', 'live']) {
      const created = await api('POST', 'servers', {
        name, type: 'http', url: `http://127.0.0.1:${server.address().port}/${name}`,
        authMode: 'static', tokenEnv: 'DSH_REDACTION_TEST_TOKEN',
      });
      ids.push(created.server.id);
      await api('POST', `servers/${created.server.id}/connect`);
    }
    const rows = (await api('GET', 'servers')).servers;
    const bad = rows.find(row => row.name === 'bad');
    assert.equal(bad.status, 'error');
    assert.equal(rows.find(row => row.name === 'live').status, 'connected');
    const attempts = (await api('GET', `servers/${bad.id}/logs`)).logs;
    const attempt = attempts.find(entry => entry.phase === 'initialize').detail;
    await until(() => stream);
    refresh = true;
    stream.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
    await until(() => refreshRequests === 1);
    await until(() => logs.some(line => line.includes('refreshing tools for live')));
    assert.equal(logs.some(line => line.includes('synthetic-credential-prefix')), false);
    return { initialize: bad.error, attempt, refreshRequests, hostWarning: logs.find(line => line.includes('refreshing tools for live')) };
  } finally {
    for (const id of ids) await api('DELETE', `servers/${id}`).catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    disposeExporter();
  }
}

await loaderCheck({
  runtime: resolve(process.argv[2] ?? ''),
  label: 'redaction-loader',
  async prepare({ scratch, version, resultPath, harness }) {
    const verifierPath = join(scratch, 'verify.mjs');
    writeFileSync(verifierPath, `import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { until, sessionApi } from ${JSON.stringify(harness)};
export const inject = ['webServer'];
const __SCRATCH__ = ${JSON.stringify(scratch)};
${verify.toString()}
export function apply(ctx) {
  void verify(ctx).then(result => writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ ok: true, result })),
    error => writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ ok: false, error: error.stack })));
}
`);
    return { rows: [{ id: 'redaction-verifier', name: verifierPath }], timeoutMs: 60000 };
  },
  async settle({ result, version, output }) {
    assert.equal(result.ok, true, `${result.error}\n${output}`);
    const expected = JSON.parse(readFileSync(new URL('../test/fixtures/transport-redaction.snapshot.json', import.meta.url), 'utf8'));
    assert.deepEqual(result.result, expected);
    assert.equal(output.includes('synthetic-credential-prefix'), false, 'host log must not contain the synthetic credential prefix');
    return { ...result, dsh: version, node: process.version, platform: process.platform, hostWarningRedacted: true };
  },
  evidencePath: process.argv[3],
});
