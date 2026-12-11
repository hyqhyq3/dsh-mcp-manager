# v0.18.2: on-demand broker on DSH 0.2.3

Related: found by running `scripts/verify-deferral-dsh.mjs` against DSH
`0.2.3-alpha.4` after v0.18.1 shipped the 0.2.3 admission fix (#42, #43).

On DSH 0.2.3 the on-demand broker was unusable. `@deepseek-ai/dsh-tools`
removed `ctx.tools.schemas(scope)` and `ctx.tools.selectExecutor(scope)`:
the registry became a per-scope root, read through `getAll(scope)`, and a PTC
root lists only its `run_code` transport. Two plugin paths still used the
removed calls.

## Symptoms on 0.2.3-alpha.4 before this release

- With the broker enabled (observed), `mcp_execute_tool`, `mcp_search_tools`
  and `mcp_describe_tool` all failed with `ctx.tools.schemas is not a
  function`, because `brokerCatalog` read the catalog through the removed
  `schemas()`.
- The executor probe went dark. `isCodePresentationAgent` always answered
  false, so outside a prompt assembly nothing told a code agent from a native
  one. The per-assembly waterfall signal still saw `run_code` on
  0.2.3-alpha.4, which is why the verifier's PTC step never failed on it. No
  user-visible symptom from this one was observed.

Everything else the verifier checks passed on 0.2.3-alpha.4 before the fix:
boot, plugin load, token exchange, the fenced admin API, add/connect, the
`deferLoading` marking and the direct-call guard.

## Changes

- `visibleToolSchemas(tools, agent)` (exported) is the one way the broker reads
  the catalog. It uses `schemas(scope)` where the host has it (DSH ≤ 0.2.2) and
  otherwise projects `getAll(scope)` to the same four fields the host's own
  `projectToolSchema` keeps: `name`, `description`, `parameters`, and
  `deferLoading` only when true.
- `isCodePresentation(tools, agent)` (exported) detects a code/PTC
  presentation on both contracts. DSH ≤ 0.2.2: the selected executor owns
  prompt sections. DSH 0.2.3: the agent's root lists the reserved `run_code`
  transport. A native root never lists it. A throwing lookup still reads as
  native, as before.
- The verifier fixture reads the catalog the same way, and its `run_code`
  step accepts both program syntaxes. DSH 0.2.2-rc.5 runs a function body
  (`return await tools.x()`); 0.2.3-alpha.4 rejected that with `Return
  statement is not allowed here`, so the fixture retries with a statement
  program (`inspect(await tools.x())`) and records which one ran.
- No behaviour change on DSH ≤ 0.2.2. The same code path runs there as before.

## Verification

All runs on macOS arm64, Node 26.8.2, with scratch `HOME`, `USERPROFILE` and
`DSH_HOME`. No credentials and no model request.

- `node scripts/verify-deferral-dsh.mjs <prefix>` on **0.2.3-alpha.4**:
  `ok: true`. Before the fix it failed at the broker dispatch with
  `ctx.tools.schemas is not a function`; after it, both direct tools stay
  registered with `deferLoading: true`, the route gate fails safe to honoring,
  `mcp_execute_tool` reached the mock MCP server, and a `run_code` program
  called a direct MCP tool (`programFormat: "statements"`).
- The same verifier on **0.2.2-rc.5**: `ok: true`, identical evidence except
  `programFormat: "function-body"`. No regression on the previous host.
- `npm test`: 301 tests, 0 failures (v0.18.1 had 297). `test/on-demand-deferral.test.js`
  gained four cases: the broker catalog and dispatch over a `getAll` registry,
  the guard on a `run_code` root, and the two helpers on both contracts.
- `node --check` on both lib files and the fixture.

## Limits

- One DSH 0.2.3 build was exercised, `0.2.3-alpha.4` (npm `alpha` tag). Other
  0.2.3 alphas and the eventual 0.2.3 release candidates are untested.
- Only the deferral verifier runs on 0.2.3. `verify-broker`, `verify-oauth`,
  `verify-timeout` and `verify-real` pin older hosts and were not ported.
- The statement-program path is exercised only as far as one direct MCP call.
  No real cross-site OAuth round trip was run on 0.2.3.
- Linux and Windows were not exercised on 0.2.3.
