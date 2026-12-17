import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, realpathSync, watchFile, unwatchFile, openSync, closeSync, fsyncSync, renameSync, unlinkSync, statSync, existsSync } from 'node:fs';
import { dirname, join, isAbsolute, extname, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

/**
 * dsh-mcp-manager — host half.
 *
 * A profile-level MCP server manager for DeepSeek Harness (DSH):
 *   - Settings → MCP page (client half) to add/remove servers
 *   - Two transports per server:
 *       • Streamable HTTP with OAuth (browser redirect, RFC 6749 + PKCE,
 *         RFC 7591 dynamic client registration) or a static Bearer token
 *       • Local stdio process (JSON-RPC over stdin/stdout, newline-delimited),
 *         e.g. `npx`, `uvx`, `python`
 *   - Connects and registers each server's tools into `ctx.tools` as
 *     `mcp__<serverName>__<rawName>` (same convention as the built-in
 *     @deepseek-ai/dsh-mcp-client)
 *   - Persists server configs and OAuth tokens at ~/.dsh/mcp-manager.json;
 *     auto-reconnects and refreshes tokens across restarts. Static bearer
 *     tokens are never stored: only the name of the environment variable that
 *     holds them (`tokenEnv`) is persisted, plus `headers`/`headerEnv` for
 *     Codex-style custom HTTP headers.
 *
 * HTTP surface (mounted on the DSH GUI webserver):
 *   GET  /mcp-manager/api/ping            liveness + version probe
 *   GET  /mcp-manager/api/settings        profile-level feature settings
 *   POST /mcp-manager/api/settings/on-demand  toggle broker-mode MCP tools
 *   GET  /mcp-manager/api/servers         list servers with live status
 *   POST /mcp-manager/api/servers         add a server (http or stdio)
 *   PUT  /mcp-manager/api/servers/:id     edit a server (name/type/transport/auth)
 *   POST /mcp-manager/api/servers/:id/auth     start OAuth (returns authorizeUrl)
 *   POST /mcp-manager/api/servers/:id/connect  (re)connect
 *   POST /mcp-manager/api/servers/:id/enabled  enable/disable globally ({enabled: bool});
 *                                              disabling unregisters all tools and drops
 *                                              the connection, config + tokens persist
 *   DEL  /mcp-manager/api/servers/:id          remove the server
 *   GET  /mcp-manager/callback/:id             OAuth redirect receiver
 *
 * The browser-facing origin (host/port of the GUI webserver) is derived from
 * each request's headers — nothing is hardcoded, so any listen address works.
 */

// The composition's `connection` service is the only credential check a
// plugin-registered prefix route can reach. DSH 0.2.3 resolves a service's own
// sub-service (`connection.authentication`) through the *calling* fiber, so
// `apply()` injects both names once into a cached child scope for `admit()`;
// older hosts keep `requestRejection` and are handled first.
function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
function pickConnection(candidate) {
  if (!candidate) return undefined;
  try {
    if (candidate.connection) return candidate.connection;
  } catch {}
  try {
    if (typeof candidate.get === 'function') {
      const found = candidate.get('connection');
      if (found) return found;
    }
  } catch {}
  return undefined;
}
function peerRejection(peer) {
  if (!peer || typeof peer !== 'object') return 503;
  if (peer.signal?.aborted) return 401;
  return peer.principal?.kind === 'owner' ? undefined : 403;
}
/** Undefined admits the request; otherwise the status to reject with. */
function admissionRejection({ ctx, admissionCtx, req, peer, onError }) {
  if (peer !== undefined) return peerRejection(peer);
  const connection = pickConnection(admissionCtx) ?? pickConnection(ctx);
  if (!connection) return 503;
  if (typeof connection.requestRejection === 'function') return connection.requestRejection(req);
  if (typeof connection.admit !== 'function') return 503;
  try {
    const admission = connection.admit({ headers: req.headers, method: req.method, url: req.url, socket: req.socket });
    if (typeof admission?.then === 'function') {
      admission.catch?.(() => {});
      return 503;
    }
    if (!admission || typeof admission !== 'object') return 503;
    if ('rejection' in admission) {
      return admission.rejection === 401 || admission.rejection === 403 ? admission.rejection : 503;
    }
    if ('peer' in admission) {
      return peerRejection(admission.peer);
    }
    return 503;
  } catch (error) {
    onError?.(error);
    return 503;
  }
}

const STATE_PATH = join(homedir(), '.dsh', 'mcp-manager.json');
const API_PREFIX = '/mcp-manager/api';
const CALLBACK_PATH = '/mcp-manager/callback';
// Per-workspace declarative config, Claude/Codex-style (same shape as the
// global servers, plus an optional `exclude` list of global server names to
// mask inside that workspace).
const WORKSPACE_CONFIG_REL = join('.dsh', 'dshmm', 'mcp.json');
// Workspace row states that are listed but never connected. `inertWorkspaceServer`
// builds them and the rescan skip-guard recognizes them, so one list keeps the two
// in step.
const INERT_WORKSPACE_STATUSES = new Set(['disabled', 'untrusted', 'conflict']);
/**
 * MCP protocol revision this client asks for during `initialize`. Every transport
 * sends the same value; the server may answer with a revision of its own choosing,
 * which `logNegotiatedProtocol` surfaces instead of silently diverging from it.
 */
const MCP_PROTOCOL_VERSION = '2025-03-26';
/**
 * Environment variables a server config may not set. Each one makes an
 * interpreter or loader execute code the approved command line does not name,
 * so a config (a workspace's `mcp.json` especially) could turn `npx something`
 * into arbitrary code without changing the command it declares. Matched
 * case-insensitively because Windows env names are.
 */
const BLOCKED_SERVER_ENV = new Set([
  'NODE_OPTIONS', 'NODE_PATH',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH',
  'PYTHONPATH', 'PYTHONSTARTUP', 'PERL5LIB', 'PERL5OPT', 'RUBYOPT', 'RUBYLIB',
  'BASH_ENV', 'ENV', 'SHELLOPTS',
]);

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Parse an RFC 6750 `WWW-Authenticate: Bearer k="v", ...` challenge into a
 * lower-cased parameter map. Returns null when there is no Bearer challenge.
 * Quoted values may contain commas and escaped quotes; tokens may be bare.
 */
export function parseBearerChallenge(header) {
  if (typeof header !== 'string' || !header) return null;
  const start = header.search(/(^|[\s,])Bearer(\s|$)/i);
  if (start < 0) return null;
  const rest = header.slice(start).replace(/^[\s,]*Bearer/i, '');
  const params = {};
  const re = /\s*,?\s*([A-Za-z0-9_.-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/gy;
  let match;
  while ((match = re.exec(rest)) !== null) {
    const key = match[1].toLowerCase();
    if (!(key in params)) params[key] = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3];
  }
  return params;
}

/**
 * Normalize a space-delimited OAuth scope string (RFC 6749 §3.3): collapse
 * whitespace, drop duplicates and characters outside the scope-token grammar.
 * Bounded so a hostile header cannot bloat the state file.
 */
export function cleanScope(value) {
  if (typeof value !== 'string') return '';
  const out = [];
  for (const token of value.split(/\s+/)) {
    if (!token || !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(token) || out.includes(token)) continue;
    out.push(token);
  }
  const joined = out.join(' ');
  return joined.length > 512 ? '' : joined;
}

/** `scopes_supported` (RFC 8414 / RFC 9728) as a clean list of scope tokens. */
export function scopeList(value) {
  if (!Array.isArray(value)) return [];
  return cleanScope(value.filter((item) => typeof item === 'string').join(' ')).split(' ').filter(Boolean);
}

/**
 * `token_endpoint_auth_methods_supported` (RFC 8414 §2) as a clean list of
 * method names. Discovery feeds this to the dynamic-registration request, which
 * must ask for a method the authorization server actually advertises.
 */
export function authMethodList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(item));
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return { servers: [] };
  }
}

function writeStateAtomically(state) {
  // Atomic replace: a crash between truncate and write must never leave the
  // token file empty or half-written. The temp file is created 0600 in the
  // same directory (same filesystem), fsynced, then renamed over the target.
  const dir = dirname(STATE_PATH);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${STATE_PATH}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`;
  let fd;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(state, null, 2));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, STATE_PATH);
    try {
      const dfd = openSync(dir, 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch {}
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

// All writers share the refresh lock. Never steal a lock from a living owner:
// discovery plus a token request may legitimately exceed the stale threshold.
const STATE_LOCK = `${STATE_PATH}.refresh.lock`;
function tryStateLock(lockPath = STATE_LOCK) {
  mkdirSync(dirname(STATE_PATH), { recursive: true, mode: 0o700 });
  const owner = `${process.pid}\n${randomBytes(16).toString('hex')}\n`;
  let fd;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
    writeFileSync(fd, owner);
    closeSync(fd);
    fd = undefined;
    return () => {
      try { if (readFileSync(lockPath, 'utf8') === owner) unlinkSync(lockPath); } catch {}
    };
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} try { unlinkSync(lockPath); } catch {} }
    if (error?.code !== 'EEXIST') throw error;
    return null;
  }
}
async function acquireStateFileLock(timeoutMs = 25000) {
  const started = Date.now();
  for (;;) {
    const release = tryStateLock();
    if (release) return release;
    try {
      if (Date.now() - statSync(STATE_LOCK).mtimeMs > 120000) {
        // Only one reclaimer may inspect/unlink a stale owner. Otherwise two
        // reclaimers could both pass the check and the second remove a new lock.
        // A crash while holding this short guard fails closed: an operator must
        // verify/remove the orphaned .reclaim file before stale recovery resumes.
        const releaseReclaimer = tryStateLock(`${STATE_LOCK}.reclaim`);
        if (releaseReclaimer) {
          try {
            const owner = readFileSync(STATE_LOCK, 'utf8');
            const pid = Number(owner.split('\n')[0]);
            if (Date.now() - statSync(STATE_LOCK).mtimeMs > 120000) {
              let abandoned = !Number.isSafeInteger(pid) || pid <= 0;
              if (!abandoned) {
                try { process.kill(pid, 0); } catch (error) { abandoned = error.code === 'ESRCH'; }
              }
              if (abandoned && readFileSync(STATE_LOCK, 'utf8') === owner) unlinkSync(STATE_LOCK);
            }
          } finally { releaseReclaimer(); }
        }
      }
    } catch {}
    if (Date.now() - started >= timeoutMs) throw new Error('state lock timeout; retry the operation');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

// Queue ownership, including refreshes, rather than only saveState calls:
// a refresh persists while holding the lock and must never wait behind a
// configuration save that is itself waiting for that refresh's lock.
let stateLockTail = Promise.resolve();
let pendingStateLocks = 0;
function acquireStateLock(timeoutMs = 25000) {
  const previous = stateLockTail;
  let advance;
  stateLockTail = new Promise(resolve => { advance = resolve; });
  pendingStateLocks += 1;
  return previous.then(async () => {
    let releaseFile;
    try { releaseFile = await acquireStateFileLock(timeoutMs); }
    catch (error) { pendingStateLocks -= 1; advance(); throw error; }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { releaseFile(); }
      finally { pendingStateLocks -= 1; advance(); }
    };
  });
}

// Three-way merge: carry forward remote edits, applying only this writer's
// changes. Server rows are keyed by id; token pairs are indivisible. In
// particular a settings save must never restore its stale in-memory tokens.
function mergeStateChanges(before, after, disk, key = '') {
  if (isDeepStrictEqual(before, after)) return structuredClone(disk);
  if (key === 'servers' && Array.isArray(before) && Array.isArray(after)
      && before.every(row => row.id) && after.every(row => row.id)
      && new Set(before.map(row => row.id)).size === before.length
      && new Set(after.map(row => row.id)).size === after.length) {
    const old = new Map(before.map(row => [row.id, row]));
    const next = new Map(after.map(row => [row.id, row]));
    const rows = (disk ?? []).filter(row => !old.has(row.id) || next.has(row.id)).map(row =>
      old.has(row.id) && next.has(row.id) ? mergeStateChanges(old.get(row.id), next.get(row.id), row) : row);
    for (const row of after) if (!old.has(row.id) && !rows.some(other => other.id === row.id)) rows.push(structuredClone(row));
    return rows;
  }
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (key !== 'tokens' && object(after) && (before === undefined || object(before))) {
    const out = object(disk) ? structuredClone(disk) : {};
    for (const field of new Set([...Object.keys(before ?? {}), ...Object.keys(after)])) {
      if (isDeepStrictEqual(before?.[field], after[field])) continue;
      if (!Object.hasOwn(after, field)) delete out[field];
      else out[field] = mergeStateChanges(before?.[field], after[field], out[field], field);
    }
    return out;
  }
  return structuredClone(after);
}

/**
 * Normalize an env/header payload into a flat string→string map.
 * Accepts the current object form plus the legacy `[{ name, value }]` list
 * (older plugin versions wrote that) and `[{ key, value }]`. Entries without a
 * usable name are dropped; values are coerced to strings.
 */
export function normalizeEnvPairs(value) {
  if (Array.isArray(value)) {
    const out = {};
    for (const entry of value) {
      if (!entry || typeof entry !== 'object') continue;
      const name = entry.name ?? entry.key;
      if (typeof name !== 'string' || !name) continue;
      out[name] = String(entry.value ?? '');
    }
    return out;
  }
  if (value && typeof value === 'object') return value;
  return {};
}

/**
 * One-time migration for a state file written by an older plugin version.
 * - `id`: every runtime lookup (live status, `/servers/:id/*` routes) is keyed
 *   by it. Configs from ≤0.1.x have no `id` at all, so all servers share one
 *   live-status slot (errors cross over) and every id-addressed API 404s.
 * - `env`/`headers`/`headerEnv`: legacy `[{ name, value }]` arrays are spread
 *   into the child environment as numeric keys, silently losing every value.
 * @returns whether anything changed (the caller then persists the state).
 */
export function migrateLoadedState(state, makeId = () => b64url(randomBytes(8))) {
  let changed = false;
  const ids = new Set();
  for (const server of Array.isArray(state?.servers) ? state.servers : []) {
    if (!server || typeof server !== 'object') continue;
    if (typeof server.id !== 'string' || !server.id || ids.has(server.id)) {
      server.id = makeId();
      changed = true;
    }
    ids.add(server.id);
    for (const key of ['env', 'headers', 'headerEnv']) {
      if (Array.isArray(server[key])) {
        server[key] = normalizeEnvPairs(server[key]);
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Build the single command line handed to `cmd.exe /d /s /c` for a
 * `.cmd`/`.bat` stdio server on Windows.
 *
 * cmd.exe has no escape for a double quote inside a quoted argument, and `%`
 * expands before the token is parsed, so neither can be made literal: a token
 * carrying one is rejected instead of half-escaped (the previous `\"` escaping
 * was a shell-injection bypass). Every other metacharacter is inert once the
 * token is wrapped in the double quotes added here.
 */
export function buildWindowsCmdLine(command, args = []) {
  const tokens = [String(command), ...args.map(String)];
  for (const token of tokens) {
    if (/["%\r\n\0]/.test(token)) {
      throw new Error(`cannot pass ${JSON.stringify(token)} to a .cmd/.bat server: cmd.exe cannot treat " or % literally; point "command" at an executable instead of a shell shim`);
    }
  }
  return tokens.map((token) => (/[\s&|<>^()]/.test(token) ? `"${token}"` : token)).join(' ');
}

/**
 * Whether a Windows stdio command has to go through `cmd.exe`. `.cmd`/`.bat`
 * files are scripts, not executable images, so CreateProcess cannot start them
 * directly. A bare name is resolved the way cmd resolves it — PATH directories
 * in order, PATHEXT entries within each — so an `.exe` (spawn directly) is
 * distinguished from an `.cmd` shim (needs cmd). An explicit path with no
 * extension is left to CreateProcess, which only ever appends `.exe`.
 */
export function windowsNeedsShell(command, {
  pathEnv = process.env.PATH ?? '',
  pathext = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
  pathDelimiter = delimiter,
  fileExists = existsSync,
} = {}) {
  const ext = extname(command).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') return true;
  if (ext !== '' || /[\\/]/.test(command)) return false;
  const extensions = pathext.split(';').map((entry) => entry.trim()).filter(Boolean);
  for (const entry of pathEnv.split(pathDelimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const candidate of extensions) {
      if (!fileExists(join(dir, command + candidate))) continue;
      const found = candidate.toLowerCase();
      return found === '.cmd' || found === '.bat';
    }
  }
  return false;
}

/**
 * The spawn spec for a `.cmd`/`.bat` server. The line is wrapped in one pair of
 * quotes — the shape `cmd.exe /s` unwraps — and the spawn call must pass
 * `windowsVerbatimArguments: true` so Node does not re-quote it (its own
 * quoting escapes `"` as `\"`, which cmd does not understand).
 */
export function windowsShellSpec(command, args = []) {
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${buildWindowsCmdLine(command, args)}"`],
    verbatim: true,
  };
}

function windowsSpawnSpec(server) {
  const command = String(server.command);
  const args = (server.args ?? []).map(String);
  return windowsNeedsShell(command) ? windowsShellSpec(command, args) : { command, args };
}

// Raster formats supported by the DSH durable attachment vocabulary (same
// allow-list as @deepseek-ai/dsh-mcp-client).
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function containsImage(content) {
  return Array.isArray(content) && content.some((value) => isRecord(value) && value.type === 'image');
}

function imageDiagnostic(block, reason) {
  const mediaType = block?.mimeType ?? 'unknown media type';
  return `[image unavailable: ${mediaType}; ${reason}; raw image data remains available to programmatic callers]`;
}

function isDshImageAttachment(attachment) {
  return isRecord(attachment)
    && attachment.attachmentId != null
    && attachment.mediaType != null
    && attachment.bytes != null;
}

/**
 * Project untrusted MCP content blocks into DSH ContentBlocks.
 * Text blocks are preserved; image blocks are handed to `image` (default: a
 * text placeholder so DSH never sees `{type:'image', data}` without attachment).
 */
export function projectMcpContent(mcpContent, image = (block) => ({
  type: 'text',
  text: imageDiagnostic(block, 'this result was not admitted to durable model context'),
})) {
  const projected = [];
  for (const [index, value] of (Array.isArray(mcpContent) ? mcpContent : []).entries()) {
    if (!isRecord(value)) {
      projected.push({ type: 'text', text: '[unsupported MCP content block: expected an object]' });
      continue;
    }
    switch (value.type) {
      case 'text':
        if (value.text !== undefined) projected.push({ type: 'text', text: value.text });
        break;
      case 'image':
        projected.push(image(value, index));
        break;
      case 'resource_link':
        if (value.name === undefined || value.uri === undefined) {
          projected.push({ type: 'text', text: '[resource link unavailable: the MCP block is missing its name or URI]' });
        } else {
          projected.push({ type: 'text', text: `Resource link: ${value.name} (${value.uri})` });
        }
        break;
      case 'audio':
        projected.push({ type: 'text', text: `[audio result unsupported: ${value.mimeType ?? 'unknown media type'}; raw audio data remains available to programmatic callers]` });
        break;
      case 'resource':
        projected.push({ type: 'text', text: '[embedded resource unsupported; raw resource data remains available to programmatic callers]' });
        break;
      default:
        projected.push({ type: 'text', text: `[unsupported MCP content type: ${value.type}]` });
    }
  }
  return projected.length > 0 ? projected : [{ type: 'text', text: '' }];
}

/** Native `output.render` for MCP tools: text-first, never a bare MCP image. */
export function renderMcpResult(_args, value) {
  if (Array.isArray(value?.content) && value.content.length > 0) return projectMcpContent(value.content);
  return [{ type: 'text', text: value?.text || '' }];
}

// Concurrency classification for MCP tools (see the block above makeToolDefinition).
// Exported so the verb tables can be unit-tested without a live server.
export const CONCURRENCY_READ_VERBS = new Set([
  'get', 'list', 'search', 'query', 'read', 'fetch', 'describe', 'analyze', 'analyse',
  'decode', 'encode', 'hash', 'parse', 'convert', 'inspect', 'status', 'compare',
  'random', 'echo', 'ping', 'version', 'info', 'poll', 'export', 'templates',
  'history', 'fingerprint', 'endpoints', 'extract', 'issues', 'items', 'snapshot',
  'state', 'args', 'check', 'compress', 'decompress', 'intel', 'prompt', 'preview',
]);
export const CONCURRENCY_WRITE_VERBS = new Set([
  'set', 'add', 'remove', 'delete', 'create', 'update', 'clear', 'import',
  'start', 'stop', 'send', 'register', 'unregister', 'annotate', 'write',
  'shutdown', 'kill', 'drop', 'reset', 'enable', 'disable', 'intercept',
  'forge', 'sign', 'crack', 'attack', 'call', 'run', 'execute', 'apply',
  'install', 'load', 'save', 'trigger', 'invoke', 'fuzz', 'race',
  'probe', 'sweep', 'hunt', 'mine', 'discovery',
  'diff',
]);
export const CONCURRENCY_READONLY_EXCEPTIONS = new Set([
  'proxy_intercept_status',
  'analyze_diff',
]);

/**
 * Report the protocol revision the server actually selected. `initialize` is
 * allowed to answer with a different revision than the one requested; logging the
 * mismatch keeps a downgrade visible instead of surfacing later as odd tool errors.
 * Exported for unit testing.
 */
export function protocolVersionNotice(serverName, initResult, requested = MCP_PROTOCOL_VERSION) {
  const negotiated = initResult?.protocolVersion;
  if (typeof negotiated !== 'string' || !negotiated) return null;
  if (negotiated === requested) {
    return { level: 'info', message: `mcp-manager: ${serverName} protocol ${negotiated}` };
  }
  return { level: 'warn', message: `mcp-manager: ${serverName} requested protocol ${requested} but the server selected ${negotiated}` };
}

/** Whether one MCP tool may run concurrently with others. Unknown tools stay serial. */
export function isToolConcurrencySafe(toolName) {
  const raw = String(toolName ?? '').toLowerCase();
  if (!raw) return false;
  if (CONCURRENCY_READONLY_EXCEPTIONS.has(raw)) return true;
  const words = raw.split(/[_\-.]/).filter(Boolean);
  if (words.length === 0) return false;
  if (words.some((word) => CONCURRENCY_WRITE_VERBS.has(word))) return false;
  if (words.some((word) => CONCURRENCY_READ_VERBS.has(word))) return true;
  return false;
}

/**
 * Native `output.render` for `mcp_execute_tool`. Inner tools should already
 * have projected images; still refuse a bare MCP image so a nested buggy
 * result cannot poison session history.
 */
export function renderBrokerExecuteResult(_args, value) {
  const content = Array.isArray(value?.content) ? value.content : [];
  if (content.length === 0) return [{ type: 'text', text: 'MCP tool completed with no output.' }];
  return content.map((block) => {
    if (isRecord(block) && block.type === 'image' && !isDshImageAttachment(block.attachment)) {
      return { type: 'text', text: imageDiagnostic(block, 'raw MCP image data was not projected to a DSH attachment') };
    }
    return block;
  });
}

// ---------- zero-dependency lexical tool search ----------
//
// `mcp_search_tools` is deliberately lexical: NFKC normalization, a small English
// stemmer, CJK unigram/bigram tokenization, a built-in bilingual alias table,
// BM25 over per-field document sets, and a bounded edit-distance fallback. No
// embedding model, no vector store, no network call. The catalog is small
// enough to index on every call (microseconds), so nothing has to be
// invalidated when a server emits `notifications/tools/list_changed`.

/**
 * Bilingual / abbreviation synonym groups. Only query terms are expanded; the
 * document side keeps its own vocabulary, which is the standard cheap choice.
 */
/**
 * The model-facing tool schemas a scope can see, across registry contracts.
 * DSH <= 0.2.2 exposes `schemas(scope)`; 0.2.3 removed it for `getAll(scope)`,
 * which returns the live definitions. Both project to the same four fields
 * (`projectToolSchema` in either version), so callers get one shape either way.
 */
export function visibleToolSchemas(tools, agent) {
  if (typeof tools?.schemas === 'function') return tools.schemas(agent);
  if (typeof tools?.getAll !== 'function') return [];
  return tools.getAll(agent).map((definition) => ({
    name: definition?.name,
    description: definition?.description,
    parameters: definition?.parameters,
    ...definition?.deferLoading === true ? { deferLoading: true } : {},
  }));
}

/**
 * Whether an agent's tools are reached from inside generated programs (the
 * code/PTC presentation). DSH <= 0.2.2 answers through the executor the agent
 * selects; 0.2.3 dropped executors for a per-scope root registry, where a PTC
 * root lists only its `run_code` transport and bindings stay callable from
 * programs. `run_code` is a reserved name, so a native root never lists it.
 */
export function isCodePresentation(tools, agent) {
  try {
    if (typeof tools?.selectExecutor === 'function') {
      const executor = tools.selectExecutor(agent);
      if (Array.isArray(executor?.sections) && executor.sections.length > 0) return true;
    }
  } catch {}
  try {
    if (typeof tools?.schemas === 'function' || typeof tools?.getAll !== 'function') return false;
    return tools.getAll(agent).some((definition) => definition?.name === 'run_code');
  } catch {
    return false;
  }
}

export const MCP_SEARCH_ALIASES = [
  ['log', 'logs', 'logging', '日志'],
  ['search', 'query', 'find', '查询', '搜索', '检索'],
  ['deploy', 'deployment', 'release', 'publish', '部署', '发布', '上线'],
  ['config', 'configuration', 'settings', '配置', '设置'],
  ['database', 'db', '数据库'],
  ['table', '表格', '表'],
  ['user', 'account', '用户', '账号'],
  ['file', 'files', '文件'],
  ['document', 'doc', 'docs', 'documentation', '文档'],
  ['test', 'tests', 'testing', '测试'],
  ['error', 'errors', 'exception', '错误', '异常'],
  ['image', 'images', 'picture', '图片', '图像'],
  ['message', 'messages', 'msg', '消息'],
  ['task', 'tasks', 'job', '任务'],
  ['workflow', 'pipeline', '流程', '工作流'],
  ['monitor', 'monitoring', '监控'],
  ['metric', 'metrics', '指标'],
  ['cluster', '集群'],
  ['namespace', 'ns', '命名空间'],
  ['container', 'pod', '容器'],
  ['repo', 'repository', '仓库'],
  ['branch', '分支'],
  ['commit', '提交'],
  ['build', 'compile', '构建', '编译'],
  ['permission', 'permissions', 'auth', 'authorization', '权限', '认证', '鉴权'],
  ['domain', 'dns', '域名', '解析'],
  ['key', 'token', 'secret', '密钥', '令牌'],
  ['mail', 'email', '邮件'],
  ['calendar', 'schedule', '日历', '日程'],
  ['meeting', '会议'],
  ['create', 'add', 'new', '创建', '新增'],
  ['update', 'edit', 'modify', '更新', '修改'],
  ['delete', 'remove', '删除'],
  ['list', '列表'],
  ['get', 'fetch', 'read', '获取', '读取'],
  ['status', '状态'],
  ['name', '名称'],
  ['time', 'datetime', '时间'],
];

const SEARCH_LIMIT_DEFAULT = 10;
const SEARCH_LIMIT_MIN = 1;
const SEARCH_LIMIT_MAX = 50;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const SEARCH_FIELD_ORDER = ['tool', 'server', 'description'];
const SEARCH_FIELD_WEIGHTS = { tool: 3, server: 2, description: 1 };
const ALIAS_TERM_WEIGHT = 0.5;
const FUZZY_TERM_WEIGHT = 0.6;
const EXACT_NAME_BONUS = 3;
const EXACT_TOKEN_BONUS = 2;
const MIN_FUZZY_TOKEN_LENGTH = 5;
const MAX_FUZZY_CANDIDATES_PER_TERM = 5;

const SEARCH_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'for', 'and', 'or', 'is', 'are', 'be',
  'in', 'on', 'with', 'by', 'at', 'from', 'as', 'it', 'this', 'that',
]);

const CJK_TOKEN_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;

/** NFKC + lowercase, used for the exact-name bonus and by callers. */
export function normalizeSearchText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase();
}

/** Conservative English stemmer; long words only, so short words stay intact. */
export function stemSearchToken(token) {
  const value = String(token ?? '').toLowerCase();
  if (!/^[a-z][a-z0-9]*$/.test(value)) return value;
  if (value.length >= 5 && value.endsWith('ies')) return value.slice(0, -3) + 'y';
  if (value.length >= 5 && value.endsWith('ing')) {
    const base = value.slice(0, -3);
    return base.length >= 3 ? base : value;
  }
  if (value.length >= 5 && value.endsWith('ed')) {
    const base = value.slice(0, -2);
    return base.length >= 3 ? base : value;
  }
  if (value.length >= 4 && value.endsWith('s') && !value.endsWith('ss') && !value.endsWith('us')) {
    return value.slice(0, -1);
  }
  return value;
}

function pushCjkTokens(tokens, part) {
  const chars = [...part];
  if (chars.length === 1) {
    tokens.push(chars[0]);
    return;
  }
  for (const char of chars) tokens.push(char);
  for (let index = 0; index + 1 < chars.length; index += 1) tokens.push(chars[index] + chars[index + 1]);
}

/**
 * Split text into search tokens: camelCase boundaries, punctuation separators,
 * CJK unigrams + bigrams, and surface + stem forms of Latin words. Stopwords
 * are dropped only when something else remains, so a stopword-only query still
 * searches instead of silently browsing.
 */
export function tokenizeSearchText(text) {
  const raw = String(text ?? '').normalize('NFKC').trim();
  if (raw === '') return [];
  const camelSplit = raw.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2');
  const parts = camelSplit.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const tokens = [];
  for (const part of parts) {
    if (CJK_TOKEN_RE.test(part)) {
      pushCjkTokens(tokens, part);
      continue;
    }
    tokens.push(part);
    const stem = stemSearchToken(part);
    if (stem !== part && stem !== '') tokens.push(stem);
  }
  if (tokens.length === 0) return [];
  const filtered = tokens.filter((token) => !SEARCH_STOPWORDS.has(token));
  return filtered.length > 0 ? filtered : tokens;
}

function buildAliasIndex(aliasGroups) {
  const index = new Map();
  const link = (from, members) => {
    const aliases = index.get(from) ?? new Set();
    for (const member of members) if (member !== from) aliases.add(member);
    index.set(from, aliases);
  };
  for (const group of aliasGroups) {
    const members = [...new Set(group.map((member) => String(member).toLowerCase()))];
    for (const member of members) {
      link(member, members);
      const stem = stemSearchToken(member);
      if (stem !== member && stem !== '') link(stem, members);
    }
  }
  return index;
}

const SEARCH_ALIAS_INDEX = buildAliasIndex(MCP_SEARCH_ALIASES);

/** Expand query tokens with alias groups; the original term always wins. */
export function expandSearchTerms(tokens) {
  const weights = new Map();
  const add = (term, weight) => {
    if (!term) return;
    const previous = weights.get(term);
    if (previous === undefined || weight > previous) weights.set(term, weight);
  };
  const list = Array.isArray(tokens) ? tokens : [];
  for (const token of list) add(token, 1);
  for (const token of list) {
    const aliases = SEARCH_ALIAS_INDEX.get(token) ?? SEARCH_ALIAS_INDEX.get(stemSearchToken(token));
    if (!aliases) continue;
    for (const alias of aliases) {
      add(alias, ALIAS_TERM_WEIGHT);
      const stem = stemSearchToken(alias);
      if (stem !== alias) add(stem, ALIAS_TERM_WEIGHT);
    }
  }
  return [...weights.entries()].map(([term, weight]) => ({ term, weight }));
}

function searchTermFrequency(tokens) {
  const frequency = new Map();
  for (const token of tokens) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  return frequency;
}

function compareSearchText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function clampSearchLimit(value) {
  const requested = Number.isInteger(value) ? value : SEARCH_LIMIT_DEFAULT;
  return Math.max(SEARCH_LIMIT_MIN, Math.min(SEARCH_LIMIT_MAX, requested));
}

function buildSearchIndex(entries) {
  const documents = entries.map((entry) => {
    const fields = {};
    for (const field of SEARCH_FIELD_ORDER) {
      const tokens = tokenizeSearchText(entry[field] ?? '');
      fields[field] = { tf: searchTermFrequency(tokens), length: tokens.length, tokens: new Set(tokens) };
    }
    return { entry, fields };
  });
  const stats = {};
  const vocabulary = new Set();
  for (const field of SEARCH_FIELD_ORDER) {
    const df = new Map();
    let totalLength = 0;
    for (const document of documents) {
      totalLength += document.fields[field].length;
      for (const token of document.fields[field].tf.keys()) {
        df.set(token, (df.get(token) ?? 0) + 1);
        vocabulary.add(token);
      }
    }
    stats[field] = { df, avgLength: documents.length > 0 ? totalLength / documents.length : 0 };
  }
  return { documents, stats, vocabulary };
}

function bm25TermScore(field, term, stats, documentCount) {
  const documentFrequency = stats.df.get(term) ?? 0;
  if (documentFrequency === 0) return 0;
  const termFrequency = field.tf.get(term) ?? 0;
  if (termFrequency === 0) return 0;
  const idf = Math.log(1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
  const lengthRatio = stats.avgLength > 0 ? field.length / stats.avgLength : 1;
  const denominator = termFrequency + BM25_K1 * (1 - BM25_B + BM25_B * lengthRatio);
  return (idf * termFrequency * (BM25_K1 + 1)) / denominator;
}

function boundedEditDistance(left, right, maxDistance) {
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > maxDistance) return maxDistance + 1;
  let previous = new Array(right.length + 1);
  let current = new Array(right.length + 1);
  for (let index = 0; index <= right.length; index += 1) previous[index] = index;
  for (let row = 1; row <= left.length; row += 1) {
    current[0] = row;
    let rowMinimum = row;
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      current[column] = Math.min(previous[column] + 1, current[column - 1] + 1, previous[column - 1] + cost);
      if (current[column] < rowMinimum) rowMinimum = current[column];
    }
    if (rowMinimum > maxDistance) return maxDistance + 1;
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[right.length];
}

function fuzzySearchTerms(term, vocabulary) {
  if (term.length < MIN_FUZZY_TOKEN_LENGTH) return [];
  const maxDistance = term.length >= 8 ? 2 : 1;
  const candidates = [];
  for (const candidate of vocabulary) {
    if (candidate === term) continue;
    if (Math.abs(candidate.length - term.length) > maxDistance) continue;
    if (boundedEditDistance(term, candidate, maxDistance) <= maxDistance) candidates.push(candidate);
  }
  candidates.sort();
  return candidates.slice(0, MAX_FUZZY_CANDIDATES_PER_TERM);
}

function toSearchMatch(entry, score) {
  return {
    name: String(entry.name ?? ''),
    server: String(entry.server ?? ''),
    tool: String(entry.tool ?? ''),
    description: String(entry.description ?? '').slice(0, 300),
    score,
  };
}

/**
 * Rank one catalog snapshot against a lexical query. Pure: no `ctx`, no I/O, no
 * clock. Returns `{ query, total, matches }` where `total` is the number of
 * results before `limit` truncation.
 */
export function searchToolEntries(entries, options = {}) {
  const catalog = Array.isArray(entries) ? entries : [];
  const query = typeof options.query === 'string' ? options.query.trim() : '';
  const serverFilter = typeof options.server === 'string' ? options.server.trim().toLowerCase() : '';
  const limit = clampSearchLimit(options.limit);
  const filtered = serverFilter === ''
    ? catalog.slice()
    : catalog.filter((entry) => String(entry.server ?? '').toLowerCase() === serverFilter);

  if (query === '') {
    const browse = filtered
      .map((entry) => ({ entry, server: String(entry.server ?? ''), name: String(entry.name ?? '') }))
      .sort((left, right) => compareSearchText(left.server, right.server) || compareSearchText(left.name, right.name))
      .slice(0, limit)
      .map((item) => toSearchMatch(item.entry, 0));
    return { query: '', total: filtered.length, matches: browse };
  }

  const tokens = tokenizeSearchText(query);
  if (tokens.length === 0) return { query, total: 0, matches: [] };

  const index = buildSearchIndex(filtered);
  const terms = expandSearchTerms(tokens);
  for (const term of [...terms]) {
    if (index.vocabulary.has(term.term)) continue;
    for (const candidate of fuzzySearchTerms(term.term, index.vocabulary)) {
      terms.push({ term: candidate, weight: term.weight * FUZZY_TERM_WEIGHT });
    }
  }

  const exactQuery = normalizeSearchText(query);
  const queryTokens = new Set(tokens);
  const scored = [];
  for (const document of index.documents) {
    let score = 0;
    for (const term of terms) {
      for (const field of SEARCH_FIELD_ORDER) {
        const fieldScore = bm25TermScore(document.fields[field], term.term, index.stats[field], filtered.length);
        if (fieldScore > 0) score += fieldScore * SEARCH_FIELD_WEIGHTS[field] * term.weight;
      }
    }
    const toolName = String(document.entry.tool ?? '').toLowerCase();
    const publicName = String(document.entry.server ?? '').toLowerCase() + '__' + toolName;
    if (exactQuery !== '' && (toolName.includes(exactQuery) || publicName.includes(exactQuery))) {
      score += EXACT_NAME_BONUS;
    }
    for (const token of queryTokens) {
      if (document.fields.tool.tokens.has(token)) {
        score += EXACT_TOKEN_BONUS;
        break;
      }
    }
    if (score <= 0) continue;
    scored.push({ entry: document.entry, score: Math.round(score * 100) });
  }
  scored.sort((left, right) => right.score - left.score
    || compareSearchText(String(left.entry.server ?? ''), String(right.entry.server ?? ''))
    || compareSearchText(String(left.entry.name ?? ''), String(right.entry.name ?? '')));
  return {
    query,
    total: scored.length,
    matches: scored.slice(0, limit).map((item) => toSearchMatch(item.entry, item.score)),
  };
}

function decodeImage(block) {
  if (block.mimeType === undefined || !IMAGE_MEDIA_TYPES.has(block.mimeType)) {
    throw new Error('the declared media type is not PNG, JPEG, WebP, or GIF');
  }
  if (block.data === undefined || !CANONICAL_BASE64.test(block.data)) {
    throw new Error('the image data is not canonical base64');
  }
  const data = Buffer.from(block.data, 'base64');
  if (data.toString('base64') !== block.data) {
    throw new Error('the image data is not canonical base64');
  }
  return { data, mediaType: block.mimeType };
}

function ctxGet(ctx, name) {
  if (ctx == null) return undefined;
  if (typeof ctx.get === 'function') return ctx.get(name);
  return ctx[name];
}

async function resolveImageAdmission(ctx, exec) {
  const attachments = ctxGet(ctx, 'attachments');
  if (attachments === undefined) throw new Error('no attachment store is mounted');
  const routed = exec?.agent?.session?.requestHeader?.()?.config;
  const provider = routed?.provider ?? exec?.agent?.options?.provider;
  const model = routed?.model ?? exec?.agent?.options?.model;
  const llm = ctxGet(ctx, 'llm');
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new Error('the current model route could not be resolved');
  }
  let info;
  try {
    info = await llm.resolveModelInfo(provider, model, exec.signal);
  } catch {
    throw new Error('the current model route could not be verified');
  }
  if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
    throw new Error(`model "${model}" does not declare image input`);
  }
  if (exec.signal?.aborted) throw new Error('the tool call was canceled before image storage');
  return attachments;
}

