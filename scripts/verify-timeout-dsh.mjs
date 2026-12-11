// Real Loader/registry verification of >60s tool calls across the three
// transports, the native broker and the plugin default. No model request.
// Usage: node scripts/verify-timeout-dsh.mjs <DSH npm prefix> [evidence.json]
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import loaderCheck from './lib/loader.mjs';

const runtime = resolve(process.argv[2] ?? '');
const expected = readFileSync(new URL('../test/fixtures/tool-timeout.snapshot.json', import.meta.url), 'utf8');
const fixtureUrl = new URL('../test/fixtures/timeout-mcp.mjs', import.meta.url).href;

await loaderCheck({
  runtime,
  label: 'timeout-real',
  async prepare({ scratch, version, resultPath, harness }) {
    assert.ok(/^0\.2\./.test(version), `The timeout verifier targets DSH 0.2.x; ${version} is not covered`);
    const verifier = join(scratch, 'verify.mjs');
    writeFileSync(verifier, readFileSync(new URL('./fixtures/timeout-dsh-verifier.mjs', import.meta.url), 'utf8')
      .replaceAll('__SCRATCH__', JSON.stringify(scratch))
      .replaceAll('__RESULT__', JSON.stringify(resultPath))
      .replaceAll('__VERSION__', JSON.stringify(version))
      .replaceAll('__HARNESS__', JSON.stringify(harness))
      .replaceAll('__MCP_FIXTURE__', JSON.stringify(fixtureUrl))
      .replaceAll('__EXPECTED__', expected));
    return { rows: [{ id: 'timeout-verifier', name: verifier }], managerConfig: { toolCallTimeoutMs: 1000 }, timeoutMs: 300000 };
  },
  async settle({ result, version, output }) {
    assert.equal(result.ok, true, `${result.error}\n${output}`);
    return { ...result, dsh: version, node: process.version, platform: process.platform };
  },
  evidencePath: process.argv[3],
});