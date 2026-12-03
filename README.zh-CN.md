<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/readme-banner-dark.svg">
    <img alt="Sigilrail: The Trust Layer for AI Agents." src="assets/brand/readme-banner-light.svg" width="880">
  </picture>
</p>

<p align="center"><b>Connect. Authorize. Verify.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@winstonsayno/mcp-gateway"><img alt="npm" src="https://img.shields.io/npm/v/@winstonsayno/mcp-gateway?label=npm&color=111827"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml/badge.svg"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/HarrisonCN/sigilrail"><img alt="OpenSSF Scorecard" src="https://api.securityscorecards.dev/projects/github.com/HarrisonCN/sigilrail/badge"></a>
  <a href="https://nodejs.org"><img alt="Node.js 24 或更高版本" src="https://img.shields.io/badge/node-%3E%3D24-111827"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-111827"></a>
</p>

<p align="center">
  <a href="docs/README.zh-CN.md">文档</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="https://harrisoncn.github.io/sigilrail/">在线演示</a> ·
  <a href="#架构">架构</a> ·
  <a href="SECURITY.md">安全</a> ·
  <a href="https://github.com/HarrisonCN/sigilrail/releases">版本发布</a> ·
  <a href="docs/CONTRIBUTING.md">参与贡献</a> ·
  <a href="README.md">English</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a>
</p>

# Sigilrail

