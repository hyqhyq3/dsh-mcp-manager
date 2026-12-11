# v0.18.3: coexist with the built-in MCP manager

Related: the boot warning recorded in the v0.18.2 limits
(`mcp-account (@deepseek-ai/dsh-mcp-account): pending (waiting for service:
mcpManager)` on DSH 0.2.3 with this plugin installed).

## Cause

- DSH's web bundle mounts `@deepseek-ai/dsh-mcp-manager` under the row id
  `mcp-manager`. It provides the `mcpManager` service. The package first
  published on 2026-11-12 as `0.2.2-rc.2`.
- This plugin's `cordis.patch.yml` has inserted its own row under the same id
  `mcp-manager` since v0.1.0 (2026-08-14).
- `applyPatches` in `@deepseek-ai/dsh-app-boot` indexes rows by id, so the
  later row with that id takes the place of the earlier one. Installing this
  plugin therefore removed the built-in manager from the composition.
- DSH 0.2.3 added `dsh-mcp-account`, which injects `mcpManager` unconditionally,
  so the replacement became visible as a pending entry at boot. From
  `0.2.2-rc.2` to `0.2.2-rc.5` it was silent.
- Nothing in this repository ever said the plugin should replace the built-in
  manager. Both READMEs describe it as filling what the built-in client lacks.
  The shared id was a collision.

Evidence, all observed on DSH `0.2.3-alpha.4` in scratch profiles:

- With the v0.18.2 build installed, `dsh --profile web --dump-config` lists
  `id: mcp-manager` twice, the built-in row and this plugin's.
- An overlay patch `- id: mcp-manager / disabled: true` disabled **this
  plugin's** route (`/mcp-manager/api/ping` → 404) and left `mcp-account`
  pending, so the built-in row with the same id was not running.
- A build whose row id is `mcp-manager-plugin` booted with no warning, and the
  dump lists both rows.

## Change

- `cordis.patch.yml` inserts the plugin row as `mcp-manager-plugin`.
  `test/bundle-row.test.js` pins the id and fails on the v0.18.2 file.
- No code change. `lib/` is byte-identical to v0.18.2.

## What changes for a user who upgrades

- Both managers load. On DSH 0.2.3 the boot warning is gone and the entries
  that read `mcpManager` can activate.
- Servers configured in the built-in manager before this plugin was installed
  become active again. Their tools return to the model's catalog.
- The same server name in both managers: both register `mcp__<server>__<tool>`,
  and the second registration fails with `tool "…" is already registered`.
  Nothing else breaks.
- A user who wants the built-in manager off can disable its row in the
  profile's `cordis.patch.yml` (`- id: mcp-manager`, `disabled: true`). That is
  their choice and brings the 0.2.3 boot warning back.

## Same-name and coexistence runs

DSH `0.2.3-alpha.4`, the renamed-row build installed through the official CLI,
a mock no-auth HTTP MCP server, and a test-only plugin that lists the
registries, creates an agent, assembles its prompt and calls a tool.

| Scenario | Registered `mcp__*` | Errors |
| --- | --- | --- |
| Same server name in both managers | `mcp__dup__echo` | The built-in client: `tool "mcp__dup__echo" is already registered`. |
| Different names | `mcp__dup__echo`, `mcp__other__echo` | none |
| Built-in manager empty (the default after install) | `mcp__dup__echo` | none |

In every scenario the agent saw the listed tools, the assembly matched, and
`mcp__dup__echo` returned the mock's text. In the same-name scenario this
plugin registered first in both runs. The built-in manager registering first
was not observed, so what its tools would do to this plugin's registration in
that order is untested.

## Other verification

macOS arm64, Node 26.8.2, scratch `HOME`, `USERPROFILE` and `DSH_HOME`. No
credentials and no model request.

- `npm test`: 302 tests, 0 failures (v0.18.2 had 301).
- `node scripts/verify-deferral-dsh.mjs`: `ok: true` on `0.2.3-alpha.4` and on
  `0.2.2-rc.5`.
- Official-CLI install of the packed tarball per host; the installed manifest
  reads 0.18.3 and both `lib` files are byte-identical to the source. Each
  profile booted `web` with no `did not activate` warning. On 0.2.3-alpha.4
  an unauthenticated `ping` answered 401 and a session `ping` answered 200.

## Limits

- The listed consumers of `mcpManager` (connector accounts on the Plugins page,
  the JSON-RPC SDK's MCP methods, LiveShare's `mcpManager/*` remotes) were read
  from the 0.2.3-alpha.4 package sources. Only the boot warning, the missing
  service and the activation after the rename were reproduced. None of the
  three was exercised in a browser or an SDK client.
- The coexistence scenarios ran on 0.2.3-alpha.4 only. The built-in manager was
  not configured alongside this plugin on 0.2.2-rc.5.
- Two settings surfaces now exist for MCP, this plugin's Settings → MCP page
  and the built-in manager's own. They were not viewed together in a browser.
- An upgrade from a real profile with servers already configured in the
  built-in manager was not simulated. The "become active again" statement
  follows from the row mounting again, not from an observed upgrade.
