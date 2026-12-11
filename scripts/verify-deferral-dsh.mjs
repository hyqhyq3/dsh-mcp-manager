// Keyless real Loader + agents + system-prompt verification of the on-demand
// broker on DSH 0.2.x, where the waterfall no longer receives the tool list.
// Usage: node scripts/verify-deferral-dsh.mjs <npm prefix containing @deepseek-ai/dsh> [evidence.json]
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import loaderCheck from './lib/loader.mjs';

await loaderCheck({
  runtime: resolve(process.argv[2] ?? ''),
  label: 'deferral-real',
  async prepare({ scratch, version, resultPath, harness }) {
    assert.ok(/^0\.2\./.test(version), `The deferral verifier targets DSH 0.2.x; ${version} is not covered`);
    const verifier = join(scratch, 'verify.mjs');
    writeFileSync(verifier, readFileSync(new URL('./fixtures/deferral-dsh-verifier.mjs', import.meta.url), 'utf8')
      .replaceAll('__SCRATCH__', JSON.stringify(scratch))
      .replaceAll('__VERSION__', JSON.stringify(version))
      .replaceAll('__RESULT__', JSON.stringify(resultPath))
      .replaceAll('__HARNESS__', JSON.stringify(harness))
      .replaceAll('__DSH_ROOT__', JSON.stringify(join(resolve(process.argv[2]), 'node_modules/@deepseek-ai/dsh'))));
    return { rows: [{ id: 'deferral-verifier', name: verifier }], timeoutMs: 90000 };
  },
  evidencePath: process.argv[3],
});
