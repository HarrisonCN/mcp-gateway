<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/readme-banner-dark.svg">
    <img alt="Sigilrail · 连接、授权、验证" src="assets/brand/readme-banner-light.svg" width="880">
  </picture>
</p>

<h1 align="center">Sigilrail</h1>
<p align="center"><b>让 AI Agent 通过一个网关调用工具。</b><br>
统一接入 MCP，控制每个调用者能做什么，记录请求最终去了哪里。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@winstonsayno/mcp-gateway"><img alt="npm 稳定版本" src="https://img.shields.io/npm/v/@winstonsayno/mcp-gateway?label=npm&color=111827"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-111827"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#架构">架构</a> · <a href="#后量子安全">信任路线</a> ·
  <a href="docs/README.zh-CN.md">文档</a> · <a href="https://harrisoncn.github.io/sigilrail/dashboard/">面板演示</a> · <a href="SECURITY.md">安全</a><br>
  <a href="README.md">English</a> · 简体中文 · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

Sigilrail 是面向 [模型上下文协议（MCP）](https://modelcontextprotocol.io/) 的开源网关。
不用给每个 Agent 单独配置所有工具服务器。客户端只连接一个需要认证的入口；网关检查调用权限、选择上游，
并在实际转发前对最终目标再次授权。MCP 客户端使用 `/mcp`，应用可走 `/api/v1`，
Agent 间通信可使用 [A2A 桥接](docs/guides/bridges.md)。

> **原名 mcp-gateway。** npm 包、CLI、镜像、配置文件名和协议标识保持兼容。
> [改名与兼容说明](docs/migration/sigilrail.md)

## 快速开始

**需要 Node.js 24 或更新版本。** 在新目录操作。下面先让网关跑起来，不启动任何上游服务。
这个示例只绑定本机，开放给其他设备前请配置认证。

### 最小配置

保存为 `mcp-gateway.yml`：

```yaml
version: 13
host: 127.0.0.1
port: 4000
servers: []
```

```bash
npx --yes @winstonsayno/mcp-gateway validate -c mcp-gateway.yml
npx --yes @winstonsayno/mcp-gateway start -c mcp-gateway.yml
```

另开一个终端：

```bash
curl -fsS http://127.0.0.1:4000/api/v1/health
```

打开[本机控制面板](http://127.0.0.1:4000/dashboard)。要体验真实工具调用，从[基础示例](examples/basic/mcp-gateway.yml)
添加一个上游，再按[接口文档](docs/api-reference.md)接入客户端。建议先接可信服务，并只开放一个专用目录，不要共享整个文件系统。

## 架构

<p align="center">
  <img src="assets/brand/architecture.svg" alt="客户端通过 Sigilrail 完成认证和鉴权；网关应用配置中的策略，选定路由，再次核对目标权限后才转发请求。" width="880">
</p>

| 你要做什么 | Sigilrail 能做什么 |
|---|---|
| 接入工具 | 统一聚合 stdio、Streamable HTTP、旧版 SSE 和 WebSocket 上游的工具、资源与提示模板。 |
| 控制访问 | 使用 API Key、JWT 或 OAuth 资源服务器模式，配置调用范围、租户角色和速率限制。 |
| 审批调用 | 路由改变后，重新检查实际目标。已配置的安全模块有明确的失败策略；工具描述扫描需要主动开启。 |
| 排查运行问题 | 查看健康状态、Prometheus 指标、OpenTelemetry 链路、审计元数据和内置面板。 |

[在线面板演示](https://harrisoncn.github.io/sigilrail/dashboard/)使用模拟流量，背后没有运行真实网关。

## 版本支持

**[Sigilrail 18.0.0 正式版](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.0.0)**（仅 GitHub）。[查看 GitHub 当前最新发行版](https://github.com/HarrisonCN/sigilrail/releases/latest)。
[下载已签验的独立安装包](https://github.com/HarrisonCN/sigilrail/releases/download/v18.0.0/winstonsayno-sigilrail-18.0.0.tgz)后，使用 `npm install -g ./winstonsayno-sigilrail-18.0.0.tgz` 安装。这是从本地文件安装，不代表 npm registry 已发布 18.0.0。

| 渠道 | 实际可用版本 |
|---|---|
| GitHub | [18.0.0 正式版、校验值与制品证明](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.0.0) |
| npm | `@winstonsayno/mcp-gateway@17.1.2`（`latest`）；两个 npm 包均未发布 18.0.0 |
| 容器 | 18.0.0 未同步发布；[版本与镜像标签](docs/deployment.md#images-and-tags) |
| 维护版本 | [版本与支持策略](docs/versions.md) |

17 系列由项目所有者决定发布；外部安全审查与专用硬件长稳测试尚未进行。
参考[发布门禁](docs/release-gates.md)和 [v17 迁移指南](docs/migrating-to-v17.md)。
Docker、Helm、反向代理和安全加固见[部署指南](docs/deployment.md)。

## 后量子安全

我们要做的是：**每条连接、每次调用和每份签名产物的信任，都能被独立核验。**
配置允许某个算法，不等于连接已经使用它；拿不到协商证据就标记为未知。

| 阶段 | 能力与边界 |
|---|---|
| **18.0 可验证** | 对已配置的 MCP 上游使用经过对端认证的 TLS 1.3 和混合密钥协商。严格模式不接受无法证明的协商结果或经典回退；连接关闭或身份轮换后，旧连接的证据失效。 |
| **实验性基础** | 混合 Ed25519 + ML-DSA 签名、按作用域解析策略、版本化内存公钥信任库，以及依赖独立固定公钥和可选外部锚点的离线 v2 检查点验证。它们不代表全链路已执行统一策略、分布式轮换已可用，或日志已证明完整。 |
| **下一步** | 验证持续审计锚定，并让多副本的密钥轮换和吊销保持一致。再分段把可信证据扩展到入口、Redis、Federation、A2A 和外部服务。 |

混合密钥协商不等同于后量子证书认证。外部代理终止 TLS 时，上游配置也不能证明客户端到网关的链路。
项目**尚未经过独立第三方安全审计**。18.0.0 仅本次 GitHub 发行获准豁免三项[生产资格验收](docs/release-gates.md#1800-github-only-maintainer-exception)，均未记为通过；后续版本不自动沿用。

开发分支已加入可独立运行的混合签名见证服务。[部署、验证与恢复说明](docs/v18/security-distributed-trust-phase7.md)

VIII.1 为直连的 REST 和 MCP 工具调用提供实验性运行时信任校验。[覆盖范围与限制](docs/v18/security-runtime-enforcement-phase8.md)

R1.1 提取共享派发检查，并加入可独立运行的非 MCP 示例。[架构与限制](docs/architecture/runtime-execution-r1.md)

### R1.4.3 开发进展

这组功能默认关闭，仅用于已配置的本机 Connect JSON 和选定的 GraphQL 操作。网关派发前会校验 Ed25519 与原生 ML-DSA-65 混合签名，以及见证方确认且未过期的工作负载密钥状态。

- [按范围注册与轮换](docs/v18/workload-registration-phase13.md)：Authority 签发短时挑战，与原始注册请求绑定。测试覆盖受控重启换钥；吊销经见证后，旧密钥不能再派发。
- [调用关联与恢复](docs/v18/workload-execution-evidence.md)：调用方丢失响应后，可用签名操作 ID 查询已知状态，不会重新派发。状态分别记录派发、传输、应用响应、持久化和检查点覆盖范围。
- [信任历史追赶](docs/v18/security-runtime-enforcement-phase8.md)：副本可分批补齐有限的信任历史。核验最新版本并重新取得有效见证凭证前，不恢复授权。
- [独立执行见证](docs/v18/execution-witness.md)：独立运行的见证服务可为检查点签名。启用启动校验后，若本地库缺少已见证的记录前缀或与之冲突，网关可拒绝启动。

这些路径已做本地集成测试，但不代表远端业务结果得到证明、日志完整、跨副本恰好执行一次或支持热轮换。上面的发布渠道和独立审计门槛不变。

[Phase II 设计与限制](docs/v18/security-trust-phase2.md) · [PQ TLS 配置](docs/guides/pq-tls.md) ·
[PQ 身份](docs/guides/pq-identity.md) · [威胁模型](docs/security/threat-model.md)

## 文档

| 想做什么 | 从这里开始 |
|---|---|
| 配置上游、密钥和范围 | [配置参考](docs/configuration.md) · [示例](examples) |
| 接入客户端或应用 | [API 参考](docs/api-reference.md) · [SDK](clients) · [LLM 工具调用示例](examples/llm-tools) |
| 部署到真实环境 | [Docker 与 Kubernetes](docs/deployment.md) · [Helm Chart](deploy/helm/mcp-gateway/README.md) |
| 了解安全边界、报告漏洞 | [安全策略](SECURITY.md) · [私下报告漏洞](https://github.com/HarrisonCN/sigilrail/security/advisories/new) · [供应链](docs/security/supply-chain.md) |
| 查看进展或迁移 | [路线图](docs/ROADMAP.md) · [更新日志](CHANGELOG.md) · [版本策略](docs/versions.md) |

## 参与贡献

从[贡献指南](docs/CONTRIBUTING.md)开始。普通客户端使用受限密钥，不要和运维账号混用：运维角色可以配置 stdio 服务执行的命令。
安全问题请通过私有渠道提交，不要发到公开 Issue。

参见[性能台账](docs/perf/ledger.md)，了解每轮性能回归要求及实测证据。

[MIT 许可证](LICENSE) · HarrisonCN
