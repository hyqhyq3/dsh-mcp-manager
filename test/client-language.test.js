import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { it } from 'node:test';

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

// Run the real module factory with a tiny hook harness; no browser or dependencies.
function mount(fetch, language = "en") {
  let dictionaries, spec, disposed = false;
  const effectLabels = [];
  const windowCalls = [];
  const t = (key, values = {}) => (dictionaries[language]?.[key] ?? dictionaries.en[key] ?? key)
    .replace(/\{(\w+)\}/g, (match, name) => String(values[name] ?? match));
  let exported, Section;
  let states = [], cursor = 0, effects = [], initialized = false;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: (initial) => {
      const index = cursor++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = value; }];
    },
    useEffect: (effect) => { if (!initialized) effects.push(effect); },
    useCallback: (callback) => callback,
  };
  runInNewContext(source, {
    window: {
      __ModuleLoader__: { load: ({ factory }) => { exported = factory(() => react); } },
      open: (...args) => { windowCalls.push(args); },
    },
    fetch,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  let dispose;
  exported.apply({
    effect(fn, label) { effectLabels.push(label); dispose = fn(); },
    locale: {
      register(ns, table) {
        assert.equal(ns, 'mcp');
        dictionaries = table;
        return () => { disposed = true; };
      },
      bind(ns) { assert.equal(ns, 'mcp'); return t; },
    },
    slots: {
      inject: (_name, cb) => cb(),
      register: (options, component) => { spec = options; Section = component; },
    },
  });
  return {
    get dictionaries() { return dictionaries; },
    get spec() { return spec; },
    get inject() { return exported.inject; },
    windowCalls,
    effectLabels,
    dispose() { dispose(); assert.equal(disposed, true); },
    setLocale(next) { language = next; },
    render(component = Section, props = { t }) {
      cursor = 0;
      return component(props);
    },
    effects() { initialized = true; for (const effect of effects) effect(); effects = []; },
    reset() { states = []; },
  };
}
const response = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });
const settle = () => new Promise((resolve) => setImmediate(resolve));
function nodes(tree) {
  return tree && typeof tree === 'object' ? [tree, ...tree.children.flatMap(nodes)] : [];
}
const text = (tree) => typeof tree === 'string' ? tree : tree?.children?.map(text).join(' ') ?? '';
const content = (tree) => nodes(tree).find((node) => typeof node.type === 'function');