**AI Agent 的信任层。** Sigilrail 是面向 AI Agent 和 [MCP（模型上下文协议）](https://modelcontextprotocol.io)的开源安全网关。
它为你所有的 MCP 服务器提供一个统一鉴权、策略把关、全程可观测的入口，并通过 A2A 桥接支持 Agent 之间的调用；混合后量子密码能力正在开发中。

Agent、IDE 和大模型应用只需连接一次——走 `/mcp` 上的 MCP Streamable HTTP，或 `/api/v1` 下的 REST API。Sigilrail
负责识别调用方、判断它能做什么、路由调用、针对最终目标再授权一次，并记录发生了什么。密钥、权限范围、限流、策略、日志和指标集中在一处管理，
不必在每个客户端里各配一遍。

> **Sigilrail 是 mcp-gateway 的新名字。** 这次改名涉及项目、仓库和文档。npm 包 `@winstonsayno/mcp-gateway`、
> `mcp-gateway` 命令、`ghcr.io/harrisoncn/mcp-gateway` 镜像、`mcp-gateway.yml` 配置文件、环境变量、指标名和协议标识
> 都保持原名，下文所有命令都可以照抄使用。详见[迁移到 Sigilrail 名称](docs/migration/sigilrail.md)。

> **17.1.2 为当前版本——由项目所有者决定发布；外部安全审查与专用硬件长稳测试尚未进行。** 15.0.0 与 16.0.0
> 从未作为稳定版发布，因此 17.0.0 是 14.9 之后的第一个稳定大版本，包含 15.0、16.0 与 17.0 的全部不兼容变更（Node.js ≥ 24、
> 仅支持配置 schema v13、仅支持插件 API v6、移除 inline 模块插件）。请先在预发环境验证；详见[发布门禁](docs/release-gates.md)。
> 从 14.9 升级：[迁移到 v15](docs/migrating-to-v15.md) · [v16](docs/migrating-to-v16.md) ·
> [v17](docs/migrating-to-v17.md)。继续使用 14.9：`npm i @winstonsayno/mcp-gateway@v14-lts`，镜像 `:14`。
> `main` 分支正在开发 18.0（后量子安全基础），尚未发布到 npm。

npm 当前发布版本为 **17.1.2**。[GitHub 最新发布](https://github.com/HarrisonCN/sigilrail/releases/latest)。

## 目录

- [为什么选择 Sigilrail](#为什么选择-sigilrail)
- [功能](#功能)
- [架构](#架构)
- [快速开始](#快速开始)
- [最小配置](#最小配置)
- [接入客户端与大模型](#接入客户端与大模型)
- [后量子安全](#后量子安全)
- [控制面板](#控制面板)
- [安全模型](#安全模型)
- [可观测性](#可观测性)
- [生态](#生态)
- [版本支持](#版本支持)
- [路线图](#路线图)
- [文档](#文档)
- [参与贡献](#参与贡献)
- [许可证](#许可证)

## 为什么选择 Sigilrail

一次 MCP 工具调用可能代表模型读取文件、调用内部 API、花钱。通用 API 网关看到的只是一个 HTTP 请求：它不知道调用的是哪个 MCP 工具、
是哪个租户的 Agent 在调用、工具描述有没有被篡改，也不知道一次故障切换是否刚把调用转到了调用方无权使用的服务器上。
Sigilrail 理解 MCP，把每一次工具调用都当作特权操作处理：

- **两次授权。** 调用进来时授权一次；在发往上游前，再针对最终目标授权一次——即使路由、灰度或故障切换把它转到了别的服务器。
- **出错即拒绝。** 已配置的安全模块（DLP、提示注入净化、策略引擎、审批等）一旦失效，它负责的调用会被拒绝，而不是悄悄放行。
- **连工具本身也检查。** 工具的标题、描述和参数说明在交给模型前会被扫描提示注入；首次列出后又被修改的描述（"rug pull"）会被标记或隐藏。
- **统一的身份与策略层。** API Key、JWT 与 OAuth 2.1 对应同一套权限范围、租户和策略，在 REST、`/mcp` 和各桥接上一致生效。
- **为后量子迁移做准备。** 今天被录下的 Agent 流量，将来可能被解密。18.0 版本线为上游 TLS 加入混合 ML-KEM 密钥交换，
  并提供混合 ML-DSA 签名；两者都需显式开启，限制也写在文档里。
- **按基础设施的标准交付。** 带 SLSA 来源证明和 SBOM 的签名多架构镜像、Helm Chart 与 Kubernetes Operator、Prometheus 指标、
  OpenTelemetry 链路追踪和审计日志。

## 功能

未标注的条目已包含在 17.1.2 中；**实验性**条目已发布但需显式开启，尚未经过生产验证；**18.0（开发中）**条目只在 `main` 上，尚未发布。

**Agent 连接**
- `/mcp` 端点（Streamable HTTP；协议版本 `2025-11-25`、`2025-06-18`、`2025-03-26`）：聚合所有上游的工具、资源和提示词，
  支持进度、取消、日志、补全和订阅。
- 上游传输：`stdio`、`streamable-http`、旧版 `sse`（仍支持 `2024-11-05` 的服务器）和 `websocket`；
  [外部 REST API](docs/guides/api-upstreams.md) 可作为工具暴露。
- `/api/v1` 下的 REST API、[OpenAI 兼容工具代理与 A2A 桥接](docs/guides/bridges.md)，以及
  [A2A 联邦](docs/guides/a2a-federation.md)。

**身份与访问**
- API Key（常量时间比较、`sha256:` 摘要、过期 / 停用）、JWT（HMAC、PEM 或 JWKS；校验 issuer / audience / exp）以及
  符合 MCP 授权规范的 OAuth 2.1 资源服务器。配置错误时一律拒绝。
- 按密钥划分的权限范围（服务器与工具通配符、独立限流）、带角色的租户、滑动窗口限流和暴力破解锁定，在 REST 与 `/mcp` 上统一生效。

**零信任执行**
- 改道后针对最终目标重新授权；功能模块都声明了 `closed` / `open` / `degrade` 失效策略。
- 上游 mTLS（SPIFFE 身份与证书轮换）；防 DNS 重绑定的 Host / Origin 校验、IP 白名单、请求体与参数大小限制、基于哈希的 CSP；
  stdio 服务器使用环境变量白名单，可选 uid / gid、工作目录和沙箱包装器（[stdio 隔离](docs/security/stdio-isolation.md)）。

**工具治理**
- 工具描述扫描（17.1，`policy.toolDescriptions`）防范被投毒和被修改的描述（[指南](docs/guides/tool-descriptions.md)）；
  工具允许 / 拒绝过滤；输出中的提示注入过滤。
- `features:` 下的可选模块——[Cedar / OPA 策略](docs/guides/policy-engine.md)、[DLP](docs/guides/dlp.md)、
  [内容净化](docs/guides/sanitize.md)、[审批流](docs/guides/approval-flows.md)、[实时预算](docs/guides/realtime-budgets.md)。
  这些模块实现精简、有单元测试，但实际使用远少于核心功能；依赖某个模块前，请先在自己的环境中验证。

**后量子密码**
- **18.0（开发中）：** Streamable HTTP、SSE、WebSocket 上游的混合 ML-KEM TLS 1.3（[指南](docs/guides/pq-tls.md)），
  以及带固定公钥校验的 ML-DSA 实现。
- **实验性：** Ed25519 + ML-DSA 混合签名的身份文档、工具清单、审计检查点和插件签名（[指南](docs/guides/pq-identity.md)）。
  详见[后量子安全](#后量子安全)。

**可观测性**
- Prometheus 指标、OpenTelemetry 链路追踪、可选 SQLite 审计日志、密钥脱敏、Web 控制面板，以及带单次调用链路和策略拒绝原因的
  [运维控制台](docs/guides/operations-console.md)。

**部署**
- npm 包与库 API、签名多架构 Docker 镜像、Helm Chart、Kubernetes Operator、带签名发布的 [GitOps](docs/guides/gitops.md)，
  以及面向 Cloudflare Workers、Deno、Bun 的边缘运行时（`@winstonsayno/mcp-gateway/edge`）。

**开发者体验**
- CLI：`init`、`desktop`、`validate`、`diff` / `apply`、`gen-key` / `hash-key`、`config migrate`、`bench`、
  `conformance`、`policy test`、`tenancy report`、`tasks`、`regions`、`edge`、`gitops`、`plugin`、`pq`、`operator`。
- OpenAI、OpenAI Responses、Anthropic 三种格式的工具定义，以及 JavaScript / TypeScript、Python、Go、Kotlin、Swift 客户端库。

其他实验性模块：[机密计算 / TEE 证明](docs/guides/confidential.md)、[边缘自治](docs/guides/edge-autonomy.md)、
[隐私计算](docs/guides/privacy.md)。`validate`、启动日志和 `GET /api/v1/security` 都会标出已启用的实验性模块。

## 架构

<p align="center">
  <img alt="Sigilrail 架构：客户端连接网关，网关依次鉴权、授权、治理工具、路由、针对最终目标再授权并校验上游身份，然后到达 MCP 服务器、外部 REST API 和 A2A 节点。" src="assets/brand/architecture.svg" width="880">
</p>

每次调用都会经过鉴权、按调用方权限范围授权、路由（路由分流在**任何**缓存查找之前决定并授权）、已配置的安全模块，并在发往上游前
针对最终目标再授权一次。功能模块按需加载：只有配置里出现对应段落时才会导入该模块。图中虚线框的阶段正在 `main` 上开发。

## 快速开始

需要 Node.js 24 或更高版本。下面的命令使用已发布的包及其 `mcp-gateway` 命令；同一命令的 `sigilrail` 别名会随改名后的第一个版本一起发布。

### npm / npx

```bash
npx @winstonsayno/mcp-gateway init      # 生成 mcp-gateway.yml（仅本机回环，含两个示例 stdio 服务器）
npx @winstonsayno/mcp-gateway gen-key   # 输出一个客户端密钥及其写入配置用的 sha256 摘要
# 把摘要写进 mcp-gateway.yml（见下方"最小配置"），然后：
npx @winstonsayno/mcp-gateway validate --strict   # 校验配置；有安全警告时以退出码 2 结束
npx @winstonsayno/mcp-gateway start
```

也可以全局安装：`npm i -g @winstonsayno/mcp-gateway && mcp-gateway start`。控制面板地址为
`http://localhost:4000/dashboard`。

已经在用 Claude Desktop、Cursor、Windsurf 或 VS Code？`mcp-gateway desktop` 会生成一个仅本机可访问、带新密钥的配置，
并导入该客户端里已有的 MCP 服务器。

> 未配置鉴权时，网关**拒绝**在非回环地址上启动。绑定 `0.0.0.0` 前请先配置鉴权；只有在可信网络中才可以使用
> `start --insecure`（`security.insecure: true`）。

### Docker（GHCR）

多架构镜像（`linux/amd64`、`linux/arm64`）发布为 `ghcr.io/harrisoncn/mcp-gateway`，标签有 `<version>`、
`<major>.<minor>`、`<major>` 和 `latest`。镜像以非特权 `node` 用户运行，读取 `/app/mcp-gateway.yml`。

```bash
docker run -d -p 4000:4000 \
  -v "$PWD/mcp-gateway.yml:/app/mcp-gateway.yml:ro" \
  -v mcp-gateway-data:/app/data \
  -e MCP_GATEWAY_HOST=0.0.0.0 \
  -e MCP_GATEWAY_API_KEYS=sha256:<digest from gen-key> \
  ghcr.io/harrisoncn/mcp-gateway:17
```

`MCP_GATEWAY_API_KEYS`（逗号分隔，明文或 `sha256:<hex>`）无需改文件即可开启 API Key 鉴权；`MCP_GATEWAY_HOST` 覆盖
`init` 写入的回环 `host`，使映射端口可以被访问。stdio 服务器在容器内运行，镜像自带 Node.js / npm；其他运行时（Python、`uvx` 等）
请在派生镜像中安装。带 Prometheus 的 Docker Compose 示例见 [`examples/docker`](examples/docker)。

每个镜像都用 cosign 签名（无密钥，GitHub OIDC），并附带 SLSA 来源证明和 SBOM。部署前请先校验，并固定输出的镜像摘要。
下面的身份匹配规则同时接受仓库改名前后构建的镜像：

```bash
cosign verify ghcr.io/harrisoncn/mcp-gateway:17.1.2 \
  --certificate-identity-regexp '^https://github.com/HarrisonCN/(mcp-gateway|sigilrail)/.github/workflows/docker.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

更多内容见[供应链安全](docs/security/supply-chain.md)。

### Kubernetes（Helm）

Chart 位于本仓库中（未发布到 Chart 仓库），并且要求配置 API Key：

```bash
git clone https://github.com/HarrisonCN/sigilrail.git && cd sigilrail
kubectl create secret generic gw-secrets --from-literal=MCP_GATEWAY_API_KEYS=sha256:<digest from gen-key>
helm install gw ./deploy/helm/mcp-gateway --set existingSecret=gw-secrets
```

网关配置写在 Chart 的 `config:` 值里。Pod 以非 root 用户、只读根文件系统运行；探针使用 `/api/v1/health/live` 和
`/api/v1/health/ready`；HPA、PDB、`ServiceMonitor` 和 Operator（`McpGateway` CRD）默认关闭。详见
[Chart 说明](deploy/helm/mcp-gateway/README.md)和 [Kubernetes 指南](docs/guides/kubernetes.md)。

## 最小配置

`mcp-gateway.yml`——一个启用鉴权、带一个 stdio 服务器的网关：

```yaml
version: 13            # 配置 schema v13（17.0 拒绝 v12 文件：mcp-gateway config migrate --to v13）
host: 127.0.0.1        # 只有在配置鉴权后才使用 0.0.0.0
port: 4000

auth:
  strategy: api-key
  apiKeys:
    - sha256:<digest printed by gen-key>

security:
  dnsRebindingProtection: true   # 在 /mcp 和 API 上校验 Host / Origin
  authLockout: true              # 多次密钥错误后锁定来源 IP

servers:
  - id: filesystem
    name: Filesystem
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
```

所有配置项、环境变量覆盖、权限范围和模块段落见[配置参考](docs/configuration.md)；更完整的示例见 [`examples/`](examples)。

## 接入客户端与大模型

```bash
# REST
curl -H "Authorization: Bearer $KEY" http://localhost:4000/api/v1/tools
curl -X POST http://localhost:4000/api/v1/tools/call \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"tool": "read_text_file", "arguments": {"path": "/tmp/hello.txt"}}'

# Claude Code
claude mcp add --transport http sigilrail http://localhost:4000/mcp --header "Authorization: Bearer $KEY"
```

```jsonc
// Cursor：~/.cursor/mcp.json
{ "mcpServers": { "sigilrail": { "url": "http://localhost:4000/mcp", "headers": { "Authorization": "Bearer <key>" } } } }
```

只支持 stdio 的客户端可以用 [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) 桥接：
`npx mcp-remote http://localhost:4000/mcp --header "Authorization: Bearer <key>"`。

**任何支持函数调用的大模型。** 网关本身不调用模型。`GET /api/v1/tools?format=openai`（Chat Completions——OpenAI、DeepSeek
及其他兼容 API）、`format=openai-responses`（Responses API——OpenAI、xAI Grok）或 `format=anthropic`（Claude Messages API）
返回调用方可用的工具，以及从模型工具名到网关 `{ server, tool }` 的 `mapping`；再用 `POST /api/v1/tools/call` 执行模型发起的
工具调用。完整的循环示例见 [`examples/llm-tools`](examples/llm-tools)；[OpenAI 兼容桥接](docs/guides/bridges.md)也可以在网关
内部跑完这个循环。这些都是普通的 HTTP 集成，并非与模型厂商的合作。

**网页与应用。** 使用 REST 或[客户端库](#生态)。不要把长期有效的 API Key 打包进浏览器代码或 App 安装包：让你的后端居中转发，
或由后端签发短期、带权限范围的 JWT（`auth.jwt.requireExp`、`maxTokenAgeSeconds`、`mcp_servers` / `mcp_tools` 声明），
并用 `cors.origins` 和 `mcp.allowedOrigins` 限制来源。

## 后量子安全

后量子能力是分层加入的。每一层只保护特定的一部分；任何一层单独都不代表整个系统已完成后量子安全迁移，而且都还没有经过独立审查。

| 层 | 保护什么 | 状态 |
|---|---|---|
| 上游 TLS 的混合密钥协商 | 网关 → 远程 MCP 服务器之间的 Streamable HTTP、SSE、WebSocket 流量，防"现在录下、将来解密" | 18.0，开发中（`features.pqTls`） |
| 应用层混合签名 | 网关身份文档、工具清单、审计检查点和插件签名 | 实验性（`features.pqIdentity`） |
| 客户端 → 网关的 TLS | Agent 和应用到 Sigilrail 的流量 | 未覆盖：请在网关前用你自己掌控的 TLS 终止 |
| 证书与对端认证 | TLS 对端是谁 | 传统 X.509 / SPIFFE，非后量子 |
| OAuth、JWT 与 API Key | 调用方身份 | 传统算法，未改变 |

- **密钥协商。** `features.pqTls` 在 TLS 1.3 上接受 RFC 10024 定义的混合组 `X25519MLKEM768`（默认）、`SecP256r1MLKEM768`
  和 `SecP384r1MLKEM1024`。模式：`off`；`prefer`（允许并记录经过验证的传统握手作为回退）；`require`（只允许在已认证的
  TLS 1.3 连接上使用混合组）。实际可用的组取决于 OpenSSL 构建；`GET /api/v1/admin/pq-tls` 显示每个上游实际协商的组。
- **签名。** 支持 ML-DSA-44、ML-DSA-65（生成密钥的默认值）和 ML-DSA-87（FIPS 204）。每份签名文档同时带独立的 Ed25519 和
  ML-DSA 签名，两者都必须通过单独分发的信任锚校验。`mcp-gateway pq info` 会显示当前使用的实现。
- **密码敏捷性。** 配置校验、传输层和签名共用同一份组与参数集注册表，增加或撤下一个算法只需改一处。
- **限制。** 18.0 的稳定版发布门禁需要专用基础设施和独立审查者，目前未满足。联邦、A2A、Redis、外部 API、边缘和 SDK 各跳的证据，
  以及密钥生命周期（轮换、吊销、KMS）仍在计划中。

详见：[后量子安全基础](docs/v18/security-foundation.md) · [密码学清单](docs/security/cryptographic-inventory.md) ·
[PQ TLS 指南](docs/guides/pq-tls.md) · [PQ 身份指南](docs/guides/pq-identity.md)。

## 控制面板

`/dashboard` 上的内置 Web 界面提供引导式配置、实时流量、延迟与错误、服务器健康状态、工具调试台和请求历史。
[在线演示](https://harrisoncn.github.io/sigilrail/dashboard/)运行的是同一个控制面板，数据在你的浏览器里模拟生成，背后没有真实网关。

<p align="center"><img alt="控制面板概览（截图摄于改名之前）" src="docs/images/dashboard-overview.png" width="820"></p>

## 安全模型

网关执行的工具调用可以读文件、调 API、花钱：请把它当作特权服务对待。**运维人员等同于 root**（他们可以修改 stdio 服务器执行的命令），
因此请给终端用户分配带权限范围的密钥或租户角色。

**改道后重新授权。** 一次调用在首次授权后可能被转到别的服务器——由 `routing` 分流、`rollouts`、`blue-green`、`self-healing`
或 `realtime-budgets` 降级触发。在发往上游之前，网关会针对**最终**目标再次授权（调用方权限范围、工具可见性、工具策略、数据驻留以及
安全守卫模块），然后锁定该目标。被拒绝的改道返回 `-32003`，并带 `data.decision: "reroute-denied"`。

**失效模块有明确的失效策略。** 每个功能模块都声明了一种：

| 策略 | 模块 | 模块已配置但失效时 |
|---|---|---|
| `closed` | 安全与执行类：`dlp`、`sanitize`、`agent-identity`、`policy-engine`、`approval-flows`、`confidential`、`privacy`、`anomaly`、`multimodal`；配额类：`console`、`realtime-budgets` | 它负责的调用返回 `-32026`（`data.decision: "module-failed"`）被拒绝；网关继续运行 |
| `open` | 分析与优化类，如 `genai-otel`、`billing`、`sla`、`semantic-cache`、`rollouts` | 跳过它的钩子 |
| `degrade` | 如 `offline`、`self-healing`、`blue-green`、`edge-autonomy` | 跳过钩子；结果带 `_meta["mcp-gateway/degraded"]` |

出错即拒绝是**有范围的**：失效模块只拒绝它自身配置范围内的调用（例如 `dlp.servers`）；无法确定范围时拒绝所有工具调用。安全模块
始终为 `closed`；`modules.failurePolicy` 只能覆盖 `console`、`realtime-budgets` 和 `billing`。`GET /api/v1/admin/kernel`
显示每个模块的状态和策略。

**热更新分阶段进行：准备 → 校验 → 提交。** 新连接、工具目录和模块先在旁边构建；重载新增的服务器在提交前保持隐藏（不列出、不路由、
不参与授权），被移除的服务器只在提交成功后才断开。无效配置会被拒绝，正在运行的配置继续提供服务。

**租户隔离、审计与供应链。** 租户隔离密钥、服务器、配额和审计记录；审计只记录请求元数据，从不记录参数或结果。镜像用 cosign 签名，
附带 SLSA 来源证明和 SBOM；插件可以签名和校验。

**错误码**（`/mcp` 上；REST 返回 `403` 并带相同 `code`）：

| 错误码 | 含义 |
|---|---|
| `-32003` | 禁止访问：超出调用方权限范围、被策略拒绝，或 `reroute-denied` |
| `-32026` | 负责这次调用的某个 `closed` 模块已失效（`module-failed`） |

**安全默认值与检查。** 未配置鉴权时只监听回环地址；Helm Chart 要求配置 API Key；stdio 服务器不会继承 `MCP_GATEWAY_*` 变量。
`mcp-gateway validate --strict` 遇到安全警告即失败，`GET /api/v1/security` 报告运行中的安全状态。CI 运行 CodeQL、OpenSSF
Scorecard、Trivy、`npm audit` 和属性测试；本项目**尚未经过独立第三方安全审计**。详见[威胁模型](docs/security/threat-model.md)、
[部署检查清单](docs/deployment.md#security-checklist)。

**安全公告与漏洞报告。** 已修复的安全公告（MGW-2026-001 起）及包含各修复的版本列在
[SECURITY.md](SECURITY.md#security-advisories)。请通过
[GitHub 私密漏洞报告](https://github.com/HarrisonCN/sigilrail/security/advisories/new)私下报告漏洞
（见 [SECURITY.md](SECURITY.md#reporting-a-vulnerability)），切勿在公开 Issue 中披露细节。

## 可观测性

- **指标**——`GET /api/v1/metrics` 返回 JSON 汇总（请求、错误、延迟、各服务器状态）。设置 `monitor.prometheus: true` 后，
  `/metrics` 和 `/api/v1/metrics?format=prometheus` 提供 Prometheus 文本格式。指标名包括 `mcp_gateway_requests_total`、
  `mcp_gateway_errors_total`、`mcp_gateway_request_duration_seconds`、`mcp_gateway_server_up`、
  `mcp_gateway_authz_denials_total`、`mcp_gateway_reroute_denials_total`、`mcp_gateway_module_failure_denials_total` 和
  `mcp_gateway_degraded_calls_total`。指标默认公开；可用 `auth.protect.metrics` 要求鉴权。
- **审计日志**——`audit.enabled: true` 通过内置 `node:sqlite` 把请求元数据（从不包括参数或结果）存入 SQLite；
  `GET /api/v1/requests` 支持筛选和分页查询，`audit.export` 可把记录转发到 SIEM。被拒绝的改道和因模块失效被拒的调用也会被记录。
- **链路追踪**——每次上游调用生成 OpenTelemetry span，无需 SDK 即可通过 OTLP/HTTP 导出（`observability.tracing`），
  并传播 W3C `traceparent`。
- **健康检查**——`/api/v1/health/live`、`/api/v1/health/ready`、`/api/v1/health`；实时统计见 `/api/v1/stats` 和 SSE 流
  `/api/v1/events`，控制面板的数据就来自这里。

详见[可观测性](docs/configuration.md#observability)和[审计日志](docs/configuration.md#audit-log)。

## 生态

| 集成 | 状态 | 位置 |
|---|---|---|
| MCP（Streamable HTTP、SSE、WebSocket、stdio） | 已支持 | `/mcp` 与上游传输 |
| A2A | 已支持（桥接与联邦） | [桥接](docs/guides/bridges.md)、[联邦](docs/guides/a2a-federation.md) |
| JavaScript / TypeScript | 已支持 | [`clients/js`](clients/js)（`@winstonsayno/mcp-gateway-client`）、库 API |
| Python | 已支持 | [`clients/python`](clients/python) |
| Go | 已支持 | [`clients/go`](clients/go) |
| Kotlin / Android | 已支持 | [`clients/kotlin`](clients/kotlin) |
| Swift | 已支持 | [`clients/swift`](clients/swift) |
| Docker | 已支持 | `ghcr.io/harrisoncn/mcp-gateway`、[`examples/docker`](examples/docker) |
| Kubernetes | 已支持 | [Helm Chart](deploy/helm/mcp-gateway/README.md) 与 Operator |
| Cloudflare Workers、Deno、Bun | 支持 Streamable HTTP 上游 | [边缘运行时](examples/edge) |

## 版本支持

| 版本线 | 最新版本 | npm dist-tag | 镜像标签 | 状态 |
|---|---|---|---|---|
| 17.x | 17.1.2 | `latest`, `next` | `:17`, `:latest` | 当前版本——新功能、缺陷与安全修复。由项目所有者决定发布；外部安全审查与专用硬件长稳测试尚未进行 |
| 18.0 | 在 `main` 上开发中 | — | — | 后量子安全基础；尚未发布 |
| 15.x / 16.x | — | — | — | 仅有预发布版本（15.0.0-rc.4、16.0.0-rc.1），从未作为稳定版发布——其变更已包含在 17.0.0 中 |
| 14.x | 14.9.2 | `v14-lts` | `:14` | 维护中——为现有用户提供安全与严重缺陷修复；建议升级到 17.x |
| 13.x | 13.9.5 | `v13-lts` | `:13` | 维护中——安全与严重缺陷修复，不早于 2027-04-30 结束；建议升级到 14.x |
| 12.x | 12.0.15 | `v12-0` | `:12` | 已被取代——请升级到 13.x |
| 11.x | 11.2.0 | — | `:11` | 已被取代——请升级到 13.x |
| 10.x（LTS） | 10.9.16 | `v10-lts` | `:10` | 缺陷与安全修复至 2027-10-31，之后仅安全修复至 2028-10-31 |
| < 10.0 | — | — | — | 不再支持——请用 `mcp-gateway migrate` 升级 |

```bash
npm i @winstonsayno/mcp-gateway            # 17.x
npm i @winstonsayno/mcp-gateway@v14-lts    # 14.9.x
npm i @winstonsayno/mcp-gateway@v10-lts    # 10.x LTS
```

从旧版本升级请参阅[版本说明](docs/versions.md)和 [`docs/guides`](docs/guides) 中的迁移指南。项目遵循
[语义化版本](https://semver.org/lang/zh-CN/)。同一大版本内，`/api/v1` REST API、`/mcp` 行为、配置 schema、CLI 命令与参数、
库的根导出和 Prometheus 指标名只做向后兼容的变更——见[稳定性与版本策略](docs/api-reference.md#stability-and-versioning)。

## 路线图

| 状态 | 内容 |
|---|---|
| 已可用 | MCP 网关核心、身份与访问、重新授权、出错即拒绝的模块、工具描述扫描、可观测性、签名镜像、Helm Chart 与 Operator |
| 实验性 | 混合 ML-DSA 身份、签名审计检查点与插件签名；机密计算；边缘自治；隐私计算 |
| 开发中 | 18.0：上游混合 ML-KEM TLS、ML-DSA 实现资格验证、跨实现 TLS 测试 |
| 计划中 | 跨跳的安全配置档（Classic、Hybrid Preferred、Hybrid Required、PQC Native）；密钥生命周期与 KMS；多实例审计；在控制面板和遥测中展示 Agent 信任证据；以 Sigilrail 名称发布的 npm 包与镜像 |

详细计划见[路线图](docs/ROADMAP.md)和 [18.0 安全基础](docs/v18/security-foundation.md)。

## 文档

| | |
|---|---|
| [快速上手](docs/guides/getting-started.md) | 一步步搭建第一个网关 |
| [配置](docs/configuration.md) | 所有配置项、环境变量覆盖、权限范围、热更新 |
| [API 参考](docs/api-reference.md) | REST `/api/v1`、管理 API、`/mcp`、错误码 |
| [部署](docs/deployment.md) | Docker、Kubernetes、反向代理、systemd、安全检查清单 |
| [指南](docs/guides) | 每个模块一页，另含迁移指南 |
| [安全](SECURITY.md) · [威胁模型](docs/security/threat-model.md) | 安全公告、加固、信任边界 |
| [迁移到 Sigilrail 名称](docs/migration/sigilrail.md) | 改了什么、哪些保留旧名以及原因 |
| [品牌规范](assets/brand/brand-guidelines.md) | Logo、颜色与字体 |
| [变更日志](CHANGELOG.md) | 每个版本的变更 |
| [控制面板](dashboard/README.md) | 内置 Web 界面 |

详细文档目前以英文为主。

## 参与贡献

```bash
git clone https://github.com/HarrisonCN/sigilrail.git && cd sigilrail
npm ci
npm run typecheck && npm test
npm run dev -- start -c examples/basic/mcp-gateway.yml
```

项目结构和 PR 规范见 [CONTRIBUTING.md](docs/CONTRIBUTING.md)，漏洞报告方式见
[SECURITY.md](SECURITY.md#reporting-a-vulnerability)。面向用户的改动请同步更新所有 README（English、简体中文、日本語、한국어）。

## 许可证

[MIT](LICENSE) © 2026 HarrisonCN