async function saveDecodedImages(attachments, decoded) {
  if (typeof attachments.saveImages === 'function') return attachments.saveImages(decoded);
  const refs = [];
  for (const item of decoded) refs.push(await attachments.saveImage(item));
  return refs;
}

async function prepareImageProjection(ctx, exec, content) {
  const decoded = [];
  const validationErrors = new Map();
  const imageIndexes = [];
  for (const [index, value] of content.entries()) {
    if (!isRecord(value) || value.type !== 'image') continue;
    imageIndexes.push(index);
    try {
      decoded.push(decodeImage(value));
    } catch (error) {
      validationErrors.set(index, error?.message ?? String(error));
    }
  }
  if (validationErrors.size > 0) {
    return projectMcpContent(content, (block, index) => ({
      type: 'text',
      text: imageDiagnostic(block, validationErrors.get(index) ?? 'another image in the same result was invalid'),
    }));
  }

  let attachments;
  try {
    attachments = await resolveImageAdmission(ctx, exec);
  } catch (error) {
    const reason = error?.message ?? String(error);
    return projectMcpContent(content, (block) => ({ type: 'text', text: imageDiagnostic(block, reason) }));
  }

  try {
    const refs = await saveDecodedImages(attachments, decoded);
    const byIndex = new Map(imageIndexes.map((index, offset) => [index, refs[offset]]));
    return projectMcpContent(content, (block, index) => {
      const attachment = byIndex.get(index);
      if (!isDshImageAttachment(attachment)) {
        return { type: 'text', text: imageDiagnostic(block, 'durable image storage rejected the result') };
      }
      return { type: 'image', attachment };
    });
  } catch (error) {
    const admission = error && typeof error === 'object' && (error.name === 'AttachmentError' || typeof error.code === 'string');
    const reason = admission
      ? `image admission rejected the result: ${error.message}`
      : 'durable image storage rejected the result';
    return projectMcpContent(content, (block) => ({ type: 'text', text: imageDiagnostic(block, reason) }));
  }
}

/**
 * Generation-local image projection for one MCP tool, matching the official
 * dsh-mcp-client contract: execute stages a projection; finalizeContent
 * installs it only when the registry's post-execute result is unchanged.
 */
export function mcpImageProjectionHandlers(ctx, toolName) {
  const projections = new WeakMap();
  return {
    async prepare(value, exec, args) {
      const content = Array.isArray(value?.content) ? value.content : [];
      if (!exec || !containsImage(content)) return;
      const fallback = renderMcpResult(args, value);
      const projected = await prepareImageProjection(ctx, exec, content);
      projections.set(exec, { value, fallback, content: projected });
    },
    finalizeContent(exec, result) {
      const projection = projections.get(exec);
      if (projection === undefined) return undefined;
      projections.delete(exec);
      if (result.isError) return undefined;
      if (!isDeepStrictEqual(result.value, projection.value)) return undefined;
      if (!isDeepStrictEqual(result.content, projection.fallback)) return undefined;
      return projection.content;
    },
  };
}

/**
 * Resolve the Agent handed to an agent-setup callback.
 *
 * Older harness builds call `setup(agentCtx)` and expose the Agent through an
 * `agent` accessor declared on the context. Newer builds (0.1.5-rc.*) dropped
 * that accessor and pass the Agent as the second argument instead, so reading
 * `agentCtx.agent` there throws "cannot get property \"agent\" without inject"
 * and used to fail every session create/resume. Prefer the explicit argument,
 * fall back to the guarded accessor, and never throw: workspace scoping is
 * best-effort and must not break session creation.
 */
export function resolveSetupAgent(agentCtx, agent) {
  if (agent !== undefined && agent !== null) return agent;
  if (agentCtx === null || typeof agentCtx !== 'object') return undefined;
  try {
    if ('agent' in agentCtx) return agentCtx.agent;
  } catch {
    // A context whose `agent` accessor exists but refuses to resolve: no agent.
  }
  return undefined;
}

export const inject = ['tools'];

export function normalizeTimeout(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const timeout = Number(value);
  return Number.isFinite(timeout) && timeout >= 1000 ? Math.floor(timeout) : undefined;
}

export function resolveToolCallTimeout(server, config = {}) {
  return normalizeTimeout(server.timeout) ?? normalizeTimeout(config.toolCallTimeoutMs) ?? 60000;
}

function applyTimeout(server, value) {
  const timeout = normalizeTimeout(value);
  if (timeout === undefined) delete server.timeout;
  else server.timeout = timeout;
}

// Node clamps delays above 2^31-1 to 1ms; chain bounded timers instead.
export function rpcTimeout(callback, timeoutMs) {
  let timer;
  let unref = false;
  const schedule = () => {
    const delay = Math.min(timeoutMs, 2147483647);
    timeoutMs -= delay;
    timer = setTimeout(timeoutMs > 0 ? schedule : callback, delay);
    if (unref) timer.unref?.();
  };
  schedule();
  return {
    cancel() { clearTimeout(timer); },
    unref() { unref = true; timer.unref?.(); },
  };
}

