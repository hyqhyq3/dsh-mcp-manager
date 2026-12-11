// Keyless real Loader + agent + registry + Node PTC runtime verification of
// what each presentation costs and what the broker changes in it.
// Usage: node scripts/verify-broker-dsh.mjs <DSH npm prefix> [evidence.json] [--record-snapshot]
// `--record-snapshot` rewrites this host's rows in the snapshot file instead
// of asserting them; review the diff before committing it.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import loaderCheck, { compareVersions } from './lib/loader.mjs';

const SNAPSHOT = new URL('../test/fixtures/broker-presentation.snapshot.json', import.meta.url);
const record = process.argv.includes('--record-snapshot');
const evidencePath = process.argv.slice(3).find(argument => !argument.startsWith('--'));

await loaderCheck({
  runtime: resolve(process.argv[2] ?? ''),
  label: 'broker-real',
  async prepare({ scratch, version, resultPath, harness }) {
    const dshRoot = join(resolve(process.argv[2]), 'node_modules/@deepseek-ai/dsh');
    const verifier = join(scratch, 'verify.mjs');
    writeFileSync(verifier, readFileSync(new URL('./fixtures/broker-dsh-verifier.mjs', import.meta.url), 'utf8')
      .replaceAll('__SCRATCH__', JSON.stringify(scratch))
      .replaceAll('__VERSION__', JSON.stringify(version))
      .replaceAll('__RESULT__', JSON.stringify(resultPath))
      .replaceAll('__HARNESS__', JSON.stringify(harness))
      .replaceAll('__DSH_ROOT__', JSON.stringify(dshRoot))
      .replaceAll('__RECORD__', JSON.stringify(record))
      .replaceAll('__REGISTRY_ASSEMBLY__', JSON.stringify(compareVersions(version, '0.2.2-alpha.2') >= 0))
      .replaceAll('__EXPECTED__', readFileSync(SNAPSHOT, 'utf8')));
    return { rows: [{ id: 'broker-verifier', name: verifier }], timeoutMs: 90000 };
  },
  async settle({ result, version, output }) {
    assert.equal(result.ok, true, `${result.error}\n${output}`);
    if (record) {
      const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
      snapshot[version] = result.observed;
      writeFileSync(SNAPSHOT, JSON.stringify(snapshot, null, 2) + '\n');
    }
    const { observed, ...rest } = result;
    return { ...rest, node: process.version, platform: process.platform };
  },
  evidencePath,
});