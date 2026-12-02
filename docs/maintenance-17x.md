# MCP Gateway 17.x 维护计划

更新时间为 2026-12-02。17.1.2 在 17.1.1 的基础上修复了多个调用方共享工具请求时的取消行为。
以当前源码、开放 PR、CI 和 [release gates](release-gates.md) 为依据。
目标版本是范围，不是已发布承诺；每项独立验收并更新状态。

## 执行原则

- 保持 Node 24、配置 v13、插件 API v6 与 SDK 导出面的现有约定；17.x 修复优先兼容已有客户端。
- 优先资源边界、租户隔离、请求取消、重试正确性与可恢复性，再完善运维和集成。
- 不降低覆盖率、性能和发布闸门；本机单测不能替代 Redis 多实例或官方 SDK 互通检查。
- A（专用硬件 72 小时 soak）、B（同机性能基线）、C（独立外部安全评审）仍未完成。
  共享开发环境或内部回归通过不会改变这三项状态。
- 一个修复主题一个 PR；每轮必需 CI 通过且无已知重大缺陷后直接合并，按 SemVer 发布 npm / 镜像 / Release 并提供可下载包体，无需逐次确认。发布仍须满足现有 CI 闸门；外部条件阻塞时明确保留未发布状态。

## 迭代顺序与验收

