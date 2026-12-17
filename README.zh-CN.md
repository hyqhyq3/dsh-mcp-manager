# dsh-mcp-manager

[English](README.md) | 简体中文

> 本地 **0.13.3 未发布候选**：累计改动、来源与验收边界见[发行说明](docs/release-v0.13.3.md)；它取代 [0.13.2](docs/release-v0.13.2.md)。

**[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的 MCP 服务器管理插件** —— 在 设置 → MCP 页签里添加 MCP 服务器（远程 HTTP 或本地 stdio 进程），HTTP 服务器可在 **浏览器里完成 OAuth 登录**，工具既可直接暴露，也可通过紧凑的按需 broker 调用。

内置的 `@deepseek-ai/dsh-mcp-client` 只接受静态 `headers` 配置——不支持 OAuth，也不支持本地 stdio 进程。本插件补上这块：

- **OAuth（授权码 + PKCE）**：规范化的元数据发现、RFC 7591 动态客户端注册、`refresh_token` 自动轮换、重启后自动重连——浏览器登录一次，之后一直可用。
  - **注册身份与密钥**（RFC 7591）：动态注册发送的 `client_name` 默认是 `dsh-mcp-manager-<服务器名>`，可按服务器配置（**Client 名称**），用于只接受指定名称的提供方。授权服务器公布 `client_secret_post` 时按机密客户端注册：签发的 `client_secret` 存入 0600 状态文件，并在换取 token 与刷新时发送（绝不出现在视图、API 响应或日志中）。对动态注册的客户端，修改 Client 名称或更换 GUI origin 会重新注册并丢弃旧客户端的 token；手动配置的 Client ID 不受影响。
  - **客户端应用类型**遵循 MCP SEP-837：HTTP 回环回调（`localhost`、IPv4 回环地址或 `[::1]`）注册为 `native`，其他回调注册为 `web`，避免 OIDC 提供方把本地 GUI 默认视为 `web` 而拒绝其重定向。注册失败时显示提供方返回的 OAuth 错误码（若有），详细原因仍可在日志面板查看。提供方仍可能限制可接受的客户端或回调地址。
  - **回调 origin**：直接访问接受 loopback `Host`（包括 `[::1]:端口`）。反向代理通过 `publicOrigins` 配置显式白名单；只有一个 origin 时，它就是默认回调地址，无需转发头。配置多个 origin 时，完整的 `X-Forwarded-Proto` / `X-Forwarded-Host` 必须匹配白名单。无默认配置时拒绝外部 Host；格式非法的转发 Host 返回错误。回调页对消息进行 HTML 转义。
  - **RFC 8707 `resource`**：从受保护资源元数据读取，并传给授权、换取 token 和刷新请求；提供方不发布该值时不自行猜测。
  - **发现链**按 RFC 9728 → RFC 8414 顺序：MCP 端点 401 响应里的 `WWW-Authenticate` 指向受保护资源元数据，该文档再指出授权服务器，最后按 RFC 8414 的「路径插值」URL 读取授权服务器元数据（如 `https://github.com/.well-known/oauth-authorization-server/login/oauth`）。只有完全发现不到时才回退到猜测 `${origin}/oauth/*`，且日志里会说明这是猜的。
  - **手动客户端凭据**：适配不支持动态注册的授权服务器（GitHub 就不支持）——填 **Client ID**（你在提供方注册的应用），可选填 **Client Secret 环境变量名**（作为 `client_secret` 发送，密钥本身绝不落盘），以及 **Scopes**。若提供方只接受预先批准的 `client_name`，请填写 **Client 名称**，而不是让默认名称被拒绝。
  - **Scope 选择**（遵循 MCP 授权规范）：授权请求的 `scope` 依次取自：**Scopes** 字段（或在 `~/.dsh/mcp-manager.json` 中手动填写的 `oauth.scope`）→ 服务器 401 `WWW-Authenticate` 里的 `scope` → 受保护资源元数据的 `scopes_supported`（RFC 9728）→ 授权服务器的 `scopes_supported`（RFC 8414）；都没有时不发送 scope。只要受保护资源元数据给出了资源标识，授权和换取 token 两个请求都会带上 `resource=<MCP 服务器 URL>`（RFC 8707）。
  - **权限范围不足**：已认证的请求若返回 `403`，或 `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`，服务器会显示「权限范围不足（所需 scope）」而不是原始的 `initialize HTTP 403`，并提供「重新认证并授予权限」按钮；下次授权会追加服务器要求的 scope。（单次 `tools/call` 只有明确的 `insufficient_scope` 才触发此流程，单纯的 403 视为该工具自身的拒绝。）
  - **外部编辑**：每次写入都会在文件锁下重新读取 `~/.dsh/mcp-manager.json` 并按字段合并，DSH 运行期间的手动修改不会被覆盖；开始授权时也会从磁盘重新读取全局服务器的 `scope` / `clientId` / `clientSecretEnv` / `clientName` / `oauth.scope`（工作区服务器这些字段以工作区 `mcp.json` 为准）。
- **静态 Bearer Token** 模式：适配没有 OAuth 的服务器——以环境变量**名称**（Codex 风格 `tokenEnv`）引用，token 明文不落盘。
- **无鉴权**模式：适配完全不需要凭据的服务器（例如本机 `http://127.0.0.1:9316/mcp`）——插件不发送 `Authorization` 头，保存后直接连接。
- **自定义 HTTP 标头**：`headers`（直接值）+ `headerEnv`（值取自环境变量），对齐 Codex 的 `http_headers` / `env_http_headers`。
- **stdio 本地进程**：直接跑 `npx` / `uvx` / `python` 等命令，插件用 JSON-RPC over stdin/stdout 与之通信（自动拉起子进程、重连、退出时回收），无需任何远程服务器或认证。Windows 的 `.cmd` shim（如 `npx.cmd`）通过 `cmd.exe` 解析。
- **HTTP-with-SSE 服务器**：自动识别并接入旧式 SSE 传输（GET 事件流先给出会话端点，响应全部经该流异步回传），服务器拒绝普通 POST 时自动切换。Streamable HTTP 服务器不受影响。
- **就地编辑**：重命名、stdio ↔ HTTP 切换、改认证方式/标头，无需删除重建。
- **界面内诊断**：失败的服务器在**折叠状态**就显示失败原因（无需展开），展开后还有 **日志 / Logs** 面板——按需加载、已脱敏的轨迹，覆盖每一次发现 URL 与 HTTP 状态、客户端注册、授权跳转、token 交换/刷新、`initialize`、`tools/list`，以及 stdio 子进程退出时的 stderr 尾部。脱敏在**写入时**完成（Bearer 值、`code`/`state`、`client_secret`、token 一律剥掉），而不是渲染时。MCP 传输错误先脱敏再截断，工具列表刷新警告也在写入宿主日志前采用相同的脱敏处理。
- **工具注册**：与内置客户端相同的 `mcp__<server>__<rawName>` 命名约定，含 DSH 工具注册表的严格 schema 清洗，并标记 `isConcurrencySafe`。
- **工作区隔离**：在 `<workspace>/.dsh/dshmm/mcp.json` 声明项目专属服务器——其工具只注册进该工作区的会话；每条服务器（全局或工作区本地）都有独立的「在此工作区启用」开关，且不影响其他工作区。
- **工作区信任**：工作区的 `mcp.json` 来自仓库本身，因此在用户确认前，其中声明的服务器**不会**连接（**设置 → MCP → 工作区 → 信任并连接**）。信任按条目记录并绑定其内容：命令、参数、URL、请求头或环境变量一旦变化就需要重新确认。因此仅打开一个未信任的仓库不会执行任何命令，也不会暴露任何工具。
- **可选按需 broker**：模型侧固定只暴露 `mcp_search_tools`、`mcp_describe_tool`、`mcp_execute_tool`，不再每轮发送所有 `mcp__*` schema。默认关闭，必须手动开启。 `mcp_search_tools` 是零依赖词法排序器（BM25 + CJK/别名/模糊，且支持列目录兜底）。DSH 0.2.2 及更新版本用注册表的 `deferLoading` 标记隐藏直连工具，`0.2.1` 及更老的 harness 则在提示词瀑布里过滤。
- **稳定刷新工具列表**：stdio 与 Streamable HTTP 收到 `notifications/tools/list_changed` 后，只更新新增、删除或 schema 变化的注册，未变化工具保持挂载。

MCP 界面通过 `mcp` locale 命名空间跟随 DSH 在**设置 → 通用 → 语言**中的语言偏好。浏览器回退、偏好持久化和实时语言更新均由 DSH 管理；插件不再提供独立语言选择器或语言 API。标签、表单、状态徽标和确认提示均支持双语；服务器返回的诊断信息保持原文。`~/.dsh/mcp-manager.json` 中遗留的 `language` 值会被忽略并原样保留。

0.11.0 需要 `@deepseek-ai/dsh-client-locale` 和槽位系统提供的 locale `t` 属性。下列兼容性运行验证早于本次集成，并未验证所有已列出 DSH 版本上的实时语言切换。部署到旧版 web profile 前，请切换 DSH 语言并检查设置 → MCP 页面。

## 前置要求

- DeepSeek Harness；设置 → MCP 页面需要 web profile（`npx @deepseek-ai/dsh web`）。在没有 GUI webserver 的 profile（headless/tui）上，插件仍会注册 MCP 工具并连接服务器，只是没有设置页。
- Node.js `^22.19` 或 `>=24`；`PATH` 里有 pnpm
- 已验证的 DSH 版本在 `package.json` → `dsh.compatibility.dshReleases` 中逐条声明（`0.1.2-rc.1`、`0.1.5-alpha.1`、`0.1.5-alpha.2`、`0.1.5-rc.1`、`0.2.1-rc.5`、`0.2.2-alpha.2`、`0.2.2-rc.1`、`0.2.3-alpha.4` 为 `compatible`；支持范围 `>=0.1.2-rc.1 <0.3.0`）。未列出的版本是未经测试，不代表不兼容。上述声明来自一次性 Profile 实测：装进临时 `$DSH_HOME`，启动 `web` profile（`GET /mcp-manager/api/ping` 返回 200）、启动 `headless` profile 并确认 agent setup 生效（`0.1.5-*` 上还可确认 agent 能看到注册的 `mcp__<服务器>__<工具>`），随后删除该 Profile——全程不碰真实的 `~/.dsh`。自 `0.2.2` 起模型侧工具列表由注册表在提示词瀑布之后装配，因此 broker 改用 `deferLoading` 隐藏直连工具；`0.2.1-rc.5` 仍把列表交给提示词瀑布，在那里过滤。`0.2.*` 的三个条目另外通过了 `node scripts/verify-deferral-dsh.mjs <prefix>`（真实 web profile + mock MCP 服务器，不发模型请求）；未对它们重复 `headless` 启动验证。
- Windows 10/11：stdio 命令经 `cmd.exe` 启动，以便 `.cmd` shim（`npx`、`uvx`）正确解析

## 安装

```sh
npx -p @deepseek-ai/dsh dsh plugin --profile web add github:hyqhyq3/dsh-mcp-manager
```

重启 `dsh --profile web` 并刷新页面。包内声明了 `dsh.bundle.patch`，插件自动激活——无需手动改 `cordis.patch.yml`。

**与内置 MCP 管理器共存（v0.18.3）。** 插件的 bundle 行 id 是 `mcp-manager-plugin`。到 v0.18.2 为止它是 `mcp-manager`，而 DSH 自带的 web bundle 正是用这个 id 挂载 `@deepseek-ai/dsh-mcp-manager`（自 DSH `0.2.2-rc.2` 起内置），所以装上本插件会悄悄顶掉那一行。从 DSH 0.2.3 起，内置的 `mcp-account` 行因此在启动时一直等待，打印 `warning: 1 entry did not activate … waiting for service: mcpManager`，内置管理器的功能也随之失效：插件页的 MCP 连接器账户、JSON-RPC SDK 的 MCP 方法，以及 LiveShare 的 MCP 远程调用。现在两套管理器并行加载。对你意味着：

- 装本插件之前在内置管理器里配置过的服务器，升级后会重新生效。如果不想让它们的工具进入模型目录，请在那里删除或禁用。
- 不要在两边配置同名服务器。两边都按 `mcp__<服务器>__<工具>` 注册工具，后注册的一方会报 `tool "mcp__<服务器>__<工具>" is already registered`。除此之外不会有其它损坏，先注册的一方继续可用。
- 如果想让内置管理器保持关闭，在 profile 的 `cordis.patch.yml` 里加 `- id: mcp-manager\n  disabled: true`。这是用户自己的选择，不是默认行为，而且在 DSH 0.2.3 上会让启动警告重新出现。

> MCP 服务器的 OAuth 提供方需要允许回环重定向（`http://127.0.0.1:<port>/mcp-manager/callback/<id>`）——DSH GUI 自身的 webserver 会接收授权码。origin 从浏览器实际地址动态派生，GUI 用任意 host/port 访问都可以。

## 使用

1. 打开 DSH Web UI 的 **设置 → MCP**。
2. **＋ 添加 MCP 服务器**（之后可用 **编辑** 修改）：
   - **作用域**和**类型**都是分段按钮。作用域选 **全局**（所有工作区）或 **工作区**（绑定到一个工作区，配置写入该工作区的 `.dsh/dshmm/mcp.json`，在下方出现的下拉框中选择工作区）；类型选 **HTTP（远程）** 或 **stdio（本地进程）**，下方字段随选择切换。带 `*` 的字段（名称、URL 或命令）为必填。
   - **HTTP**：名称（决定 `mcp__<name>__*` 前缀）、URL、认证方式（OAuth、静态 token 或无鉴权）。可选的请求头（`headers` 直接值、`headerEnv` 值取自环境变量）、**工具调用超时（毫秒）**以及 OAuth 预注册字段都收在 **高级设置** 里：**Client ID**、**Client Secret 环境变量名**、**Scopes**（均为可选；Scopes 留空则使用服务器公布的 scope）、**Client 名称**（决定动态注册使用的 `client_name`，默认 `dsh-mcp-manager-<名称>`——提供方只注册指定名称时需要填写）。高级设置里有值时该分组会自动展开。
   - **stdio**：名称、命令（如 `npx`）、参数（逐行填写）、环境变量（键/值逐行）、可选工作目录。
3. 新建服务器保存后会停留在确认面板，而不是直接跳回列表：面板展示实时状态（以及连接错误），OAuth 服务器会给出主按钮 **去认证** 与 **完成**。面板会持续轮询，在浏览器里同意授权后状态变为已连接；点 **完成** 返回列表。编辑已有服务器则直接返回列表。OAuth 服务器：点 **去认证** → 浏览器打开登录页 → 同意授权后跳回，工具立即注册。若授权服务器公布了 `registration_endpoint`，插件会自行注册（RFC 7591），Client ID 可以留空；若没有——GitHub 的 `https://github.com/login/oauth` 就是常见情况——请在提供方注册一个 OAuth App，填入其 **Client ID**（若是机密客户端，再填**存放 secret 的环境变量名**），把 **Scopes** 设成 MCP 端点需要的范围（如 `repo read:org`），并在提供方处把 `http://127.0.0.1:<port>/mcp-manager/callback/<id>` 加进重定向白名单。不填 Client ID 时，失败会给出解释而不是一句 `HTTP 404`，**日志**面板会列出所有试过的 URL。
4. 静态 token 服务器：填写**存放 token 的环境变量名**（如 `MCP_BEARER_TOKEN`）——token 本身不写入磁盘；stdio 服务器保存后立即拉起本地进程并连接。
5. 无鉴权服务器：选择 **无鉴权（服务器无需认证）**——插件不发送 `Authorization` 头，保存后直接连接；适用于不做认证的端点（例如本机 `http://127.0.0.1:9316/mcp`）。
6. 可选：打开页面顶部的**按需 MCP 工具调用**。该开关对整个 profile 生效，重启后保持，并在现有会话的下一次请求开始生效。

状态徽章：`已连接 (N 个工具)` / `待认证` / `认证中` / `错误` / `已禁用` / `待确认`（工作区条目等待确认）。按钮：去认证、编辑、启用/禁用（开关）、删除。服务器报错时，折叠状态下名称下方也会显示一行省略号截断的原因摘要，展开后可用 **日志 / Logs**。**禁用**会注销该服务器的全部工具并断开连接（配置与 OAuth token 保留）；**启用**时自动重连，无需重新认证。被禁用的服务器重启后保持休眠。该开关为全局生效：影响此 profile 下的所有会话；若只想对某个工作区关闭，请用工作区视图里每行的「在此工作区启用」开关。状态持久化在 `~/.dsh/mcp-manager.json`（服务器配置 + OAuth 客户端注册信息 + token；静态 token 仅以环境变量名引用，不落盘）。

### 工具调用超时

从 v0.14.0 起，新增和编辑表单提供可选的**工具调用超时（毫秒）**，同时支持
HTTP、stdio，以及用户和工作区作用域；从 v0.18.6 起该字段位于**高级设置**中，
与 OAuth 预注册字段、HTTP 请求头放在一起。例如，`600000` 允许仿真工具运行十分钟。
清空输入框后恢复继承默认值。也可以在 `<workspace>/.dsh/dshmm/mcp.json` 中配置：

```json
{
  "mcpServers": {
    "simulation": {
      "type": "http",
      "url": "http://127.0.0.1:9316/mcp",
      "authMode": "none",
      "timeout": 600000
    }
  }
}
```

优先级为：服务器的 `timeout` → 插件行的 `config.toolCallTimeoutMs` → `60000`
毫秒。数值必须有限且至少为 `1000`；接受数字字符串，小数向下取整。无效值、空值
或缺失值都视为未设置。PUT 时省略 `timeout` 或传入无效值会清除服务器覆盖值。
禁用服务器会保留该配置。

覆盖值仅用于 stdio、Streamable HTTP 和旧式 HTTP-with-SSE 的 `tools/call`。
初始化、工具列表和通知仍保留原有的 60 秒默认时限。超时报错包含具体预算；客户端
超时不保证远端服务器已停止任务。外层 Code/PTC 运行时可能另有自己的时限。

### Agent 看到什么

按需模式关闭时（默认），每个已连接服务器的工具以一等工具出现，例如名为 `odin` 的服务器：

```
mcp__odin__search_tools     mcp__odin__describe_tool
mcp__odin__execute_tool     mcp__odin__list_tool_scopes
```

工具结果投影回 DSH 原生内容块；MCP `isError` 结果走注册表错误路径。图片块（`{ type: 'image', data, mimeType }`）**绝不原样透传**——原始 MCP 图片块没有 `attachment`，下一轮请求就会让会话崩溃。渲染始终文本优先：当当前模型路由声明支持图片输入时，host 会把图片存入 DSH 持久化 attachment 存储，该块变成真正的 `{ type: 'image', attachment }`；其余情况（无 attachment 存储、模型不支持图片、base64 非规范、媒体类型不在 PNG/JPEG/WebP/GIF 白名单）一律降级为 `[image unavailable: …]` 文本占位符。文本块按原顺序保留；经 `mcp_execute_tool` 返回的结果同样会做这层清洗。

按需模式开启后，Native agent 只看到三个 MCP broker 工具：

- `mcp_search_tools({ query?, server?, limit? })`：纯词法排序检索（不引入 embedding、不发网络请求）——NFKC 归一、camelCase/CJK 分词 + 轻量英文词干、内置中英别名词典（如 `查日志` → `log`/`logs`）、对工具名/服务器名/描述做 BM25，并对拼写错误做有界编辑距离兜底。省略 `query` 即列出目录（可按 `server` 过滤）。最多返回 `limit` 条（默认 10，夹取 1-50）以及 `total`（截断前结果数）。
- `mcp_describe_tool({ name })`：返回当前会话可见工具的完整描述和精确输入 schema。
- `mcp_execute_tool({ name, arguments })`：通过 DSH 标准工具流水线执行当前可见 MCP 工具；建议先 describe，但不强制。

模型请求中不再出现原始 `mcp__*` schema，直接调用这些隐藏名称也会被拒绝；只有 `mcp_execute_tool` 拥有的嵌套调用可以通过。DSH `0.2.2` 及更新版本用注册表的 `deferLoading` 标记实现该屏蔽——harness 在 schema 投影中保留该标记，由 provider 适配器决定请求是否省略该工具（DeepSeek 适配器转发为 `defer_loading`，pi-ai 适配器过滤掉；不支持工具更新的路由照常发送 schema）；定义本身仍处于注册且可执行状态，因此 `mcp_execute_tool` 仍能派发。`0.2.1-rc.5` 及更老的 harness 把工具列表交给提示词瀑布，在那里过滤。三个 broker 都读取调用 agent 的实时工具视图，因此继续遵守 workspace 隔离与 `exclude` 屏蔽。

即使开启此开关，Code/PTC/both agent 也会保留当前会话可见的完整 MCP 目录。
在 `0.2.2` 上，`run_code` 程序内部不能调用 broker（PTC 执行器只允许直接调用
`run_code`），这类程序会直接调用 `mcp__*` 工具；在 `0.2.1-rc.5` 上 broker 仍可调用。
两种情况下生成式 SDK 都不会被压缩。DSH `0.2.0-rc.2` 的模式名为
`native/ptc/both`，`0.2.1-rc.2` 支持 `native/ptc`。接口核实、可行降级、
上下文字节成本与复测命令见 [#18 调查及隔离验证](docs/on-demand-code-mode.md)。
本地 0.13.3 候选也在自定义提示词清空 `tools:sdk`、但仍暴露 `run_code` 时保留该降级，
避免误拦截合法子调用。

### 工作区隔离

全局服务器（在 **设置 → MCP** 添加）对所有工作区可见。用设置页顶部的**工作区下拉框**在「全局」与某个工作区之间切换；选中工作区后，会同时显示该工作区自己的服务器与全局服务器，每条都带一个「在此工作区启用」开关。工作区服务器存放在 `<workspace>/.dsh/dshmm/mcp.json`（Claude/Codex 风格）：

```json
{
  "mcpServers": {
    "filesystem": { "type": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
    "unity-mcp": { "type": "http", "url": "http://localhost:8090/", "authMode": "static", "tokenEnv": "UNITY_MCP_TOKEN" },
    "local-mcp": { "type": "http", "url": "http://127.0.0.1:9316/mcp", "authMode": "none" }
  },
  "disabled": ["github"]
}
```

- **信任门**：`<workspace>/.dsh/dshmm/mcp.json` 里的条目在被确认前一律视为**未信任**，因为该文件由仓库控制——克隆一个仓库不该等于执行它的命令。未信任的行会以 `待确认 / untrusted` 徽章列出，不连接、也不注册任何工具；`POST /mcp-manager/api/workspaces/trust { path, trusted }` 支撑「信任并连接」与「撤销信任」按钮。信任按「规范化工作区路径 + 服务器名」记录在 `~/.dsh/mcp-manager.json`，并绑定一份指纹，涵盖决定「跑什么、数据发往哪里」的全部字段（type、command、args、`env`、`cwd`、url、鉴权方式、`headers`/`headerEnv`、`tokenEnv`、OAuth 客户端字段、scope）。其中任一字段变化都会重新询问；`timeout` 与 `disabled`/`exclude` 开关不会。通过设置页写入条目（新增、编辑或把开关打开）只会确认该条目本身，不会连带确认文件中的其他内容。从旧版本升级后，所有工作区都处于未确认状态（fail closed），每个工作区确认一次即可。
- 已在 DSH 注册的工作区服务器可以**在 UI 里增删改**（选中工作区后点 **＋** 会写回该工作区的 `mcp.json`）。也可以直接手改文件——创建或修改文件都会被热重载；JSON 无效时界面会显示错误，并继续使用上一次有效的运行配置。
- `type` 缺省为 `http`；stdio 服务器的 `cwd` 缺省为工作区根。`headers` / `headerEnv` / `env` / `args` 与设置页表单的格式一致。
- 工作区服务器的工具**只**注册进「工作目录解析到该工作区」的会话；其他工作区的 agent 看不到它们。全局服务器除非被屏蔽，否则处处可见。
- `disabled` 是按工作区的关闭开关，同时覆盖**全局**与**工作区本地**名称：被禁用的服务器在此工作区不注册工具、也不建立连接，其他工作区与全局状态不受影响。在工作区视图里用任意一行的开关切换；被禁用的行仍然可见（置灰并显示「已在此工作区禁用」），重新启用只需一次点击。禁用会保留声明与 OAuth token，重新启用无需重新认证。手改文件会热重载；未知名称只记录日志并忽略，不会让整个文件失效。改名或删除工作区服务器时会同步维护该列表——新名称继承原开关状态，删除的名称会被移除，重新添加同一名称时默认启用（若该名称同时属于某台全局服务器，则保留该条目，因为它可能是在屏蔽那台全局服务器）。
- `exclude`（旧字段）仍然通过同一套按 agent 限制屏蔽全局服务器；UI 下次切换时会把名称归并到 `disabled`，两个列表中的任一命中都会屏蔽。开关由 `POST /mcp-manager/api/workspaces/server-state { path, name, enabled }` 支撑，写入时保留文件中的未知字段。
- `serverName` 在「全局 + 所有工作区来源」之间必须唯一；重复的名称会被标记为冲突并跳过（UI 里可见）。当占用该名称的全局服务器被删除或改名后，冲突状态会重新判定，工作区条目自行连上，不必再等一次 `mcp.json` 改动。
- 配置在每个新会话时重读，并通过文件监听热更新。
- 工作区连接失败后按 3s、6s、12s 递增重试，上限 60s，成功后重置。SSE 会话断流会立即重连，并为已有 agent 更新工具；缺少凭据的服务器保持 `needs-auth`。编辑/删除服务器、关闭最后一个工作区会话或卸载插件时会取消待执行的重试。
- 工作区 **日志** 对每一行都可用，而不只是已加载的那些：id 是确定性的（`ws-<sha256(工作区+名称)[0:20]>`），因此从磁盘列出的条目在加载后仍是同一个 id，`GET /mcp-manager/api/servers/:id/logs` 对已加载、冲突与尚未加载的条目一律返回 200。`POST .../connect` 对已加载条目执行重连，对冲突条目返回 409（`server name is taken by another server`），该 id 无已加载连接时返回 404。日志保留脱敏后的底层失败原因（如 `ECONNREFUSED`），配置重扫后仍可查看，删除服务器时清除。

恢复回归测试：`node --test test/workspace-reconnect.test.js`。真实 Loader 冒烟验证为手动启用：先把一个 DSH 版本安装到临时 npm prefix，再运行 `node scripts/verify-real-dsh.mjs <prefix>`。脚本会自行创建并删除临时 profile 和工作区，仅访问 loopback MCP，不发起模型请求。已在 macOS / Node 24.12.0 验证，Windows 尚未验证。
- 工作区服务器支持 **stdio**、**HTTP 静态 token**（`tokenEnv`）、**HTTP OAuth**（与全局服务器相同的发现 + PKCE + 动态客户端注册流程，手写配置同样支持可选的 `clientId` / `clientSecretEnv` / `clientName` / `scope`）与 **HTTP 无鉴权**（`authMode: "none"`，不发 `Authorization` 头）。工作区 OAuth token 持久化在 `~/.dsh/mcp-manager.json`（绝不写进声明式的 `mcp.json`）；每条工作区 OAuth 服务器行都有「去认证」按钮。

## 工作原理

v0.13.4 修复手动注册的 OAuth 客户端刷新：授权码交换和刷新都使用配置的
Client ID，每次请求都从指定环境变量读取当前 client secret。全局连接在禁用、
删除、编辑服务器或卸载插件后，会丢弃较晚返回的握手和失败结果，避免旧连接
重新注册工具或清掉新连接。

| 组成 | 机制 |
|---|---|
| 设置页 | client 半注册 `settings.section` 槽位（MCP 页签） |
| OAuth 流程 | host 半先发现授权服务器（RFC 9728 受保护资源元数据 → RFC 8414 授权服务器元数据），再做动态客户端注册（或使用手动配置的 Client ID）+ PKCE；重定向落在 DSH GUI webserver 自身挂载的路由上 |
| OAuth 发现 | 解析 MCP 端点 401 响应里的 `WWW-Authenticate` 的 `resource_metadata` 并缓存到该服务器；资源元数据指出授权服务器，其元数据按 RFC 8414 路径插值 well-known URL 读取（另有 OpenID configuration 与 origin 级探测）。猜测的 `${origin}/oauth/*` 只是最后兜底，并会标记为 fallback |
| 诊断日志 | 每服务器一个内存环形缓冲（最多 20 条），记录 discovery/register/authorize/token/initialize/tools-list/stdio 各阶段及 URL 与 HTTP 状态，经 `GET /mcp-manager/api/servers/:id/logs` 暴露；写入时即脱敏，且不落盘（写日志文件会引入新的静态密钥面） |
| Token 存储 | `~/.dsh/mcp-manager.json`；OAuth token 401 时自动刷新。静态 token 从 `tokenEnv` 指定的环境变量读取；配置了 `clientSecretEnv` 时 OAuth `client_secret` 从该环境变量读取，否则使用机密（`client_secret_post`）动态注册签发的 `client_secret`——它和 token 一起存放在同一份 0600 状态文件中，绝不通过 API 返回、也不写入日志。公共客户端（`none`）注册即使被签发了密钥也不会发送，手动配置的 Client ID 也不会复用旧注册的密钥。无鉴权服务器不存凭据、也不发送 `Authorization` 头 |
| 刷新安全 | 刷新在进程内单飞，并在共享同一状态文件的多个 DSH 进程之间串行：刷新与所有配置写入共享同一把锁，本进程按 FIFO 顺序获得锁，防止较早排队的保存覆盖较晚的保存，锁内重读采用磁盘最新凭据，即使 access token 已过期也使用最新 refresh token。仅合并本进程更改的字段，保留其他进程更新的服务器及工作区凭据。陈旧锁仅在持有者已退出或创建不完整时回收，不会因时间过长抢占活跃进程的锁。陈旧锁回收也互斥；回收进程崩溃留下 `.refresh.lock.reclaim` 时，需要操作员核实并移除该文件后才恢复自动回收，此前写入会超时而不抢锁。状态文件原子替换（0600、fsync + rename）。轮换成功但落盘失败时，该进程继续使用内存中的 access token，但停止后续刷新；先修复状态文件路径，再重新授权。`invalid_grant` 会把服务器标为 `needs-auth` 并停止重放已作废的 token。`/api/servers` 返回 `oauth.expiresAt`、`needsReauth`、`lastRefreshAt`、`lastRefreshError`、`lastToolOkAt`——只有时间戳和错误码，绝不含 token 本身 |
| 旧状态迁移 | 加载时给缺少 `id` 的服务器补一个并落盘，同时把 `[{ name, value }]` 形式的 env/header 列表归一化为映射——否则按 id 的 API 会 404、数组形式的 env 会被静默丢弃 |
| MCP 传输（HTTP） | Streamable HTTP（POST JSON-RPC、`Mcp-Session-Id`、SSE/JSON 双格式响应），并在服务器拒绝普通 POST 时自动降级到旧式 HTTP-with-SSE 会话传输（GET 流给出 POST 端点、响应经该流异步回传）；每次请求合并自定义 `headers`/`headerEnv` |
| 断线重连 | 启动复用已有的立即连接路径；禁用或删除后不会再执行第二轮延迟恢复。连接失败按指数退避重试（3s → 6s → 12s … 上限 60s，成功即重置）；SSE 会话的流一旦断开立即重连，在途调用快速失败而不是阻塞到超时 |
| MCP 传输（stdio） | `child_process.spawn` 拉起本地命令，JSON-RPC over stdin/stdout（换行分隔），重连时先回收旧进程。Windows 下经 `cmd.exe` 启动以解析 `.cmd` shim |
| 工具 schema | 服务器 JSON Schema 清洗为注册表支持的 raw 子集（不支持的关键字降级为无约束） |
| 图片结果 | `output.render` 文本优先；`execute(args, exec)` 暂存投影，`finalizeContent` 仅在路由模型声明图片输入时装上持久化 DSH attachment，其余情况降级为文本占位符 |
| 按需 broker | Profile 开关注册三个 broker 工具；DSH `0.2.2+` 上原始 `mcp__*` 定义保留 `deferLoading` 标记（由 provider 适配器隐藏），老 harness 在提示词瀑布里过滤；模型目录缺少 `toolUpdate` 的路由上，插件按 agent 注册影子桩，使全量 schema 不再发往 provider（#33 缓解）；执行守卫只放行 `mcp_execute_tool`（以及执行器拥有提示词 section 的 PTC 程序） |
| 工具列表变化 | stdio 通知与 Streamable HTTP SSE 通道触发重新读取 `tools/list`；未变化的注册保持挂载 |
| 工作区隔离 | 装饰 `agents.create`/`resume`，组合出 per-agent setup：把 `<workspace>/.dsh/dshmm/mcp.json` 的工具注册进 agent 作用域，并对 `exclude`/`disabled` 中的全局名称应用 `tools.restrict({ deny })`；`disabled` 的工作区本地服务器保持声明，但不连接、不注册；未确认（`untrusted`）的条目同样只列出、从不连接 |
| 新版本兼容 | 组合出的 agent setup 优先取 setup 回调的第二个参数（DSH 0.1.5-alpha.1 起），仅在缺失时回退到旧的 `agent` 上下文访问器。新版 harness 移除了该访问器，直接读 `ctx.agent` 会抛 `cannot get property "agent" without inject`，导致每次 `agents.resume`/`create` 失败。GUI webserver 改为惰性注入，没有它的 profile 也能继续注册 MCP 工具，而不会留下未激活的条目 |
| 管理面准入 | `/mcp-manager` 全部路由都要求 DSH 侧准入（issue #31）：经组合的 `connection` 服务（`requestRejection`）校验已登录的 DSH 会话（否则 401）及原生 Host/Origin 围栏（403）。服务缺失时按 503 fail-closed 拒绝，绝不退化为匿名访问。唯一例外：OAuth 回调放行 `state` 与该服务器仍挂起的授权流完全匹配的 GET——IdP 重定向不携带 DSH cookie，而约 256 位的 state 只交给了发起授权的那个浏览器；伪造、过期或非 GET 的回调一律拒绝 |
| 交互通道 | 设置页与 host 半之间走同源 JSON API（`/mcp-manager/api/*`） |

## 验证与下一个门禁

发行版不可变且带 tag，消费者可以固定到某个版本：

```sh
npx -p @deepseek-ai/dsh dsh plugin --profile web add github:hyqhyq3/dsh-mcp-manager#v0.16.2
```

DSH STORE 目录额外固定完整的 40 位 commit，而不是浮动分支（0.12.0 发行 = `b029407ca3d258e83abac6c06ff94f92e5687164`；每次推送后由商城重新固定最新发行版）。

目前已验证与尚未验证的边界：

| 层级 | 状态 | 方式 |
|---|---|---|
| 自动化（单元 + 契约） | 已验证 | `npm test`（`node --test`）——覆盖 host 半导出的辅助函数，以及基于 stub context 的 `apply()` API 冒烟测试。测试绝不写真实的 `~/.dsh` |
| 一次性 Profile 运行时 | 已验证 | 临时 `$DSH_HOME`：用官方 CLI 安装，启动 `web`（`GET /mcp-manager/api/ping` 返回 200）与 `headless`（agent setup 生效；在 `0.1.5-*` 上还可确认 agent 能看到注册的 `mcp__<服务器>__<工具>`），对 `dshReleases` 中每条已声明版本各跑一次，随后删除 Profile |
| 真实 Profile、商城页面、公开产物 | 未验证 | E4/E5 验收由运维方负责，不属于本仓库的验证范围 |

0.11.0 的 locale 契约由客户端/API stub 测试覆盖。一次性 Profile 的 CLI 安装成功，但 web 启动被沙箱阻止（`listen EPERM 127.0.0.1:3080`），因此尚未验证浏览器中的实时语言切换。

0.12.0 的无鉴权模式由基于 stub context 的 `apply()` API 测试（本地无鉴权 stub 会记录每次请求的 `Authorization` 头）与 client-locale 测试覆盖；尚未在真实 Profile 中实测。

0.13.0 的 HTTP-with-SSE 传输、其重连退避路径与按工具的并发安全标记，由 `test/sse-basic.test.js`、`test/sse-reconnect.test.js` 与 `test/concurrency-safety.test.js` 覆盖。

0.13.0 的发现链、手动 `clientId`/`clientSecretEnv`/`scope`、不支持 DCR 时的报错、日志脱敏与 stdio stderr 尾部，由 `test/oauth-discovery.test.js` 覆盖：它用本地 stub 服务器复刻 GitHub MCP 的拓扑（401 + `resource_metadata` 指针、带路径的授权服务器、无 `registration_endpoint`），并跑真实的 `apply()` API；折叠错误摘要与按需加载的日志面板由 `test/client-language.test.js` 覆盖。**真实 GitHub OAuth 往返未验证**——它需要注册 GitHub OAuth App，本仓库用 stub 代替该授权服务器。手动 Client ID 路径也尚未在真实 Profile 中实测。

v0.15.0 的 `test/oauth-scope.test.js` 覆盖 scope 选择顺序（配置 → 401 challenge →
RFC 9728 → RFC 8414 → 不发送）、授权与换取 token 请求上的 `resource`、两种传输下
裸 403 与 `insufficient_scope` 的恢复，以及 403 challenge 只列出缺失 scope 的情况——
此时 step-up 必须“追加”服务器公布的基础 scope 而不是替换它。
`test/client-language.test.js` 在两种语言下渲染全局行与工作区行的本地化“权限范围不足”
提示和“重新认证并授予权限”按钮。真实的 TryPost/Laravel-Passport 浏览器授权往返与
Windows 仍未验证；证据与边界见 [v0.15.0 验证记录](docs/release-v0.15.0.md)。
本次不扩展兼容性声明矩阵。

v0.15.1 的 `test/on-demand-deferral.test.js` 复现 DSH 0.2.2 的破坏（提示词瀑布不再
携带 `tools`），并覆盖 `deferLoading` 标记、开关的重新注册、按 agent 的派发放行，
以及 `ctx.tools.execute()` 的两种形状。`node scripts/verify-deferral-dsh.mjs <prefix>`
在 `0.2.2-alpha.2`（注册表装配、标记 deferred）与 `0.2.1-rc.5`（瀑布过滤）上启动
真实 web profile + mock MCP 服务器，均不发模型请求；两次都通过并记录实际观察到的
契约。provider 对 deferred 工具究竟如何处理属于 provider 侧，本次未验证（无模型
请求）：DeepSeek 适配器转发 `defer_loading`，pi-ai 适配器过滤。Windows 与 0.2 之前
的 harness 未复测。证据与边界见 [v0.15.1 验证记录](docs/release-v0.15.1.md)。
本次只在兼容性声明中新增已实测的两个条目。

v0.18.4 让不带 `state` 的 IdP 出错跳转（部分提供方在用户拒绝授权时会丢掉它）得到失败页面，而不是一个光秃秃的 401。它不改任何服务器状态，也不交换任何东西，显示的错误码限定为纯文本。同一版本让全部真实验证脚本都能在 DSH `0.2.1-rc.2`、`0.2.2-rc.5` 和 `0.2.3-alpha.4` 上运行，并由 CI 在 Linux 上执行：`verify-broker`、`verify-deferral`、`verify-oauth`、`verify-real`、`verify-transport-redaction` 和 `verify-timeout`。`verify-oauth` 在 0.2.3-alpha.4 上覆盖了对本地 stub 授权服务器的完整往返：注册、PKCE、回调交换和手动客户端的刷新。证据与边界见 [v0.18.4 验证记录](docs/release-v0.18.4.md)。

v0.18.5 让 stdio 服务器在插件仍在写 stdin 时退出不再让 DSH 宿主进程崩溃。`child.stdin` 现在有 `error` 监听，`send()` 也不会再写已关闭或已销毁的管道；失败会记为一次 `stdio-write` 尝试并使挂起的请求失败，而不是变成未捕获的 `EPIPE`。`test/stdio-stdin-epipe.test.js` 复现了 `initialize` → 管道关闭的序列（在 v0.18.4 的代码上先红）。证据与边界见 [v0.18.5 验证记录](docs/release-v0.18.5.md)。

v0.18.6 重整了新增/编辑 MCP 服务器的表单：作用域和类型改为分段按钮，整体改为单列布局，可选字段（OAuth 预注册、工具调用超时、请求头与环境变量请求头）收进**高级设置**，其中已有值时自动展开。必填字段有标记；新建服务器保存后会先显示确认面板，展示实时状态，并为 OAuth 服务器把**去认证**作为主操作，而不是静默回到列表。`test/client-language.test.js` 覆盖这些状态（13 个测试）；验证与边界见 [v0.18.6 验证记录](docs/release-v0.18.6.md)。

v0.18.2 让按需 broker 在 DSH 0.2.3 上可用。0.2.3 的工具注册表把 `schemas()` 和
`selectExecutor()` 换成了按作用域选择、通过 `getAll()` 读取的根注册表。在此之前，
0.2.3 上每次 broker 调用都会以 `ctx.tools.schemas is not a function` 失败。
`test/on-demand-deferral.test.js` 在两种注册表契约下覆盖目录读取、分发和 code 呈现检测；
`node scripts/verify-deferral-dsh.mjs` 在 DSH `0.2.3-alpha.4` 和 `0.2.2-rc.5` 上均通过。
证据与边界见 [v0.18.2 验证记录](docs/release-v0.18.2.md)。

v0.18.1 的 `test/admin-auth-fence.test.js` 覆盖 DSH 0.2.3 上的管理接口准入：
请求通过启动时注入一次的 `connection.admit` 作用域放行，非 owner 的 peer 得到 403，
格式错误或异步的 `admit()` 结果以 503 失败关闭，待处理的 OAuth 回调先于路由准入被处理，
因此跨站 IdP 跳转仍能完成。在 DSH 0.2.3-alpha.2 上，设置 → MCP 页面不再显示空服务器列表和
HTTP 503。证据与边界见 [v0.18.1 验证记录](docs/release-v0.18.1.md)。

v0.18.0 的 `test/workspace-trust.test.js` 通过真实 `apply()` API 覆盖确认门：
未确认的条目从不连接、不注册工具、手动连接也被拒绝；确认后连接并持久化指纹；
URL/命令变化后撤回旧工具并要求重新确认；改 `disabled` 不要求；设置页写入只确认
该条目本身；stdio 服务器的 `NODE_OPTIONS` 不会到达子进程。
`test/legacy-config-migration.test.js` 固定 Windows 命令行构造与 `.cmd`/`.bat` 判定。

v0.16.0 的 `test/workspace-disable.test.js` 通过真实 `apply()` API 端到端覆盖按工作区的
`disabled` 列表：只在某一个工作区屏蔽全局服务器（`exclude` 行为不变）、被禁用的工作区本地
服务器保持声明但从不连接/注册、`/workspaces/server-state` 开关对该工作区的已有 agent 与
新建 agent 同时生效、手改文件热重载、未知名称被忽略、写入保留未知字段。
`test/client-language.test.js` 渲染两种行形态的开关并断言接口契约，双语字典一致性测试覆盖
新增字符串。真实浏览器点选与 Windows 仍未验证；证据与边界见
[v0.16.0 验证记录](docs/release-v0.16.0.md)。本次不扩展 DSH 兼容性声明矩阵。

v0.16.1 的 `test/oauth-dcr-client-name.test.js` 用真实的 `apply()` API 跑一个会按名称白名单
拦截的提供方 stub：默认 `client_name` 下公共客户端不发送密钥；配置的 **Client 名称**能通过
精确名称白名单；只有在授权服务器公布 `client_secret_post` 时才按机密客户端注册；签发的注册
密钥会被持久化、在换取 token 与刷新时发送，且不出现在任何 API 视图与尝试日志中；
`none` 注册签发的密钥只保存、不发送，手动配置的 Client ID 也不会重放已保存的注册密钥；
超过截断长度的提供方错误体先脱敏再截断；`clientSecretEnv` 优先于它；修改 Client 名称会重新注册并丢弃旧客户端的 token；0.16.1 之前
的注册仍被复用；非法名称被拒绝；工作区 `mcp.json` 声明可往返 `clientName`。同一测试还固定了
本次顺带发现的保存回归：当发现到的授权服务器位于其他 origin 或带路径时（GitHub、Figma），
无变更的保存不再丢弃缓存的 OAuth 状态；同 origin 的路径变更会保留缓存，而真正的 origin 变更
会丢弃；改名导致默认名称变化时会重新注册；更换 GUI origin 会重新注册且不继承旧 token 对；
提供方错误体回显的密钥会同时从尝试日志和回调页中脱敏。真实 Figma 授权/换取 token 往返仍未验证；证据与边界见
[v0.16.1 验证记录](docs/release-v0.16.1.md)。本次不扩展 DSH 兼容性声明矩阵。

v0.16.2 / issue #30 的回归覆盖见 `test/transport-redaction.test.js`：loopback MCP 服务在 JSON 与自由文本错误中回显长合成凭据，覆盖初始化、工具调用、权限不足和工具列表刷新警告。`node scripts/verify-transport-redaction-dsh.mjs <DSH-prefix>` 还通过真实 DSH Loader、Web API 与结构化宿主日志校验无密钥快照。脱敏识别凭据字段和 Bearer 值，不识别任意无标记的秘密文本。结果与边界见 [v0.16.2 验证记录](docs/release-v0.16.2.md)。

下一个门禁：真实 Profile 的回读（解析出的版本、运行进程、设置 → MCP 页面可见），以及在分发场景下对已打 tag 产物的免登录回读。在这些证据补齐之前，兼容性声明只代表一次性 Profile 的验证结果，**不代表**你的实际安装已被验证；DSH STORE 的上架状态同理。

v0.14.0 的 `test/tool-timeout.test.js` 覆盖预算校验、超大计时器溢出、配置往返、
工作区重扫，以及三种传输的实际成功和超时路径。客户端测试覆盖两种语言、两种
传输类型和两种作用域。`node scripts/verify-timeout-dsh.mjs <prefix>` 使用真实的
DSH 0.2.1-rc.2 Loader、agent、工具注册表和 native 模式 broker，对接 loopback MCP
夹具：三种传输和 broker 均在 65 秒预算内完成 61 秒调用，清除覆盖值后恢复到实测的
1 秒 profile 默认值；组装后的结果与无密钥快照比对。证据和平台边界见
[v0.14.0 验证记录](docs/release-v0.14.0.md)。本次不扩展兼容性声明矩阵。

## 已知限制

- 只桥接 MCP 的工具能力（resources / prompts 不支持）。
- 按需过滤支持 `native` 呈现。Code/PTC/both agent 保留当前会话可见的完整 MCP 目录；其呈现方式取自执行器的提示词 section（harness 仍提供瀑布载荷时也读该载荷）。导出的 SDK renderer 未提供“仅呈现目录”的契约，见[接口证据与降级方案](docs/on-demand-code-mode.md)；完整 SDK 压缩仍由 [#18](https://github.com/hyqhyq3/dsh-mcp-manager/issues/18) 跟进。
- 在 DSH ≤ 0.2.2-rc.1 上，按需过滤只有在模型目录声明了 `toolUpdate` 的路由上才能收起 schema（deepseek-official 即是）。没有 `toolUpdate` 的 provider（`llm-pi-ai` 后端的 `api: openai-completions` 是常见组合）会走核心的"立即可用工具"分支——该分支在插件返回之后剥掉 `deferLoading` 标记——否则全部 `mcp__*` schema 会随每次请求发给 provider。自 v0.17.0 起插件自行做了缓解：在这类路由上，每个 native agent 都会拿到**按 agent 的影子桩（shadow stubs）**——在其自身工具作用域内注册同名 `mcp__<服务器>__<工具>`、短指针描述、空参数 schema 的桩定义——使请求载荷从全量 schema 收敛为 broker 三件套加每工具一条桩（[#33](https://github.com/hyqhyq3/dsh-mcp-manager/issues/33) 报告实测 197 个工具要花 82k token），同时 `mcp_search_tools`/`mcp_describe_tool` 仍从插件自有的注册存储中返回完整 schema。支持路由（deepseek-official）、code/PTC/both agent，以及任何模型路由解析失败的情形都保持原有的完整面；上游核心修复（按 adapter 保留或尊重该标记）仍是最正确的最终状态，见 issue 线程。
- OAuth token 明文存于 `~/.dsh` 下的 JSON 文件——请当作机密对待。静态 token 与 `headerEnv` 的值从环境变量读取，不落盘。工作区 OAuth token 也存于同一状态文件，不写进工作区的 `mcp.json`。
- 工作区的 `mcp.json` 按不可信输入处理：条目在确认前不连接（见 **工作区信任**）；stdio 服务器的 `env` 不允许设置解释器/加载器钩子（`NODE_OPTIONS`、`NODE_PATH`、`LD_PRELOAD`、`DYLD_INSERT_LIBRARIES`、`PYTHONPATH`、`BASH_ENV` 等），这些键会被丢弃并记录日志。Windows 下只有 `.cmd`/`.bat` shim 会经由 `cmd.exe` 启动，且包含 `"` 或 `%`（cmd 无法按字面处理）的参数会被直接拒绝，而不是做半吊子转义。
- stdio 服务器以子进程常驻运行，随插件生命周期存活。POSIX 下 `args` 按空格分词（引号可保护含空格的参数），不含 shell 展开；Windows 下 `.exe` 直接启动，只有 `.cmd`/`.bat` 交给 `cmd.exe`，其命令行由插件自行加引号并校验，含 `"` 或 `%` 的参数会被拒绝。
- 每个 GUI origin 一次 OAuth 客户端注册；GUI 换地址后下次登录会自动重新注册；修改配置的 **Client 名称**会用新名称重新注册，旧客户端的 token 随之丢弃（需要重新授权）。手动配置的 Client ID 永远不会被重新注册——其重定向 URI 必须已在提供方白名单里，因此 GUI 换 origin 会表现为提供方侧的重定向错误，而不是自动修复。
- 尝试日志位于 host 内存：浏览器刷新仍在，DSH 重启后丢失，且每服务器上限 20 条。持久记录仍是 DSH 服务端日志（`ctx.logger`）；插件刻意不写日志文件。
- 手动 OAuth 字段只做了校验，未在此处对真实提供方验证过；客户端认证方式只支持 `client_secret_post`（不支持 `client_secret_basic`）。部分提供方（Meta、Figma）会对动态注册的 `client_name` 做白名单，支持的做法是填写 **Client 名称**；插件不会把其他产品的名称作为默认值。动态注册签发的 `client_secret` 与 token 一样存放在 `~/.dsh/mcp-manager.json`（0600），不会通过 API 返回，也不会写入日志；只有请求了 `client_secret_post` 的注册才会发送它，手动配置 Client ID 时绝不发送。

## 参与贡献

请尽量用 [Bug 模板](https://github.com/hyqhyq3/dsh-mcp-manager/issues/new?template=bug_report.yml) 或
[功能建议模板](https://github.com/hyqhyq3/dsh-mcp-manager/issues/new?template=feature_request.yml) 开 issue。
安全问题请**仅**通过 [GitHub 私密漏洞报告](https://github.com/hyqhyq3/dsh-mcp-manager/security/advisories/new)（见 [SECURITY.md](SECURITY.md)）。
完整说明见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

MIT