export function apply(ctx, config = {}) {
  const state = loadState();
  let savedSnapshot = structuredClone(state);
  async function saveState(_state, { locked = false } = {}) {
    const before = savedSnapshot;
    const after = structuredClone(state);
    // Capture intent before waiting, so a queued config write cannot undo a
    // refresh completed while it was waiting for the same file lock.
    savedSnapshot = after;
    let release;
    try {
      if (!locked) release = await acquireStateLock();
      const fresh = loadState();
      writeStateAtomically(mergeStateChanges(before, after, fresh));
    } catch (error) {
      if (savedSnapshot === after) savedSnapshot = before;
      throw error;
    } finally { release?.(); }
  }
  // Per-workspace OAuth client registrations + tokens (keyed by canonical
  // workspace path + server name); secrets live in the same sensitive state
  // file as the global servers, never in the declarative mcp.json.
  if (!state.workspaceTokens) state.workspaceTokens = {};
  if (state.onDemandToolInjection !== true) state.onDemandToolInjection = false;

  // One-time migration for configs written by older plugin versions: assign the
  // missing per-server `id` (otherwise every id-addressed API 404s and all
  // live status/errors share one key) and normalize legacy env/header arrays.
  // Persist immediately so the ids stay stable across restarts.
  if (migrateLoadedState(state)) {
    ctx.logger.warn('mcp-manager: migrated legacy state file (assigned missing server ids and/or normalized env/header pairs)');
    try {
      const release = pendingStateLocks === 0 ? tryStateLock() : null;
      if (release) {
        try {
          writeStateAtomically(mergeStateChanges(savedSnapshot, state, loadState()));
          savedSnapshot = structuredClone(state);
        } finally { release(); }
      } else {
        void saveState(state).catch(error => ctx.logger.error(`mcp-manager: could not persist migrated state: ${error.message}`));
      }
    } catch (error) {
      ctx.logger.error(`mcp-manager: could not persist the migrated state file: ${error?.message ?? error}`);
    }
  }

  // One-time migration (≤0.3.0 → 0.4.0): static-token servers used to store
  // the plaintext bearer token at `staticToken`. The new model reads the token
  // from the environment variable named by `tokenEnv`. `accessToken` keeps the
  // legacy `staticToken` as a fallback so existing configs keep working with no
  // user action; the value is dropped once the server is re-saved with an env
  // var name (see the PUT handler). Warn so the user knows to migrate.
  for (const server of state.servers ?? []) {
    if (server.authMode === 'static' && !server.tokenEnv && typeof server.staticToken === 'string' && server.staticToken) {
      ctx.logger.warn(`mcp-manager: ${server.name} uses a legacy plaintext static token; re-save it with an env var name in Settings → MCP (it keeps working until then)`);
    }
  }

  // A local server pointed at the discard port (127.0.0.1:9) or a reserved
  // `.invalid` host is a test fixture, not something anyone typed on purpose.
  // Before tests pinned USERPROFILE, running the suite on Windows wrote its stub
  // servers into the developer's real state file, where they showed up as a
  // permanent red "error" row with no hint of where they came from. Name it.
  for (const server of state.servers ?? []) {
    if (server.type !== 'http' || typeof server.url !== 'string') continue;
    let host;
    let port;
    try {
      const parsed = new URL(server.url);
      host = parsed.hostname;
      port = parsed.port;
    } catch {
      continue;
    }
    if (port === '9' || host.endsWith('.invalid')) {
      ctx.logger.warn(`mcp-manager: ${server.name} points at ${server.url}, which looks like leftover test data (the discard port or a reserved .invalid host) — remove it in Settings → MCP unless you meant to keep it`);
    }
  }

  // serverId -> live connection { sessionId, tools: Map<raw, disposer>, status, error, toolCount }
  const live = new Map();
  let pluginDisposed = false;
  // serverId -> pending OAuth flow { state, verifier }
  const pending = new Map();

  // ---- workspace isolation state ----
  // globalServerName -> Set<currently-registered global tool names>. Only these
  // names may be denied via tools.restrict() (restrict rejects unknown names).
  const globalToolsByServer = new Map();
  // canonicalWorkspacePath -> workspace record { path, rawPath, servers: Map<name, wsConn>, agents: Set<agent>, exclude, watcher, error }
  const workspaces = new Map();
  // agent -> { wsPath, disposers: Map<serverName, Array<disposer>>, restrictDisposer }
  const agentScopeState = new Map();
  // canonicalWorkspacePath -> Promise, serializing rescan passes per workspace.
  const workspaceRescans = new Map();

  function publicName(serverName, raw) {
    const joined = `mcp__${serverName}__${raw}`;
    const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_');
    if (normalized.length <= 64) return normalized;
    const hash = createHash('sha256').update(`${serverName}\0${raw}`).digest('hex').slice(0, 12);
    return `${normalized.slice(0, 64 - 13)}_${hash}`;
  }

  async function httpPostJson(url, headers, body, timeoutMs = 60000) {
    const ctrl = new AbortController();
    const timer = rpcTimeout(() => ctrl.abort(new Error(`MCP request timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify(body),
        signal: ctrl.signal,
        redirect: 'manual',
      });
      const text = await resp.text();
      return { status: resp.status, headers: resp.headers, text };
    } finally {
      timer.cancel();
    }
  }

  // OAuth token endpoints speak application/x-www-form-urlencoded (RFC 6749).
  async function httpPostForm(url, headers, form, timeoutMs = 60000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...headers },
        body: new URLSearchParams(form).toString(),
        signal: ctrl.signal,
        redirect: 'manual',
      });
      const text = await resp.text();
      return { status: resp.status, headers: resp.headers, text };
    } finally {
      clearTimeout(timer);
    }
  }

  function parseBody(resp) {
    try { return JSON.parse(resp.text); } catch { return null; }
  }

  // The issuer is the authorization server once discovery has identified one;
  // otherwise the MCP endpoint's own origin. Deliberately pure (no I/O):
  // callers compare issuers across a config edit to decide whether cached OAuth
  // state is still valid.
  function issuerOf(server) {
    if (server.oauth?.authorizationServer) return String(server.oauth.authorizationServer).replace(/\/$/, '');
    if (server.oauth?.issuer) return server.oauth.issuer.replace(/\/$/, '');
    return new URL(server.url).origin;
  }

  // RFC 8414 inserts the issuer's path *before* the well-known segment:
  //   https://github.com/login/oauth
  //     -> https://github.com/.well-known/oauth-authorization-server/login/oauth
  // That is the form GitHub (and most multi-tenant issuers) actually serve; the
  // naive `${issuer}/.well-known/...` form is probed too, for compatibility.
  function wellKnownUrl(issuer, segment) {
    const u = new URL(issuer);
    const path = u.pathname.replace(/\/$/, '');
    return `${u.origin}/.well-known/${segment}${path}`;
  }

  // Per-server attempt log: an in-memory ring buffer explaining *why* a
  // connection or handshake failed. Deliberately not persisted — the durable
  // record stays `ctx.logger`, and a log file would add a new secret-at-rest
  // surface. Redaction happens on write, never on render.
  const attemptLogs = new Map();
  const ATTEMPT_LOG_MAX = 20;

  // Redact the *whole* value before truncating it: a JSON credential cut at the
  // truncation point loses its closing quote, so `redactDetail(text.slice(0,
  // n))` cannot match and would store a prefix of the secret.
  function redactDetail(value) {
    return String(value ?? '')
      .replace(/([?&](?:code|state|client_secret|access_token|refresh_token|id_token)=)[^&\s"']*/gi, '$1<redacted>')
      // JSON bodies (`{"client_secret":"…"}`) do not match the `key=value`
      // form below; a provider error body can echo the credential it rejected.
      .replace(/("(?:code|state|client_secret|access_token|refresh_token|id_token|authorization)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"<redacted>"')
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer <redacted>')
      .replace(/\b(authorization|access_token|refresh_token|client_secret|id_token)\b\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^&\s"',]+)/gi, '$1=<redacted>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);
  }

  // Preserve undici's actionable cause while keeping status/log text bounded
  // and using the same secret redaction as the attempt log.
  function describeError(error) {
    const parts = [];
    const seen = new Set();
    for (let current = error; current != null && !seen.has(current) && parts.length < 4; current = current.cause) {
      seen.add(current);
      const message = String(current.message ?? current);
      const code = typeof current.code === 'string' ? current.code : '';
      parts.push(code && !message.includes(code) ? `${message} (${code})` : message);
    }
    return redactDetail(parts.join(': ') || 'unknown error').slice(0, 300);
  }

  function recordAttempt(server, entry) {
    if (!server?.id) return;
    const list = attemptLogs.get(server.id) ?? [];
    list.push({
      at: Date.now(),
      phase: String(entry.phase ?? 'request').slice(0, 32),
      url: redactDetail(entry.url),
      status: Number.isFinite(entry.status) ? entry.status : 0,
      detail: redactDetail(entry.detail),
    });
    if (list.length > ATTEMPT_LOG_MAX) list.splice(0, list.length - ATTEMPT_LOG_MAX);
    attemptLogs.set(server.id, list);
  }

  function readAttempts(serverId) {
    return (attemptLogs.get(serverId) ?? []).slice();
  }

  function clearAttempts(serverId) {
    attemptLogs.delete(serverId);
  }

  async function fetchJson(url, timeoutMs = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal, redirect: 'follow' });
      const text = await resp.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      return { status: resp.status, ok: resp.ok, json: parsed };
    } finally {
      clearTimeout(timer);
    }
  }

  // Ordered discovery. RFC 9728 protected-resource metadata (advertised by the
  // 401 WWW-Authenticate header, or at its well-known location) names the
  // authorization server; RFC 8414 metadata then describes its endpoints. Only
  // when nothing is discoverable do we guess ${origin}/oauth/* — and that result
  // is tagged so the UI can say the endpoints were guessed, not discovered.
  async function discoverOauthMetadata(server) {
    const endpoint = new URL(server.url);
    const origin = endpoint.origin;
    const path = endpoint.pathname.replace(/\/$/, '');
    const tried = [];

    const probe = async (url, label) => {
      let out = null;
      try {
        out = await fetchJson(url);
      } catch (error) {
        tried.push({ url, status: 0 });
        recordAttempt(server, { phase: 'discovery', url, status: 0, detail: `${label}: ${error?.message ?? error}` });
        return null;
      }
      tried.push({ url, status: out.status });
      if (out.ok && out.json) {
        recordAttempt(server, { phase: 'discovery', url, status: out.status, detail: label });
        return out.json;
      }
      recordAttempt(server, { phase: 'discovery', url, status: out.status, detail: `${label}: HTTP ${out.status}` });
      return null;
    };

    const resourceUrls = [];
    if (server.oauth?.resourceMetadataUrl) resourceUrls.push(server.oauth.resourceMetadataUrl);
    if (path) resourceUrls.push(`${origin}/.well-known/oauth-protected-resource${path}`);
    resourceUrls.push(`${origin}/.well-known/oauth-protected-resource`);

    let resourceUrl = '';
    let resourceMd = null;
    for (const url of resourceUrls) {
      const md = await probe(url, 'protected resource metadata');
      if (Array.isArray(md?.authorization_servers) && md.authorization_servers.length > 0) {
        resourceMd = md;
        resourceUrl = url;
        break;
      }
    }
    const resource = resourceOf(resourceMd);
    if (resourceMd && !resource) {
      recordAttempt(server, { phase: 'discovery', url: resourceUrl, status: 200, detail: 'protected resource metadata carries no usable RFC 8707 resource' });
    }

    const issuers = [];
    for (const issuer of resourceMd?.authorization_servers ?? []) {
      if (typeof issuer === 'string' && issuer.trim()) issuers.push(issuer.trim());
    }
    if (issuers.length === 0) issuers.push(origin);

    const seen = new Set();
    for (const issuer of issuers) {
      const candidates = [];
      for (const candidate of [
        wellKnownUrl(issuer, 'oauth-authorization-server'),
        wellKnownUrl(issuer, 'openid-configuration'),
        `${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`,
      ]) {
        if (!seen.has(candidate)) { seen.add(candidate); candidates.push(candidate); }
      }
      for (const url of candidates) {
        const md = await probe(url, 'authorization server metadata');
        if (md?.authorization_endpoint && md?.token_endpoint) {
          server.oauth = server.oauth ?? {};
          if (resourceUrl) server.oauth.resourceMetadataUrl = resourceUrl;
          server.oauth.authorizationServer = issuer;
          if (resource) server.oauth.resource = resource;
          else delete server.oauth.resource;
          return {
            ...md,
            resource,
            resourceScopes: scopeList(resourceMd?.scopes_supported),
            authorizationServerScopes: scopeList(md.scopes_supported),
            // RFC 8414: which token-endpoint client authentication methods the
            // AS accepts. Dynamic registration must request one of them.
            tokenEndpointAuthMethods: authMethodList(md.token_endpoint_auth_methods_supported),
            source: resourceMd ? 'protected-resource' : 'authorization-server',
            authorizationServer: issuer,
            tried,
          };
        }
      }
    }

    recordAttempt(server, { phase: 'discovery', url: origin, status: 0, detail: 'no metadata found; guessing /oauth/* endpoints' });
    return {
      resourceScopes: scopeList(resourceMd?.scopes_supported),
      authorizationServerScopes: [],
      tokenEndpointAuthMethods: [],
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/register`,
      source: 'fallback',
      authorizationServer: origin,
      tried,
    };
  }

  function callbackFor(origin, serverId) {
    return `${origin}${CALLBACK_PATH}/${serverId}`;
  }

  // A manually configured client id means the user registered an app with the
  // provider themselves; DCR is skipped entirely and the redirect URI must
  // already be whitelisted there.
  function manualClientId(server) {
    return typeof server.clientId === 'string' ? server.clientId.trim() : '';
  }

  // The `client_name` a dynamic registration (RFC 7591) advertises. It is
  // optional because some providers only accept the exact name of a client
  // they registered themselves; the default stays a stable plugin identity and
  // the plugin never substitutes another product's name on its own.
  function defaultClientName(server) {
    return `dsh-mcp-manager-${server.name}`;
  }

  function clientNameOf(server) {
    const configured = typeof server.clientName === 'string' ? server.clientName.trim() : '';
    return configured || defaultClientName(server);
  }

  // The client name participates in cached-state invalidation only for a
  // dynamically registered client: a manually configured Client ID never
  // registers, so editing the field must not log that server out.
  function registrationNameKey(server) {
    return manualClientId(server) ? '' : clientNameOf(server);
  }

  // client_secret_post (RFC 6749 §2.3.1). The value comes from the configured
  // environment variable when one is named (that always wins); otherwise it is
  // the `client_secret` a dynamic registration issued for this client (RFC
  // 7591), which lives inside `oauth` in the 0600 state file and is never
  // exposed by a view, an API response or a log.
  // Returns '' for a public client (PKCE alone), and fails by naming the
  // variable when it is configured but unset.
  function clientSecretOf(server) {
    const name = typeof server.clientSecretEnv === 'string' ? server.clientSecretEnv.trim() : '';
    if (name) {
      const value = process.env[name];
      if (!value) throw new Error(`client secret environment variable ${name} is not set`);
      return value;
    }
    // A manual Client ID never registers with this plugin, so a stored
    // registration secret belongs to a different client and must not be replayed
    // with the manual id. A registration that asked for the public-client `none`
    // method is not a confidential client either: presenting a secret would
    // contradict the registered method (a strict AS answers invalid_client), so
    // only a `client_secret_post` registration sends the stored secret.
    if (manualClientId(server)) return '';
    if (server.oauth?.tokenEndpointAuthMethod !== 'client_secret_post') return '';
    return typeof server.oauth?.clientSecret === 'string' ? server.oauth.clientSecret : '';
  }

  // Manual override only: the editor's Scopes field (`server.scope`), or a
  // hand-edited `oauth.scope` in the state file.
  function oauthScopeOf(server) {
    if (typeof server.scope === 'string' && server.scope.trim()) return server.scope.trim();
    return typeof server.oauth?.scope === 'string' ? server.oauth.scope.trim() : '';
  }

  // Scope for the authorization request, in the MCP authorization spec's order
  // (manual override first): the scope named by the server's own
  // WWW-Authenticate challenge, then RFC 9728 `scopes_supported`, then RFC 8414
  // `scopes_supported`. Empty means "send no scope", the pre-0.15 behaviour.
  function baseScope(server, md) {
    const manual = oauthScopeOf(server);
    if (manual) return { scope: manual, source: 'configured' };
    const challenge = cleanScope(server.oauth?.challengeScope);
    if (challenge) return { scope: challenge, source: 'WWW-Authenticate' };
    if (md?.resourceScopes?.length) return { scope: md.resourceScopes.join(' '), source: 'protected-resource metadata' };
    if (md?.authorizationServerScopes?.length) return { scope: md.authorizationServerScopes.join(' '), source: 'authorization-server metadata' };
    return { scope: '', source: 'none' };
  }

  // Step-up: after an insufficient_scope rejection the scopes the server asked
  // for are added on top of the base selection, never substituted for it.
  function effectiveScope(server, md) {
    const base = baseScope(server, md);
    const extra = cleanScope(server.oauth?.insufficientScope?.scope);
    if (!extra) return base;
    const merged = cleanScope(`${base.scope} ${extra}`);
    // An over-long merge is dropped by cleanScope; keep the base selection
    // rather than silently authorizing with no scopes at all.
    if (!merged || merged === base.scope) return base;
    return { scope: merged, source: `${base.source} + insufficient_scope` };
  }

  // Discovery mutates the non-secret cache on `server.oauth`; persist it (only
  // when it actually changed) so the next authorize skips the probing chain.
  function oauthCacheKey(server) {
    return JSON.stringify([
      server.oauth?.resourceMetadataUrl ?? '',
      server.oauth?.authorizationServer ?? '',
      server.oauth?.resource ?? '',
      server.oauth?.challengeScope ?? '',
    ]);
  }

  // RFC 8707 `resource` comes from the RFC 9728 protected-resource document and
  // nowhere else: guessing it (origin, path, or the server URL with a slash
  // stripped) would bind the token to a different audience than the server
  // checks. An unusable value is treated as absent so providers that do not
  // publish one keep working exactly as before.
  function resourceOf(resourceMd) {
    const raw = typeof resourceMd?.resource === 'string' ? resourceMd.resource.trim() : '';
    if (!raw || raw.length > 2048) return '';
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
      if (parsed.username || parsed.password || parsed.hash) return '';
      return raw;
    } catch {
      return '';
    }
  }

  async function discoverAndPersist(server) {
    const before = oauthCacheKey(server);
    const md = await discoverOauthMetadata(server);
    if (oauthCacheKey(server) !== before) await persistServer(server);
    return md;
  }

  // Validate the optional OAuth credential fields shared by the global and
  // workspace editors. Pure (no I/O), so callers can validate before mutating.
  function parseOauthFields(input, current = {}) {
    const clientId = String(input.clientId ?? current.clientId ?? '').trim();
    if (clientId.length > 512) throw new Error('clientId must be at most 512 characters');
    const clientSecretEnv = String(input.clientSecretEnv ?? current.clientSecretEnv ?? '').trim();
    if (clientSecretEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(clientSecretEnv)) {
      throw new Error('clientSecretEnv must be the name of an environment variable (letters, digits, underscore), not the secret itself');
    }
    // The DCR `client_name`. Printable ASCII only: it is sent to a third party
    // as an opaque human-readable label, and control characters would make the
    // registration request malformed.
    const clientName = String(input.clientName ?? current.clientName ?? '').trim();
    if (clientName.length > 128) throw new Error('clientName must be at most 128 characters');
    if (clientName && !/^[\x20-\x7E]+$/.test(clientName)) {
      throw new Error('clientName must be printable ASCII (it is sent as client_name during dynamic client registration)');
    }
    const scope = String(input.scope ?? current.scope ?? '').trim();
    if (scope.length > 512) throw new Error('scope must be at most 512 characters');
    return { clientId, clientSecretEnv, clientName, scope };
  }

  // Copy the optional OAuth client-credential fields onto a server object,
  // dropping keys that are empty so the persisted JSON stays minimal.
  function applyOauthFields(server, fields) {
    if (fields.clientId) server.clientId = fields.clientId; else delete server.clientId;
    if (fields.clientSecretEnv) server.clientSecretEnv = fields.clientSecretEnv; else delete server.clientSecretEnv;
    if (fields.clientName) server.clientName = fields.clientName; else delete server.clientName;
    if (fields.scope) server.scope = fields.scope; else delete server.scope;
  }

  // Register a dynamic OAuth client for this server (RFC 7591), bound to the
  // origin the browser actually uses. Re-registers if the origin changed
  // (e.g. the GUI moved to another port), since redirect_uri must match
  // exactly at exchange time, and if the configured `client_name` changed,
  // since providers may key registration on it.
  async function ensureClientId(server, md, origin) {
    const manual = manualClientId(server);
    if (manual) return manual;
    const redirect = callbackFor(origin, server.id);
    const clientName = clientNameOf(server);
    // A registration made before `oauth.clientName` existed used the default
    // name, so treat a missing record as that default instead of forcing every
    // existing server through a pointless re-registration on upgrade.
    const registeredName = typeof server.oauth?.clientName === 'string' && server.oauth.clientName
      ? server.oauth.clientName
      : defaultClientName(server);
    if (server.oauth?.clientId && server.oauth.redirect === redirect && registeredName === clientName) return server.oauth.clientId;
    // A registration taken under a different client_name or redirect belongs to
    // a client this provider may no longer know about; the tokens it issued
    // cannot be refreshed through the new registration, so they are dropped now
    // rather than failing a refresh later.
    const replacedClient = Boolean(server.oauth?.clientId);
    // SEP-837: OIDC defaults an omitted application_type to web, which can
    // reject a local GUI's HTTP loopback redirect. Classify the callback,
    // not the remote MCP endpoint; remote GUIs remain web clients.
    const callback = new URL(redirect);
    const native = callback.protocol === 'http:' && (callback.hostname === 'localhost'
      || callback.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(callback.hostname));
    const regEndpoint = md.registration_endpoint ?? `${issuerOf(server)}/register`;
    // RFC 7591 §2: ask for a method the authorization server advertises.
    // `client_secret_post` is the only confidential method this plugin
    // implements; without it (including an AS that advertises only
    // client_secret_basic) the public-client default `none` is requested, which
    // is what MCP expects for a PKCE client.
    const authMethods = authMethodList(md?.tokenEndpointAuthMethods);
    const tokenEndpointAuthMethod = authMethods.includes('client_secret_post') ? 'client_secret_post' : 'none';
    const resp = await httpPostJson(regEndpoint, {}, {
      client_name: clientName,
      application_type: native ? 'native' : 'web',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      redirect_uris: [redirect],
    });
    const reg = parseBody(resp);
    const issuedSecret = typeof reg?.client_secret === 'string' && reg.client_secret ? reg.client_secret : '';
    recordAttempt(server, {
      phase: 'register',
      url: regEndpoint,
      status: resp.status,
      detail: reg?.client_id
        ? `dynamic client ${reg.client_id} registered (client_name="${clientName}", token_endpoint_auth_method=${tokenEndpointAuthMethod}${issuedSecret ? ', client_secret issued' : ''})`
        : redactDetail(String(resp.text)).slice(0, 200),
    });
    if (!reg?.client_id) {
      const code = typeof reg?.error === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(reg.error) ? ` (${reg.error})` : '';
      throw new Error(`client registration failed: HTTP ${resp.status}${code} — check the registration attempt log for the provider's error and redirect URI requirements; if dynamic client registration (RFC 7591) is unavailable, set a Client ID registered with the provider, or use a static Bearer token`);
    }
    server.oauth = server.oauth ?? {};
    // A re-registration replaces the previous client, so its secret must not
    // survive: replaying a stale client_secret is an invalid_client error.
    if (issuedSecret) server.oauth.clientSecret = issuedSecret;
    else delete server.oauth.clientSecret;
    if (replacedClient) delete server.oauth.tokens;
    server.oauth.clientName = clientName;
    server.oauth.tokenEndpointAuthMethod = tokenEndpointAuthMethod;
    server.oauth.clientId = reg.client_id;
    server.oauth.redirect = redirect;
    await persistServer(server);
    return reg.client_id;
  }

  // ~/.dsh/mcp-manager.json may be edited by hand while DSH runs. Writes
  // already merge per field against the file on disk (mergeStateChanges), so
  // such edits are never overwritten; this additionally makes the in-memory
  // copy honour hand-edited OAuth knobs before a new authorization starts.
  const EXTERNAL_AUTH_FIELDS = ['scope', 'clientId', 'clientSecretEnv', 'clientName'];
  const EXTERNAL_OAUTH_FIELDS = ['scope'];
  async function adoptExternalAuthEdits(server) {
    if (server.wsPath) return;
    // An in-process save/refresh that is still queued owns the merge base: it
    // captured `savedSnapshot` before its await, and the state file it is about
    // to write is older than the values in memory. Reading disk underneath it
    // would rebase this server's fields back to that older state. Waiting for
    // the queue to drain keeps adoption a read of *settled* state; a write from
    // another process is atomic (rename) and safe to read at any time.
    try { await stateLockTail; } catch {}
    let disk;
    try { disk = (loadState().servers ?? []).find((row) => row?.id === server.id); } catch { return; }
    const saved = savedSnapshot.servers?.find((row) => row?.id === server.id);
    if (!disk || !saved) return;
    const copy = (from, to, base, key) => {
      if (isDeepStrictEqual(from?.[key], base?.[key])) return false;
      if (from?.[key] === undefined) delete to[key]; else to[key] = structuredClone(from[key]);
      if (from?.[key] === undefined) delete base[key]; else base[key] = structuredClone(from[key]);
      return true;
    };
    const changed = [];
    for (const key of EXTERNAL_AUTH_FIELDS) if (copy(disk, server, saved, key)) changed.push(key);
    if (disk.oauth && typeof disk.oauth === 'object') {
      server.oauth = server.oauth ?? {};
      saved.oauth = saved.oauth ?? {};
      for (const key of EXTERNAL_OAUTH_FIELDS) if (copy(disk.oauth, server.oauth, saved.oauth, key)) changed.push(`oauth.${key}`);
    }
    if (changed.length) ctx.logger.info(`mcp-manager: ${server.name} picked up external edits to ${changed.join(', ')}`);
  }

  async function startAuth(server, origin) {
    await adoptExternalAuthEdits(server);
    if (!server.oauth?.resourceMetadataUrl) {
      // The MCP 401 can advertise a protected-resource URL that well-known discovery cannot guess.
      let resp;
      try {
        resp = await httpPostJson(server.url, {}, createInitializePayload());
      } catch (error) {
        recordAttempt(server, { phase: 'discovery', url: server.url, status: 0, detail: `MCP initialize challenge: ${describeError(error)}` });
      }
      if (resp) {
        recordAttempt(server, { phase: 'discovery', url: server.url, status: resp.status, detail: 'MCP initialize challenge' });
        if (resp.status === 401) await captureResourceMetadata(server, resp);
      }
    }
    const md = await discoverAndPersist(server);
    const clientId = await ensureClientId(server, md, origin);
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const csrf = b64url(randomBytes(16));
    pending.set(server.id, { state: csrf, verifier, origin });
    const url = new URL(md.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', callbackFor(origin, server.id));
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', csrf);
    if (md.resource) url.searchParams.set('resource', md.resource);
    const { scope, source: scopeSource } = effectiveScope(server, md);
    if (scope) url.searchParams.set('scope', scope);
    recordAttempt(server, {
      phase: 'authorize',
      url: url.toString(),
      status: 302,
      detail: `redirecting to ${md.authorization_endpoint} (${md.source ?? 'discovered'}); scope=${scope || '—'} (${scopeSource})`,
    });
    setServerAuthStatus(server, 'authorizing');
    return url.toString();
  }

  async function exchangeCode(server, code, origin) {
    const flow = pending.get(server.id);
    if (!flow) throw new Error('no pending authorization for this server');
    pending.delete(server.id);
    const md = await discoverAndPersist(server);
    const clientId = await ensureClientId(server, md, origin);
    const secret = clientSecretOf(server);
    const form = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: callbackFor(origin, server.id),
      client_id: clientId,
      code_verifier: flow.verifier,
    };
    if (md.resource) form.resource = md.resource;
    if (secret) form.client_secret = secret;
    const resp = await httpPostForm(md.token_endpoint, {}, form);
    const tok = parseBody(resp);
    recordAttempt(server, {
      phase: 'token-exchange',
      url: md.token_endpoint,
      status: resp.status,
      // Key names and the granted scope only — never a value. Needed to tell a
      // server that issues no refresh token apart from one whose field we dropped.
      detail: tok?.access_token
        ? `access token issued; keys=${Object.keys(tok).join(',')}; scope=${typeof tok.scope === 'string' ? tok.scope : '—'}`
        : redactDetail(String(resp.text)).slice(0, 200),
    });
    if (!tok?.access_token) throw new Error(`token exchange failed: HTTP ${resp.status} ${redactDetail(String(resp.text)).slice(0, 200)}`);
    server.oauth = server.oauth ?? {};
    server.oauth.tokens = {
      access_token: tok.access_token,
      refresh_token: tok.refresh_token ?? server.oauth.tokens?.refresh_token ?? '',
      expires_at: Date.now() + (tok.expires_in ?? 3600) * 1000 - 60000,
    };
    server.oauth.needsReauth = false;
    server.oauth.lastRefreshAt = Date.now();
    server.oauth.lastRefreshError = '';
    // Granted scope is non-secret and lets an insufficient_scope report say
    // what the token actually carried.
    if (typeof tok.scope === 'string') server.oauth.grantedScope = tok.scope;
    else delete server.oauth.grantedScope;
    delete server.oauth.insufficientScope;
    await persistServer(server);
    unpersistedRefreshes.delete(refreshKey(server));
  }

  // OAuth refresh: one flight per server, one process-wide lock on disk, and a
  // re-read under that lock. The provider rotates the refresh token and treats
  // a second use of the spent one as replay: it revokes the whole token family.
  // Two concurrent 401s, or a second DSH process sharing the same state file,
  // would therefore kill a pair that one of them had just refreshed. Everything
  // below exists to make "refresh" a single operation across callers and
  // processes — never two requests with the same token.
  const refreshInFlight = new Map();
  const unpersistedRefreshes = new Set();
  const oauthHealth = new Map();
  const PERMANENT_REFRESH_ERRORS = new Set([
    'invalid_grant', 'invalid_client', 'invalid_target', 'invalid_scope', 'unauthorized_client',
  ]);

  function refreshKey(server) {
    return server.wsPath ? `ws:${server.wsPath}\0${server.name}` : `id:${server.id}`;
  }

  function healthOf(server) {
    const key = refreshKey(server);
    let entry = oauthHealth.get(key);
    if (!entry) {
      entry = { lastToolOkAt: null };
      oauthHealth.set(key, entry);
    }
    return entry;
  }

  function notifyReauthRequired(server, code) {
    server.oauth = server.oauth ?? {};
    server.oauth.needsReauth = true;
    server.oauth.lastRefreshAt = Date.now();
    server.oauth.lastRefreshError = code;
    setServerAuthStatus(server, 'needs-auth', `re-authorization required (${code})`);
  }

  function persistedOAuthFor(server) {
    try {
      const fresh = loadState();
      if (server.wsPath) {
        const key = workspaceTokenKey(server.wsPath, server.name);
        return fresh?.workspaceTokens?.[key]?.oauth ?? null;
      }
      const found = (fresh.servers ?? []).find((candidate) => candidate.id === server.id);
      return found?.oauth ?? null;
    } catch {
      return null;
    }
  }

  function adoptPersistedOAuth(server) {
    const fresh = persistedOAuthFor(server);
    if (!fresh) return;
    // A newer registration or reauthorization result is authoritative even if
    // its access token has since expired. Never fall back to a spent pair.
    server.oauth = structuredClone(fresh);
    // Adoption is a remote read, not a local edit. Rebase the comparison state
    // or the next unrelated save would write this pair over a later rotation.
    const baseline = structuredClone(savedSnapshot);
    if (server.wsPath) {
      const key = workspaceTokenKey(server.wsPath, server.name);
      baseline.workspaceTokens ??= {};
      baseline.workspaceTokens[key] = { oauth: structuredClone(fresh) };
      state.workspaceTokens[key] = { oauth: server.oauth };
    } else {
      const row = baseline.servers?.find(candidate => candidate.id === server.id);
      if (row) row.oauth = structuredClone(fresh);
    }
    savedSnapshot = baseline;
    if (server.oauth.needsReauth) setServerAuthStatus(server, 'needs-auth', `re-authorization required (${fresh.lastRefreshError || 'invalid_grant'})`);
  }

  function refreshTokens(server) {
    const key = refreshKey(server);
    const running = refreshInFlight.get(key);
    if (running) return running;
    const promise = doRefreshTokens(server).finally(() => {
      if (refreshInFlight.get(key) === promise) refreshInFlight.delete(key);
    });
    refreshInFlight.set(key, promise);
    return promise;
  }

  async function doRefreshTokens(server) {
    if (!server.oauth?.tokens?.refresh_token) return false;
    // A successful rotation that could not be saved leaves a spent disk pair.
    // Keep using the new access token, but fail closed on further refreshes;
    // never replace it with disk's spent pair and replay that refresh token.
    if (unpersistedRefreshes.has(refreshKey(server))) return false;
    const mine = server.oauth.tokens;
    // Discover before taking the transaction lock: discovery persists cache
    // changes through the same writer lock as every other config operation.
    const md = await discoverAndPersist(server);
    const release = await acquireStateLock();
    try {
      adoptPersistedOAuth(server);
      const tokens = server.oauth?.tokens;
      if (!tokens?.refresh_token) return false;
      if (server.oauth.needsReauth) {
        recordAttempt(server, {
          phase: 'refresh', url: server.url, status: 0,
          detail: 'skipped: re-authorization required',
        });
        return false;
      }
      if (tokens.access_token !== mine.access_token || tokens.refresh_token !== mine.refresh_token) {
        if (Number(tokens.expires_at ?? 0) > Date.now()) return true;
      }
      const clientId = manualClientId(server) || server.oauth?.clientId;
      if (!clientId) return false;
      const form = {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      };
      // The refresh grant is resource-bound too: the server re-checks it, and a
      // rotated token must stay tied to the audience it was issued for.
      if (md.resource) form.resource = md.resource;
      let secret = '';
      try { secret = clientSecretOf(server); } catch { return false; }
      if (secret) form.client_secret = secret;
      const resp = await httpPostForm(md.token_endpoint, {}, form);
      const tok = parseBody(resp);
      const errorCode = typeof tok?.error === 'string' ? tok.error : '';
      const detail = tok?.access_token
        ? 'access token refreshed'
        : (errorCode ? `refresh failed: ${errorCode}` : `refresh failed: HTTP ${resp.status}`);
      recordAttempt(server, { phase: 'refresh', url: md.token_endpoint, status: resp.status, detail });
      if (!tok?.access_token) {
        if (PERMANENT_REFRESH_ERRORS.has(errorCode)) {
          // The refresh token is spent, revoked or bound elsewhere. Retrying it
          // can only trigger replay protection again: stop and ask for a human.
          notifyReauthRequired(server, errorCode);
        } else {
          server.oauth.lastRefreshAt = Date.now();
          server.oauth.lastRefreshError = errorCode || `HTTP ${resp.status}`;
        }
        try { await persistServer(server, { locked: true }); } catch (error) {
          ctx.logger.warn(`mcp-manager: ${server.name} refresh failure state was not persisted: ${error?.message ?? error}`);
        }
        return false;
      }
      server.oauth.tokens = {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token ?? tokens.refresh_token,
        expires_at: Date.now() + (tok.expires_in ?? 3600) * 1000 - 60000,
      };
      server.oauth.needsReauth = false;
      server.oauth.lastRefreshAt = Date.now();
      server.oauth.lastRefreshError = '';
      try {
        await persistServer(server, { locked: true });
        unpersistedRefreshes.delete(refreshKey(server));
      } catch (error) {
        unpersistedRefreshes.add(refreshKey(server));
        // The call can continue on the in-memory pair, but a restart would see
        // the spent one. Say so instead of failing the operation silently.
        recordAttempt(server, {
          phase: 'refresh', url: md.token_endpoint, status: resp.status,
          detail: `refresh received but not persisted: ${error?.message ?? error}`,
        });
        ctx.logger.warn(`mcp-manager: ${server.name} refreshed but the new pair could not be persisted: ${error?.message ?? error}`);
      }
      if (live.get(server.id)?.status === 'needs-auth') setLive(server.id, { status: 'connected', error: '' });
      return true;
    } finally {
      release();
    }
  }

  // Refresh shortly before expiry instead of waiting for a 401. Two requests
  // that would both hit the expiry window now share the same single flight.
  async function ensureFreshToken(server) {
    if (server.authMode !== 'oauth') return;
    const tokens = server.oauth?.tokens;
    if (!tokens?.refresh_token || server.oauth.needsReauth) return;
    if (!tokens.expires_at || Date.now() < Number(tokens.expires_at) - 60000) return;
    await refreshTokens(server);
  }

  // HTTP auth modes: oauth | static | none. Unknown or legacy values fall back
  // to oauth so a hand-edited config can never leave a server in a limbo state.
  function normalizeAuthMode(value) {
    return value === 'static' || value === 'none' ? value : 'oauth';
  }

  function accessToken(server) {
    // "none" means unauthenticated: never send an Authorization header, even if
    // a stale OAuth token is still attached (hand-edited workspace mcp.json).
    if (server.authMode === 'none') return '';
    if (server.authMode === 'static') {
      const envName = server.tokenEnv;
      if (envName) return process.env[envName] ?? '';
      // Legacy fallback: ≤0.3.0 configs stored the plaintext token at
      // `staticToken`. Honor it so existing servers keep working until they are
      // re-saved with an env var name (one-time migration; the PUT handler
      // drops this field once `tokenEnv` is set). Never log this value.
      return server.staticToken ?? '';
    }
    return server.oauth?.tokens?.access_token ?? '';
  }

  // Merge user-defined HTTP headers: direct values plus values read from
  // environment variables (Codex-style, so secrets never persist in the config).
  function resolveHeaders(server) {
    const headers = {};
    for (const [k, v] of Object.entries(server.headers ?? {})) headers[k] = String(v);
    for (const [k, envName] of Object.entries(server.headerEnv ?? {})) {
      const val = envName ? process.env[envName] : undefined;
      if (val !== undefined) headers[k] = String(val);
    }
    return headers;
  }

  // Authorization + custom headers + session id, applied to every HTTP request.
  function authHeaders(server, conn) {
    const headers = resolveHeaders(server);
    const token = accessToken(server);
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (conn?.sessionId) headers['Mcp-Session-Id'] = conn.sessionId;
    return headers;
  }

  // Whether this server currently has usable credentials to attempt a connection.
  function hasToken(server) {
    if (server.authMode === 'none') return true;
    if (server.authMode === 'static') return accessToken(server) !== '';
    return !!server.oauth?.tokens;
  }

  let rpcSeq = 1;

  function createInitializePayload() {
    return { jsonrpc: '2.0', id: rpcSeq++, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'dsh-mcp-manager', version: '0.6.0' } } };
  }

  function parseSseMessages(text) {
    const messages = [];
    let data = [];
    const flush = () => {
      if (data.length === 0) return;
      const value = data.join('\n');
      data = [];
      if (value === '[DONE]') return;
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) messages.push(...parsed);
        else messages.push(parsed);
      } catch {}
    };
    for (const line of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
      if (line === '') flush();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    flush();
    return messages;
  }

  function parseRpc(resp, expectedId, conn) {
    const body = parseBody(resp);
    const messages = body == null
      ? parseSseMessages(resp.text)
      : (Array.isArray(body) ? body : [body]);
    for (const message of messages) {
      if (message && message.id == null && typeof message.method === 'string') conn?.onNotification?.(message);
    }
    if (expectedId !== undefined) return messages.find((message) => message?.id === expectedId) ?? null;
    return messages.find((message) => message?.id != null || message?.result !== undefined || message?.error !== undefined) ?? null;
  }

  async function mcpRpc(server, method, params, conn, { isNotification = false, timeoutMs = 60000 } = {}) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    const requestId = isNotification ? undefined : rpcSeq++;
    if (!isNotification) payload.id = requestId;
    await ensureFreshToken(server);
    let resp = await httpPostJson(server.url, authHeaders(server, conn), payload, timeoutMs);
    if (resp.status === 401 && server.authMode === 'oauth' && (await refreshTokens(server))) {
      resp = await httpPostJson(server.url, authHeaders(server, conn), payload, timeoutMs);
    }
    if (resp.status === 403) {
      const scopeError = await insufficientScopeError(server, resp, method, { requireFlag: method === 'tools/call' });
      if (scopeError) {
        if (!server.wsPath && live.get(server.id)) setLive(server.id, { status: 'needs-auth', error: scopeError.message });
        throw scopeError;
      }
    }
    if (resp.status >= 400) throw new Error(`MCP ${method} HTTP ${resp.status}: ${serverReason(resp)}`);
    const parsed = parseRpc(resp, requestId, conn);
    if (isNotification) return null;
    if (!parsed) throw new Error(`MCP ${method}: non-JSON response`);
    if (parsed.error) throw new Error(`MCP ${method}: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
    if (server.authMode === 'oauth') healthOf(server).lastToolOkAt = Date.now();
    return parsed.result;
  }

  function bindToolsChanged(server, handle, refresh) {
    let running = false;
    let queued = false;
    const run = async () => {
      if (running || handle.closed) return;
      running = true;
      try {
        do {
          queued = false;
          await refresh();
        } while (queued && !handle.closed);
      } catch (error) {
        ctx.logger.warn(`mcp-manager: refreshing tools for ${server.name} failed: ${describeError(error)}`);
      } finally {
        running = false;
        if (queued && !handle.closed) void run();
      }
    };
    handle.onNotification = (message) => {
      if (message?.method !== 'notifications/tools/list_changed' || handle.closed) return;
      queued = true;
      void run();
    };
    handle.startNotifications?.();
  }

  function startHttpNotificationStream(server, handle) {
    if (handle.notificationStarted || handle.closed) return;
    handle.notificationStarted = true;
    const controller = new AbortController();
    handle.notificationController = controller;
    void (async () => {
      while (!controller.signal.aborted && !handle.closed) {
        try {
          await ensureFreshToken(server);
          const request = () => fetch(server.url, {
            method: 'GET',
            headers: { Accept: 'text/event-stream', ...authHeaders(server, handle) },
            signal: controller.signal,
            redirect: 'manual',
          });
          let response = await request();
          if (response.status === 401 && server.authMode === 'oauth' && (await refreshTokens(server))) {
            await response.body?.cancel().catch(() => {});
            response = await request();
          }
          if (response.status === 404 || response.status === 405) return;
          if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
          const decoder = new TextDecoder();
          let buffer = '';
          for await (const chunk of response.body) {
            buffer += decoder.decode(chunk, { stream: true });
            buffer = buffer.replace(/\r\n/g, '\n');
            let split;
            while ((split = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, split);
              buffer = buffer.slice(split + 2);
              for (const message of parseSseMessages(`${block}\n\n`)) handle.onNotification?.(message);
            }
          }
          buffer += decoder.decode();
          for (const message of parseSseMessages(buffer)) handle.onNotification?.(message);
        } catch (error) {
          if (controller.signal.aborted || handle.closed) return;
          ctx.logger.warn(`mcp-manager: notification stream for ${server.name} stopped: ${error?.message ?? error}`);
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1000);
          controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    })();
  }

  function setLive(serverId, patch) {
    const cur = live.get(serverId) ?? { sessionId: null, tools: new Map(), status: 'disconnected', error: '', toolCount: 0 };
    Object.assign(cur, patch);
    live.set(serverId, cur);
    return cur;
  }

  // Sanitize a server JSON Schema into the raw object form the registry's
  // assertSupportedJsonSchema boundary accepts (same pass-through shape the
  // official dsh-mcp-client uses). Unsupported vocabulary degrades to the
  // annotation-only unconstrained form, which the raw boundary allows.
  const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null']);
  const isScalar = (v) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
  const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  function sanitizeValue(node) {
    if (!isPlainObj(node)) return { description: 'unconstrained JSON value' };
    if (Array.isArray(node.oneOf) && node.oneOf.length >= 2) return { oneOf: node.oneOf.map(sanitizeValue) };
    const t = typeof node.type === 'string' ? node.type : null;
    const out = {};
    if (typeof node.description === 'string') out.description = node.description;
    if (t === 'object') {
      out.type = 'object';
      if (typeof node.additionalProperties === 'boolean') out.additionalProperties = node.additionalProperties;
      if (isPlainObj(node.properties)) {
        out.properties = {};
        for (const k of Object.keys(node.properties)) out.properties[k] = sanitizeValue(node.properties[k]);
        if (Array.isArray(node.required)) {
          const req = node.required.filter((k) => typeof k === 'string' && k in out.properties);
          if (req.length > 0) out.required = req;
        }
      }
    } else if (t === 'array') {
      out.type = 'array';
      if (node.items != null) out.items = sanitizeValue(node.items);
    } else if (t && SCALAR_TYPES.has(t)) {
      out.type = t;
      if (Array.isArray(node.enum)) {
        const vals = node.enum.filter(isScalar);
        if (vals.length > 0) out.enum = vals;
      }
      if (isScalar(node.const)) out.const = node.const;
    } else {
      // Unsupported vocabulary (anyOf/allOf/$ref/pattern/format/bounds/...):
      // degrade to annotation-only — the raw boundary's unconstrained form.
      out.description = out.description ?? 'unconstrained JSON value';
    }
    return out;
  }

  function convParams(schema) {
    const root = sanitizeValue(schema);
    if (root.type !== 'object') {
      return { type: 'object', properties: {} };
    }
    return root;
  }

  const textRender = renderMcpResult;
  const MCP_RESULT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      content: { type: 'array', items: { description: 'MCP content block.' } },
      isError: { type: 'boolean' },
    },
    required: ['text', 'content', 'isError'],
  };

  const BROKER_SEARCH_RESULT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string' },
      total: { type: 'integer' },
      matches: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string' },
            server: { type: 'string' },
            tool: { type: 'string' },
            description: { type: 'string' },
            score: { type: 'integer' },
          },
          required: ['name', 'server', 'tool', 'description', 'score'],
        },
      },
    },
    required: ['query', 'total', 'matches'],
  };

  const BROKER_DESCRIBE_RESULT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string' },
      server: { type: 'string' },
      tool: { type: 'string' },
      description: { type: 'string' },
      inputSchema: { description: "The tool's full normalized input schema." },
    },
    required: ['name', 'server', 'tool', 'description', 'inputSchema'],
  };

  const BROKER_EXECUTE_RESULT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
      content: { type: 'array', items: { description: 'DSH content block.' } },
    },
    required: ['content'],
  };

  function isMcpToolName(name) {
    return typeof name === 'string' && name.startsWith('mcp__');
  }

  // DSH >= 0.2.2 stopped handing the tool list to the `system-prompt/assemble`
  // waterfall: the registry-owned list is appended afterwards and wins, so a
  // hook can no longer hide a tool there. The supported marker is `deferLoading`
  // — the harness keeps the definition registered and executable (so
  // `mcp_execute_tool` can still dispatch it) while provider requests hide it
  // (the DeepSeek adapter maps it to `defer_loading`; the pi-ai adapter filters;
  // routes without tool-update support send the schema normally). `0.2.1` and
  // older still pass `tools` to the waterfall and keep working through the
  // filter there.
  function directMcpToolsDeferred() {
    return state.onDemandToolInjection === true;
  }

  function withDeferredDirectTool(definition) {
    if (!directMcpToolsDeferred()) {
      if (definition.deferLoading === undefined) return definition;
      const { deferLoading: _deferred, ...rest } = definition;
      return rest;
    }
    return { ...definition, deferLoading: true };
  }

  // A code/PTC presentation dispatches every capability from inside a generated
  // program, and those nested calls carry no broker parent token. Executors
  // distinguish the presentations by owning prompt sections (the generated SDK);
  // the native executor owns none.
  function isCodePresentationAgent(agent) {
    return isCodePresentation(ctx.tools, agent);
  }

  const STUB_TOOL_PARAMETERS = { type: 'object', properties: {} };

  // The stub keeps the raw name reachable (nested dispatches execute through
  // it) while carrying none of the schema weight, so the pointer text stays
  // within 160 characters regardless of how long the real description is; the
  // 64-char public-name cap bounds the fallback form too.
  function stubDescription(base) {
    const name = typeof base?.name === 'string' ? base.name : '';
    const server = typeof base?.mcpServerName === 'string' ? base.mcpServerName : '';
    const detailed = `${name} (MCP server "${server}"): args hidden for prompt budget. Call via mcp_execute_tool(name="${name}") or inspect it with mcp_describe_tool.`;
    if (detailed.length <= 160) return detailed;
    return `${name}: MCP tool; args hidden for prompt budget. Call via mcp_execute_tool or mcp_describe_tool.`;
  }

  // The single materialization point for what reaches a registry tier: full
  // mode retreats to the state-driven deferLoading marker, and shadow mode
  // (per-agent scopes only) collapses parameters and description. Code/PTC/both
  // presentations keep the full catalog (issue #18) and never take a stub.
  function materializeDefinition(base, agent, stubbed) {
    if (stubbed === true && !isCodePresentationAgent(agent)) {
      return { ...base, description: stubDescription(base), parameters: STUB_TOOL_PARAMETERS, deferLoading: true };
    }
    return withDeferredDirectTool(base);
  }

  // ---------- per-agent shadow stubs (issue #33 mitigation) ----------
  //
  // On a route whose model catalog declares no toolUpdate, the core strips the
  // deferLoading marker and the full mcp__* schemas reach the provider anyway.
  // A native agent on such a route gets one stub per plugin-owned global tool
  // registered into its own scoped registry, so the scoped view shadows the
  // full global definition on the same name. Honoring routes (toolUpdate
  // declared) stay on the registry marker alone, and every doubt fails safe to
  // that. The verdict is resolved per assemble event and never persisted.

  // agent -> { teardownRegistered, entries: Map<name, { dispose, signature, sourceSignature }> }
  // Keyed by the same agent-object identity the plugin already uses for
  // agentScopeState/ws.agents; entries hold the disposers the agent's own
  // scoped registry handed back.
  const agentShadowState = new Map();

  async function routeHonorsToolUpdate(modelSelection) {
    if (!modelSelection || typeof modelSelection !== 'object'
      || typeof modelSelection.provider !== 'string' || typeof modelSelection.model !== 'string') return true;
    const llm = ctx.get?.('llm');
    if (!llm || typeof llm.resolveModelInfo !== 'function') return true;
    try {
      const info = await llm.resolveModelInfo(modelSelection.provider, modelSelection.model, undefined);
      return info?.toolUpdate === 'in-history' || info?.toolUpdate === 'addition-only';
    } catch (error) {
      ctx.logger.warn(`mcp-manager: model-info resolution failed for ${modelSelection.provider}/${modelSelection.model}; keeping the full direct MCP surface (${error?.message ?? error})`);
      return true;
    }
  }

  // The plugin-owned global store is the conn.tools registration map itself;
  // join reads the full definition from there instead of a second schema copy.
  function globalOwnedToolDef(name) {
    for (const conn of live.values()) {
      for (const entry of conn.tools?.values() ?? []) {
        if (entry?.definition?.name === name) return entry.definition;
      }
    }
    return undefined;
  }

  function disposeAgentShadows(agent) {
    const shadow = agentShadowState.get(agent);
    if (!shadow) return;
    agentShadowState.delete(agent);
    for (const entry of shadow.entries.values()) { try { entry.dispose(); } catch {} }
  }

  function disposeAllAgentShadows() {
    for (const agent of [...agentShadowState.keys()]) disposeAgentShadows(agent);
  }

  // Diff one agent's shadow row against the desired stub set. Signature
  // equality (of the stub and of the full definition it was derived from)
  // keeps repeat syncs cheap; per-agent registration is self-contained to the
  // agent's scope, so one agent's change emissions never touch another agent.
  function syncAgentShadows(agent, stubbed) {
    if (!agent || typeof agent !== 'object') return;
    if (!stubbed || isCodePresentationAgent(agent)) return disposeAgentShadows(agent);
    const shadowTools = agent.ctx?.tools;
    if (!shadowTools || typeof shadowTools.register !== 'function') return disposeAgentShadows(agent);
    const scopeState = agentScopeState.get(agent);
    const ws = scopeState ? workspaces.get(scopeState.wsPath) : undefined;
    const excluded = new Set(deniedGlobalToolNames(ws === undefined ? [] : [...(ws?.exclude ?? []), ...(ws?.disabled ?? [])]));
    const desired = new Map();
    for (const conn of live.values()) {
      for (const entry of conn.tools?.values() ?? []) {
        const base = entry.definition;
        if (base === undefined || excluded.has(base.name) || desired.has(base.name)) continue;
        const stub = materializeDefinition(base, agent, true);
        desired.set(base.name, { stub, signature: registrationSignature(stub), sourceSignature: registrationSignature(base) });
      }
    }
    if (desired.size === 0) return disposeAgentShadows(agent);
    let shadow = agentShadowState.get(agent);
    if (!shadow) {
      shadow = { teardownRegistered: false, entries: new Map() };
      agentShadowState.set(agent, shadow);
    }
    if (!shadow.teardownRegistered && typeof agent.ctx.effect === 'function') {
      try { agent.ctx.effect(() => () => disposeAgentShadows(agent), 'mcp-shadows-release'); } catch {}
      shadow.teardownRegistered = true;
    }
    // Own-scope registrations bypass foreign restrict() masks (dsh-tools masks
    // only inherited globals), so a stub may only shadow a name that was
    // already visible to the agent before this row's first stub went in. The
    // baseline is snapshotted lazily while the row is empty (no scope stubs of
    // our own exist then, so the mask-decomposed global surface is reflected
    // as-is) and kept while stubs remain; the tag-along re-snapshot covers the
    // no-stubs row too, since a drop-and-dispose replays on toggle/teardown.
    // Stale names a future sync would re-own are impossible: `desired` is
    // rebuilt from the live map every sync, so only the intersection
    // registers. Fail safe: without a readable visible surface, no shadows.
    if (!shadow.baseline || shadow.entries.size === 0) {
      try {
        shadow.baseline = new Set(ctx.tools.schemas?.(agent)?.map((schema) => schema.name));
      } catch (error) {
        ctx.logger.warn(`mcp-manager: reading the visible tool surface for shadow stubs failed: ${error?.message ?? error}`);
        return disposeAgentShadows(agent);
      }
    }
    for (const name of [...desired.keys()]) {
      if (!shadow.baseline.has(name)) desired.delete(name);
    }
    if (desired.size === 0) return disposeAgentShadows(agent);
    for (const [name, current] of shadow.entries) {
      const target = desired.get(name);
      if (target && target.signature === current.signature && target.sourceSignature === current.sourceSignature) continue;
      try { current.dispose(); } catch {}
      shadow.entries.delete(name);
    }
    for (const [name, target] of desired) {
      if (shadow.entries.has(name)) continue;
      try {
        const dispose = shadowTools.register(target.stub);
        shadow.entries.set(name, { dispose, signature: target.signature, sourceSignature: target.sourceSignature });
      } catch (error) {
        ctx.logger.warn(`mcp-manager: registering the shadow stub for "${name}" failed: ${error?.message ?? error}`);
      }
    }
  }

  function brokerIdentity(schema, agent) {
    const definition = ctx.tools.get(schema.name, agent);
    if (typeof definition?.mcpServerName === 'string' && typeof definition?.mcpRawName === 'string') {
      return { server: definition.mcpServerName, tool: definition.mcpRawName };
    }
    const rest = schema.name.slice('mcp__'.length);
    const split = rest.indexOf('__');
    if (split < 0) return { server: '', tool: rest };
    return { server: rest.slice(0, split), tool: rest.slice(split + 2) };
  }

  function brokerCatalog(agent) {
    // `full` comes from the plugin-owned global store so describe/search keep
    // serving the complete definition while the agent's visible view may be a
    // shadow stub; names the plugin does not own (foreign mcp__* registrations)
    // fall back to their visible fields, out of scope here.
    return visibleToolSchemas(ctx.tools, agent)
      .filter((schema) => isMcpToolName(schema.name))
      .map((schema) => ({ schema, full: globalOwnedToolDef(schema.name), ...brokerIdentity(schema, agent) }));
  }

  function brokerJsonRender(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  }

  function makeBrokerDefinitions(approvedParents, dispatchingAgents) {
    let nestedSeq = 1;
    return [
      {
        name: 'mcp_search_tools',
        description: 'Search MCP tools visible in the current session. Use the exact returned name with mcp_describe_tool or mcp_execute_tool. Omit query to list the catalog.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', description: 'Keywords describing the needed capability. Omit or leave empty to list the catalog instead.' },
            server: { type: 'string', description: 'Optional exact MCP server name.' },
            limit: { type: 'integer', description: 'Optional result count, clamped to 1-50 (default 10).' },
          },
        },
        output: { schema: BROKER_SEARCH_RESULT_SCHEMA, render: brokerJsonRender },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const catalog = brokerCatalog(exec.agent).map((entry) => ({
            name: entry.schema.name,
            server: entry.server,
            tool: entry.tool,
            description: String(entry.full?.description ?? entry.schema.description ?? ''),
          }));
          return searchToolEntries(catalog, { query: args?.query, server: args?.server, limit: args?.limit });
        },
      },
      {
        name: 'mcp_describe_tool',
        description: 'Return the complete description and exact input schema for one MCP tool visible in the current session.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', description: 'Exact mcp__<server>__<tool> name returned by mcp_search_tools.' },
          },
          required: ['name'],
        },
        output: { schema: BROKER_DESCRIBE_RESULT_SCHEMA, render: brokerJsonRender },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const name = String(args?.name ?? '').trim();
          const entry = brokerCatalog(exec.agent).find((candidate) => candidate.schema.name === name);
          if (!entry) throw new Error(`MCP tool "${name}" is not visible in this session`);
          return {
            name: entry.schema.name,
            server: entry.server,
            tool: entry.tool,
            description: String(entry.full?.description ?? entry.schema.description ?? ''),
            inputSchema: entry.full?.parameters ?? entry.schema.parameters,
          };
        },
      },
      {
        name: 'mcp_execute_tool',
        description: 'Execute one MCP tool visible in the current session by its exact name and arguments.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', description: 'Exact mcp__<server>__<tool> name.' },
            arguments: { type: 'object', additionalProperties: true, description: 'Arguments matching the tool input schema.' },
          },
          required: ['name', 'arguments'],
        },
        output: {
          schema: BROKER_EXECUTE_RESULT_SCHEMA,
          render: renderBrokerExecuteResult,
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const name = String(args?.name ?? '').trim();
          if (!brokerCatalog(exec.agent).some((candidate) => candidate.schema.name === name)) {
            throw new Error(`MCP tool "${name}" is not visible in this session`);
          }
          const agent = exec.agent;
          const callId = `${exec.callId}:mcp:${nestedSeq++}`;
          approvedParents.add(exec.token);
          if (agent !== undefined) dispatchingAgents.set(agent, (dispatchingAgents.get(agent) ?? 0) + 1);
          try {
            // DSH 0.2.2 takes a single-call batch (`calls`) and carries no parent
            // token; 0.2.1 and older take the flat single-call shape. Both keys
            // travel together, so each generation reads the one it knows. The
            // step's `toolSet` is forwarded when the harness supplies one.
            const settled = await ctx.tools.execute({
              calls: [{ id: callId, name, arguments: JSON.stringify(args.arguments ?? {}) }],
              callId,
              rootCallId: exec.rootCallId,
              name,
              arguments: args.arguments ?? {},
              agent,
              parent: exec.token,
              signal: exec.signal,
              ...(exec.toolSet !== undefined ? { toolSet: exec.toolSet } : {}),
            });
            const result = Array.isArray(settled?.results) ? settled.results[0]?.result : settled;
            if (result?.isError) throw new Error(result.error?.message ?? 'MCP tool execution failed');
            return { content: renderBrokerExecuteResult(args, { content: result?.content ?? [] }) };
          } finally {
            approvedParents.delete(exec.token);
            if (agent !== undefined) {
              const depth = (dispatchingAgents.get(agent) ?? 1) - 1;
              if (depth > 0) dispatchingAgents.set(agent, depth);
              else dispatchingAgents.delete(agent);
            }
          }
        },
      },
    ];
  }

  let brokerRuntimeDispose = null;

  function installBrokerRuntime() {
    const approvedParents = new Set();
    // DSH 0.2 batch dispatch carries no parent token, so an in-flight broker
    // dispatch is tracked per agent for the duration of the nested call.
    const dispatchingAgents = new Map();
    // Harnesses that still hand the tool list to the waterfall report their
    // presentation there and may change it per assembly; harnesses that do not
    // are covered by the executor probe.
    const codePresentationAgents = new WeakSet();
    const warnedUnsupportedAgents = new WeakSet();
    const disposers = [];
    try {
      for (const definition of makeBrokerDefinitions(approvedParents, dispatchingAgents)) {
        disposers.push(ctx.tools.register(definition));
      }
      disposers.push(ctx.tools.guard((exec) => {
        if (!isMcpToolName(exec.name) || exec.agent === undefined) return undefined;
        if (exec.parent !== undefined && approvedParents.has(exec.parent)) return undefined;
        if ((dispatchingAgents.get(exec.agent) ?? 0) > 0) return undefined;
        if (codePresentationAgents.has(exec.agent) || isCodePresentationAgent(exec.agent)) return undefined;
        return `direct MCP tool "${exec.name}" is hidden while on-demand MCP tools are enabled; use mcp_execute_tool`;
      }));
      disposers.push(ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        // The route decides whether the deferLoading marker survives to the
        // provider: a model without toolUpdate support takes the core's
        // "immediately available tools" branch, which strips the marker after
        // this waterfall returns (issue #33). Fail safe to honoring on any
        // doubt; the verdict lives only for this assemble event.
        const markerHolds = await routeHonorsToolUpdate(context?.modelSelection);
        const assembled = await next();
        const agent = context.agent ?? context.scope;
        if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return assembled;
        // Custom prompt contributions may omit/empty the SDK section. The
        // reserved transport still signals code presentation; filtering only
        // assembly.tools would leave its registry-backed bindings callable but
        // make our native-only guard reject their MCP sub-dispatches.
        const hasCodeSdk = assembled.sections?.some((section) => section.name === 'tools:sdk' && section.text.trim() !== '') === true;
        const hasCodeTransport = Array.isArray(assembled?.tools) && assembled.tools.some((tool) => tool.name === 'run_code');
        if (hasCodeSdk || hasCodeTransport || isCodePresentationAgent(agent)) {
          codePresentationAgents.add(agent);
          syncAgentShadows(agent, false);
          if (!warnedUnsupportedAgents.has(agent)) {
            warnedUnsupportedAgents.add(agent);
            ctx.logger.warn('mcp-manager: on-demand MCP tools require native presentation; keeping the full MCP tool surface for a code/PTC/both agent');
          }
          return assembled;
        }
        codePresentationAgents.delete(agent);
        // Shadows only exist for native agents on routes whose model strips the
        // marker; a honoring verdict (or a flip back) clears the agent's row.
        await syncAgentShadows(agent, directMcpToolsDeferred() && !markerHolds);
        // DSH >= 0.2.2 assembles the model-facing tool list from the registry
        // after this waterfall and never passes `tools` in: `deferLoading` hides
        // direct MCP tools there, so this filter only serves 0.2.1 and older.
        if (!Array.isArray(assembled?.tools)) return assembled;
        return { ...assembled, tools: assembled.tools.filter((tool) => !isMcpToolName(tool.name)) };
      }, { prepend: true, global: true }));
    } catch (error) {
      for (const dispose of disposers.reverse()) { try { dispose(); } catch {} }
      throw error;
    }
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      approvedParents.clear();
      for (let index = disposers.length - 1; index >= 0; index -= 1) {
        try { disposers[index](); } catch {}
      }
    };
  }

  async function setOnDemandToolInjection(enabled) {
    if (enabled === state.onDemandToolInjection) return;
    const previous = state.onDemandToolInjection;
    let installed = null;
    if (enabled) installed = installBrokerRuntime();
    state.onDemandToolInjection = enabled;
    try {
      await saveState(state);
    } catch (error) {
      state.onDemandToolInjection = previous;
      installed?.();
      throw error;
    }
    if (enabled) brokerRuntimeDispose = installed;
    else {
      brokerRuntimeDispose?.();
      brokerRuntimeDispose = null;
    }
    // The marker is captured per registration, so live registrations have to be
    // re-registered to follow the toggle.
    resyncDirectToolDeferral();
    // Shadow stubs ride the same toggle lifecycle: no stub row may survive
    // either flip, and the next assemble decides whether to materialize again.
    disposeAllAgentShadows();
  }

  if (state.onDemandToolInjection) brokerRuntimeDispose = installBrokerRuntime();

  // ---------- stdio transport (JSON-RPC over stdin/stdout, newline-delimited) ----------
  // The child inherits the parent environment plus the server's own `env`, minus
  // the interpreter/loader hooks that would let a config inject code.
  function spawnEnv(server) {
    const env = { ...process.env };
    const blocked = [];
    for (const [key, value] of Object.entries(server.env ?? {})) {
      if (BLOCKED_SERVER_ENV.has(key.toUpperCase())) blocked.push(key);
      else env[key] = value;
    }
    if (blocked.length > 0) {
      ctx.logger.warn(`mcp-manager: ignoring blocked env ${blocked.join(', ')} for server "${server.name}" (it would let the config inject code)`);
    }
    return env;
  }

  function spawnStdio(server, onNotification) {
    // On Windows, `npx`/`uvx` are `.cmd` shims that spawn() cannot launch
    // directly. Only those go through cmd.exe, with a line built and validated
    // here; everything else spawns without a shell (POSIX always does), so no
    // config value is ever parsed as shell syntax.
    const spec = process.platform === 'win32' ? windowsSpawnSpec(server) : { command: server.command, args: server.args ?? [] };
    const child = spawn(spec.command, spec.args, {
      cwd: server.cwd || process.cwd(),
      env: spawnEnv(server),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments: spec.verbatim === true,
    });
    const pending = new Map(); // id -> { resolve, reject, timer }
    let buffer = '';
    let stderrTail = '';
    let closed = false;
    let seq = 1;

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id != null && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          p.timer.cancel();
          if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else if (msg.id == null && typeof msg.method === 'string') {
          try { onNotification?.(msg); } catch {}
        }
      }
    });
    child.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString('utf8')).slice(-2000); });
    const fail = (error) => {
      if (closed) return;
      closed = true;
      for (const p of pending.values()) { p.timer.cancel(); p.reject(error); }
      pending.clear();
    };
    recordAttempt(server, { phase: 'stdio-spawn', url: [server.command, ...(server.args ?? [])].join(' '), status: 0, detail: `spawned pid ${child.pid ?? '?'}` });
    child.stdin?.on('error', (error) => {
      recordAttempt(server, { phase: 'stdio-write', url: server.command, status: 0, detail: `stdin error: ${error?.message ?? error}` });
      // A broken stdin means the child is gone: destroy the pipe so writes that
      // race the next exit fail synchronously in send() with no further EPIPE.
      try { child.stdin.destroy(); } catch {}
      fail(error);
    });
    child.on('error', (error) => {
      recordAttempt(server, { phase: 'stdio-exit', url: server.command, status: 0, detail: `spawn error: ${error?.message ?? error}` });
      fail(error);
    });
    child.on('close', (code, signal) => {
      recordAttempt(server, {
        phase: 'stdio-exit',
        url: server.command,
        status: Number.isFinite(code) ? code : 0,
        detail: `exited code=${code ?? 'null'} signal=${signal ?? 'null'}${stderrTail ? `; stderr: ${stderrTail}` : ''}`,
      });
      fail(new Error(stderrTail ? `stdio process exited: ${stderrTail.slice(-300)}` : 'stdio process exited'));
    });

    function send(payload) {
      if (closed || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
        throw new Error('stdio process closed');
      }
      child.stdin.write(JSON.stringify(payload) + '\n');
    }
    function request(method, params, timeoutMs = 60000) {
      if (closed) return Promise.reject(new Error('stdio process closed'));
      return new Promise((resolve, reject) => {
        const id = seq++;
        const timer = rpcTimeout(() => { pending.delete(id); reject(new Error(`stdio ${method} timeout after ${timeoutMs}ms`)); }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try { send({ jsonrpc: '2.0', id, method, params }); }
        catch (e) { timer.cancel(); pending.delete(id); reject(e); }
      });
    }
    function notify(method, params) {
      if (closed) return;
      try { send({ jsonrpc: '2.0', method, params }); } catch {}
    }
    function close() {
      closed = true;
      for (const p of pending.values()) { p.timer.cancel(); p.reject(new Error('stdio process closed')); }
      pending.clear();
      try { child.kill(); } catch {}
    }
    return { request, notify, close };
  }

  // ---------- concurrency classification ----------
  // Verb tables and `isToolConcurrencySafe` live at module scope so they can be
  // unit-tested directly (see the exports near `renderMcpResult`). Rationale for the
  // ordering rules is documented there; `makeToolDefinition` is the only caller.
  // ---------- end concurrency classification ----------

  // Build one tool definition from a tools/list entry. Shared by the global
  // (profile) tier and the per-workspace (scoped) tier. callFn(toolName, args)
  // resolves to the raw tools/call result.
  function makeToolDefinition(server, tool, callFn) {
    const images = mcpImageProjectionHandlers(ctx, tool.name);
    return {
      name: publicName(server.name, tool.name),
      mcpServerName: server.name,
      mcpRawName: tool.name,
      description: `${tool.description ?? ''} [${server.name} MCP]`.slice(0, 2000),
      parameters: convParams(tool.inputSchema),
      output: { schema: MCP_RESULT_SCHEMA, render: textRender },
      isConcurrencySafe: () => isToolConcurrencySafe(tool.name),
      async execute(args, exec) {
        const r = await callFn(tool.name, args ?? {});
        const content = Array.isArray(r?.content) ? r.content : [];
        const text = content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
        if (r?.isError === true) throw new Error(text || `MCP tool "${tool.name}" failed`);
        const value = { text, content, isError: false };
        await images.prepare(value, exec, args);
        return value;
      },
      finalizeContent: images.finalizeContent,
    };
  }

  function registrationSignature(definition) {
    return JSON.stringify({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
      deferLoading: definition.deferLoading === true,
    });
  }

  function disposeRegistrations(registrations) {
    for (const entry of registrations.values()) { try { entry.dispose(); } catch {} }
    registrations.clear();
  }

  // Re-apply the broker's deferLoading marker to live registrations after the
  // toggle flips: a definition is captured at register time, so the marker has to
  // be re-registered rather than mutated in place.
  function retagDirectToolDeferral(registrations) {
    for (const [rawName, entry] of registrations) {
      const next = materializeDefinition(entry.base ?? entry.definition, undefined, false);
      if ((next.deferLoading === true) === (entry.definition.deferLoading === true)) continue;
      const registry = entry.registry;
      if (registry === undefined) continue;
      try { entry.dispose(); } catch {}
      entry.definition = next;
      entry.signature = registrationSignature(next);
      entry.dispose = registry.register(next);
      registrations.set(rawName, entry);
    }
  }

  function resyncDirectToolDeferral() {
    for (const conn of live.values()) retagDirectToolDeferral(conn.tools);
    for (const st of agentScopeState.values()) {
      for (const registrations of st.disposers.values()) retagDirectToolDeferral(registrations);
    }
  }

  // Preserve registrations whose model-facing schema did not change. Besides
  // keeping prompt caches stable, this avoids transiently removing unrelated
  // tools when a server emits notifications/tools/list_changed.
  function syncToolRegistrations(toolsRegistry, server, registrations, tools, callFn) {
    const desired = new Map();
    const publicNames = new Set();
    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) throw new Error(`MCP server "${server.name}" returned a tool without a name`);
      if (desired.has(tool.name)) throw new Error(`MCP server "${server.name}" returned duplicate tool "${tool.name}"`);
      const base = makeToolDefinition(server, tool, callFn);
      const definition = materializeDefinition(base, undefined, false);
      if (publicNames.has(definition.name)) throw new Error(`MCP server "${server.name}" returned tools that normalize to duplicate name "${definition.name}"`);
      publicNames.add(definition.name);
      desired.set(tool.name, { definition, base, signature: registrationSignature(definition) });
    }

    const previous = new Map();
    for (const [rawName, current] of registrations) {
      const next = desired.get(rawName);
      if (next && next.signature === current.signature) continue;
      previous.set(rawName, current);
      try { current.dispose(); } catch {}
      registrations.delete(rawName);
    }

    const added = [];
    try {
      for (const [rawName, next] of desired) {
        if (registrations.has(rawName)) continue;
        const entry = { ...next, registry: toolsRegistry, dispose: toolsRegistry.register(next.definition) };
        registrations.set(rawName, entry);
        added.push(rawName);
      }
    } catch (error) {
      for (const rawName of added) {
        const entry = registrations.get(rawName);
        try { entry?.dispose(); } catch {}
        registrations.delete(rawName);
      }
      const restoreFailures = [];
      for (const [rawName, entry] of previous) {
        try {
          entry.dispose = toolsRegistry.register(entry.definition);
          registrations.set(rawName, entry);
        } catch (restoreError) {
          restoreFailures.push(`${rawName}: ${restoreError?.message ?? restoreError}`);
        }
      }
      if (restoreFailures.length > 0) {
        throw new Error(`${error?.message ?? error}; rollback failed for ${restoreFailures.join(', ')}`);
      }
      throw error;
    }
    return [...desired.values()].map((entry) => entry.definition.name);
  }

  // Register a connected server's tools into the GLOBAL (profile-level) registry.
  function registerToolsGlobal(server, conn, tools) {
    const call = (name, args) => {
      if (!conn.handle) return Promise.reject(new Error(`MCP server "${server.name}" is not connected`));
      return conn.handle.call(name, args);
    };
    const names = syncToolRegistrations(ctx.tools, server, conn.tools, tools, call);
    conn.toolCount = tools.length;
    conn.status = 'connected';
    conn.error = '';
    setGlobalTools(server.name, names);
    ctx.logger.info(`mcp-manager: ${server.name} connected, ${tools.length} tools`);
  }

  // Track the exact global tool names owned by one global server so workspace
  // `exclude` masking can deny them (restrict() accepts only known global names).
  function setGlobalTools(serverName, names) {
    const set = new Set(names);
    const previous = globalToolsByServer.get(serverName);
    if (previous && previous.size === set.size && [...set].every((name) => previous.has(name))) return;
    if (set.size > 0) globalToolsByServer.set(serverName, set);
    else globalToolsByServer.delete(serverName);
    reconcileRestrictions(serverName);
  }

  function clearGlobalTools(serverName) {
    if (!globalToolsByServer.has(serverName)) return;
    globalToolsByServer.delete(serverName);
    reconcileRestrictions(serverName);
  }

  async function listAllTools(handle) {
    const tools = [];
    const seenCursors = new Set();
    let cursor;
    do {
      const listed = await handle.listTools(cursor);
      if (!Array.isArray(listed?.tools)) throw new Error('MCP tools/list returned no tools array');
      tools.push(...listed.tools);
      const next = typeof listed.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : undefined;
      if (next && seenCursors.has(next)) throw new Error(`MCP tools/list repeated cursor "${next}"`);
      if (next) seenCursors.add(next);
      cursor = next;
    } while (cursor !== undefined);
    return tools;
  }

  // ---------- HTTP-with-SSE transport ----------
  //
  // MCP has two generations of HTTP transport, and they are not interchangeable:
  //
  //   Streamable HTTP : POST <url>                    -> the JSON-RPC result is the POST response body
  //   HTTP with SSE   : GET  <url>                    -> a long-lived event stream; its first
  //                                                       `event: endpoint` frame advertises the
  //                                                       session target (`?sessionId=…`)
  //                     POST <advertised endpoint>    -> 202 Accepted with an empty body;
  //                                                       the JSON-RPC result arrives asynchronously
  //                                                       as an `event: message` frame on the stream
  //
  // `parseRpc`'s SSE handling only covers a *response body* that happens to be SSE-framed.
  // A real SSE session needs the GET stream first, which is why such servers answer a bare
  // POST with e.g. `400 sessionId query parameter is not provided` (BurpMCP-Ultra does).
  // `openSseEndpoint` detects that shape and `openSseSession` speaks the rest of the protocol.

  /** A response is worth retrying as an SSE session only for these shapes. */
  function looksLikeSseEndpoint(resp, parsed) {
    if (parsed) return false;                                  // already a JSON-RPC payload
    if (resp.status >= 200 && resp.status < 300) return true;   // 2xx but not JSON (202/empty)
    return /session\s*id/i.test(String(resp.text ?? ''));       // error text names a session id
  }

  /** Turn an `event:`/`data:` frame into JSON-RPC messages, forwarding each one. */
  function dispatchSseFrame(block, onMessage) {
    let event = null;
    const data = [];
    for (const line of String(block).replace(/\r\n/g, '\n').split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (event === 'endpoint') return { endpoint: data.join('\n').trim() };
    for (const message of parseSseMessages(`${block}\n\n`)) onMessage?.(message);
    return null;
  }

  /**
   * Open the GET stream and resolve the advertised POST target.
   * `closed` is polled by the caller's retry loop, so a stream teardown simply
   * rejects the read and lets the caller decide whether to reconnect.
   */
  async function openSseSession(server, handle, abortController, onMessage, waiters) {
    const resp = await fetch(server.url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', ...authHeaders(server, handle) },
      signal: abortController.signal,
      redirect: 'manual',
    });
    if (resp.status === 401) {
      // Surface the server's own wording — "missing or invalid token" is far more
      // actionable than a bare "authentication required".
      const reason = serverReason(resp);
      const error = new Error(`HTTP 401: ${reason || 'authentication required'}`);
      error.status = 401;
      throw error;
    }
    if (resp.status === 403) {
      // fetch() bodies are streams; serverReason expects the buffered shape.
      const text = await resp.text().catch(() => '');
      const scopeError = await insufficientScopeError(server, { status: 403, headers: resp.headers, text }, 'sse');
      if (scopeError) throw scopeError;
    }
    if (!resp.ok || !resp.body) throw new Error(`SSE GET HTTP ${resp.status}`);

    let endpointResolve;
    const endpointReady = new Promise((resolve) => { endpointResolve = resolve; });
    const decoder = new TextDecoder();
    let buffer = '';
    let sawEndpoint = false;

    // Consume frames for the lifetime of the stream. Both the endpoint frame and
    // every JSON-RPC reply travel this one connection. The stream ending means the
    // session is gone, so pending callers are failed rather than left to time out.
    let streamEnded = false;
    const endStream = () => {
      if (streamEnded) return;
      streamEnded = true;
      for (const waiter of waiters.values()) {
        waiter.timer.cancel();
        waiter.reject(new Error('SSE stream closed'));
      }
      waiters.clear();
      if (!handle.closed) handle.onStreamClosed?.();
    };
    void (async () => {
      try {
        for await (const chunk of resp.body) {
          buffer += decoder.decode(chunk, { stream: true });
          buffer = buffer.replace(/\r\n/g, '\n');
          let split;
          while ((split = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            const found = dispatchSseFrame(block, onMessage);
            if (found?.endpoint && !sawEndpoint) {
              sawEndpoint = true;
              endpointResolve(found.endpoint);
            }
          }
        }
        buffer += decoder.decode();
        for (const message of parseSseMessages(buffer)) onMessage?.(message);
      } catch {
        // Aborted or dropped — treated the same as a clean end below.
      } finally {
        if (!sawEndpoint) endpointResolve(null);
        endStream();
      }
    })();

    const endpoint = await Promise.race([
      endpointReady,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(undefined), 15000);
        timer.unref?.();
      }),
    ]);
    if (!endpoint) {
      abortController.abort();
      throw new Error('SSE stream did not advertise an endpoint within 15s');
    }

    let endpointUrl;
    try {
      endpointUrl = new URL(endpoint, server.url).toString();
    } catch {
      abortController.abort();
      throw new Error('SSE stream advertised an unusable endpoint');
    }
    return { endpointUrl };
  }

  /** POST one JSON-RPC message to the advertised session endpoint. */
  async function sseSessionPost(server, handle, endpointUrl, payload, timeoutMs = 60000) {
    const controller = new AbortController();
    const timer = rpcTimeout(() => controller.abort(new Error(`MCP request timeout after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    try {
      const resp = await fetch(endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...authHeaders(server, handle) },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: 'manual',
      });
      if (resp.status === 401) {
        const reason = serverReason(resp);
        const error = new Error(`HTTP 401: ${reason || 'authentication required'}`);
        error.status = 401;
        throw error;
      }
      if (resp.status === 403) {
        const text = await resp.text().catch(() => '');
        const scopeError = await insufficientScopeError(server, { status: 403, headers: resp.headers, text }, payload.method ?? 'sse', { requireFlag: payload.method === 'tools/call' });
        if (scopeError) throw scopeError;
        throw new Error(`POST HTTP 403${text ? `: ${serverReason({ text })}` : ''}`);
      }
      if (resp.status >= 400) {
        const reason = serverReason(resp);
        throw new Error(`POST HTTP ${resp.status}${reason ? `: ${reason}` : ''}`);
      }
      // 202 Accepted with an empty body is the normal SSE-session reply.
      await resp.body?.cancel().catch(() => {});
      return true;
    } finally {
      timer.cancel();
    }
  }

  /**
   * Run a request over an SSE session, correlating the reply by JSON-RPC id.
   * Replies are delivered by the stream pump, so this only needs a waiter table.
   */
  function sseSessionCall(server, handle, endpointUrl, waiters) {
    return (method, params, { isNotification = false, timeoutMs = 60000 } = {}) => {
      const payload = { jsonrpc: '2.0', method };
      if (params !== undefined) payload.params = params;
      if (isNotification) {
        return sseSessionPost(server, handle, endpointUrl, payload, timeoutMs).then(() => null);
      }
      const id = rpcSeq++;
      payload.id = id;
      return new Promise((resolve, reject) => {
        const timer = rpcTimeout(() => {
          waiters.delete(id);
          reject(new Error(`MCP ${method} timeout after ${timeoutMs}ms (no SSE reply)`));
        }, timeoutMs);
        timer.unref?.();
        waiters.set(id, { resolve, reject, timer });
        sseSessionPost(server, handle, endpointUrl, payload, timeoutMs).catch((error) => {
          waiters.delete(id);
          timer.cancel();
          reject(error);
        });
      });
    };
  }

  /** Resolve a pending waiter for one JSON-RPC reply frame. */
  function settleSseReply(handle, waiters, message) {
    if (message?.id == null || !waiters.has(message.id)) return;
    const waiter = waiters.get(message.id);
    waiters.delete(message.id);
    waiter.timer.cancel();
    if (message.error) waiter.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
    else waiter.resolve(message.result);
  }

  /** Read the server's own error wording out of a response body, if any. */
  function serverReason(resp) {
    const raw = typeof resp?.text === 'string' ? resp.text : '';
    if (!raw) return '';
    try {
      const parsed = JSON.parse(raw);
      return redactDetail(parsed?.error?.message ?? parsed?.error ?? parsed?.message ?? raw).slice(0, 200);
    } catch {
      return redactDetail(raw).slice(0, 200);
    }
  }

  /** Emit the protocol-revision notice for one `initialize` result. */
  function logProtocolVersion(server, initResult) {
    const notice = protocolVersionNotice(server.name, initResult);
    if (!notice) return;
    if (notice.level === 'warn') ctx.logger.warn(notice.message);
    else ctx.logger.info(notice.message);
  }

  // Open an HTTP-with-SSE session and return a handle with the same contract as
  // `openHttp`, so callers (global and workspace tiers) do not special-case it.
  async function openSse(server) {
    const handle = {
      kind: 'http', sessionId: null, transport: 'sse', tools: [], closed: false,
      onNotification: null, notificationStarted: false, notificationController: null,
      call: () => Promise.reject(new Error('not connected')),
      listTools: () => Promise.reject(new Error('not connected')),
      startNotifications: () => {},   // the session stream already carries notifications
      close() {
        handle.closed = true;
        handle.notificationController?.abort();
      },
    };

    const controller = new AbortController();
    handle.notificationController = controller;
    handle.notificationStarted = true;   // the session stream already carries notifications

    const waiters = new Map();
    // One dispatcher settles replies by id and forwards everything else
    // (notifications) to the handle's listener.
    const onMessage = (message) => {
      if (message?.id != null) settleSseReply(handle, waiters, message);
      else if (typeof message?.method === 'string') handle.onNotification?.(message);
    };

    try {
      const session = await openSseSession(server, handle, controller, onMessage, waiters);
      handle.sessionId = new URL(session.endpointUrl).searchParams.get('sessionId') ?? null;
      handle.sessionEndpoint = session.endpointUrl;

      const call = sseSessionCall(server, handle, session.endpointUrl, waiters);
      handle.call = (name, args) => call('tools/call', { name, arguments: args }, { timeoutMs: resolveToolCallTimeout(server, config) });
      handle.listTools = (cursor) => call('tools/list', cursor === undefined ? {} : { cursor });

      const init = await call('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-mcp-manager', version: '0.6.0' },
      });
      logProtocolVersion(server, init);
      await call('notifications/initialized', undefined, { isNotification: true }).catch(() => {});
      handle.tools = await listAllTools(handle);
      handle.initResult = init;
      return handle;
    } catch (error) {
      // A failed handshake must not leave an SSE reader alive across retries.
      handle.close();
      throw error;
    }
  }
  // ---------- end HTTP-with-SSE transport ----------

  // The 401 advertises the protected-resource metadata URL (RFC 9728 §5.1).
  // Caching it lets the next authorize skip the whole probing chain.
  // A `scope` in a 401 challenge is the server's own statement of what this
  // endpoint needs (MCP authorization spec, scope selection step 1); it is
  // cached as `challengeScope` and ranked above the metadata scopes. A 403
  // `insufficient_scope` challenge must *not* be cached the same way: it names
  // scopes required *on top of* the token's current grant, so treating it as
  // the base selection would replace (not extend) the advertised scopes.
  async function captureResourceMetadata(server, resp, { cacheScope = true } = {}) {
    const challenge = parseBearerChallenge(resp.headers?.get?.('www-authenticate'));
    if (!challenge) return;
    let changed = false;
    const url = challenge.resource_metadata;
    if (url && /^https?:\/\//.test(url) && server.oauth?.resourceMetadataUrl !== url) {
      server.oauth = server.oauth ?? {};
      server.oauth.resourceMetadataUrl = url;
      changed = true;
    }
    const scope = cacheScope ? cleanScope(challenge.scope) : '';
    if (scope && server.oauth?.challengeScope !== scope) {
      server.oauth = server.oauth ?? {};
      server.oauth.challengeScope = scope;
      changed = true;
    }
    if (changed) await persistServer(server);
  }

  // A 403 from an authenticated OAuth request means the token is valid but not
  // enough: RFC 6750 §3.1 `insufficient_scope`, or a server (Laravel MCP,
  // Passport) that answers a scope-less token with a bare 403. Either way the
  // fix is a new authorization, not a retry, so report it as such.
  async function insufficientScopeError(server, resp, what, { requireFlag = false } = {}) {
    if (resp.status !== 403 || server.authMode !== 'oauth' || !server.oauth?.tokens?.access_token) return null;
    const challenge = parseBearerChallenge(resp.headers?.get?.('www-authenticate'));
    const flagged = challenge?.error === 'insufficient_scope';
    // A 403 that names some other error is not about scope; a bare 403 from a
    // single tool call may be a per-tool permission denial, not the token.
    if (challenge?.error && !flagged) return null;
    if (requireFlag && !flagged) return null;
    // Only the resource_metadata pointer is cached here: the challenged scopes
    // belong in `insufficientScope` so `effectiveScope` adds them to the base
    // selection rather than letting them replace it.
    await captureResourceMetadata(server, resp, { cacheScope: false });
    let scope = cleanScope(challenge?.scope);
    if (!scope) {
      // A bare 403 names nothing; the advertised scopes are the best statement
      // of what this resource needs.
      let md = null;
      try { md = await discoverAndPersist(server); } catch {}
      scope = baseScope(server, md).scope;
    }
    server.oauth.insufficientScope = { scope, at: Date.now() };
    const reason = serverReason(resp);
    const error = new Error(`insufficient scope${scope ? ` (requires: ${scope})` : ''}: re-authenticate to grant access${reason ? ` — server said: ${reason}` : ''}`);
    error.status = 403;
    error.insufficientScope = true;
    error.requiredScope = scope;
    recordAttempt(server, { phase: what, url: server.url, status: 403, detail: error.message });
    return error;
  }

  // Establish an HTTP transport: initialize, fetch tools/list, and return a
  // handle that both the global and the workspace tiers can register from.
  async function openHttp(server) {
    const handle = {
      kind: 'http', sessionId: null, transport: null, tools: [], closed: false,
      onNotification: null, notificationStarted: false, notificationController: null,
      call: () => Promise.reject(new Error('not connected')),
      listTools: () => Promise.reject(new Error('not connected')),
      startNotifications: () => {},
      close() {
        handle.closed = true;
        handle.notificationController?.abort();
      },
    };
    const initPayload = createInitializePayload();
    const initId = initPayload.id;
    await ensureFreshToken(server);
    let resp = await httpPostJson(server.url, authHeaders(server, handle), initPayload);
    if (resp.status === 401 && server.authMode === 'oauth' && (await refreshTokens(server))) {
      resp = await httpPostJson(server.url, authHeaders(server, handle), initPayload);
    }
    if (resp.status === 401) {
      // The 401 advertises which authorization server protects this endpoint.
      await captureResourceMetadata(server, resp);
      // Prefer the server's own wording when it supplies one.
      const reason = serverReason(resp);
      throw new Error(`HTTP 401: ${reason || 'authentication required'}`);
    }
    const scopeError = await insufficientScopeError(server, resp, 'initialize');
    if (scopeError) throw scopeError;
    const init = parseRpc(resp, initId, handle);

    // A server that answers a bare POST with a session-id complaint is speaking
    // HTTP-with-SSE, not Streamable HTTP — retry it over a real SSE session.
    if (!init && looksLikeSseEndpoint(resp, init)) {
      const why = `HTTP ${resp.status}${serverReason(resp) ? `: ${serverReason(resp)}` : ''}`;
      try {
        const sseHandle = await openSse(server);
        ctx.logger.info(`mcp-manager: ${server.name} connected over ${sseHandle.transport} transport (Streamable HTTP probe: ${why})`);
        return sseHandle;
      } catch (error) {
        throw new Error(`server looks like HTTP-with-SSE but the SSE session failed (Streamable HTTP probe: ${why}): ${error?.message ?? error}`);
      }
    }

    if (resp.status >= 400) throw new Error(`initialize HTTP ${resp.status}${serverReason(resp) ? `: ${serverReason(resp)}` : ''}`);
    if (!init || init.error) throw new Error(`initialize failed: ${serverReason(resp)}`);
    logProtocolVersion(server, init.result);
    const sid = resp.headers?.get?.('mcp-session-id');
    handle.sessionId = sid ?? null;
    await mcpRpc(server, 'notifications/initialized', undefined, handle, { isNotification: true }).catch(() => {});
    handle.listTools = (cursor) => mcpRpc(server, 'tools/list', cursor === undefined ? {} : { cursor }, handle);
    handle.tools = await listAllTools(handle);
    handle.call = (name, args) => mcpRpc(server, 'tools/call', { name, arguments: args }, handle, { timeoutMs: resolveToolCallTimeout(server, config) });
    if (init.result?.capabilities?.tools?.listChanged === true) {
      handle.startNotifications = () => startHttpNotificationStream(server, handle);
    }
    return handle;
  }

  // Establish a stdio transport (spawns the child) and fetch tools/list.
  async function openStdio(server) {
    const handle = {
      kind: 'stdio', sessionId: null, transport: null, tools: [], closed: false,
      onNotification: null,
      call: () => Promise.reject(new Error('not connected')),
      listTools: () => Promise.reject(new Error('not connected')),
      startNotifications: () => {},
      close() {
        if (handle.closed) return;
        handle.closed = true;
        handle.transport?.close();
      },
    };
    const transport = spawnStdio(server, (message) => handle.onNotification?.(message));
    handle.transport = transport;
    try {
      const stdioInit = await transport.request('initialize', { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'dsh-mcp-manager', version: '0.6.0' } });
      logProtocolVersion(server, stdioInit);
      transport.notify('notifications/initialized');
      handle.listTools = (cursor) => transport.request('tools/list', cursor === undefined ? {} : { cursor });
      handle.tools = await listAllTools(handle);
      handle.call = (name, args) => transport.request('tools/call', { name, arguments: args }, resolveToolCallTimeout(server, config));
      return handle;
    } catch (error) {
      handle.close();
      throw error;
    }
  }

  // ---------- reconnect with exponential backoff ----------
  //
  // A failed connect used to leave the server in `error` until the user pressed
  // reconnect, so starting DSH before the MCP server was a permanent dead end.
  // Retries back off 3s → 6s → 12s … capped at 60s, and reset on success.
  // `needs-auth` is never retried: it needs a browser round trip, not patience.
  const RECONNECT_BASE_MS = 3000;
  const RECONNECT_MAX_MS = 60000;
  const reconnectAttempts = new Map();   // serverId -> consecutive failures
  const reconnectTimers = new Map();     // serverId -> pending timer

  function cancelReconnect(serverId, { resetAttempts = false } = {}) {
    const timer = reconnectTimers.get(serverId);
    if (timer) { clearTimeout(timer); reconnectTimers.delete(serverId); }
    if (resetAttempts) reconnectAttempts.delete(serverId);
  }

  /**
   * Queue a reconnect.
   * @param immediate 用于"本来连着、突然断了"（SSE 流被服务端关闭）：
   *                  这是既定会话失效，不是启动竞态，没必要让用户等一个退避周期。
   */
  function scheduleReconnect(server, { immediate = false } = {}) {
    cancelReconnect(server.id);
    if (pluginDisposed || server.enabled === false || !state.servers.includes(server)) return;
    if (immediate) reconnectAttempts.delete(server.id);
    const attempt = (reconnectAttempts.get(server.id) ?? 0) + 1;
    reconnectAttempts.set(server.id, attempt);
    const delay = immediate ? 0 : Math.min(RECONNECT_BASE_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS);
    const timer = setTimeout(() => {
      reconnectTimers.delete(server.id);
      // The server may have been deleted, disabled, or reconnected in the meantime.
      if (pluginDisposed || server.enabled === false || !state.servers.includes(server)) return;
      ctx.logger.info(`mcp-manager: reconnecting ${server.name}${immediate ? '' : ` (attempt ${attempt})`}`);
      void connect(server);
    }, delay);
    timer.unref?.();
    reconnectTimers.set(server.id, timer);
    const conn = live.get(server.id);
    if (conn) conn.reconnectInMs = delay;
  }
  // ---------- end reconnect ----------

  async function openServer(server) {
    if ((server.type ?? 'http') === 'stdio') return openStdio(server);
    return openHttp(server);
  }

  async function connect(server) {
    if (pluginDisposed || server.enabled === false || !state.servers.includes(server)) return live.get(server.id);
    cancelReconnect(server.id); // a manual retry supersedes any queued one, but keeps the backoff count
    const conn = setLive(server.id, { status: 'connecting', error: '' });
    conn.name = server.name;
    const attempt = Symbol('connect');
    conn.connectAttempt = attempt;
    const isCurrent = () => !pluginDisposed && server.enabled !== false && state.servers.includes(server)
      && live.get(server.id) === conn && conn.connectAttempt === attempt;
    try {
      // Reap any previous transport (a prior stdio child) before respawning.
      try { conn.handle?.close?.(); } catch {}
      const handle = await openServer(server);
      if (!isCurrent()) {
        try { handle.close?.(); } catch {}
        return conn;
      }
      conn.handle = handle;
      conn.sessionId = handle.sessionId;
      conn.transport = handle.transport;
      registerToolsGlobal(server, conn, handle.tools);
      recordAttempt(server, { phase: 'tools/list', url: server.url ?? server.command ?? '', status: 200, detail: `${handle.tools.length} tools listed` });
      bindToolsChanged(server, handle, async () => {
        const tools = await listAllTools(handle);
        if (!isCurrent() || conn.handle !== handle || handle.closed) return;
        handle.tools = tools;
        registerToolsGlobal(server, conn, handle.tools);
      });
      // An SSE session dies with its stream. Without this the handle stays
      // "connected" while every call blocks until its timeout.
      handle.onStreamClosed = () => {
        if (!isCurrent() || conn.handle !== handle) return;
        ctx.logger.warn(`mcp-manager: ${server.name} SSE stream closed; reconnecting`);
        disposeRegistrations(conn.tools);
        conn.toolCount = 0;
        clearGlobalTools(server.name);
        conn.status = 'error';
        conn.error = 'SSE stream closed';
        scheduleReconnect(server, { immediate: true });
      };
      reconnectAttempts.delete(server.id);
      conn.reconnectInMs = 0;
    } catch (error) {
      if (!isCurrent()) return conn;
      disposeRegistrations(conn.tools);
      conn.toolCount = 0;
      try { conn.handle?.close?.(); } catch {}
      conn.handle = null;
      conn.transport = null;
      clearGlobalTools(server.name);
      conn.status = (server.type ?? 'http') !== 'stdio' && server.authMode === 'oauth'
        && (!server.oauth?.tokens || server.oauth?.needsReauth || error?.insufficientScope) ? 'needs-auth' : 'error';
      conn.error = server.oauth?.needsReauth
        ? `re-authorization required (${server.oauth?.lastRefreshError || 'invalid_grant'})`
        : describeError(error);
      if ((server.type ?? 'http') !== 'stdio') {
        recordAttempt(server, { phase: 'initialize', url: server.url, status: 0, detail: conn.error });
      }
      ctx.logger.warn(`mcp-manager: ${server.name} ${conn.status}: ${conn.error}`);
      // needs-auth requires a browser round trip; retrying it would just spin.
      if (conn.status !== 'needs-auth') scheduleReconnect(server);
    }
    return conn;
  }

  function disconnect(serverId) {
    cancelReconnect(serverId, { resetAttempts: true });
    const conn = live.get(serverId);
    if (!conn) return;
    live.delete(serverId);
    disposeRegistrations(conn.tools);
    try { conn.handle?.close?.(); } catch {}
    if (conn.name) clearGlobalTools(conn.name);
  }

  // ---------- workspace (per-workspace) MCP isolation ----------

  function wsConfigPath(cwd) {
    return join(cwd, WORKSPACE_CONFIG_REL);
  }

  function canonicalize(cwd) {
    try { return realpathSync(cwd); } catch { return cwd; }
  }

  function knownWorkspacePath(path) {
    if (!isAbsolute(path)) return null;
    let canonical;
    try { canonical = realpathSync(path); } catch { return null; }
    if (workspaces.has(canonical)) return canonical;
    const registry = ctx.get('workspaceRegistry');
    if (!registry || typeof registry.list !== 'function') return null;
    return registry.list().some((ws) => typeof ws?.path === 'string' && canonicalize(ws.path) === canonical) ? canonical : null;
  }

  // Stable, deterministic server id derived from (canonical workspace, name) so
  // an OAuth callback can re-locate the server across config rescans.
  function workspaceServerId(wsPath, name) {
    return `ws-${createHash('sha256').update(`${wsPath}\n${name}`).digest('hex').slice(0, 20)}`;
  }

  function workspaceTokenKey(wsPath, name) {
    return `${wsPath}\n${name}`;
  }

  // Persist OAuth client registration + tokens for one server, routing to the
  // global state or the per-workspace token slot depending on where it lives.
  async function persistServer(server, options) {
    if (server.wsPath) {
      const key = workspaceTokenKey(server.wsPath, server.name);
      if (server.oauth) state.workspaceTokens[key] = { oauth: server.oauth };
      else delete state.workspaceTokens[key];
    }
    await saveState(state, options);
  }

  // Set a server's auth/connection status in whichever tier it belongs to.
  function setServerAuthStatus(server, status, error = '') {
    if (server.wsPath) {
      const ws = workspaces.get(server.wsPath);
      const wc = ws?.servers.get(server.name);
      if (wc) { wc.status = status; wc.error = error; }
    } else {
      setLive(server.id, { status, error });
    }
  }

  // Resolve a server by its (globally unique) id across both tiers.
  function findServerById(id) {
    const g = state.servers.find((s) => s.id === id);
    if (g) return { server: g, wsPath: null, wsConn: null };
    for (const [wsPath, ws] of workspaces) {
      for (const wc of ws.servers.values()) {
        if (wc.server.id === id) return { server: wc.server, wsPath, wsConn: wc };
      }
    }
    return null;
  }

  // Resolve a workspace row that is listed from disk but not loaded: no agent
  // has attached to its workspace yet. Such a row is still addressable because
  // its id is deterministic (workspaceServerId), and that id is what a later
  // rescan assigns — so a log read before and after loading is the same stream.
  function findProjectedWorkspaceById(id) {
    const registry = ctx.get('workspaceRegistry');
    if (!registry || typeof registry.list !== 'function') return null;
    for (const ws of registry.list()) {
      const path = ws?.path;
      if (typeof path !== 'string' || path.length === 0) continue;
      const canonical = canonicalize(path);
      if (workspaces.has(canonical)) continue; // already loaded; handled elsewhere
      const cfg = readWorkspaceConfig(path);
      for (const server of cfg.servers) {
        if (workspaceServerId(canonical, server.name) !== id) continue;
        server.id = id;
        server.wsPath = canonical;
        return { server, wsPath: canonical, wsConn: null };
      }
    }
    return null;
  }

  function normalizeWorkspaceServer(name, cfg, cwd) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(name)) return null;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
    const type = cfg.type === 'stdio' ? 'stdio' : 'http';
    if (type === 'stdio') {
      const command = String(cfg.command ?? '').trim();
      if (!command) return null;
      const server = { id: `ws-${b64url(randomBytes(8))}`, name, type: 'stdio', command, args: parseArgs(cfg.args), env: parseEnv(cfg.env) };
      applyTimeout(server, cfg.timeout);
      const wcwd = String(cfg.cwd ?? '').trim();
      server.cwd = wcwd || cwd;
      return server;
    }
    const url = String(cfg.url ?? '').trim();
    if (!/^https?:\/\//.test(url)) return null;
    const authMode = normalizeAuthMode(cfg.authMode);
    const server = { id: `ws-${b64url(randomBytes(8))}`, name, type: 'http', url, authMode, headers: parseEnv(cfg.headers), headerEnv: parseEnv(cfg.headerEnv) };
    applyTimeout(server, cfg.timeout);
    if (authMode === 'static') {
      server.tokenEnv = String(cfg.tokenEnv ?? '').trim();
    } else if (authMode === 'oauth') {
      // Hand-written configs may carry the manual client credentials too.
      try { applyOauthFields(server, parseOauthFields(cfg)); } catch { /* ignore invalid optional fields */ }
    }
    return server;
  }

  // One normalizer for every reader/writer of a name list: a hand-written
  // `" name "` must not become an untoggleable entry, and writers must not leave
  // padded duplicates behind.
  function normalizeNameList(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))];
  }

  // ---------- workspace trust ----------
  // `<workspace>/.dsh/dshmm/mcp.json` is attacker-controlled until the user
  // approves it: opening a repository must never run the commands it declares.
  // Approval is per entry and bound to a fingerprint of that entry, so adding
  // or editing a command/args/env asks again, while toggling `disabled` does
  // not. The record lives in the state file, never in the workspace itself.
  function sortedEntries(value) {
    return Object.fromEntries(Object.entries(value ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  // The fields that decide what a server runs and where its data goes. One
  // projection feeds both the reconnect comparison and the trust fingerprint,
  // so a field added here cannot be honored by one and ignored by the other.
  function serverIdentity(server, { includeTimeout = false } = {}) {
    const identity = {
      type: server.type ?? 'http',
      command: server.command ?? '',
      args: server.args ?? [],
      env: server.env ?? {},
      cwd: server.cwd ?? '',
      url: server.url ?? '',
      authMode: server.authMode ?? '',
      headers: server.headers ?? {},
      headerEnv: server.headerEnv ?? {},
      tokenEnv: server.tokenEnv ?? '',
      clientId: server.clientId ?? '',
      clientSecretEnv: server.clientSecretEnv ?? '',
      clientName: server.clientName ?? '',
      scope: server.scope ?? '',
    };
    if (includeTimeout) identity.timeout = normalizeTimeout(server.timeout);
    return identity;
  }

  function workspaceServerFingerprint(server) {
    // `timeout` and the `disabled`/`exclude` switches are deliberately absent:
    // they cannot change the executed command, and re-approving for them would
    // train users to click through the prompt. Maps are key-sorted and the cwd
    // is canonicalized so a reordering or a symlinked workspace keeps its
    // approval.
    const identity = serverIdentity(server);
    identity.env = sortedEntries(identity.env);
    identity.headers = sortedEntries(identity.headers);
    identity.headerEnv = sortedEntries(identity.headerEnv);
    identity.cwd = identity.cwd ? canonicalize(identity.cwd) : '';
    return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32);
  }

  function isWorkspaceServerTrusted(wsPath, server) {
    // Check the record first: the common case (no approval yet) must not pay
    // for a fingerprint.
    const record = state.workspaceTrust?.[wsPath]?.[server.name];
    return record !== undefined && record.fingerprint === workspaceServerFingerprint(server);
  }

  // Approve the given entries, or every entry the workspace declares when
  // `servers` is omitted. A changed entry has a new fingerprint and needs this
  // again; an invalid config approves nothing, because the loader cannot tell
  // what it would run.
  async function approveWorkspaceServers(wsPath, servers = null) {
    let list = servers;
    if (!list) {
      const ws = workspaces.get(wsPath);
      const cfg = readWorkspaceConfig(ws?.rawPath ?? wsPath);
      if (cfg.error) throw new Error(cfg.error);
      list = cfg.servers;
    }
    const approvedAt = new Date().toISOString();
    state.workspaceTrust ??= {};
    state.workspaceTrust[wsPath] ??= {};
    for (const server of list) {
      state.workspaceTrust[wsPath][server.name] = { fingerprint: workspaceServerFingerprint(server), approvedAt };
    }
    await saveState(state);
  }

  async function revokeWorkspace(wsPath) {
    if (!state.workspaceTrust?.[wsPath]) return;
    delete state.workspaceTrust[wsPath];
    await saveState(state);
  }

  async function revokeWorkspaceEntry(wsPath, name) {
    if (!state.workspaceTrust?.[wsPath]?.[name]) return;
    delete state.workspaceTrust[wsPath][name];
    await saveState(state);
  }

  function readWorkspaceConfig(cwd) {
    try {
      const raw = JSON.parse(readFileSync(wsConfigPath(cwd), 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('root must be a JSON object');
      const mcpServers = raw?.mcpServers;
      const servers = [];
      if (mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers)) {
        for (const [name, cfg] of Object.entries(mcpServers)) {
          const server = normalizeWorkspaceServer(name, cfg, cwd);
          if (server) servers.push(server);
        }
      }
      const exclude = normalizeNameList(raw?.exclude);
      // Per-workspace off switch. Names may be global or workspace-local; an
      // unknown name is ignored (logged once when the list changes) rather than
      // failing the whole file.
      const disabled = normalizeNameList(raw?.disabled);
      return { servers, exclude, disabled, error: '' };
    } catch (error) {
      if (error?.code === 'ENOENT') return { servers: [], exclude: [], disabled: [], error: '' };
      return { servers: [], exclude: [], disabled: [], error: `invalid ${WORKSPACE_CONFIG_REL}: ${error?.message ?? error}` };
    }
  }

  // Read/write the raw workspace config object (preserving mcpServers entries).
  function readWorkspaceRaw(cwd) {
    try {
      const raw = JSON.parse(readFileSync(wsConfigPath(cwd), 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('root must be a JSON object');
      return raw;
    } catch (error) {
      if (error?.code === 'ENOENT') return {};
      throw new Error(`invalid ${WORKSPACE_CONFIG_REL}: ${error?.message ?? error}`);
    }
  }

  function writeWorkspaceRaw(cwd, raw) {
    mkdirSync(dirname(wsConfigPath(cwd)), { recursive: true });
    writeFileSync(wsConfigPath(cwd), JSON.stringify(raw, null, 2) + '\n');
  }

  // Normalize + validate a flat server payload (from the Settings form) into a
  // Claude/Codex-style `mcpServers[name]` entry. Returns { name, entry } or { error }.
  // `current` (on an edit) keeps a field the payload omits, matching the global
  // PUT: a partial client must not silently erase the OAuth credentials.
  function buildWorkspaceEntry(body, current = null) {
    const name = String(body?.name ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return { error: 'name must be 1-32 chars of [A-Za-z0-9_-] (it becomes the mcp__<name>__ tool prefix)' };
    const type = body?.type === 'stdio' ? 'stdio' : 'http';
    const entry = { type };
    applyTimeout(entry, body?.timeout);
    if (type === 'stdio') {
      const command = String(body?.command ?? '').trim();
      if (!command) return { error: 'stdio server requires a command (executable, e.g. npx / uvx / python)' };
      entry.command = command;
      entry.args = parseArgs(body?.args);
      entry.env = parseEnv(body?.env);
      const cwd = String(body?.cwd ?? '').trim();
      if (cwd) entry.cwd = cwd;
    } else {
      const url = String(body?.url ?? '').trim();
      if (!/^https?:\/\//.test(url)) return { error: 'url must be an http(s) URL' };
      entry.url = url;
      entry.authMode = normalizeAuthMode(body?.authMode);
      entry.headers = parseEnv(body?.headers);
      entry.headerEnv = parseEnv(body?.headerEnv);
      if (entry.authMode === 'static') {
        entry.tokenEnv = String(body?.tokenEnv ?? '').trim();
      } else if (entry.authMode === 'oauth') {
        let fields;
        try { fields = parseOauthFields(body ?? {}, current ?? {}); } catch (error) { return { error: error?.message ?? String(error) }; }
        if (fields.clientId) entry.clientId = fields.clientId;
        if (fields.clientSecretEnv) entry.clientSecretEnv = fields.clientSecretEnv;
        if (fields.clientName) entry.clientName = fields.clientName;
        if (fields.scope) entry.scope = fields.scope;
      }
    }
    return { name, entry };
  }

  function sameServerConfig(a, b) {
    const norm = (s) => JSON.stringify(serverIdentity(s, { includeTimeout: true }));
    return norm(a) === norm(b);
  }

  // A server name is globally unique across the global tier and every workspace.
  function serverNameTaken(name, exceptWsPath) {
    if (state.servers.some((s) => s.name === name)) return true;
    for (const [path, other] of workspaces) {
      if (path === exceptWsPath) continue;
      for (const otherName of other.servers.keys()) if (otherName === name) return true;
    }
    return false;
  }

  // Workspace retries belong to the connection object, not just its stable id:
  // edits reuse the id but must never let the old entry reconnect or publish.
  function isCurrentWorkspaceServer(wc) {
    return !wc.closed && workspaces.get(wc.server.wsPath)?.servers.get(wc.server.name) === wc;
  }

  function cancelWorkspaceReconnect(wc) {
    clearTimeout(wc.reconnectTimer);
    wc.reconnectTimer = null;
  }

  function projectWorkspace(wc) {
    const ws = workspaces.get(wc.server.wsPath);
    if (ws?.servers.get(wc.server.name) !== wc) return;
    for (const agent of ws.agents) rebuildAgentWorkspace(agent, wc.server.wsPath);
  }

  function scheduleWorkspaceReconnect(wc, { immediate = false } = {}) {
    cancelWorkspaceReconnect(wc);
    if (!isCurrentWorkspaceServer(wc)) return;
    if (immediate) wc.reconnectAttempts = 0;
    const attempt = (wc.reconnectAttempts ?? 0) + 1;
    wc.reconnectAttempts = attempt;
    const delay = immediate ? 0 : Math.min(RECONNECT_BASE_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS);
    wc.reconnectTimer = setTimeout(() => {
      wc.reconnectTimer = null;
      if (!isCurrentWorkspaceServer(wc) || wc.status === 'connected') return;
      ctx.logger.info(`mcp-manager: reconnecting workspace server ${wc.server.name} (attempt ${attempt})`);
      void reconnectWorkspaceServer(wc);
    }, delay);
    wc.reconnectTimer.unref?.();
  }

  function openWorkspaceServer(server) {
    return { server, handle: null, status: 'connecting', error: '', toolCount: 0, tools: [],
      closed: false, opening: null, reconnectTimer: null, reconnectAttempts: 0,
      call: () => Promise.reject(new Error('not connected')) };
  }

  function reconnectWorkspaceServer(wc) {
    if (!isCurrentWorkspaceServer(wc)) return Promise.resolve(wc);
    cancelWorkspaceReconnect(wc);
    if (wc.opening) return wc.opening;
    // Invalidate before close: an intentional SSE shutdown must not requeue.
    const oldHandle = wc.handle;
    wc.handle = null;
    try { oldHandle?.close?.(); } catch {}
    wc.tools = [];
    wc.toolCount = 0;
    wc.call = () => Promise.reject(new Error('not connected'));
    wc.status = 'connecting';
    wc.error = '';
    projectWorkspace(wc);
    if ((wc.server.type ?? 'http') !== 'stdio' && !hasToken(wc.server)) {
      wc.status = 'needs-auth';
      wc.error = wc.server.authMode === 'static' ? 'missing token (set the env var)' : '';
      wc.reconnectAttempts = 0;
      return Promise.resolve(wc);
    }
    wc.opening = openWorkspaceServerInner(wc.server, wc).finally(() => { wc.opening = null; });
    return wc.opening;
  }

  async function openWorkspaceServerInner(server, wc) {
    try {
      const handle = await openServer(server);
      if (!isCurrentWorkspaceServer(wc)) { handle.close(); return wc; }
      if (handle.closed) throw new Error('MCP transport closed during initialization');
      wc.handle = handle;
      wc.tools = handle.tools ?? [];
      wc.toolCount = wc.tools.length;
      wc.status = 'connected';
      wc.error = '';
      wc.reconnectAttempts = 0;
      wc.call = (name, args) => handle.call(name, args);
      recordAttempt(server, { phase: 'tools/list', url: server.url ?? server.command ?? '', status: 200, detail: `${wc.toolCount} tools listed` });
      bindToolsChanged(server, handle, async () => {
        const tools = await listAllTools(handle);
        if (!isCurrentWorkspaceServer(wc) || wc.handle !== handle || handle.closed) return;
        wc.tools = tools;
        wc.toolCount = tools.length;
        projectWorkspace(wc);
      });
      handle.onStreamClosed = () => {
        if (!isCurrentWorkspaceServer(wc) || wc.handle !== handle) return;
        wc.status = 'error';
        wc.error = 'SSE stream closed';
        wc.tools = [];
        wc.toolCount = 0;
        recordAttempt(server, { phase: 'disconnect', url: server.url, status: 0, detail: wc.error });
        projectWorkspace(wc);
        scheduleWorkspaceReconnect(wc, { immediate: true });
      };
      projectWorkspace(wc);
    } catch (error) {
      if (!isCurrentWorkspaceServer(wc)) return wc;
      wc.status = error?.insufficientScope ? 'needs-auth' : 'error';
      wc.error = describeError(error);
      recordAttempt(server, { phase: wc.reconnectAttempts ? 'reconnect' : 'initialize', url: server.url ?? server.command ?? '', status: 0, detail: wc.error });
      ctx.logger.warn(`mcp-manager: workspace server ${server.name} ${wc.status}: ${wc.error}`);
      // Insufficient scope needs a browser round trip; retrying would just spin.
      if (wc.status !== 'needs-auth') scheduleWorkspaceReconnect(wc);
    }
    return wc;
  }

  function closeWorkspaceServer(wc) {
    wc.closed = true;
    cancelWorkspaceReconnect(wc);
    wc.reconnectAttempts = 0;
    const handle = wc.handle;
    wc.handle = null;
    try { handle?.close?.(); } catch {}
    wc.call = () => Promise.reject(new Error('not connected'));
  }

  // A workspace server switched off for this workspace keeps its row (and its
  // OAuth tokens) so re-enabling is one click and needs no re-authorization.
  // A row that is listed but deliberately not connected: `disabled` by the
  // workspace switch, `untrusted` until the user approves it, or `conflict`
  // with a server of the same name from another source. One shape keeps the
  // reconnect path's inert states in one place.
  function inertWorkspaceServer(server, status) {
    const reason = status === 'conflict'
      ? `workspace MCP server "${server.name}" conflicts with another server of the same name`
      : `workspace MCP server "${server.name}" is ${status === 'disabled' ? 'disabled' : 'not approved'} in this workspace`;
    return {
      server, handle: null, status,
      error: status === 'conflict' ? `server name "${server.name}" is already used by another source` : '',
      toolCount: 0, tools: [], call: () => Promise.reject(new Error(reason)),
    };
  }

  function registerWorkspaceTools(agent, wsPath, server, wsConn, registrations) {
    const call = (name, args) => {
      const current = workspaces.get(wsPath)?.servers.get(server.name);
      if (!current || current.status !== 'connected') return Promise.reject(new Error(`workspace MCP server "${server.name}" is not connected`));
      return current.call(name, args);
    };
    syncToolRegistrations(agent.ctx.tools, server, registrations, wsConn.tools, call);
  }

  function disposeAgentScope(st) {
    for (const registrations of st.disposers.values()) disposeRegistrations(registrations);
    st.disposers.clear();
    if (st.restrictDisposer) { try { st.restrictDisposer(); } catch {} st.restrictDisposer = undefined; }
    st.restrictKey = undefined;
  }

  // One exclusion rule for both consumers that must agree — the restrict mask
  // and shadow-stub eligibility — so the two lists cannot drift: a workspace
  // `exclude` (global servers) or `disabled` server hides every global tool
  // that server currently owns.
  function deniedGlobalToolNames(serverNames) {
    const deny = [];
    for (const serverName of new Set(serverNames)) {
      const tools = globalToolsByServer.get(serverName);
      if (tools) for (const t of tools) deny.push(t);
    }
    deny.sort();
    return deny;
  }

  function reconcileRestrictForAgent(agent, ws, st) {
    // `disabled` covers global servers too; workspace-local names are simply not
    // connected, so they never have entries in globalToolsByServer.
    const deny = deniedGlobalToolNames([...(ws.exclude ?? []), ...(ws.disabled ?? [])]);
    const restrictKey = JSON.stringify(deny);
    if (st.restrictKey === restrictKey) return;
    if (st.restrictDisposer) { try { st.restrictDisposer(); } catch {} st.restrictDisposer = undefined; }
    st.restrictKey = restrictKey;
    if (deny.length === 0) return;
    try {
      st.restrictDisposer = agent.ctx.tools.restrict({ deny });
    } catch (error) {
      ctx.logger.warn(`mcp-manager: restrict(${deny.join(', ')}) failed: ${error?.message ?? error}`);
    }
  }

  // Re-evaluate every live agent's mask after a global tool-set change or an
  // `exclude` edit. `_serverName` is informational (which global server changed).
  function reconcileRestrictions(_serverName) {
    for (const [agent, st] of agentScopeState) {
      const ws = workspaces.get(st.wsPath);
      if (!ws) continue;
      reconcileRestrictForAgent(agent, ws, st);
    }
  }

  function rebuildAgentWorkspace(agent, wsPath) {
    const ws = workspaces.get(wsPath);
    let st = agentScopeState.get(agent);
    if (st && st.wsPath !== wsPath) {
      disposeAgentScope(st);
      agentScopeState.delete(agent);
      st = undefined;
    }
    if (!ws) {
      if (st) { disposeAgentScope(st); agentScopeState.delete(agent); }
      return;
    }
    if (!st) {
      st = { wsPath, disposers: new Map(), restrictDisposer: undefined, restrictKey: undefined };
      agentScopeState.set(agent, st);
    }
    const connected = new Set([...ws.servers].filter(([, wc]) => wc.status === 'connected').map(([name]) => name));
    for (const [name, registrations] of st.disposers) {
      if (connected.has(name)) continue;
      disposeRegistrations(registrations);
      st.disposers.delete(name);
    }
    for (const [name, wc] of ws.servers) {
      if (wc.status !== 'connected') continue;
      try {
        let registrations = st.disposers.get(name);
        if (!registrations) st.disposers.set(name, registrations = new Map());
        registerWorkspaceTools(agent, wsPath, wc.server, wc, registrations);
      } catch (error) {
        ctx.logger.warn(`mcp-manager: registering workspace server "${name}" tools failed: ${error?.message ?? error}`);
      }
    }
    reconcileRestrictForAgent(agent, ws, st);
  }

  function releaseWorkspace(wsPath, agent) {
    const st = agentScopeState.get(agent);
    if (st) { disposeAgentScope(st); agentScopeState.delete(agent); }
    const ws = workspaces.get(wsPath);
    if (!ws) return;
    ws.agents.delete(agent);
    if (ws.agents.size === 0) {
      for (const wc of ws.servers.values()) closeWorkspaceServer(wc);
      ws.servers.clear();
      closeWorkspaceWatchers(ws);
      if (ws.watchTimer) clearTimeout(ws.watchTimer);
      ws.watchTimer = null;
      workspaces.delete(wsPath);
      workspaceRescans.delete(wsPath);
    }
  }

  function ensureWorkspace(wsPath, rawPath) {
    let ws = workspaces.get(wsPath);
    if (ws) return ws;
    ws = { path: wsPath, rawPath, servers: new Map(), agents: new Set(), exclude: [], disabled: [], watchStop: null, watchTimer: null, error: '' };
    workspaces.set(wsPath, ws);
    return ws;
  }

  function rescanWorkspace(wsPath) {
    const prev = workspaceRescans.get(wsPath) ?? Promise.resolve();
    const next = prev.then(() => doRescan(wsPath), () => doRescan(wsPath));
    workspaceRescans.set(wsPath, next.then(() => {}, () => {}));
    return next;
  }

  // A global server appearing, disappearing or being renamed decides whether a
  // same-named workspace entry is a conflict. Loaded workspaces must re-derive
  // that decision, or a conflict row outlives the global server that caused it.
  async function rescanLoadedWorkspaces() {
    const paths = [...workspaces.keys()];
    await Promise.all(paths.map((path) => rescanWorkspace(path)));
  }

  function closeWorkspaceWatchers(ws) {
    if (!ws.watchStop) return;
    try { ws.watchStop(); } catch {}
    ws.watchStop = null;
  }

  function ensureWorkspaceWatchers(wsPath, ws) {
    if (ws.watchStop) return;
    const root = ws.rawPath ?? ws.path;
    const configPath = wsConfigPath(root);
    const onChange = (current, previous) => {
      if (current.mtimeMs === previous.mtimeMs && current.ctimeMs === previous.ctimeMs && current.size === previous.size) return;
      if (ws.watchTimer) clearTimeout(ws.watchTimer);
      ws.watchTimer = setTimeout(() => {
        ws.watchTimer = null;
        void rescanWorkspace(wsPath).catch((error) => {
          ctx.logger.warn(`mcp-manager: workspace rescan failed for ${root}: ${error?.message ?? error}`);
        });
      }, 300);
    };
    try {
      watchFile(configPath, { interval: 250 }, onChange);
      ws.watchStop = () => unwatchFile(configPath, onChange);
    } catch (error) {
      ctx.logger.warn(`mcp-manager: cannot watch workspace config ${configPath}: ${error?.message ?? error}`);
    }
  }

  // Warn once per change when a hand-written `disabled` entry names neither a
  // global nor a workspace-local server. It is ignored, never fatal, so one typo
  // cannot break the whole workspace config.
  function reportUnknownDisabled(ws, cfg) {
    const known = new Set([
      ...state.servers.map((server) => server.name),
      ...cfg.servers.map((server) => server.name),
    ]);
    for (const name of cfg.disabled) {
      if (!known.has(name)) ctx.logger.warn(`mcp-manager: workspace ${ws.rawPath ?? ws.path}: "disabled" names unknown server "${name}" (ignored)`);
    }
  }

  async function doRescan(wsPath) {
    const ws = workspaces.get(wsPath);
    if (!ws) return;
    ensureWorkspaceWatchers(wsPath, ws);
    const cfg = readWorkspaceConfig(ws.rawPath ?? ws.path);
    if (cfg.error) {
      ws.error = cfg.error;
      return;
    }
    for (const srv of cfg.servers) {
      srv.id = workspaceServerId(wsPath, srv.name);
      srv.wsPath = wsPath;
      const oauth = state.workspaceTokens?.[workspaceTokenKey(wsPath, srv.name)]?.oauth;
      if (oauth) srv.oauth = oauth;
    }
    const errorChanged = ws.error !== '';
    ws.error = '';
    const excludeChanged = JSON.stringify([...(ws.exclude ?? [])].sort()) !== JSON.stringify([...(cfg.exclude ?? [])].sort());
    const disabledChanged = JSON.stringify([...(ws.disabled ?? [])].sort()) !== JSON.stringify([...(cfg.disabled ?? [])].sort());
    ws.exclude = cfg.exclude;
    ws.disabled = cfg.disabled;
    let changed = excludeChanged || disabledChanged || errorChanged;
    if (disabledChanged) reportUnknownDisabled(ws, cfg);
    const desired = new Map();
    for (const srv of cfg.servers) {
      const disabled = ws.disabled.includes(srv.name);
      // A disabled entry is not registered; if the same name also exists as a
      // global server, the entry masks that global too (one list, one name).
      // An unapproved entry is equally inert: the config comes from the
      // repository, so only the user's approval may execute it.
      const status = disabled
        ? 'disabled'
        : !isWorkspaceServerTrusted(wsPath, srv)
          ? 'untrusted'
          : serverNameTaken(srv.name, wsPath) ? 'conflict' : 'connected';
      desired.set(srv.name, { status, server: srv });
    }
    let tokensDropped = false;
    for (const [name, wc] of ws.servers) {
      if (desired.has(name)) continue;
      closeWorkspaceServer(wc);
      clearAttempts(wc.server.id);
      ws.servers.delete(name);
      const key = workspaceTokenKey(wsPath, name);
      if (state.workspaceTokens[key]) { delete state.workspaceTokens[key]; tokensDropped = true; }
      changed = true;
    }
    if (tokensDropped) await saveState(state);
    for (const [name, entry] of desired) {
      const existing = ws.servers.get(name);
      if (entry.status !== 'connected') {
        // Withdraw the tools and drop the connection, but keep the row (and any
        // OAuth token) so the next state change needs neither a re-add nor a
        // re-auth.
        if (existing?.status === entry.status && sameServerConfig(existing.server, entry.server)) continue;
        if (existing) closeWorkspaceServer(existing);
        ws.servers.set(name, inertWorkspaceServer(entry.server, entry.status));
        if (entry.status === 'untrusted' && existing?.status !== 'untrusted') {
          ctx.logger.info(`mcp-manager: workspace server "${name}" is not approved; approve it in Settings → MCP (${ws.rawPath ?? wsPath})`);
        }
        changed = true;
        continue;
      }
      // Any live state with an unchanged config is already handled by the
      // reconnect path; only a status change or a config edit reconnects.
      if (existing && !INERT_WORKSPACE_STATUSES.has(existing.status)
          && sameServerConfig(existing.server, entry.server)) continue;
      if (existing) closeWorkspaceServer(existing);
      const wc = openWorkspaceServer(entry.server);
      ws.servers.set(name, wc);
      await reconnectWorkspaceServer(wc);
      if (workspaces.get(wsPath) !== ws) return;
      changed = true;
    }
    if (changed) {
      for (const agent of ws.agents) rebuildAgentWorkspace(agent, wsPath);
      reconcileRestrictions();
    }
  }

  // Project one workspace server (live wsConn or on-disk config) into the view
  // shape the settings UI needs, including the transport fields for the editor.
  function workspaceServerView(server, status, toolCount, error) {
    const v = {
      id: server.id,
      name: server.name,
      type: server.type ?? 'http',
      authMode: server.authMode ?? '',
      source: 'workspace',
      timeout: normalizeTimeout(server.timeout),
      status,
      disabled: status === 'disabled',
      toolCount,
      error,
    };
    if (v.type === 'stdio') {
      v.command = server.command;
      v.args = server.args ?? [];
      v.env = server.env ?? {};
      v.cwd = server.cwd ?? '';
    } else {
      v.url = server.url;
      v.headers = server.headers ?? {};
      v.headerEnv = server.headerEnv ?? {};
      if (v.authMode === 'static') v.tokenEnv = server.tokenEnv ?? '';
      v.clientId = server.clientId ?? '';
      v.clientSecretEnv = server.clientSecretEnv ?? '';
      v.clientName = server.clientName ?? '';
      v.scope = server.scope ?? '';
      if (v.authMode === 'oauth' && server.oauth?.insufficientScope) {
        v.insufficientScope = { scope: server.oauth.insufficientScope.scope ?? '' };
      }
    }
    return v;
  }

  function workspaceView(ws) {
    const servers = [...ws.servers.values()];
    return {
      path: ws.rawPath ?? ws.path,
      servers: servers.map((wc) => workspaceServerView(wc.server, wc.status, wc.toolCount, wc.error)),
      exclude: ws.exclude ?? [],
      disabled: ws.disabled ?? [],
      error: ws.error ?? '',
      trusted: Boolean(state.workspaceTrust?.[ws.path]),
      trustPending: servers.filter((wc) => wc.status === 'untrusted').map((wc) => wc.server.name),
    };
  }

  // Enumerate discovered workspaces for the settings UI: every registered
  // workspace (web) plus every directory an agent has actually opened.
  function listWorkspaces() {
    const discovered = [];
    const seen = new Set([...workspaces.values()].map((w) => w.rawPath ?? w.path));
    const registry = ctx.get('workspaceRegistry');
    if (registry && typeof registry.list === 'function') {
      for (const ws of registry.list()) {
        const path = ws?.path;
        if (typeof path === 'string' && path.length > 0) seen.add(path);
      }
    }
    for (const path of seen) {
      const canonical = canonicalize(path);
      const existing = workspaces.get(canonical);
      if (existing) {
        discovered.push(workspaceView(existing));
      } else {
        // Not yet loaded: reflect the on-disk config without connecting. Assign
        // the same deterministic ids a later rescan will use, so the log panel
        // can already address these rows (a per-call random id here would 404
        // the very next request).
        const cfg = readWorkspaceConfig(path);
        const rows = cfg.servers.map((s) => {
          s.id = workspaceServerId(canonical, s.name);
          const status = cfg.disabled.includes(s.name)
            ? 'disabled'
            : isWorkspaceServerTrusted(canonical, s) ? 'configured' : 'untrusted';
          return workspaceServerView(s, status, 0, '');
        });
        discovered.push({
          path,
          servers: rows,
          exclude: cfg.exclude,
          disabled: cfg.disabled,
          error: cfg.error,
          trusted: Boolean(state.workspaceTrust?.[canonical]),
          trustPending: rows.filter((row) => row.status === 'untrusted').map((row) => row.name),
        });
      }
    }
    return discovered;
  }

  function serverView(server) {
    const conn = live.get(server.id);
    const type = server.type ?? 'http';
    const enabled = server.enabled !== false;
    const needsReauth = Boolean(server.oauth?.needsReauth);
    const view = {
      id: server.id,
      name: server.name,
      type,
      enabled,
      timeout: normalizeTimeout(server.timeout),
      status: !enabled
        ? 'disabled'
        : (needsReauth
          ? 'needs-auth'
          : (conn?.status ?? ((type !== 'stdio' && server.authMode === 'oauth' && !server.oauth?.tokens) ? 'needs-auth' : 'disconnected'))),
      toolCount: conn?.toolCount ?? 0,
      error: needsReauth
        ? (conn?.error || `re-authorization required (${server.oauth?.lastRefreshError || 'invalid_grant'})`)
        : (conn?.error ?? ''),
    };
    if (type === 'stdio') {
      view.command = server.command;
      view.args = server.args ?? [];
      view.env = server.env ?? {};
      view.cwd = server.cwd ?? '';
    } else {
      view.url = server.url;
      view.authMode = server.authMode;
      view.headers = server.headers ?? {};
      view.headerEnv = server.headerEnv ?? {};
      if (server.authMode === 'static') view.tokenEnv = server.tokenEnv ?? '';
      view.clientId = server.clientId ?? '';
      view.clientSecretEnv = server.clientSecretEnv ?? '';
      view.clientName = server.clientName ?? '';
      view.scope = server.scope ?? '';
      if (server.authMode === 'oauth') {
        // Healthy-connection facts for the UI/diagnostics: no token material,
        // only timestamps and the last error CODE the provider returned.
        view.oauth = {
          expiresAt: server.oauth?.tokens?.expires_at ?? null,
          needsReauth,
          lastRefreshAt: server.oauth?.lastRefreshAt ?? null,
          lastRefreshError: server.oauth?.lastRefreshError ?? '',
          lastToolOkAt: healthOf(server).lastToolOkAt ?? null,
          insufficientScope: server.oauth?.insufficientScope
            ? { scope: server.oauth.insufficientScope.scope ?? '' }
            : null,
        };
      }
    }
    return view;
  }

  // ---------- agent-creation decoration (per-agent workspace scoping) ----------

  // Cordis exposes the raw provider target behind its traceable proxy via this
  // process-global symbol (Symbol.for), so we can install a reversible method
  // wrapper without importing @deepseek-ai/cordis.
  const ORIGINAL = Symbol.for('cordis.original');

  function getPropertyDescriptor(target, prop) {
    let proto = target;
    while (proto) {
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (desc) return desc;
      proto = Object.getPrototypeOf(proto);
    }
    return undefined;
  }

  function installMethodWrapper(value, method, wrap) {
    const target = value?.[ORIGINAL] ?? value;
    const before = getPropertyDescriptor(target, method);
    if (!before || typeof before.value !== 'function') {
      throw new TypeError(`mcp-manager: cannot wrap non-function method ${String(method)}`);
    }
    const original = before.value;
    const hadOwn = Object.prototype.hasOwnProperty.call(target, method);
    const installed = function (...args) { return wrap(original, this, args); };
    Object.defineProperty(target, method, {
      value: installed,
      writable: true,
      configurable: true,
      enumerable: before.enumerable ?? false,
    });
    let disposed = false;
    return {
      dispose() {
        if (disposed) return;
        disposed = true;
        if (target[method] !== installed) return;
        if (hadOwn) Object.defineProperty(target, method, before);
        else delete target[method];
      },
    };
  }

  // Compose the caller's agent setup with workspace scoping. Best-effort: a
  // missing/invalid cwd or any scoping failure degrades to "global tools only"
  // and never rejects agent creation.
  function composeAgentSetup(callerSetup) {
    return async (agentCtx, explicitAgent) => {
      const agent = resolveSetupAgent(agentCtx, explicitAgent);
      let wsPath = null;
      const cwd = agent?.session?.header?.cwd;
      if (typeof cwd === 'string' && cwd.length > 0 && isAbsolute(cwd)) {
        try {
          wsPath = canonicalize(cwd);
          const ws = ensureWorkspace(wsPath, cwd);
          await rescanWorkspace(wsPath);
          ws.agents.add(agent);
          agentScopeState.set(agent, { wsPath, disposers: new Map(), restrictDisposer: undefined, restrictKey: undefined });
          rebuildAgentWorkspace(agent, wsPath);
        } catch (error) {
          ctx.logger.warn(`mcp-manager: workspace scoping failed for ${cwd}: ${error?.message ?? error}`);
          wsPath = null;
        }
      }
      if (wsPath) {
        agentCtx.effect(() => () => { releaseWorkspace(wsPath, agent); }, 'mcp-workspace-release');
      }
      // A compose pass starts from an empty shadow row; the first assemble
      // event decides whether the agent's route gets stubs at all.
      disposeAgentShadows(agent);
      return (await callerSetup?.(agentCtx, agent)) ?? undefined;
    };
  }

  function installAgentDecorators(agents) {
    const wrapCreate = (original, thisArg, args) => {
      const options = args[0];
      if (!options || typeof options !== 'object') throw new TypeError('mcp-manager: agents.create() requires options');
      return original.call(thisArg, { ...options, setup: composeAgentSetup(options.setup) });
    };
    const wrapResume = (original, thisArg, args) => {
      const options = args[0];
      if (!options || typeof options !== 'object') throw new TypeError('mcp-manager: agents.resume() requires options');
      return original.call(thisArg, { ...options, setup: composeAgentSetup(options.setup) });
    };
    const h1 = installMethodWrapper(agents, 'create', wrapCreate);
    const h2 = installMethodWrapper(agents, 'resume', wrapResume);
    return () => { h2.dispose(); h1.dispose(); };
  }

  // ---------- HTTP API on the GUI webserver ----------
  function json(res, code, value) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  }

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
  }

  // Tokenize a command-line args string (respecting double/single quotes) into an argv array.
  function parseArgs(args) {
    if (Array.isArray(args)) return args.filter((a) => typeof a === 'string');
    if (typeof args === 'string') {
      const out = [];
      const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
      let m;
      while ((m = re.exec(args))) out.push(m[1] ?? m[2] ?? m[3]);
      return out;
    }
    return [];
  }

  // Normalize an env payload (object, `[{name,value}]` list, or JSON string) into
  // a flat string->string map.
  function parseEnv(env) {
    if (Array.isArray(env)) return parseEnv(normalizeEnvPairs(env));
    if (env && typeof env === 'object') {
      const out = {};
      for (const k of Object.keys(env)) out[k] = String(env[k] ?? '');
      return out;
    }
    if (typeof env === 'string' && env.trim()) {
      try {
        const o = JSON.parse(env);
        if (o && typeof o === 'object') return parseEnv(o);
      } catch {}
    }
    return {};
  }

  /**
   * Explicit public origins allowed to speak for this deployment, e.g.
   * `https://harness.roadstash.com`. Only these can be derived from a proxy's
   * `X-Forwarded-*` headers: the GUI webserver binds loopback and sits behind
   * an operator-run reverse proxy, so a forwarded host that is not listed here
   * is treated as an attempt to move the OAuth callback somewhere else.
   * Empty list = forwarded headers are ignored entirely (no implicit trust).
   */
  function publicOriginsOf(value) {
    const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    const out = new Set();
    for (const item of items) {
      const raw = String(item ?? '').trim();
      if (!raw) continue;
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
        if (parsed.username || parsed.password || parsed.search || parsed.hash) continue;
        if (parsed.pathname !== '/' && parsed.pathname !== '') continue;
        out.add(`${parsed.protocol}//${parsed.host}`);
      } catch {}
    }
    return out;
  }
  const allowedPublicOrigins = publicOriginsOf(config?.publicOrigins);

  /** First value of a request header, trimmed; '' when absent. */
  function headerValue(req, name) {
    const raw = req?.headers?.[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' ? value.split(',')[0].trim() : '';
  }

  // A host that cannot carry a path, credentials, or control characters.
  function isSafeHost(host) {
    return /^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(host) || /^\[[0-9A-Fa-f:]+\](:[0-9]{1,5})?$/.test(host);
  }

  // A direct (non-proxied) request may name the callback origin only when it is
  // already local: loopback is where the GUI itself listens.
  function isLoopbackHost(host) {
    let bare;
    try { bare = new URL(`http://${host}`).hostname.toLowerCase(); } catch { return false; }
    if (bare.startsWith('[')) bare = bare.slice(1, -1);
    return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1';
  }

  /**
   * Browser-facing origin for the OAuth callback.
   *
   * The GUI webserver binds loopback and is reached through the operator's
   * reverse proxy, so a proxy's `X-Forwarded-Proto`/`X-Forwarded-Host` pair is
   * trusted — but only as a pair (a lone forwarded host is ignored), only for
   * http/https, and only after the host passes the strict shape check above.
   * Anything else falls back to loopback, so a hand-crafted request can never
   * aim the callback at an arbitrary origin.
   */
  function browserOrigin(req, { strict = false } = {}) {
    const forwardedProto = headerValue(req, 'x-forwarded-proto').toLowerCase();
    const forwardedHost = headerValue(req, 'x-forwarded-host');
    const proxied = (forwardedProto === 'https' || forwardedProto === 'http') && forwardedHost !== '';
    if (proxied) {
      // A malformed forwarded host is a broken request: fail it loudly instead
      // of guessing which part was meant.
      if (!isSafeHost(forwardedHost)) return strict ? '' : 'http://127.0.0.1';
      const candidate = `${forwardedProto}://${forwardedHost}`;
      // A forwarded pair is honoured only for an explicitly allowed origin;
      // anything else is a client-supplied header, not a proxy hop.
      if (allowedPublicOrigins.has(candidate)) return candidate;
    }
    // The deployment's configured public origin is the only external address, so
    // it names the callback regardless of the Host header and regardless of
    // whether the proxy passed X-Forwarded-Proto: the browser's loopback hop to
    // the GUI is plain HTTP even when the public edge is HTTPS.
    if (allowedPublicOrigins.size === 1) return [...allowedPublicOrigins][0];
    // No single configured origin: a direct request may use its own Host only
    // when that Host is already loopback. A foreign Host never becomes the
    // callback.
    const host = headerValue(req, 'host');
    if (host && isSafeHost(host) && isLoopbackHost(host)) {
      return `${req?.socket?.encrypted ? 'https' : 'http'}://${host}`;
    }
    return strict ? '' : 'http://127.0.0.1';
  }

  // The callback page prints query-provided text (an OAuth error, an exchange
  // failure), so everything interpolated there must be escaped: the page runs on
  // the GUI origin and would otherwise reflect markup into it.
  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }

  function isAdmittedOAuthCallback(req) {
    if (pending.size === 0 || req?.method !== 'GET') return false;
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return false;
    }
    const match = url.pathname.match(/^\/mcp-manager\/callback\/([A-Za-z0-9_-]+)$/);
    if (!match) return false;
    const stateParam = url.searchParams.get('state');
    if (stateParam === null || stateParam === '') return false;
    const flow = pending.get(match[1]);
    if (!flow || !timingSafeEqualString(flow.state, stateParam)) return false;
    const cbOrigin = browserOrigin(req, { strict: true });
    return cbOrigin !== '' && (!flow.origin || cbOrigin === flow.origin);
  }

  // Some IdPs drop `state` on an error redirect. Nothing can be bound to a
  // flow then, so the request changes no server state: it only earns the
  // failure page. The error code is limited to plain text (no markup
  // characters) because anyone can build such a link on the GUI origin.
  function isStatelessOAuthErrorRedirect(req) {
    if (req?.method !== 'GET') return false;
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return false;
    }
    if (!url.pathname.match(/^\/mcp-manager\/callback\/([A-Za-z0-9_-]+)$/)) return false;
    if (url.searchParams.has('state')) return false;
    return /^[^&<>"'\u0000-\u001f\u007f]{1,256}$/u.test(url.searchParams.get('error') ?? '');
  }

  function isAdmittedCallbackPage(req) {
    return isAdmittedOAuthCallback(req) || isStatelessOAuthErrorRedirect(req);
  }

  let admissionCtx = null;
  if (typeof ctx.inject === 'function') {
    ctx.effect(() => {
      const fiber = ctx.inject(['connection', 'connection.authentication'], (child) => {
        admissionCtx = child;
        if (typeof child?.effect === 'function') {
          child.effect(() => () => {
            if (admissionCtx === child) admissionCtx = null;
          });
        }
      });
      return () => {
        admissionCtx = null;
        fiber?.dispose?.();
      };
    });
  }

  const routeDefinition = {
    kind: 'prefix',
    path: '/mcp-manager',
    async handler(req, res, peer) {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      // OAuth-callback exception (issue #31): the IdP redirect lands with no
      // DSH session cookie, so possession of the exact still-pending flow
      // state — a ~256-bit random value handed only to the browser that
      // started this authorization — and matching callback origin is the
      // admission credential. A GET on the exact callback path whose state
      // matches `pending` proceeds to the normal callback logic below. An
      // error redirect that lost its `state` is admitted for the failure page
      // only. Everything else meets the gate.
      const cbAdmitted = isAdmittedCallbackPage(req);
      // Admission gate (issue #31 / #42). The DSH login token protects the
      // native page; plugin-registered prefix routes funnel through WebServer's
      // admitted `peer` (DSH 0.2.3+) or the composition's `connection` service
      // (`requestRejection` on <=0.2.2, `admit` on 0.2.3). Fail closed with 503
      // when neither is available — never fall back to anonymous access.
      const rejection = cbAdmitted ? undefined : admissionRejection({
        ctx,
        admissionCtx,
        req,
        peer,
        onError: (error) => ctx.logger.warn(`mcp-manager: connection admission failed: ${describeError(error)}`),
      });
      if (rejection !== undefined) {
        return json(res, rejection, { error: 'DSH authentication required' });
      }
      const origin = browserOrigin(req);
      try {
        // OAuth redirect: /mcp-manager/callback/:id
        const cbMatch = path.match(/^\/mcp-manager\/callback\/([A-Za-z0-9_-]+)$/);
        if (cbMatch && req.method === 'GET') {
          const found = findServerById(cbMatch[1]);
          const server = found?.server;
          const code = url.searchParams.get('code');
          const flowState = url.searchParams.get('state');
          const oauthError = url.searchParams.get('error');
          const done = (ok, message) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:40px"><h2>${ok ? '✅ Authorized' : '❌ Authorization failed'}</h2><p>${escapeHtml(message)}</p><p><a href="/">Back to DSH</a></p></body>`);
          };
          if (!server) return done(false, 'No MCP server config matches this callback');
          if (oauthError && !flowState) return done(false, `Server returned: ${oauthError}. Start again from Settings → MCP`);
          if (oauthError) { setServerAuthStatus(server, 'needs-auth', oauthError); return done(false, `Server returned: ${oauthError}`); }
          if (!code || pending.get(server.id)?.state !== flowState) { setServerAuthStatus(server, 'needs-auth', 'session expired'); return done(false, 'Authorization session expired or invalid — start again from Settings → MCP'); }
          try {
            await exchangeCode(server, code, origin);
            if (found.wsPath) {
              // Reconnect the workspace server in place and re-register its tools
              // into every live agent in that workspace.
              const ws = workspaces.get(found.wsPath);
              if (ws && found.wsConn) {
                await reconnectWorkspaceServer(found.wsConn);
                for (const agent of ws.agents) rebuildAgentWorkspace(agent, found.wsPath);
              }
              const wc = ws?.servers.get(server.name);
              return done(true, `Connected to ${server.name}${wc && wc.status === 'connected' ? `; ${wc.toolCount} tools registered` : ''}. You can close this page.`);
            }
            const conn = await connect(server);
            return done(true, `Connected to ${server.name}; ${conn.toolCount} tools registered. You can close this page.`);
          } catch (error) {
            setServerAuthStatus(server, 'error', String(error?.message ?? error).slice(0, 300));
            return done(false, `Token exchange failed: ${error?.message ?? error}`);
          }
        }

        // JSON API: /mcp-manager/api/...
        if (!path.startsWith(API_PREFIX)) { res.writeHead(404); res.end(); return; }
        const rest = path.slice(API_PREFIX.length);
        const idMatch = rest.match(/^\/servers\/([A-Za-z0-9_-]+)(\/[a-z]+)?$/);

        if (req.method === 'GET' && rest === '/ping') {
          return json(res, 200, { ok: true, version: 4, stdio: true, workspace: true, onDemandTools: true });
        }
        if (req.method === 'GET' && rest === '/settings') {
          return json(res, 200, { onDemandToolInjection: state.onDemandToolInjection });
        }
        if (req.method === 'POST' && rest === '/settings/on-demand') {
          const body = await readBody(req);
          if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled must be a boolean' });
          await setOnDemandToolInjection(body.enabled);
          return json(res, 200, { onDemandToolInjection: state.onDemandToolInjection });
        }
        if (req.method === 'GET' && rest === '/workspaces') {
          return json(res, 200, { workspaces: listWorkspaces() });
        }
        if (req.method === 'POST' && rest === '/workspaces/auth') {
          const body = await readBody(req);
          const path = String(body.path ?? '').trim();
          const name = String(body.name ?? '').trim();
          if (!path || !name) return json(res, 400, { error: 'path and name are required' });
          const canonical = knownWorkspacePath(path);
          if (!canonical) return json(res, 403, { error: 'path is not a registered or active DSH workspace' });
          const ws = workspaces.get(canonical);
          const wc = ws?.servers.get(name);
          if (!wc) return json(res, 404, { error: `workspace server "${name}" not found in ${path}` });
          if (wc.status === 'untrusted') return json(res, 409, { error: `workspace server "${name}" is not approved in this workspace; approve it in Settings → MCP first` });
          if ((wc.server.type ?? 'http') !== 'http' || wc.server.authMode !== 'oauth') return json(res, 400, { error: 'only HTTP OAuth workspace servers need authorization' });
          const strictOrigin = browserOrigin(req, { strict: true });
          if (!strictOrigin) return json(res, 400, { error: 'invalid request host: the OAuth callback origin cannot be derived' });
          const authorizeUrl = await startAuth(wc.server, strictOrigin);
          return json(res, 200, { authorizeUrl });
        }
        if (req.method === 'POST' && rest === '/workspaces/exclude') {
          const body = await readBody(req);
          const path = String(body.path ?? '').trim();
          const server = String(body.server ?? '').trim();
          const exclude = body.exclude === true;
          if (!path) return json(res, 400, { error: 'path is required' });
          if (!state.servers.some((s) => s.name === server)) return json(res, 400, { error: `unknown global server "${server}"` });
          const canonical = knownWorkspacePath(path);
          if (!canonical) return json(res, 403, { error: 'path is not a registered or active DSH workspace' });
          const raw = readWorkspaceRaw(canonical);
          let list = (Array.isArray(raw.exclude) ? raw.exclude : []).filter((x) => typeof x === 'string' && x !== server);
          if (exclude) list.push(server);
          raw.exclude = [...new Set(list)];
          writeWorkspaceRaw(canonical, raw);
          const ws = workspaces.get(canonical);
          if (ws) await rescanWorkspace(canonical);
          return json(res, 200, { workspaces: listWorkspaces() });
        }
        if (req.method === 'POST' && rest === '/workspaces/trust') {
          const body = await readBody(req);
          const path = String(body.path ?? '').trim();
          if (!path) return json(res, 400, { error: 'path is required' });
          if (typeof body.trusted !== 'boolean') return json(res, 400, { error: 'trusted must be a boolean' });
          const canonical = knownWorkspacePath(path);
          if (!canonical) return json(res, 403, { error: 'path is not a registered or active DSH workspace' });
          try {
            if (body.trusted) await approveWorkspaceServers(canonical);
            else await revokeWorkspace(canonical);
          } catch (error) {
            return json(res, 400, { error: String(error?.message ?? error) });
          }
          const ws = workspaces.get(canonical);
          if (ws) await rescanWorkspace(canonical);
          return json(res, 200, { workspaces: listWorkspaces() });
        }
        if (req.method === 'POST' && rest === '/workspaces/server-state') {
          const body = await readBody(req);
          const path = String(body.path ?? '').trim();
          const name = String(body.name ?? '').trim();
          if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled must be a boolean' });
          if (!path) return json(res, 400, { error: 'path is required' });
          if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return json(res, 400, { error: 'name must be 1-32 chars of [A-Za-z0-9_-]' });
          const canonical = knownWorkspacePath(path);
          if (!canonical) return json(res, 403, { error: 'path is not a registered or active DSH workspace' });
          let raw;
          try { raw = readWorkspaceRaw(canonical); }
          catch (error) { return json(res, 400, { error: String(error?.message ?? error) }); }
          // Use the same normalization the loader uses: an entry the loader
          // rejects is not a server the switch may name.
          const declared = readWorkspaceConfig(canonical).servers.find((server) => server.name === name) ?? null;
          if (!declared && !state.servers.some((server) => server.name === name)) {
            return json(res, 404, { error: `unknown server "${name}" in this workspace` });
          }
          let disabled = normalizeNameList(raw.disabled);
          let exclude = normalizeNameList(raw.exclude);
          if (body.enabled) {
            disabled = disabled.filter((x) => x !== name);
            exclude = exclude.filter((x) => x !== name);
          } else {
            if (!disabled.includes(name)) disabled.push(name);
            // `disabled` is the single off switch; keeping a legacy `exclude`
            // entry for the same name would make the two lists disagree.
            exclude = exclude.filter((x) => x !== name);
          }
          const nextDisabled = [...new Set(disabled)];
          const nextExclude = [...new Set(exclude)];
          if (nextDisabled.length > 0) raw.disabled = nextDisabled; else delete raw.disabled;
          if (nextExclude.length > 0) raw.exclude = nextExclude; else delete raw.exclude;
          writeWorkspaceRaw(canonical, raw);
          // Switching a workspace-local entry on is a consent action for that
          // entry, so an unapproved server connects instead of staying inert.
          if (body.enabled && declared) await approveWorkspaceServers(canonical, [declared]);
          const ws = workspaces.get(canonical);
          if (ws) await rescanWorkspace(canonical);
          return json(res, 200, { workspaces: listWorkspaces() });
        }
        if (req.method === 'POST' && rest === '/workspaces/servers') {
          const body = await readBody(req);
          const path = String(body.path ?? '').trim();
          if (!path) return json(res, 400, { error: 'path is required' });
          const { name, entry, error } = buildWorkspaceEntry(body);
          if (error) return json(res, 400, { error });
          const canonical = knownWorkspacePath(path);
          if (!canonical) return json(res, 403, { error: 'path is not a registered or active DSH workspace' });
          const raw = readWorkspaceRaw(canonical);
          if (raw.mcpServers && typeof raw.mcpServers === 'object' && name in raw.mcpServers) {
            return json(res, 409, { error: `a server named ${name} already exists in this workspace` });
          }
          if (serverNameTaken(name, canonical)) return json(res, 409, { error: `a server named ${name} already exists (global or in another workspace)` });
          raw.mcpServers = raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers) ? raw.mcpServers : {};
          raw.mcpServers[name] = entry;
          writeWorkspaceRaw(canonical, raw);
          // The user just authored this entry in Settings, so it is approved;
          // anything else the file declares stays unapproved.
          const approved = normalizeWorkspaceServer(name, entry, canonical);
          if (approved) await approveWorkspaceServers(canonical, [approved]);
          const ws = workspaces.get(canonical);
          if (ws) await rescanWorkspace(canonical);
          return json(res, 200, { workspaces: listWorkspaces() });
        }
        if (req.method === 'PUT' && rest === '/workspaces/servers') {
          const body = await readBody(req);
          const path = String(body.path ?? '').trim();
          const oldName = String(body.oldName ?? '').trim();
          if (!path || !oldName) return json(res, 400, { error: 'path and oldName are required' });
          const canonical = knownWorkspacePath(path);
          if (!canonical) return json(res, 403, { error: 'path is not a registered or active DSH workspace' });
          const raw = readWorkspaceRaw(canonical);
          if (!raw.mcpServers || typeof raw.mcpServers !== 'object' || !(oldName in raw.mcpServers)) {
            return json(res, 404, { error: `workspace server "${oldName}" not found` });
          }
          const previousRaw = raw.mcpServers[oldName];
          // An edit keeps a field the payload omits, like the global PUT: a
          // partial client must not silently erase the OAuth credentials and
          // then drop the stored token slot for a "changed" identity.
          const { name, entry, error } = buildWorkspaceEntry(body, previousRaw);
          if (error) return json(res, 400, { error });
          let keepOAuth = false;
          if (name === oldName && entry.type === 'http' && entry.authMode === 'oauth') {
            const previous = normalizeWorkspaceServer(oldName, previousRaw, canonical);
            if (previous?.type === 'http' && previous.authMode === 'oauth') {
              // The stored token belongs to one client identity on one issuer.
              // Changing any part of that identity needs a fresh registration;
              // only the redirect origin may change without one.
              const identity = (s) => JSON.stringify([s.clientId ?? '', s.clientSecretEnv ?? '', registrationNameKey(s)]);
              try { keepOAuth = identity(previous) === identity({ ...entry, name }) && issuerOf(previous) === issuerOf({ url: entry.url }); } catch {}
            }
          }
          if (name !== oldName) {
            if (name in raw.mcpServers) return json(res, 409, { error: `a server named ${name} already exists in this workspace` });
            if (serverNameTaken(name, canonical)) return json(res, 409, { error: `a server named ${name} already exists (global or in another workspace)` });
          }
          delete raw.mcpServers[oldName];
          raw.mcpServers[name] = entry;
          if (name !== oldName && !state.servers.some((server) => server.name === oldName)) {
            // A rename keeps the per-workspace off state instead of silently
            // re-enabling the server under its new name. When a GLOBAL server
            // owns the old name the entry may be its mask, so leave it alone.
            const list = normalizeNameList(raw.disabled);
            if (list.includes(oldName)) raw.disabled = [...new Set(list.map((x) => (x === oldName ? name : x)))];
          }
          writeWorkspaceRaw(canonical, raw);
          // The edited entry is approved (the user just authored it); a rename
          // drops the old name's approval so it cannot linger as a stale grant.
          if (name !== oldName) await revokeWorkspaceEntry(canonical, oldName);
          const approved = normalizeWorkspaceServer(name, entry, canonical);
          if (approved) await approveWorkspaceServers(canonical, [approved]);
          // Preserve OAuth state only while the same named server stays on the
          // same issuer; otherwise an old token/client registration is unsafe.
          const oldKey = workspaceTokenKey(canonical, oldName);
          if (!keepOAuth && state.workspaceTokens[oldKey]) {
            delete state.workspaceTokens[oldKey];
            await saveState(state);
          }
          const ws = workspaces.get(canonical);
          if (ws) await rescanWorkspace(canonical);
          return json(res, 200, { workspaces: listWorkspaces() });
        }
        if (req.method === 'POST' && rest === '/workspaces/servers/delete') {
          const body = await readBody(req);
          const path = String(body.path ?? '').trim();
          const name = String(body.name ?? '').trim();
          if (!path || !name) return json(res, 400, { error: 'path and name are required' });
          const canonical = knownWorkspacePath(path);
          if (!canonical) return json(res, 403, { error: 'path is not a registered or active DSH workspace' });
          const raw = readWorkspaceRaw(canonical);
          if (raw.mcpServers && typeof raw.mcpServers === 'object') delete raw.mcpServers[name];
          if (!state.servers.some((server) => server.name === name)) {
            for (const list of ['disabled', 'exclude']) {
              if (!Array.isArray(raw[list])) continue;
              const next = normalizeNameList(raw[list]).filter((x) => x !== name);
              if (next.length > 0) raw[list] = next; else delete raw[list];
            }
          }
          writeWorkspaceRaw(canonical, raw);
          await revokeWorkspaceEntry(canonical, name);
          const key = workspaceTokenKey(canonical, name);
          if (state.workspaceTokens[key]) { delete state.workspaceTokens[key]; await saveState(state); }
          const ws = workspaces.get(canonical);
          if (ws) await rescanWorkspace(canonical);
          return json(res, 200, { workspaces: listWorkspaces() });
        }
        if (req.method === 'GET' && rest === '/servers') {
          return json(res, 200, { servers: state.servers.map(serverView) });
        }
        if (req.method === 'POST' && rest === '/servers') {
          const body = await readBody(req);
          const name = String(body.name ?? '').trim();
          const type = body.type === 'stdio' ? 'stdio' : 'http';
          if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return json(res, 400, { error: 'name must be 1-32 chars of [A-Za-z0-9_-] (it becomes the mcp__<name>__ tool prefix)' });
          if (serverNameTaken(name)) return json(res, 409, { error: `a server named ${name} already exists (global or in a workspace)` });

          let server;
          if (type === 'stdio') {
            const command = String(body.command ?? '').trim();
            if (!command) return json(res, 400, { error: 'stdio server requires a command (executable, e.g. npx / uvx / python)' });
            server = {
              id: b64url(randomBytes(8)),
              name, type: 'stdio', command,
              args: parseArgs(body.args),
              env: parseEnv(body.env),
            };
            const cwd = String(body.cwd ?? '').trim();
            if (cwd) server.cwd = cwd;
          } else {
            const serverUrl = String(body.url ?? '').trim();
            const authMode = normalizeAuthMode(body.authMode);
            if (!/^https?:\/\//.test(serverUrl)) return json(res, 400, { error: 'url must be an http(s) URL' });
            let oauthFields = null;
            if (authMode === 'oauth') {
              try { oauthFields = parseOauthFields(body); } catch (error) { return json(res, 400, { error: error?.message ?? String(error) }); }
            }
            server = {
              id: b64url(randomBytes(8)),
              name, type: 'http', url: serverUrl, authMode,
              headers: parseEnv(body.headers),
              headerEnv: parseEnv(body.headerEnv),
              ...(authMode === 'static' ? { tokenEnv: String(body.tokenEnv ?? '').trim() } : {}),
            };
            if (oauthFields) applyOauthFields(server, oauthFields);
          }

          applyTimeout(server, body.timeout);
          state.servers.push(server);
          await saveState(state);
          if (type === 'stdio') connect(server);
          else if (hasToken(server)) connect(server);
          else setLive(server.id, { status: 'needs-auth', error: server.authMode === 'static' ? 'missing token (set the env var)' : '' });
          return json(res, 201, { server: serverView(server) });
        }
        if (idMatch) {
          const server = state.servers.find((s) => s.id === idMatch[1]);
          if (!server) {
            const found = findServerById(idMatch[1]) ?? findProjectedWorkspaceById(idMatch[1]);
            if (found) {
              // Attempt logs are keyed by id, so they are readable for every
              // workspace row — including a conflict row and one whose config
              // is on disk but not loaded yet — because those ids are
              // deterministic for (workspace, name).
              if (req.method === 'GET' && idMatch[2] === '/logs') {
                return json(res, 200, { logs: readAttempts(found.server.id) });
              }
              if (req.method === 'POST' && idMatch[2] === '/connect') {
                const wc = found.wsConn;
                if (wc?.status === 'conflict') {
                  return json(res, 409, { error: `mcp-manager: server name "${found.server.name}" is taken by another server, so this workspace entry cannot connect (rename one of them)` });
                }
                if (wc?.status === 'untrusted') {
                  return json(res, 409, { error: `mcp-manager: workspace server "${found.server.name}" is not approved in this workspace; approve it in Settings → MCP` });
                }
                if (!wc) {
                  return json(res, 404, { error: 'server not found' });
                }
                const reconnected = await reconnectWorkspaceServer(wc);
                return json(res, 200, { server: workspaceServerView(reconnected.server, reconnected.status, reconnected.toolCount, reconnected.error) });
              }
            }
            return json(res, 404, { error: 'server not found' });
          }
          const action = idMatch[2];
          if (req.method === 'GET' && action === '/logs') {
            return json(res, 200, { logs: readAttempts(server.id) });
          }
          if (req.method === 'POST' && action === '/auth') {
            if (server.authMode !== 'oauth') return json(res, 400, { error: 'only HTTP OAuth servers need authorization' });
            const strictOrigin = browserOrigin(req, { strict: true });
            if (!strictOrigin) return json(res, 400, { error: 'invalid request host: the OAuth callback origin cannot be derived' });
            const authorizeUrl = await startAuth(server, strictOrigin);
            return json(res, 200, { authorizeUrl });
          }
          if (req.method === 'POST' && action === '/connect') {
            const conn = await connect(server);
            return json(res, 200, { server: serverView(server) });
          }
          if (req.method === 'POST' && action === '/enabled') {
            const body = await readBody(req);
            const enabled = body.enabled !== false;
            if (enabled === (server.enabled !== false)) {
              return json(res, 200, { server: serverView(server) });
            }
            const previousEnabled = server.enabled;
            server.enabled = enabled;
            try { await saveState(state); }
            catch (error) {
              if (previousEnabled === undefined) delete server.enabled;
              else server.enabled = previousEnabled;
              throw error;
            }
            if (!enabled) {
              // Unregister every tool and tear down the transport; config and
              // OAuth tokens stay persisted for the next enable.
              disconnect(server.id);
            } else if ((server.type ?? 'http') === 'stdio') {
              await connect(server);
            } else if (hasToken(server)) {
              await connect(server);
            } else {
              setLive(server.id, { status: 'needs-auth', error: server.authMode === 'static' ? 'missing token (set the env var)' : '' });
            }
            return json(res, 200, { server: serverView(server) });
          }
          if (req.method === 'PUT' && !action) {
            const body = await readBody(req);
            const type = body.type === 'stdio' ? 'stdio' : 'http';
            const previousType = server.type ?? 'http';
            const previousAuthMode = server.authMode;
            // Discovery is keyed on the MCP endpoint's origin, not on the issuer
            // it later resolves to. Comparing those two would drop the cached
            // registration and tokens on every save whenever the authorization
            // server lives on another origin or under a path (GitHub, Figma),
            // forcing a needless re-authorization. Only an origin change
            // invalidates the discovery cache.
            let previousOrigin = '';
            // Captured before the rename so a name-derived default client_name
            // change is detected as well; the stored token cannot be refreshed
            // through a different registration.
            let previousIdentity = '';
            if (previousType === 'http' && previousAuthMode === 'oauth') {
              try {
                previousOrigin = new URL(server.url).origin;
                previousIdentity = JSON.stringify([server.clientId ?? '', server.clientSecretEnv ?? '', registrationNameKey(server), issuerOf(server)]);
              } catch {}
            }

            // 1. 校验(先不改动 server,全部通过后再写)
            const newName = String(body.name ?? server.name).trim();
            if (!/^[A-Za-z0-9_-]{1,32}$/.test(newName)) return json(res, 400, { error: 'name must be 1-32 chars of [A-Za-z0-9_-] (it becomes the mcp__<name>__ tool prefix)' });
            if (newName !== server.name && serverNameTaken(newName)) return json(res, 409, { error: `a server named ${newName} already exists (global or in a workspace)` });

            let next;
            if (type === 'stdio') {
              const command = String(body.command ?? '').trim();
              if (!command) return json(res, 400, { error: 'stdio server requires a command (executable, e.g. npx / uvx / python)' });
              next = { command, args: parseArgs(body.args), env: parseEnv(body.env) };
              const cwd = String(body.cwd ?? '').trim();
              if (cwd) next.cwd = cwd;
            } else {
              const serverUrl = String(body.url ?? '').trim();
              if (!/^https?:\/\//.test(serverUrl)) return json(res, 400, { error: 'url must be an http(s) URL' });
              next = {
                url: serverUrl,
                authMode: normalizeAuthMode(body.authMode),
                headers: parseEnv(body.headers),
                headerEnv: parseEnv(body.headerEnv),
              };
              if (next.authMode === 'static') {
                // 留空表示保留原有环境变量名(编辑表单只回填变量名,不回填实际值)
                next.tokenEnv = String(body.tokenEnv ?? '').trim() || server.tokenEnv || '';
              } else if (next.authMode === 'oauth') {
                // Empty means "keep the current value" (the form round-trips the
                // stored value, but a partial client must not silently wipe it).
                try { next.oauthFields = parseOauthFields(body, server); } catch (error) { return json(res, 400, { error: error?.message ?? String(error) }); }
              }
            }

            // 2. 断开旧连接,再更新配置
            disconnect(server.id);
            server.name = newName;
            server.type = type;
            applyTimeout(server, body.timeout);
            if (type === 'stdio') {
              server.command = next.command;
              server.args = next.args;
              server.env = next.env;
              if (next.cwd) server.cwd = next.cwd; else delete server.cwd;
              delete server.url; delete server.authMode; delete server.tokenEnv; delete server.headers; delete server.headerEnv; delete server.oauth; delete server.staticToken;
              delete server.clientId; delete server.clientSecretEnv; delete server.clientName; delete server.scope;
            } else {
              server.url = next.url;
              server.authMode = next.authMode;
              server.headers = next.headers;
              server.headerEnv = next.headerEnv;
              if (next.authMode === 'static') {
                server.tokenEnv = next.tokenEnv;
                delete server.oauth;
                // Once an env var name is set (or kept), the legacy plaintext
                // token is obsolete — drop it.
                if (server.tokenEnv) delete server.staticToken;
                delete server.clientId; delete server.clientSecretEnv; delete server.clientName; delete server.scope;
              } else if (next.authMode === 'none') {
                // Unauthenticated: drop every credential, including a leftover
                // OAuth client registration/token, so nothing stale can be sent.
                delete server.tokenEnv;
                delete server.staticToken;
                delete server.oauth;
                delete server.clientId; delete server.clientSecretEnv; delete server.clientName; delete server.scope;
              } else {
                delete server.tokenEnv;
                delete server.staticToken;
                // The cached registration and tokens belong to one client
                // identity on one issuer: a new client id, secret source or
                // client name (including a rename-derived default) invalidates
                // them, as does an endpoint-origin change.
                applyOauthFields(server, next.oauthFields);
                let nextIdentity = '';
                try {
                  nextIdentity = JSON.stringify([server.clientId ?? '', server.clientSecretEnv ?? '', registrationNameKey(server), issuerOf(server)]);
                } catch {}
                if (previousType !== 'http' || previousAuthMode !== 'oauth' || previousOrigin !== (() => { try { return new URL(next.url).origin; } catch { return ''; } })() || previousIdentity !== nextIdentity) {
                  delete server.oauth;
                }
              }
              delete server.command; delete server.args; delete server.env; delete server.cwd;
            }
            await saveState(state);

            // 3. 按新配置重连
            if (type === 'stdio') await connect(server);
            else if (hasToken(server)) await connect(server);
            else setLive(server.id, { status: 'needs-auth', error: server.authMode === 'static' ? 'missing token (set the env var)' : '' });
            // A rename frees the old name for a workspace entry that was held
            // back as a conflict while this server owned it.
            await rescanLoadedWorkspaces();
            return json(res, 200, { server: serverView(server) });
          }
          if (req.method === 'DELETE' && !action) {
            disconnect(server.id);
            clearAttempts(server.id);
            state.servers = state.servers.filter((s) => s.id !== server.id);
            await saveState(state);
            // The name is free again: retry any workspace entry that was held
            // back as a conflict while this global server owned it.
            await rescanLoadedWorkspaces();
            return json(res, 200, { ok: true });
          }
        }
        res.writeHead(404); res.end();
      } catch (error) {
        ctx.logger.error(`mcp-manager api: ${error?.stack ?? error}`);
        json(res, 500, { error: String(error?.message ?? error).slice(0, 300) });
      }
    },
  };
  // The Settings → MCP UI needs the GUI webserver, but the agent-side tiers do
  // not. Mount the route when (and if) a webserver appears instead of declaring
  // a hard dependency: a profile without one (headless/tui) then keeps its MCP
  // tools, whereas newer harness builds fail the whole boot when an installed
  // entry never activates.
  ctx.effect(() => ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register(routeDefinition));
    // DSH 0.2.3+ enforces route auth (defaulting to `required`) before the
    // prefix handler runs, and rejects cross-site IdP redirects with 403/401
    // because the DSH session cookie is SameSite=Strict. Intercept admitted
    // pending OAuth callbacks on `webserver/request` before route admission,
    // delegating everything else unchanged.
    if (typeof webCtx.on === 'function') {
      webCtx.effect(() => webCtx.on('webserver/request', async (req, res, next) => {
        if (!isAdmittedCallbackPage(req)) {
          await next();
          return;
        }
        await routeDefinition.handler(req, res);
      }));
    }
  }).dispose);

  // Decorate agents.create/resume so every agent gets workspace-scoped MCP.
  // Injected lazily (not a hard plugin dependency): the agent registry may
  // appear after this plugin in some compositions. If it never appears,
  // workspace isolation stays off while the global tier keeps working.
  ctx.effect(() => ctx.inject(['agents'], (childCtx) => {
    const agents = childCtx.agents;
    if (!agents || typeof agents.create !== 'function' || typeof agents.resume !== 'function') {
      ctx.logger.warn('mcp-manager: agents registry lacks create/resume; workspace isolation disabled');
      return;
    }
    childCtx.effect(() => installAgentDecorators(agents), 'mcp-agent-decorators');
  }).dispose);

  // On plugin unload/reload, kill every live global + workspace stdio child
  // process and stop every workspace config watcher.
  ctx.effect(() => () => {
    pluginDisposed = true;
    brokerRuntimeDispose?.();
    brokerRuntimeDispose = null;
    for (const st of agentScopeState.values()) disposeAgentScope(st);
    disposeAllAgentShadows();
    // Cancel queued reconnects first: their timers would otherwise fire after the
    // plugin is gone and try to reconnect against a torn-down ctx.
    for (const serverId of [...reconnectTimers.keys()]) cancelReconnect(serverId, { resetAttempts: true });
    reconnectAttempts.clear();
    for (const serverId of [...live.keys()]) disconnect(serverId);
    for (const ws of workspaces.values()) {
      for (const wc of ws.servers.values()) closeWorkspaceServer(wc);
      closeWorkspaceWatchers(ws);
      if (ws.watchTimer) clearTimeout(ws.watchTimer);
    }
    workspaces.clear();
    agentScopeState.clear();
    workspaceRescans.clear();
    globalToolsByServer.clear();
  });

  // ---------- startup: auto-connect stdio servers and HTTP servers that have credentials ----------
  for (const server of state.servers) {
    if (server.enabled === false) continue; // disabled servers stay dormant until re-enabled
    if ((server.type ?? 'http') === 'stdio') connect(server);
    else if (hasToken(server)) connect(server);
    else setLive(server.id, { status: 'needs-auth', error: '' });
  }
}
