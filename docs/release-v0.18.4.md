# v0.18.4: failure page for a stateless IdP error redirect, verifiers on every host

Two things ship together: one small user-visible change to the OAuth callback,
and the repair of the real-harness verifiers together with a Linux CI matrix
that runs them.

## Change 1: an IdP error redirect without `state` gets the failure page

The v0.16.3 limits recorded that an IdP error redirect arriving without a
`state` answered 401 instead of rendering a provider error page. Some
providers drop `state` when the user denies consent.

- `isStatelessOAuthErrorRedirect(req)` admits a GET on the exact callback path
  that carries an `error` code and **no** `state` parameter. The DSH 0.2.3
  `webserver/request` intercept honours it as well.
- The request earns the failure page only. It changes no server state, exchanges
  nothing, and never touches the pending flow. A server whose authorization is
  in flight stays `authorizing`.
- The page is served without a session, so the reflected code is limited to
  plain text: 1 to 256 characters with no markup characters, control
  characters or delimiters. Anything else, a `state` that does not match, a
  non-GET, or an `error` on any other path, still answers 401.
- `test/admin-auth-fence.test.js` gains one case over the real `apply()` API.

## Change 2: every verifier runs on three hosts, in CI

Four of the six `scripts/verify-*-dsh.mjs` had been broken on their own pinned
hosts since v0.16.3: they called the admin API without a session and timed out
waiting for an unauthenticated `ping`. Only `verify-oauth` still ran, and three
of the four pinned DSH `0.2.1-rc.2` or `0.2.0-rc.2`.

- `scripts/lib/loader.mjs` and `scripts/fixtures/loader-harness.mjs` now hold
  what the launchers and fixtures had each copied: the token exchange, both
  registry contracts, the dual `execute` shape, both `run_code` syntaxes and
  workspace trust approval.
- `verify-broker` drops `0.2.0-rc.2` (its login predates the token exchange)
  and records snapshot rows for `0.2.2-rc.5` and `0.2.3-alpha.4`. From 0.2.2 a
  program cannot dispatch through the broker, and on 0.2.3 a PTC root lists
  only `run_code`, so those checks are gated per host.
- `verify-timeout` runs its direct long calls with the broker off, because a
  native session may not call a direct MCP tool while the broker owns discovery.
- `verify-real` covers the v0.18.0 trust gate before the delayed connect.
- `.github/workflows/ci.yml` runs `npm test` on Node 22 and 24, and all six
  scripts on Linux against `0.2.1-rc.2`, `0.2.2-rc.5` and `0.2.3-alpha.4`.

## Verification

macOS arm64, Node 26.8.2, scratch `HOME`, `USERPROFILE` and `DSH_HOME`. No
credentials and no model request.

- `npm test`: 303 tests, 0 failures (v0.18.3 had 302).
- `test/admin-auth-fence.test.js`: the new case fails on the v0.18.3 handler
  with 401 on the stateless error redirect, and passes after the change.
- All six verifiers on each of `0.2.1-rc.2`, `0.2.2-rc.5` and
  `0.2.3-alpha.4`: 18 of 18 pass. On `0.2.3-alpha.4`, `verify-oauth` is a full
  round trip against a local stub issuer: dynamic registration, S256 PKCE, the
  callback exchange, a manual-client refresh and the 401 resource-metadata
  discovery. This closes the v0.18.2 limit "no real OAuth round trip on 0.2.3"
  for a loopback issuer.
- Coexistence in a real browser (DSH `0.2.3-alpha.4`, v0.18.3 installed through
  the official CLI, driven with a headless browser):
  - Settings has one **MCP** entry, this plugin's, and it renders.
  - The **Plugins** page lists this plugin under Installed plugins next to the
    built-in settings.
  - Enabling the built-in **Connectors** plugin adds its tab, which lists the
    official connectors and Custom MCP servers. The boot log stays free of the
    `mcp-account` warning.
  - Adding a custom MCP server through that tab (the built-in `mcpManager`
    path) saved it, and the built-in client kept reconnecting to the mock
    server. This plugin's API answered alongside (`ping` 200 with the browser
    session, `servers` `[]`).

## Limits

- CI on the release commit, Linux (GitHub Actions):
  https://github.com/hyqhyq3/dsh-mcp-manager/actions/runs/48760683310 passed in
  full: `npm test` on Node 22 and on Node 24, and all six verifiers on each of
  `0.2.1-rc.2`, `0.2.2-rc.5` and `0.2.3-alpha.4`. This is the first Linux run
  of the verifiers and of the fenced admin API. The Windows stdio workflow
  passed on the same commit
  (https://github.com/hyqhyq3/dsh-mcp-manager/actions/runs/48760683192).
- The browser check covered one host, `0.2.3-alpha.4`, and one flow through the
  built-in manager: add a no-auth HTTP server. OAuth through a built-in
  connector was not exercised.
- On `0.2.3-alpha.4` the broker verifier cannot read a PTC program's SDK from
  the agent-scoped assembly (the PTC root renders it per model step), so its
  `ptc` rows record `sdkMcpTools: 0` there. That is a measurement limit of the
  fixture, not a claim that the SDK is empty.
- `0.2.0-rc.2` is no longer verified by any script.
- A stateless error redirect is only surfaced as a failure page. Which
  providers actually drop `state` was not surveyed.
