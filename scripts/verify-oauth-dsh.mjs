// Local-only real DSH Loader smoke for issues #21 and #35: dynamic client
// registration, S256 PKCE, a token exchange through the OAuth callback, a
// refresh with a manual client, and 401 resource-metadata discovery.
// Usage: node scripts/verify-oauth-dsh.mjs <DSH npm prefix> [evidence.json]
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import loaderCheck from './lib/loader.mjs';

await loaderCheck({
  runtime: resolve(process.argv[2] ?? ''),
  label: 'issue21-loader',
  async prepare({ scratch, version, resultPath, harness }) {
    assert.ok(/^0\.2\./.test(version), `The OAuth smoke targets DSH 0.2.x; ${version} is not covered`);
    const verifier = join(scratch, 'verify.mjs');
    writeFileSync(verifier, readFileSync(new URL('./fixtures/oauth-dsh-verifier.mjs', import.meta.url), 'utf8')
      .replaceAll('__SCRATCH__', JSON.stringify(scratch))
      .replaceAll('__VERSION__', JSON.stringify(version))
      .replaceAll('__RESULT__', JSON.stringify(resultPath))
      .replaceAll('__HARNESS__', JSON.stringify(harness)));
    return { rows: [{ id: 'issue21-verifier', name: verifier }], timeoutMs: 60000 };
  },
  evidencePath: process.argv[3],
});
