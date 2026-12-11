import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
const expected = JSON.parse(readFileSync(new URL('./fixtures/bundle-row.expected.json', import.meta.url), 'utf8'));

// The installed row is what `dsh plugin add` inserts. A row id equal to the DSH
// web bundle's own `mcp-manager` row takes that row's place, and on DSH 0.2.3
// the built-in `mcp-account` then never activates (v0.18.3).
it('the bundle row does not take the place of the built-in MCP manager row', () => {
  const rowIds = [...patch.matchAll(/^\s*- id: (\S+)\s*$/gm)].map(match => match[1]);
  const names = [...patch.matchAll(/^\s+name: '?([^'\s]+)'?\s*$/gm)].map(match => match[1]);
  assert.deepEqual(rowIds, [expected.id]);
  assert.deepEqual(names, [expected.name]);
  assert.notEqual(expected.id, 'mcp-manager');
});
