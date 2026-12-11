// Boots a disposable DSH web profile with this plugin and one test-only
// verifier plugin, waits for the verifier's result.json, and tears everything
// down. Shared by every scripts/verify-*-dsh.mjs launcher.
//
// Usage from a launcher:
//   await loaderCheck({
//     runtime,                      // npm prefix containing @deepseek-ai/dsh
//     label,                        // scratch-directory and row-id prefix
//     prepare({ scratch, workspace, version }),  // writes the verifier; returns { rows, timeoutMs? }
//     settle({ result, version, output }),       // optional; default asserts result.ok
//     evidencePath,                 // optional; the result JSON is written here
//   });
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const PLUGIN = fileURLToPath(new URL('../../lib/index.js', import.meta.url));
export const RESULT_FILE = 'result.json';
export const TOKEN_FILE = 'launch-token.txt';

export function hostVersion(runtime) {
  return JSON.parse(readFileSync(join(runtime, 'node_modules/@deepseek-ai/dsh/package.json'))).version;
}

/** Compare two DSH pre-release versions; positive when a is newer than b. */
export function compareVersions(a, b) {
  const parse = version => {
    const [major, minor, ...rest] = version.split('.');
    const raw = rest.join('.');
    const patch = parseInt(raw, 10);
    const pre = raw.slice(String(patch).length);
    return [Number(major), Number(minor), patch, pre === '' ? 2 : pre.startsWith('-rc') ? 1 : 0, pre];
  };
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 4; index += 1) if (left[index] !== right[index]) return left[index] - right[index];
  return left[4] === right[4] ? 0 : left[4] < right[4] ? -1 : 1;
}

export default async function loaderCheck({ runtime, label, prepare, settle, evidencePath }) {
  assert.ok(runtime, 'Supply an npm prefix containing @deepseek-ai/dsh');
  const version = hostVersion(runtime);
  const scratch = mkdtempSync(join(tmpdir(), `dsh-mm-${label}-`));
  const workspace = join(scratch, 'workspace');
  mkdirSync(workspace);
  const resultPath = join(scratch, RESULT_FILE);
  const { rows = [], timeoutMs = 90000, env = {}, managerConfig } = await prepare({ scratch, workspace, version, resultPath, plugin: PLUGIN, harness: fileURLToPath(new URL('../fixtures/loader-harness.mjs', import.meta.url)) });
  const patch = join(scratch, 'smoke.yml');
  writeFileSync(patch, '- insert:\n' + [
    { id: `${label}-manager`, name: PLUGIN, config: managerConfig },
    ...rows,
  ].map(row => `    - id: ${row.id}\n      name: ${JSON.stringify(row.name)}\n${row.config === undefined ? '' : `      config:\n${Object.entries(row.config).map(([key, value]) => `        ${key}: ${JSON.stringify(value)}\n`).join('')}`}`).join(''));
  let output = '';
  const child = spawn(process.execPath, [join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), '--profile', 'web', '--patch', patch, '--no-open', '--port', '0'], {
    cwd: workspace,
    env: {
      ...process.env, HOME: scratch, USERPROFILE: scratch, DSH_HOME: join(scratch, '.dsh'), DEEPSEEK_API_KEY: '',
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => {
    output += chunk;
    const match = output.match(/[?&]token=([^&\s"']+)/);
    if (match && !existsSync(join(scratch, TOKEN_FILE))) writeFileSync(join(scratch, TOKEN_FILE), match[1]);
  });
  child.stderr.on('data', chunk => { output += chunk; });
  const exit = new Promise(resolveExit => child.once('exit', resolveExit));
  child.on('error', error => { output += error.stack; });
  const safeOutput = () => output.replace(/([?&]token=)[^&\s"']+/g, '$1<redacted>');
  try {
    const end = Date.now() + timeoutMs;
    while (!existsSync(resultPath) && Date.now() < end && child.exitCode === null) await new Promise(resolveWait => setTimeout(resolveWait, 100));
    assert.ok(existsSync(resultPath), `${label} verification did not finish:\n${safeOutput()}`);
    const result = JSON.parse(readFileSync(resultPath, 'utf8'));
    const report = settle ? await settle({ result, version, output: safeOutput() }) : (assert.equal(result.ok, true, `${result.error}\n${safeOutput()}`), { ...result, dsh: version, node: process.version, platform: process.platform });
    console.log(JSON.stringify(report, null, 2));
    if (evidencePath) writeFileSync(evidencePath, JSON.stringify(report, null, 2) + '\n');
    return report;
  } finally {
    child.kill('SIGTERM');
    await Promise.race([exit, new Promise(resolveWait => setTimeout(resolveWait, 3000))]);
    if (child.exitCode === null) { child.kill('SIGKILL'); await exit; }
    rmSync(scratch, { recursive: true, force: true });
  }
}
