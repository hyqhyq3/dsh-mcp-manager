# v0.18.1: admit admin requests on DSH 0.2.3

Related: <https://github.com/hyqhyq3/dsh-mcp-manager/issues/42>, fixed by
<https://github.com/hyqhyq3/dsh-mcp-manager/pull/43>.

On DSH `0.2.3-alpha.2` the Settings → MCP page showed **0 servers** and every
call to `/mcp-manager/api/*` answered HTTP 503 with
`{"error":"DSH authentication required"}`, including from a logged-in browser.
The config in `~/.dsh/mcp-manager.json` was intact.

## Cause

- 0.2.3 replaced `connection.requestRejection()` with `connection.admit(request)`.
  The gate from v0.16.3 only knew `requestRejection`, so it fell through to its
  fail-closed 503.
- `HostConnectionService` resolves its own `connection.authentication` through
  the **calling** fiber, so `admit()` on a bare `ctx.get('connection')` threw
  `cannot get property "connection.authentication" without inject`.

## Changes

- The gate keeps `requestRejection` first (DSH ≤ 0.2.2) and otherwise maps
  `admit()` results: `{ rejection }` → its 401/403, `{ peer }` → owner admits,
  non-owner 403, anything else → 503. A rejected promise from `admit()` resolves
  to 503 without an `unhandledRejection`. The gate still fails closed and never
  falls back to anonymous access.
- `apply()` injects `['connection', 'connection.authentication']` **once** into
  a cached child scope that is released with the plugin, instead of per request.
  That removes a fiber leak on DSH ≤ 0.2.2 and a first-request 503 race on 0.2.3.
- On DSH 0.2.3+ the WebServer-supplied owner `peer` is honoured without a second
  `admit()` call: 401 if aborted, 403 for a non-owner.
- DSH 0.2.3 enforces route auth before the prefix handler runs, and the DSH
  session cookie is `SameSite=Strict`, so a cross-site IdP redirect to
  `/mcp-manager/callback/:id` was rejected. A `webserver/request` listener now
  serves a pending OAuth callback ahead of route admission. It requires a GET on
  the exact callback path, a `state` equal (timing-safe) to the still-pending
  flow's, and a matching callback origin. Everything else is forwarded unchanged.

Also on `main` since v0.18.0, with no behavior change: the contributor and
maintainer policy docs (#39), and `actions/checkout` 4 → 7 (#41) and
`actions/setup-node` 4 → 6 (#44).

## Verification

- `test/admin-auth-fence.test.js` covers the scoped inject, the ≤ 0.2.2
  no-per-request-inject check, the `admit` edge cases (non-owner 403, aborted
  401, malformed / async / throwing 503), the WebServer-supplied peer, and the
  cross-site OAuth callback interception.
- Live check recorded in PR #43, on DSH `0.2.3-alpha.2` with the first commit of
  that PR (`cc3e4c2`) applied to the installed plugin: `GET
  /mcp-manager/api/servers` went 503 → 200 and the four servers listed again.
- CI on `main`: the Windows stdio workflow passed for both merge commits of
  #43 and for #41 and #44.

- Release commit, macOS, Node 26: `npm test` → 297 tests, 0 failures;
  `node --check lib/index.js && node --check lib/client.js` clean. The release
  commit changes `package.json` and documentation only, no code.
- The Windows stdio workflow on `main` passed for both merges of #43, #41 and #44.

## Limits

- The second commit of #43 (`8d303f9`: the single inject, peer handling and
  callback interception) was verified by its unit tests only. No live run on
  DSH 0.2.3 is recorded for it.
- No live OAuth round trip through a real cross-site IdP redirect on DSH 0.2.3
  is recorded.
- `dsh.compatibility.dshReleases` in `package.json` is unchanged. `0.2.3` is not
  declared there until a full run of `scripts/verify-deferral-dsh.mjs` and the
  remaining real-harness checks is recorded for it.