it('registers balanced mcp dictionaries with effect cleanup and the locale slot seat', () => {
  const app = mount(async () => response({}));
  assert.deepEqual(Object.keys(app.dictionaries.zh).sort(), Object.keys(app.dictionaries.en).sort());
  assert.equal(app.spec.name, 'settings.section');
  assert.equal(app.spec.locale, 'mcp');
  assert.equal(app.spec.label(), 'MCP');
  assert.ok(app.inject.includes('locale'));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'));
  assert.deepEqual(app.effectLabels, ['dsh-mcp-manager: dictionaries']);
  for (const key of [...source.matchAll(/\bt\("([\w-]+)"/g)].map((match) => match[1])) {
    for (const locale of ['zh', 'en']) assert.ok(app.dictionaries[locale][key], locale + ': ' + key);
  }
  assert.doesNotMatch(source.slice(source.indexOf('function api')), /\p{Script=Han}/u);
  assert.doesNotMatch(source, /STRINGS|translator|systemLanguage|navigator|settings\/language|mm_language/);
  app.dispose();
});

it('renders the injected t and follows locale changes without plugin language requests', async () => {
  const calls = [];
  const app = mount(async (url) => { calls.push(url); return response({}); });
  let tree = app.render();
  assert.match(text(tree), /MCP servers/);
  app.effects(); await settle();
  app.setLocale('zh');
  tree = app.render();
  assert.match(text(tree), /MCP 服务器/);
  assert.equal(calls.filter((url) => url.endsWith('/settings')).length, 1);
  assert.ok(calls.every((url) => !url.includes('/settings/language')));
  // An arbitrary standard-seat translator reaches the content and nested forms.
  tree = app.render(undefined, { t: (key) => 'seat:' + key });
  assert.match(text(tree), /seat:servers/);
  nodes(tree).find((node) => node.props['aria-label'] === 'seat:addServer').props.onClick();
  const form = content(app.render(undefined, { t: (key) => 'seat:' + key }));
  assert.equal(form.props.t('save'), 'seat:save');
});

it('explains the full-catalog Code/PTC fallback in both locales', () => {
  const app = mount(async () => response({}));
  assert.match(text(app.render()), /Code\/PTC\/both keeps the full MCP catalog/);
  app.setLocale('zh');
  assert.match(text(app.render()), /Code\/PTC\/both 模式保留完整 MCP 目录/);
  app.dispose();
});

it('renders English list, add form, and stdio fields using the same translator', async () => {
  const app = mount(async () => response({}));
  let tree = app.render();
  assert.match(text(tree), /MCP servers/);
  nodes(tree).find((node) => node.props['aria-label'] === 'Add MCP server').props.onClick();
  tree = app.render();
  assert.match(text(tree), /Add MCP server/);
  const form = content(tree);
  app.reset();
  tree = app.render(form.type, form.props);
  assert.match(text(tree), /Authentication method/);
  assert.match(text(tree), /Headers from environment variables/);
  const typeOption = (t, value) => nodes(t).find((node) => node.type === 'button' && node.props.role === 'radio' && node.props['data-value'] === value);
  typeOption(tree, 'stdio').props.onClick();
  tree = app.render(form.type, form.props);
  assert.match(text(tree), /Command \(executable\)/);
  assert.match(text(tree), /Environment variables/);
});

it('offers a no-auth HTTP mode and hides the token field when selected', async () => {
  const app = mount(async () => response({}));
  let tree = app.render();
  nodes(tree).find((node) => node.props['aria-label'] === 'Add MCP server').props.onClick();
  tree = app.render();
  const form = content(tree);
  app.reset();
  tree = app.render(form.type, form.props);

  const authSelect = nodes(tree).find((node) => node.type === 'select' && node.props.value === 'oauth');
  assert.ok(authSelect, 'the authentication-method select renders');
  assert.deepEqual(authSelect.children.map((option) => option.props.value), ['oauth', 'static', 'none']);
  assert.match(text(tree), /No auth \(server needs no credentials\)/);
  assert.doesNotMatch(text(tree), /Bearer token environment variable/);

  // Static still asks for the env var name...
  authSelect.props.onChange({ target: { value: 'static' } });
  tree = app.render(form.type, form.props);
  assert.match(text(tree), /Bearer token environment variable/);

  // ...while no-auth hides the credential field entirely.
  nodes(tree).find((node) => node.type === 'select' && node.props.value === 'static').props.onChange({ target: { value: 'none' } });
  tree = app.render(form.type, form.props);
  assert.match(text(tree), /No auth \(server needs no credentials\)/);
  assert.doesNotMatch(text(tree), /Bearer token environment variable/);
});

it('collects manual OAuth client credentials only while OAuth is selected', async () => {
  const app = mount(async () => response({}));
  let tree = app.render();
  nodes(tree).find((node) => node.props['aria-label'] === 'Add MCP server').props.onClick();
  tree = app.render();
  const form = content(tree);
  app.reset();
  tree = app.render(form.type, form.props);

  assert.match(text(tree), /OAuth Client ID/);
  assert.match(text(tree), /Client secret environment variable name/);
  assert.match(text(tree), /OAuth client name/);
  assert.match(text(tree), /Scopes \(optional/);
  const inputs = nodes(tree).filter((node) => node.type === 'input');
  const clientIdInput = inputs.find((node) => node.props.placeholder === 'your-client-id');
  const secretInput = inputs.find((node) => node.props.placeholder === 'MY_MCP_CLIENT_SECRET');
  const clientNameInput = inputs.find((node) => node.props.placeholder === 'dsh-mcp-manager-my-server');
  const scopeInput = inputs.find((node) => node.props.placeholder === 'read:tools');
  assert.ok(clientIdInput && secretInput && clientNameInput && scopeInput, 'all four OAuth fields render');
  clientIdInput.props.onChange({ target: { value: 'my-client' } });
  secretInput.props.onChange({ target: { value: 'MY_SECRET_ENV' } });
  clientNameInput.props.onChange({ target: { value: 'acme-dcr-client' } });
  scopeInput.props.onChange({ target: { value: 'repo' } });
  tree = app.render(form.type, form.props);
  assert.equal(nodes(tree).find((node) => node.props.placeholder === 'dsh-mcp-manager-my-server').props.value, 'acme-dcr-client');

  // Switching to a non-OAuth mode hides them again.
  nodes(tree).find((node) => node.type === 'select' && node.props.value === 'oauth').props.onChange({ target: { value: 'none' } });
  tree = app.render(form.type, form.props);
  assert.doesNotMatch(text(tree), /OAuth Client ID/);
  assert.doesNotMatch(text(tree), /Client secret environment variable name/);
  assert.doesNotMatch(text(tree), /OAuth client name/);
});

it('edits and clears tool-call timeouts for both transports and scopes', async () => {
  for (const scope of ['user', 'workspace']) {
    for (const type of ['http', 'stdio']) {
      const calls = [];
      const app = mount(async (url, options) => { calls.push({ url, options }); return response({}); });
      let tree = app.render();
      nodes(tree).find(node => node.props['aria-label'] === 'Add MCP server').props.onClick();
      const form = content(app.render());
      app.reset();
      const props = { ...form.props, scope, workspacePath: '/workspace', initial: { id: 'test', name: 'test', type, timeout: 600000 } };
      tree = app.render(form.type, props);
      const input = nodes(tree).find(node => node.props.type === 'number');
      assert.equal(input.props.value, 600000);
      assert.equal(input.props.min, 1000);
      assert.equal(input.props.step, 1000);
      assert.match(text(tree), /Tool-call timeout \(ms, optional\)/);
      for (const value of ['120000', '']) {
        input.props.onChange({ target: { value } });
        tree = app.render(form.type, props);
        await nodes(tree).find(node => node.type === 'button' && text(node) === 'Save').props.onClick();
        const submitted = calls.findLast(call => call.options.method === 'PUT');
        assert.equal(JSON.parse(submitted.options.body).timeout, value);
        assert.ok(submitted.url.endsWith(scope === 'workspace' ? '/workspaces/servers' : '/servers/test'));
      }
      app.setLocale('zh');
      assert.match(text(app.render(form.type, props)), /工具调用超时/);
    }
  }
});

it('shows a collapsed connection error and lazily loads the attempt log', async () => {
  const calls = [];
  const server = { id: 'srv-1', name: 'github', type: 'http', url: 'https://api.githubcopilot.com/mcp/', authMode: 'oauth', status: 'error', error: 'client registration failed: HTTP 404 — this authorization server may not support dynamic client registration', toolCount: 0, enabled: true };
  const app = mount(async (url) => {
    calls.push(url);
    if (url.endsWith('/servers')) return response({ servers: [server] });
    if (url.endsWith('/workspaces')) return response({ workspaces: [] });
    if (url.endsWith('/settings')) return response({ onDemandToolInjection: false });
    if (url.endsWith('/servers/srv-1/logs')) return response({ logs: [{ at: 1700000000000, phase: 'discovery', url: 'https://github.com/.well-known/oauth-authorization-server/login/oauth', status: 200, detail: 'authorization server metadata' }] });
    return response({});
  });
  let tree = app.render();
  app.effects(); await settle();
  tree = app.render();

  const cardNode = (t) => nodes(t).find((node) => node.props?.server?.id === 'srv-1');
  const renderCard = (node) => { app.reset(); return app.render(node.type, node.props); };

  // The reason is visible without expanding the card...
  const collapsed = renderCard(cardNode(tree));
  assert.match(text(collapsed), /may not support dynamic client registration/);
  assert.doesNotMatch(text(collapsed), /Logs/, 'the log toggle lives in the expanded card');
  assert.ok(!calls.some((url) => url.endsWith('/logs')), 'logs must not be fetched until requested');

  // ...and expanding the card reveals the lazily-loaded log panel.
  const expanded = renderCard({ type: cardNode(tree).type, props: { ...cardNode(tree).props, open: true } });
  assert.match(text(expanded), /may not support dynamic client registration/, 'the reason stays visible while expanded');
  const logNode = nodes(expanded).find((node) => node.props?.serverId === 'srv-1');
  assert.ok(logNode, 'the log panel renders once expanded');

  // The panel itself is collapsed until toggled, then fetches on demand.
  const logProps = { ...logNode.props, key: 'logs' };
  let log = renderCard({ type: logNode.type, props: logProps });
  assert.match(text(log), /Logs/);
  assert.doesNotMatch(text(log), /No log entries yet/, 'the log body is hidden until toggled');
  assert.ok(!calls.some((url) => url.endsWith('/logs')), 'opening the card alone must not fetch the log');
  nodes(log).find((node) => node.props.className === 'mm_logToggle').props.onClick();
  await settle();
  log = app.render(logNode.type, logProps);
  assert.ok(calls.some((url) => url.endsWith('/servers/srv-1/logs')), 'the toggle must fetch the log');
  assert.match(text(log), /authorization server metadata/);
});

it('shows the localized insufficient-scope message and a scoped re-auth button', async () => {
  const globalServer = {
    id: 'srv-scope', name: 'trypost', type: 'http', url: 'https://post.mrbean.dev/mcp/trypost',
    authMode: 'oauth', status: 'needs-auth', toolCount: 0, enabled: true,
    error: 'insufficient scope (requires: mcp:use): re-authenticate to grant access',
    oauth: { insufficientScope: { scope: 'mcp:use' } },
  };
  const workspaceServer = {
    id: 'ws-scope', name: 'ws-trypost', type: 'http', url: 'https://post.mrbean.dev/mcp/ws',
    authMode: 'oauth', status: 'needs-auth', toolCount: 0,
    error: 'insufficient scope (requires: posts:write): re-authenticate to grant access',
    insufficientScope: { scope: 'posts:write' },
  };
  const app = mount(async (url) => {
    if (url.endsWith('/servers')) return response({ servers: [globalServer] });
    if (url.endsWith('/workspaces')) return response({ workspaces: [{ path: '/ws', servers: [workspaceServer], exclude: [], error: '' }] });
    if (url.endsWith('/settings')) return response({ onDemandToolInjection: false });
    return response({});
  });
  let tree = app.render();
  app.effects(); await settle();
  tree = app.render();

  const globalNode = nodes(tree).find((node) => node.props?.server?.id === 'srv-scope');
  assert.ok(globalNode, 'the governed server row renders');
  // Expanding the card is where the re-auth action lives.
  const expanded = { type: globalNode.type, props: { ...globalNode.props, open: true } };
  // The workspace row only exists after selecting its workspace.
  nodes(tree).find((node) => node.props?.className === 'mm_wsSelect').props.onChange({ target: { value: '/ws' } });
  tree = app.render();
  const workspaceNode = nodes(tree).find((node) => node.props?.server?.id === 'ws-scope');
  assert.ok(workspaceNode, 'the workspace server row renders');

  const primaryButton = (rendered) => nodes(rendered).find((node) => node.type === 'button' && node.props.className === 'mm_btn primary');
  const renderRow = (node) => { app.reset(); return app.render(node.type, node.props); };

  // The global row carries oauth.insufficientScope; the raw host error is
  // replaced by the localized message and the scoped re-auth button.
  let row = renderRow(expanded);
  assert.match(text(row), /Insufficient scope: the token lacks the required scope \(mcp:use\)\./);
  assert.doesNotMatch(text(row), /insufficient scope \(requires:/, 'the raw host error is not duplicated');
  assert.equal(text(primaryButton(row)), 'Re-authenticate with scopes');

  // Workspace rows carry the same data top-level and follow the same locale.
  app.setLocale('zh');
  row = renderRow(workspaceNode);
  assert.match(text(row), /权限范围不足：令牌缺少所需的 scope \(posts:write\)。/);
  assert.equal(text(primaryButton(row)), '重新认证并授予权限');

  app.setLocale('en');
  row = renderRow(expanded);
  assert.match(text(row), /Insufficient scope: the token lacks the required scope \(mcp:use\)\./);
});

it('offers a per-workspace enable switch for global and workspace-local servers', async () => {
  const calls = [];
  const globalServer = { id: 'g1', name: 'github', type: 'http', url: 'https://example.test/mcp', authMode: 'oauth', status: 'connected', enabled: true, toolCount: 3 };
  const localServer = { id: 'w1', name: 'local', type: 'http', url: 'https://local.test/mcp', authMode: 'none', status: 'disabled', disabled: true, toolCount: 0 };
  const workspaces = [{ path: '/ws', servers: [localServer], exclude: [], disabled: ['github'], error: '' }];
  const app = mount(async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/servers')) return response({ servers: [globalServer] });
    if (url.endsWith('/workspaces')) return response({ workspaces });
    if (url.endsWith('/workspaces/server-state')) return response({ workspaces });
    if (url.endsWith('/settings')) return response({ onDemandToolInjection: false });
    return response({});
  });
  let tree = app.render();
  app.effects(); await settle();
  tree = app.render();
  nodes(tree).find((node) => node.props?.className === 'mm_wsSelect').props.onChange({ target: { value: '/ws' } });
  tree = app.render();

  const localNode = nodes(tree).find((node) => node.props?.server?.id === 'w1');
  const globalNode = nodes(tree).find((node) => node.props?.server?.id === 'g1');
  assert.ok(localNode && globalNode, 'both rows render in the workspace view');
  const renderRow = (node) => { app.reset(); return app.render(node.type, node.props); };
  const workspaceSwitch = (rendered, name) => nodes(rendered).find((node) => node.type === 'button'
    && node.props?.className === 'mm_switch' && node.props['aria-label'] === `Enabled in this workspace: ${name}`);

  // A disabled workspace-local server still renders its row, dimmed with an
  // explicit explanation, and the switch re-enables it through the new endpoint.
  let row = renderRow(localNode);
  assert.match(text(row), /Disabled in this workspace/);
  const localSwitch = workspaceSwitch(row, 'local');
  assert.equal(localSwitch.props['data-on'], undefined, 'the switch is off');
  assert.equal(localSwitch.props['aria-checked'], false);
  localSwitch.props.onClick();
  await settle();
  const localCall = calls.find((call) => call.url.endsWith('/workspaces/server-state'));
  assert.ok(localCall, 'the switch posts to the workspace server-state endpoint');
  assert.deepEqual(JSON.parse(localCall.options.body), { path: '/ws', name: 'local', enabled: true });

  // A global server listed in the workspace's disabled list renders as off and
  // enabling it writes the same endpoint contract.
  row = renderRow(globalNode);
  const globalSwitch = workspaceSwitch(row, 'github');
  assert.equal(globalSwitch.props['data-on'], undefined, 'a disabled global server is off in this workspace');
  globalSwitch.props.onClick();
  await settle();
  const bodies = calls.filter((call) => call.url.endsWith('/workspaces/server-state')).map((call) => JSON.parse(call.options.body));
  assert.ok(bodies.some((body) => body.name === 'github' && body.enabled === true));
  await new Promise((resolve) => setImmediate(resolve));
});

const renderAddForm = async (app) => {
  let tree = app.render();
  nodes(tree).find((node) => node.props['aria-label'] === 'Add MCP server').props.onClick();
  tree = app.render();
  const form = content(tree);
  app.reset();
  tree = app.render(form.type, form.props);
  return { form, tree };
};
const radioOption = (tree, value) => nodes(tree).find((node) => node.type === 'button' && node.props.role === 'radio' && node.props['data-value'] === value);

it('uses segmented scope/type controls and keeps advanced fields collapsed on a fresh form', async () => {
  const app = mount(async () => response({}));
  let { form, tree } = await renderAddForm(app);
  const groups = nodes(tree).filter((node) => node.props.role === 'radiogroup');
  assert.deepEqual(groups.map((node) => node.props['aria-label']), ['Scope', 'Type']);
  assert.equal(radioOption(tree, 'user').props['aria-checked'], true);
  assert.equal(radioOption(tree, 'http').props['aria-checked'], true);
  assert.equal(nodes(tree).find((node) => node.props.className === 'mm_form').props.className, 'mm_form');
  assert.equal(nodes(tree).find((node) => node.type === 'select' && node.props.value === 'user'), undefined, 'scope is not a select');

  const details = nodes(tree).find((node) => node.type === 'details');
  assert.ok(details, 'advanced settings render as a collapsed details group');
  assert.equal(details.props.open, undefined, 'advanced settings start collapsed');
  assert.match(text(details), /Advanced settings/);
  assert.match(text(details), /Tool-call timeout/);
  assert.match(text(details), /OAuth Client ID/);
  assert.match(text(details), /Headers from environment variables/);
  // The primary surface stays short: name, URL and auth mode, with the
  // required fields marked and the required marker's title localized.
  assert.equal(nodes(tree).filter((node) => node.props.className === 'mm_req').length, 2, 'name and URL are marked required');
  assert.ok(nodes(tree).find((node) => node.props.className === 'mm_req').props.title === 'Required');

  // Filling an advanced field opens the group so the value is not hidden.
  nodes(details).find((node) => node.props.placeholder === 'your-client-id').props.onChange({ target: { value: 'my-client' } });
  tree = app.render(form.type, form.props);
  assert.equal(nodes(tree).find((node) => node.type === 'details').props.open, true);

  // The workspace scope reveals the workspace select.
  radioOption(tree, 'workspace').props.onClick();
  tree = app.render(form.type, form.props);
  assert.equal(radioOption(tree, 'workspace').props['aria-checked'], true);
  assert.ok(nodes(tree).find((node) => node.type === 'select' && node.props.value === ''), 'workspace picker appears');

  // stdio swaps the HTTP fields for command/arguments/environment.
  radioOption(tree, 'stdio').props.onClick();
  tree = app.render(form.type, form.props);
  assert.match(text(tree), /Command \(executable\)/);
  assert.doesNotMatch(text(tree), /Authentication method/);
});

it('offers a post-save panel that guides OAuth authorization and reports the connection state', async () => {
  const calls = [];
  const created = { id: 'srv-new', name: 'new-server', type: 'http', url: 'https://example.test/mcp', authMode: 'oauth', status: 'needs-auth', error: '', toolCount: 0, enabled: true };
  const app = mount(async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/servers') && options?.method === 'POST') return response({ server: created }, true, 201);
    if (url.endsWith('/servers')) return response({ servers: [created] });
    if (url.endsWith('/servers/srv-new/auth')) return response({ authorizeUrl: 'https://auth.example.test/authorize' });
    if (url.endsWith('/workspaces')) return response({ workspaces: [] });
    if (url.endsWith('/settings')) return response({ onDemandToolInjection: false });
    return response({});
  });
  let { form, tree } = await renderAddForm(app);
  nodes(tree).find((node) => node.props.placeholder === 'odin').props.onChange({ target: { value: 'new-server' } });
  tree = app.render(form.type, form.props);
  nodes(tree).find((node) => node.props.placeholder === 'https://mcp.example.com/mcp').props.onChange({ target: { value: 'https://example.test/mcp' } });
  tree = app.render(form.type, form.props);
  await nodes(tree).find((node) => node.type === 'button' && text(node) === 'Save').props.onClick();
  await settle();
  tree = app.render(form.type, form.props);
  const panelNode = nodes(tree).find((node) => node.props?.saved);
  assert.ok(panelNode, 'the form swaps to a saved panel instead of silently returning to the list');

  app.reset();
  let panel = app.render(panelNode.type, panelNode.props);
  assert.match(text(panel), /Added MCP server “new-server”/);
  assert.match(text(panel), /Authentication required/);
  assert.match(text(panel), /Next: finish authorization/);
  const auth = nodes(panel).find((node) => node.type === 'button' && text(node) === 'Authenticate');
  assert.ok(auth, 'the primary next step is authorization');
  assert.equal(auth.props.className, 'mm_btn primary');

  await auth.props.onClick();
  await settle();
  const authCall = calls.find((call) => call.url.endsWith('/servers/srv-new/auth'));
  assert.ok(authCall && authCall.options.method === 'POST');
  assert.deepEqual(app.windowCalls.at(-1), ['https://auth.example.test/authorize', '_blank']);
  panel = app.render(panelNode.type, panelNode.props);
  assert.match(text(panel), /The authorization page opened in your browser/);
});

it('authenticates a saved workspace server through the workspace endpoint', async () => {
  const calls = [];
  const created = { id: 'ws-new', name: 'ws-server', type: 'http', url: 'https://example.test/ws', authMode: 'oauth', status: 'needs-auth', error: '', toolCount: 0, enabled: true };
  const workspaces = [{ path: '/ws', servers: [created], exclude: [], disabled: [], error: '' }];
  const app = mount(async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/workspaces/servers') && options?.method === 'POST') return response({ workspaces });
    if (url.endsWith('/workspaces')) return response({ workspaces });
    if (url.endsWith('/workspaces/auth')) return response({ authorizeUrl: 'https://auth.example.test/workspace' });
    if (url.endsWith('/servers')) return response({ servers: [] });
    if (url.endsWith('/settings')) return response({ onDemandToolInjection: false });
    return response({});
  });
  let { form, tree } = await renderAddForm(app);
  radioOption(tree, 'workspace').props.onClick();
  tree = app.render(form.type, form.props);
  nodes(tree).find((node) => node.type === 'select' && node.props.value === '').props.onChange({ target: { value: '/ws' } });
  tree = app.render(form.type, form.props);
  nodes(tree).find((node) => node.props.placeholder === 'odin').props.onChange({ target: { value: 'ws-server' } });
  tree = app.render(form.type, form.props);
  nodes(tree).find((node) => node.props.placeholder === 'https://mcp.example.com/mcp').props.onChange({ target: { value: 'https://example.test/ws' } });
  tree = app.render(form.type, form.props);
  await nodes(tree).find((node) => node.type === 'button' && text(node) === 'Save').props.onClick();
  await settle();
  tree = app.render(form.type, form.props);
  const panelNode = nodes(tree).find((node) => node.props?.saved);
  assert.ok(panelNode, 'workspace save reaches the saved panel');
  app.reset();
  let panel = app.render(panelNode.type, panelNode.props);
  const auth = nodes(panel).find((node) => node.type === 'button' && text(node) === 'Authenticate');
  await auth.props.onClick();
  await settle();
  const authCall = calls.find((call) => call.url.endsWith('/workspaces/auth'));
  assert.ok(authCall);
  assert.deepEqual(JSON.parse(authCall.options.body), { path: '/ws', name: 'ws-server' });
  assert.deepEqual(app.windowCalls.at(-1), ['https://auth.example.test/workspace', '_blank']);
});