| 顺序 / 目标版本 | 工作项 | 优先级 | 交付与验收 | 状态 |
| --- | --- | --- | --- | --- |
| G17-001 / 17.0.x | SSE 单行 / 多行事件资源上限与异常清理 | P0 | 已换行和未换行的超限行都被拒绝；多行事件累计数据有界；合法多事件大 chunk 不误拒绝；CRLF 跨空 chunk 不改变事件；异常取消 reader 并释放锁；官方 SDK 传输回归通过 | [PR #249](https://github.com/HarrisonCN/mcp-gateway/pull/249) 已合并；随 17.0.2 发布（17.0.1 未发布） |
| G17-002 / 17.1 | 传输生命周期、取消与重连一致性 | P1 | 对 SSE、Streamable HTTP、WebSocket、stdio 建立相同取消 / deadline / 断连语料；无悬挂 inflight；非幂等调用不因重连重复执行；两实例 Redis 故障测试通过 | 17.0.3–17.0.5 已覆盖排队、SSE 启动与 Streamable HTTP 取消清理，已补充会话过期后重发的截止时间与取消回归，已覆盖四种传输在握手发现阶段断连；已覆盖四种传输执行中断连后的默认副本切换，以及联邦转发响应丢失、剩余时限和取消，并补充共享请求的取消与热重载回归 |
| G17-003 / 17.2 | Motionary 17.x 互通和提案审计 | P1 | 固定双方版本；工具发现、Scene v3 校验、提案、失败回传与取消可重复；租户不混淆，requestId 可匹配 lineage，未经人确认不写入 Motionary 工程 | 待双方基础修复通过 |
| G17-004 / 17.3 | 运维诊断与恢复证据 | P1 | 对既有健康检查 / readiness / 指标补充可复现故障场景；热重载失败保留旧配置，敏感值不进入日志；Redis 分区与恢复报告包含失败模式和恢复时间 | 待 G17-002 通过 |
| G17-005 / 17.4（条件） | 已公布 MCP 修订与 SDK 兼容收尾 | P1 | 依据官方规范逐项核对尚未完成的 MRTR / tasks / 上游新协议支持；先列明确支持矩阵，再实现有测试的兼容增量；JS / Python / Kotlin 等客户端契约验证 | 需先做协议范围复核 |
| 持续维护 / 17.x patch | 依赖与供应链 | P1 | 分别审查 Dependabot PR，验证 runner / 构建兼容再合并；审计及包 / 镜像检查继续阻断 | 2026-11-29：#236、#253、#254、#268、#269、#271、#272 已合并；#253（更新分支后 CI 通过）；见下方“依赖维护（2026-11-29）” |
| G17-006 / 17.0.2 | 依赖安全公告（10/21 起 PR CI 的 audit / Trivy 阻断） | P0 | undici、body-parser、qs、ip-address、fast-uri 升级；zod 3 → 4（GHSA-mrhx-c7xc-m3w5，3.x 无补丁）且配置解析结果与 zod 3 逐字节一致；`npm audit --audit-level=high` 通过；完整测试、构建、文档检查、SDK 导出面与内核基准通过 | [PR #258](https://github.com/HarrisonCN/mcp-gateway/pull/258) 16 项检查全部通过，已合并至 `67d73cb7efb3d6f5c35a9e8eceec6783e22f553f`；17.0.2 发布 |
| G17-007 / 17.1 | 工具描述投毒与描述变更（rug pull）防护 | P1 | 上游每次列出工具时扫描标题、描述与 schema 内描述；命中时隐藏（不列出、带 `server` 也不可调用）、清除或标记；首次列出后描述变化时标记或隐藏；运维端点报告；热重载重新应用；无配置时行为不变 | [PR #274](https://github.com/HarrisonCN/mcp-gateway/pull/274) 16 项检查通过（Supply chain 因 ECR 限流重跑一次），已合并至 `bc2172d`；随 17.1.0 发布 |
| 独立验证轨道 | A / B / C 闸门 | P0 验证债务 | 按原标准运行专用硬件长稳、同机基线和独立外部评审；记录原始证据与签字；现有 17.0 所有者发布决定不被改写 | 等待硬件与外部评审条件 |

## G17-001 验收记录

- 复现：`test/sse-parser-limits.test.ts`，15 个用例；原基线 **10 失败、5 通过**。
- 原因：原来的行长度检查发生在完整行已经被消费之后；`dataLines` 没有事件级累计限制。
  空字符串 push 会丢失待处理的 CR 状态；读取失败时仅解锁 reader，没有取消源。
- 修复范围：内部 SSE parser / stream reader、回归测试与文档。既有构造参数仍可用；默认上限以 JavaScript 字符串长度（UTF-16 code units）计量，不能写成内存字节上限。
- 本地验证：新增回归与官方 SDK 传输测试 **29/29 通过**；类型检查、构建及文档检查通过（0 findings）。
- 完整覆盖率命令已执行：**1,715 通过、25 失败、34 跳过**；未取得通过的覆盖率报告。
  失败集中在 `tsx` 子进程启动的 CLI / 模块加载检查；本地 Unix IPC 被运行环境拒绝（`listen EPERM`），这些检查已由 PR #249 的 Node 24 CI 验证通过。
  文档检查通过支持的 `node --import tsx scripts/docs-check.ts` 方式执行。真实 Redis、兼容矩阵、部署示例、安全回归与供应链检查均已在 PR CI 通过。
- 合并状态：[PR #249](https://github.com/HarrisonCN/mcp-gateway/pull/249) 的 16 项检查全部通过，已合并至 `869d072cd33ec7235b6be4ec12b1b82e65193e2d`；17.0.1 准备后未发布（无 tag / Release / npm），随 17.0.2 发布。

## G17-006 验收记录

- 复现：main `4e46d62` 上 `npm audit --audit-level=high` 报 3 个 high（undici、zod，以及之后披露的 body-parser）；
  PR #252–#257 的 CI 均在 Node 24 job 的 Dependency audit 和 Supply chain 的 Trivy 步骤失败（其他 job 通过）。
- 修复：非破坏性升级单独一个提交；zod 4 迁移：41 处单参数 `z.record()` 补 key schema；40 处对象字面量
  `.default({…})` 改为 `.prefault({…})`（zod 4 的 `.default()` 不再解析默认值，嵌套默认值会丢失）；API key union
  内只做 `${VAR}` 检查、展开放到 union 之后（zod 4 不选 transform 失败的分支，会把"not set"吞成 `Invalid input`）；
  配置错误中的缺失字段保持 `Required`（单次解析的 error 参数，不改全局 `z.config`）。
- 等价性：docs / examples / README 中 377 份配置及每个 feature 段 `{}` 在 schema v13 与 v12 迁移读取下，与 zod 3
  输出逐字节一致；反向对照（把 `.prefault` 改回 `.default`）出现 10 处差异，说明比对有效。
- 本地验证（Node 22，CI 为 24）：类型检查、构建通过；完整测试 **1,759 通过、19 跳过、0 失败**（与 main 基线相同）；
  docs-check 0 findings；`sdk-surface` 0 missing；`v13-surface` 无缺失；CLI 冒烟与 `examples/*` `--strict` 校验通过；
  `npm audit --audit-level=high` 通过（剩余 1 项 moderate 为 vitest 开发依赖，由 Dependabot PR #255 处理）。
- 内核基准：zod 4 任一公开入口都加载 64 个 locale 模块，`modules` / `moduleKb` 超过 10% 门槛（+85 模块 / +699 KB）。
  经所有者决定（2026-11-05）只重录这两项基线；时间和内存基线不变，实测约 +40 ms 导入、+15 MB RSS，在既有门槛内。
- 真实 Redis 多实例、MCP 兼容矩阵、部署示例、Kotlin 客户端、Trivy 依赖与镜像扫描、CodeQL 均在 [PR #258](https://github.com/HarrisonCN/mcp-gateway/pull/258) CI 通过（16/16）。

## G17-002 排队取消与超时

本轮 G17-002 排队回归记录在 `test/transports.test.ts` 与 `test/proxy.test.ts`。17.0.2 在四种传输的八个
取消和超时用例中均保留了已经退出的等待项，在截止时间与放行交错时仍向上游发送了有副作用的调用。
17.0.3 会立即释放排队名额，并在转发前复核截止时间。`test/utils.test.ts` 另覆盖队列中段取消后的放行顺序。

## G17-002 SSE 启动超时

- `test/sse-lifecycle.test.ts` 通过独立 Node.js 子进程复现上游一直不返回响应头的情况。
  17.0.3 的子进程因为未处理的 readiness Promise 拒绝而以状态码 1 退出，调用方的 catch 未能接住错误。
- 17.0.4 在打开 HTTP 的同时等待 readiness，将连接失败和 endpoint 超时汇入同一启动结果，并在失败时取消请求。
- 六个回归用例覆盖响应头阻塞、endpoint 阻塞、主动关闭、HTTP 错误、错误的 Content-Type，以及超过启动截止时间后
  仍可使用的正常 SSE 连接。官方 SDK 传输和真实 Redis 回归继续作为合并检查。

## G17-002 Streamable HTTP 取消清理

- `test/http-cancellation-lifecycle.test.ts` 与 `test/proxy.test.ts` 复现十项失败。17.0.4 的取消路径等到
  `notifications/cancelled` 的 POST 完成后才释放原请求，控制消息自身缺少截止时间，错误响应体又过早退出跟踪。
- 17.0.5 在发起尽力取消后立即调用 transport 的 abandon，并让通知和回复的 POST 使用上游连接超时。
  错误响应体会一直保留在 inflight 跟踪中，直到读取结束或被取消。
- 回归检查覆盖主动取消与 deadline、SSE 与错误响应体、通知与回复、响应头阻塞与错误响应体阻塞。
  清理后同一连接仍可调用工具，已退出的工具调用只到达上游一次。

## G17-002 会话过期后的重发

- 基线 `1c16012`（17.1.0）。Streamable HTTP 上游以 404 拒绝已过期的会话时，重发会重新取得完整超时。等待重连时取消请求，仍会保留监听器直到重连或等待上限。
- 首次发送、等待重连、再次发送现在共用请求的截止时间。等待重连提前达到 3 秒上限时，调用方收到原连接错误和实际耗时；请求本身到期时收到超时错误。
- `test/reconnect-deadline.test.ts` 的 7 项检查覆盖显式和默认超时、剩余时间、截止时间与重连重合、取消清理、等待上限，以及投递结果不确定时跳过重发。基线上 6 项失败。

## G17-002 握手期间断连

- stdio、SSE、WebSocket 和 Streamable HTTP 上游在工具或目录发现期间断开时，网关仍可能报告在线。现在只有可用会话才会发布工具与在线状态，连接失败按既有退避策略重试。
- 热重载候选会话在发现阶段断开时，旧会话继续服务。新会话在安装后、交给监督器前断开时，监督器使用新配置安排重连。上游仅返回可选方法不支持时，已有工具仍可用。
- `test/handshake-disconnect.test.ts` 在 `fbb6ef1` 上 8 项失败、1 项通过，修复后 9 项通过。

## G17-002 工具执行中断连

- 在 `2f2f65d`，上游已记录工具调用、回复前连接中断时，stdio、SSE、WebSocket 和 Streamable HTTP 的备用副本都再次执行了同一请求。
- 默认副本切换与联邦转发现在检查请求是否已发出。发送前无可用会话及 HTTP 会话过期明确拒绝仍可切换；发送后丢失回复会把错误返回调用方。联邦对端回复截断也返回错误。
- `test/disconnect-failover.test.ts` 记录原节点与备用节点的执行次数，也覆盖下一笔独立请求、HTTP 404，以及联邦对端拒绝建立连接时可继续切换。
- [PR #279](https://github.com/HarrisonCN/mcp-gateway/pull/279) 首次 CI 在依赖审计阶段发现 GHSA-ghv9-86vm-4v8m。根项目和 JS 客户端的开发依赖锁定版本一并从 cross-spawn 7.0.6 更新为 7.1.2。

## G17-002 联邦转发的剩余时限与取消

- `b29276a` 在本地尝试和前一个对端已消耗部分时限后，仍给下一对端完整超时。取消请求后，正在读取的对端响应和远端工具仍可能继续运行。初始 8 项回归在该基线上全部失败。
- 转发前扣除已用时间，对端按签名请求中的剩余时限和自身配置取较短值。旧版对端省略时限时继续使用本地配置。调用方取消和超时分别返回原有错误码，保留对端的健康状态。
- `test/federation-deadline.test.ts` 覆盖等待响应头和响应体、切换前时限耗尽、取消时停止发包、对端校验及真实 MCP 上游收到取消。

## G17-002 共享工具调用的取消

- 在 `5987e12` 上，发起方取消会使仍在等待的调用方也收到取消错误，后加入的调用方取消则继续等待上游。
- 每个调用方独立退出，最后一个退出时才取消上游。配置热重载后，新请求使用新配置，旧请求结束后释放原配置。
- `test/cache-cancellation.test.ts` 覆盖发起方和等待方退出、上游晚到的成功和错误、立即重试、热重载，以及经过路由分流的两个 HTTP 流断开后真实 MCP 上游收到取消。

## 生产部署配置与凭据

- [PR #265](https://github.com/HarrisonCN/mcp-gateway/pull/265) 启用生产示例的 Host、Origin 与认证锁定配置。
- [PR #266](https://github.com/HarrisonCN/mcp-gateway/pull/266) 将 Kubernetes Secret 交由运维侧预置，并要求带 Prometheus 的 Compose 示例显式提供密钥。
  修复前新增的两项断言失败；修复后部署与 Service Link 两组测试共 10 项通过。部署 CI 校验空密钥会被拒绝，重复 apply 保留既有 Secret。
- 下一项继续 G17-002 的传输断连与重连测试矩阵。

## 依赖维护（2026-11-29）

- 已合并：#268（Actions：upload-artifact v7、cosign-installer 4.1.3）、#271（express-rate-limit 8.7.5）、
  #269（ws 8.23.0）、#272（开发依赖：MCP SDK 1.32.2、vitest 4.1.12 等）、#236（Kotlin gradle-wrapper 8.14.6）、
  #254（okhttp mockwebserver 4.12.1）。每个 PR 都先更新到最新 main，所有检查通过后再合并。
- #269 在 11/18 的 Node 24 失败已无法复现（当前锁文件的 `npm audit --audit-level=high` 通过）；#272 在 11/25 的
  Redis AUTH / SELECT 时序用例失败，更新分支后的运行通过。
- 开发依赖中的 hono 4.13.13 与 @hono/node-server 2.1.3（经 MCP SDK 引入，7 项中危公告）升级到 4.13.23 / 2.1.11，
  `npm audit` 为 0。锁文件用 npm 11 生成，与 CI 和 Dependabot 一致，避免 `libc` 字段抖动。
- 风险：CI 的 Redis 服务容器和镜像构建都从 `public.ecr.aws` 匿名拉取。2026-11-29 / 30 多个 job 因 `Data limit exceeded`
  失败（#253、#269、#272、#274、#275）。已改为：Node 24 job 的 Redis 由 apt 安装（同其他 Redis job），Supply chain 与
  发布 `docker.yml` 的镜像构建在 ECR 失败时改用 Docker Hub 上同名官方 node 镜像（`NODE_IMAGE` 构建参数）。
- 本地（Node 22）`test/plugin-runtime-14-3-0.test.ts` 的 R3 内存上限用例在合并前后的 main 上都失败，CI（Node 24）通过；
  与本轮依赖变更无关。
- 17.0.6（A2A 任务容量、大小与速率限制，任务查询限定创建方）与 17.0.7（生产部署示例加固）已发布；本轮依赖更新均在
  `package.json` 既有范围内，新安装即可获得，暂不单独发布 17.0.8。

## G17-007 工具描述扫描（17.1）

- 来源：2026-11 公开讨论集中在 MCP 工具投毒（工具描述内隐藏指令，AISec '26 跨框架测量）、rug pull（审核后经
  `list_changed` 替换描述）以及 GhostSplice（把外泄请求拆到多个工具通道）。网关已有 `policy.outputFilter`（只看结果）与
  `policy.toolSchemas.pins`（只覆盖 input / output schema 结构），工具描述本身此前没有检查。
- 实现：`policy.toolDescriptions` 在 `ServerRegistry.setTools` 入库前运行（先应用服务器自身 `tools` 过滤）。被隐藏的工具不进入
  目录，`isToolExposed` 与热重载固定代际的调用路径都拒绝；`strip` 不修改收到的对象。基线为本进程首次看到的描述集合
  （sha256），有界 10,000 项；计数只在状态变化时增加。
- 回归：`test/tool-descriptions-17-1-0.test.ts` 10 项（守卫单元、变更检测、REST / `/mcp` 端到端、`list_changed` 的 rug pull、
  热重载重新应用、配置校验）。首轮端到端发现带显式 `server` 的调用仍可到达被隐藏的工具，已在注册表层补上拒绝。
- 本地验证（Node 22）：完整测试 1,800 通过、19 跳过、1 失败（既有的本地 R3 用例，CI Node 24 通过）；类型检查、构建、
  schema v12 / v13 生成检查、v13 冻结面、docs-check（0）通过。
- 下一项候选：GhostSplice 的缓解——在工具调用参数中识别凭据（私钥、云厂商密钥、`.env` 片段），复用日志脱敏的模式。

## 每轮完成条件

1. 读取最新 main、开放 PR 与测试状态；记录基线 SHA 和本轮任务编号。
2. 先记录可复现失败，再实现限定范围的修复和必要文档。
3. 类型检查、针对性回归、完整测试、覆盖率和构建；受影响部分运行真实 Redis / SDK / 文档检查。
4. 审查 PR diff、作者信息和 CI；红灯不合并，不通过调低门槛消除失败。
5. 更新本页状态、证据、PR 和下一项，发布时再更新版本及 CHANGELOG。

## 双仓库联动

Motionary M17-004 与本仓库 G17-003 成对验收。已有 gateway interop workflow 继续保留；禁止以工具调用成功替代
多租户隔离、人工确认和编辑溯源的断言，也不把实验性 Studio / MCP 接口标成稳定。
