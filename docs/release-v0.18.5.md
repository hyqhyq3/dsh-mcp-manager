# v0.18.5: a stdio child's broken stdin no longer crashes the DSH host

## Cause

`spawnStdio()` attached `error` and `close` listeners to the `ChildProcess`, but
not to `child.stdin`. When a stdio MCP server closed its stdin read end (or
exited right after replying to `initialize`), the next write —
`transport.notify('notifications/initialized')` or any later request — made the
pipe emit `EPIPE` asynchronously. A stream `'error'` with no listener becomes an
uncaught exception, so the whole DSH host process exited:

```
dsh: fatal uncaught exception: Error: write EPIPE
    at Writable.write (node:internal/streams/writable:512:10)
    at send (lib/index.js:2832:19)
    ...
    at openStdio (lib/index.js:3453:17)
```

The `try/catch` around `send()` in `notify()` does not catch this: the write to
the pipe is asynchronous, so the `EPIPE` arrives on the stream's `'error'`
event after `write()` has already returned.

## Change

Contributed by @MingShi350 in PR #45, released here as v0.18.5.

- `spawnStdio()` attaches `child.stdin?.on('error', ...)`. It records a
  `stdio-write` attempt (phase, command, the error message), destroys the
  broken pipe so a write that races the child's exit fails synchronously, and
  `fail(error)`s every pending RPC.
- `send()` rejects the write when `child.stdin` is missing, destroyed or ended
  (`stdio process closed`) instead of writing into a dead pipe.
- `test/stdio-stdin-epipe.test.js` reproduces the sequence deterministically: a
  child closes fd 0 before replying to `initialize`, so the
  `notifications/initialized` write hits the closed pipe before `close` fires.
  It is red on the v0.18.4 code with the exact `write EPIPE` stack, and green
  after the change.

## Verification

macOS arm64, Node 26.8.2, scratch `HOME`, `USERPROFILE` and `DSH_HOME`. No
credentials and no model request.

- `node --test test/stdio-stdin-epipe.test.js`: fails on the v0.18.4
  `lib/index.js` with an uncaught `write EPIPE` at `send()`/`notify()`, passes
  on the fixed file.
- `npm test`: 304 tests, 0 failures (v0.18.4 had 303).
- CI on PR #45 (Linux, GitHub Actions): `npm test` on Node 22 and Node 24 plus
  all six real-harness verifiers on DSH `0.2.1-rc.2`, `0.2.2-rc.5` and
  `0.2.3-alpha.4`; the Windows stdio workflow passed on the same head.

## Limits

- The regression reproduces a child that closes stdin and exits right after
  `initialize`. Other exit timings (a crash mid-`tools/call`, or a child killed
  by a signal during a large write) are covered by the same listener but were
  not each driven.
- Windows was verified by CI only; local verification was macOS arm64.
- This release has no browser-visible change.
