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
  <a href="https://nodejs.org"><img alt="Node.js 24 or newer" src="https://img.shields.io/badge/node-%3E%3D24-111827"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-111827"></a>
</p>

<p align="center">
  <a href="docs/README.md">문서</a> ·
  <a href="#빠른-시작">빠른 시작</a> ·
  <a href="https://harrisoncn.github.io/sigilrail/dashboard/">라이브 데모</a> ·
  <a href="#아키텍처">아키텍처</a> ·
  <a href="SECURITY.md">보안</a> ·
  <a href="https://github.com/HarrisonCN/sigilrail/releases">릴리스</a> ·
  <a href="docs/CONTRIBUTING.md">기여하기</a> ·
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a>
</p>

# Sigilrail

**AI 에이전트를 위한 신뢰 계층.** Sigilrail은 AI 에이전트와 MCP를 위한 오픈소스 보안 게이트웨이입니다. 모든 MCP 서버 앞에 인증, 정책 검사, 관측 기능을 갖춘 엔드포인트 하나만 둡니다. 에이전트 간 통신을 위한 A2A 브리지를 제공하며, 하이브리드 포스트 양자 암호를 개발하고 있습니다.

Sigilrail은 AI 클라이언트(Claude Code, Cursor, 직접 만든 에이전트, LLM 앱, 웹·모바일 프런트엔드)와 이들이 사용하는
[Model Context Protocol](https://modelcontextprotocol.io) 서버 사이에 위치합니다. 클라이언트는 `/mcp`의 MCP Streamable
HTTP 또는 `/api/v1`의 REST API로 한 번만 연결하면 됩니다. 게이트웨이가 호출자를 확인하고, 무엇을 허용할지 판단하고,
올바른 업스트림으로 호출을 라우팅하고, 일어난 일을 기록합니다. 키, 스코프, 속도 제한, 정책, 로그, 메트릭을 클라이언트마다
따로 설정하지 않고 한곳에서 관리합니다.

> **Sigilrail은 mcp-gateway의 새 이름입니다.** 이름 변경 대상은 프로젝트, 저장소, 문서입니다. npm 패키지
> `@winstonsayno/mcp-gateway`, `mcp-gateway` 명령, `ghcr.io/harrisoncn/mcp-gateway` 이미지, 설정 파일 `mcp-gateway.yml`,
> 환경 변수, 메트릭 이름, 프로토콜 식별자는 이름을 바꾸지 않으므로 아래 명령은 적힌 그대로 동작합니다.
> 자세한 내용은 [Sigilrail 이름으로 이전하기](docs/migration/sigilrail.md)를 참고하세요.

> **현재 릴리스는 17.1.2입니다. 프로젝트 소유자의 결정으로 릴리스했으며, 외부 보안 검토와 전용 하드웨어에서의 장시간
> 소크 테스트는 아직 수행하지 않았습니다.** 15.0.0과 16.0.0은 안정 버전으로 출시되지 않았으므로, 17.0.0이 14.9 이후 첫
> 안정 메이저 버전이며 15.0, 16.0, 17.0의 호환성을 깨는 변경을 모두 포함합니다(Node.js ≥ 24, 설정 스키마는 v13만,
> 플러그인 API는 v6만 지원, 인라인 모듈 플러그인 제거). 먼저 스테이징 환경에서 검증하세요. 자세한 내용은
> [릴리스 게이트](docs/release-gates.md)를 참고하세요. 14.9에서 업그레이드: [v15](docs/migrating-to-v15.md) ·
> [v16](docs/migrating-to-v16.md) · [v17](docs/migrating-to-v17.md). 14.9를 계속 사용하려면
> `npm i @winstonsayno/mcp-gateway@v14-lts`, 이미지 `:14`. `main` 브랜치에서는 18.0(포스트 양자 보안 기반)을 개발 중이며
> [18.0.0-rc.1](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.0.0-rc.1)은 테스트용 GitHub 프리릴리스입니다. 안정 버전은 아닙니다.

현재 npm 릴리스는 **17.1.2**입니다. [GitHub 최신 릴리스](https://github.com/HarrisonCN/sigilrail/releases/latest).

## 목차

- [Sigilrail을 쓰는 이유](#sigilrail을-쓰는-이유)
- [아키텍처](#아키텍처)
- [주요 기능](#주요-기능)
- [빠른 시작](#빠른-시작)
- [최소 설정](#최소-설정)
- [클라이언트와 LLM 연결](#클라이언트와-llm-연결)
- [포스트 양자 보안](#포스트-양자-보안)
- [보안 모델](#보안-모델)
- [관측성](#관측성)
- [지원 버전](#지원-버전)
- [문서](#문서)
- [기여하기](#기여하기)
- [라이선스](#라이선스)

## Sigilrail을 쓰는 이유

MCP 도구 호출은 파일을 읽고, API를 호출하고, 비용을 발생시킬 수 있습니다. Sigilrail은 모든 호출을 특권 작업으로 다룹니다.

- **두 번 검사합니다.** 호출은 들어올 때 한 번, 업스트림으로 보내기 직전에 최종 대상을 기준으로 한 번 더 인가됩니다.
  라우팅, 점진적 롤아웃, 장애 조치로 다른 서버로 옮겨진 경우에도 마찬가지입니다.
- **실패하면 거부합니다(fail closed).** 설정된 보안 모듈(DLP, 프롬프트 인젝션 정화, 정책 엔진, 승인 흐름 등)이 고장 나면,
  그 모듈이 담당하는 호출은 그냥 통과되지 않고 거부됩니다.
- **도구 자체도 감시합니다.** 도구의 제목, 설명, 스키마는 모델에 전달되기 전에 프롬프트 인젝션 여부를 검사받습니다.
  처음 목록에 오른 뒤 설명이 바뀌는 "러그 풀(rug pull)"은 경고하거나 해당 도구를 숨깁니다.
- **실행 중에도 안전하게 설정을 바꿉니다.** 설정 리로드는 단계적(준비 → 검증 → 커밋)으로 진행되며, 잘못된 설정은
  거부되고 실행 중인 설정이 계속 서비스합니다.
- **어떤 모델, 어떤 프런트엔드와도 동작합니다.** OpenAI, OpenAI Responses, Anthropic 형식의 도구 스키마, REST API,
  JavaScript / TypeScript·Kotlin·Swift·Python·Go 클라이언트 라이브러리를 제공합니다.
- **인프라 수준으로 배포합니다.** SLSA 출처 증명과 SBOM이 포함된 서명된 멀티 아키텍처 이미지, Helm 차트와 Kubernetes
  오퍼레이터, Prometheus 메트릭, OpenTelemetry 트레이스, 감사 로그.

## 아키텍처

<p align="center">
  <img alt="Sigilrail 아키텍처" src="assets/brand/architecture.svg" width="880">
</p>

각 호출은 인증, 호출자 스코프에 따른 인가, 라우팅(라우팅 분할은 **캐시 조회 전에** 결정되고 인가됩니다), 설정된 보안 모듈을
차례로 거친 뒤, 업스트림으로 보내기 직전에 최종 대상을 기준으로 한 번 더 인가됩니다. 기능 모듈은 필요할 때만 로드되며,
설정에 해당 섹션이 있을 때만 임포트됩니다. 그림에서 점선으로 표시된 단계는 `main`에서 개발 중입니다.

## 주요 기능

**게이트웨이 코어**
- `/mcp`의 MCP 엔드포인트(Streamable HTTP, 프로토콜 리비전 `2025-11-25`, `2025-06-18`, `2025-03-26`). 모든 업스트림의
  도구, 리소스, 프롬프트를 모아 제공하며 진행 상황, 취소, 로깅, 자동 완성, 구독을 지원합니다.
- 업스트림 전송: `stdio`, `streamable-http`, 레거시 `sse`(`2024-11-05` 서버도 계속 지원), `websocket`. 서버마다 헤더와
  환경 변수를 지정할 수 있습니다.
- `/api/v1`의 REST API: 도구 탐색과 호출, 리소스, 프롬프트, 요청 이력, 실시간 통계(SSE).
  `GET /api/v1/tools?format=openai|openai-responses|anthropic`은 LLM API용 함수 호출 스키마를 반환합니다.
- 백오프와 지터를 적용한 재연결, MCP `ping` 기반 헬스 체크, 서버별 동시 실행 상한과 대기열, 재연결 중에도 유지되는
  타임아웃, 도구 허용 / 차단 필터.
- 설정 파일이 바뀌면 서버, 키, 제한, CORS를 핫 리로드(`start --no-watch`로 끌 수 있음).
- 엣지 런타임: `@winstonsayno/mcp-gateway/edge`로 Streamable HTTP 업스트림용 게이트웨이를 Cloudflare Workers, Deno,
  Bun에서 실행할 수 있습니다([`examples/edge`](examples/edge)).

**접근 제어**
- API 키(상수 시간 비교, `sha256:` 다이제스트, 만료 / 비활성화), JWT(HMAC, PEM, JWKS. issuer / audience / exp 검사),
  MCP 인가 사양을 따르는 OAuth 2.1 리소스 서버. 설정이 잘못되면 시작을 거부합니다(fail closed).
- 키와 JWT 클레임별 스코프(서버·도구 글롭, 개별 속도 제한)를 REST와 `/mcp` 모두에 적용. 역할이 있는 테넌트,
  슬라이딩 윈도우 속도 제한, 무차별 대입 공격 잠금.
- 네트워크 방어: IP 허용 목록, DNS 리바인딩을 막는 Host / Origin 검사, 본문과 인자 크기 제한, 해시 기반 CSP를 포함한
  보안 헤더. stdio 서버는 환경 변수 허용 목록으로 실행되며 uid / gid, 작업 디렉터리, 샌드박스 래퍼를 지정할 수 있습니다
  ([stdio 격리](docs/security/stdio-isolation.md)).
- 도구 설명 스캔(17.1): `policy.toolDescriptions`는 오염된 도구 설명을 숨기거나 제거하거나 경고하고, 처음 목록에 오른 뒤
  바뀐 설명도 찾아냅니다([가이드](docs/guides/tool-descriptions.md)).

**운영**
- Prometheus 메트릭, OpenTelemetry 트레이싱, 선택적 SQLite 감사 로그. 로그, 이력, API 출력의 비밀 값은 가려집니다.
- `/dashboard` 웹 대시보드: 안내형 설정, 실시간 트래픽, 지연 시간과 오류, 서버 상태, 도구 플레이그라운드, 요청 이력.
- Liveness / Readiness 프로브, 서명된 컨테이너 이미지, Helm 차트, Kubernetes 오퍼레이터.
- GitOps: 환경별 오버레이가 있는 설정 디렉터리, 참조로 주입하는 비밀 값, 환경 간 차이 비교, 정책 시뮬레이션이 포함된
  릴리스 계획, 승인자가 필요한 ed25519 서명 릴리스, 강제 적용과 드리프트 감지([GitOps 가이드](docs/guides/gitops.md)).
- 운영 콘솔: 클러스터 상태, 단계별 소요 시간이 담긴 호출 트레이스, 설정 경로까지 알려 주는 정책 거부 설명, 장애
  타임라인과 문제 해결 마법사, 운영자 / 열람자 역할([운영 콘솔](docs/guides/operations-console.md)).
- CLI: `init`, `desktop`, `validate`, `diff` / `apply`, `gen-key` / `hash-key`, `config migrate`, `bench`,
  `conformance`, `policy test`, `tenancy report`, `tasks`, `regions`, `edge`, `gitops`, `plugin`, `pq`, `operator`.
- 라이브러리로 내장 가능: `import { Gateway, loadConfig } from '@winstonsayno/mcp-gateway'`.

**확장 모듈** — `features:` 아래에서 개별로 켭니다. 모듈마다 [`docs/guides`](docs/guides)에 가이드가 있습니다. 예:
[Cedar / OPA 정책](docs/guides/policy-engine.md), [DLP](docs/guides/dlp.md),
[프롬프트 인젝션 정화](docs/guides/sanitize.md), [승인 흐름](docs/guides/approval-flows.md),
[시맨틱 캐시](docs/guides/semantic-cache.md), [점진적 롤아웃](docs/guides/rollouts.md)과
[블루 / 그린](docs/guides/blue-green.md), [타임 트래블 재생](docs/guides/time-travel.md),
[실시간 예산](docs/guides/realtime-budgets.md), [작업 그래프](docs/guides/task-graphs.md),
[OpenAI / A2A 브리지](docs/guides/bridges.md), [커널 플러그인 SDK](docs/guides/plugin-sdk.md),
[멀티 리전](docs/guides/multi-region.md). 이 모듈들은 간결하고 단위 테스트를 갖추었지만 실제 사용 사례는 코어보다 훨씬
적습니다. 의존하기 전에 여러분의 환경에서 검증하세요.

**실험적 기능** — [기밀 컴퓨팅 / TEE 증명](docs/guides/confidential.md), [포스트 양자 TLS](docs/guides/pq-tls.md),
[엣지 자율](docs/guides/edge-autonomy.md), [프라이버시 컴퓨팅](docs/guides/privacy.md),
[포스트 양자 신원](docs/guides/pq-identity.md). 켜면 `validate`, 시작 로그, `GET /api/v1/security`에 실험적 모듈이
표시됩니다. [포스트 양자 보안 기반](docs/v18/security-foundation.md)에 런타임 근거, 마이그레이션 절차, 신뢰 경계를
정리해 두었습니다.

## 빠른 시작

Node.js 24 이상이 필요합니다.

### npm / npx

```bash
npx @winstonsayno/mcp-gateway init      # mcp-gateway.yml 생성(루프백 전용, stdio 서버 예시 2개)
npx @winstonsayno/mcp-gateway gen-key   # 클라이언트용 키와 설정에 넣을 sha256 다이제스트 출력
# 다이제스트를 mcp-gateway.yml에 추가한 뒤(아래 "최소 설정" 참고):
npx @winstonsayno/mcp-gateway validate --strict   # 스키마 검사. 보안 경고가 있으면 종료 코드 2
npx @winstonsayno/mcp-gateway start
```

전역 설치: `npm i -g @winstonsayno/mcp-gateway && mcp-gateway start`. 대시보드 주소는
`http://localhost:4000/dashboard`입니다.

이미 Claude Desktop, Cursor, Windsurf, VS Code를 쓰고 있다면 `mcp-gateway desktop`이 루프백 전용에 키를 생성한 설정을
만들고, 해당 클라이언트에 등록된 MCP 서버를 가져옵니다.

> 인증이 없으면 게이트웨이는 루프백이 아닌 주소에서 **시작을 거부**합니다. `0.0.0.0`에 바인딩하기 전에 인증을
> 설정하세요. 신뢰할 수 있는 네트워크에서만 `start --insecure`(`security.insecure: true`)로 우회할 수 있습니다.

### Docker (GHCR)

멀티 아키텍처 이미지(`linux/amd64`, `linux/arm64`)는 `ghcr.io/harrisoncn/mcp-gateway`로, 태그 `<version>`,
`<major>.<minor>`, `<major>`, `latest`로 배포됩니다. 비특권 사용자 `node`로 실행되며 `/app/mcp-gateway.yml`을 읽습니다.

```bash
docker run -d -p 4000:4000 \
  -v "$PWD/mcp-gateway.yml:/app/mcp-gateway.yml:ro" \
  -v mcp-gateway-data:/app/data \
  -e MCP_GATEWAY_HOST=0.0.0.0 \
  -e MCP_GATEWAY_API_KEYS=sha256:<gen-key가 출력한 다이제스트> \
  ghcr.io/harrisoncn/mcp-gateway:17
```

`MCP_GATEWAY_API_KEYS`(쉼표로 구분, 평문 또는 `sha256:<hex>`)를 지정하면 파일을 고치지 않고 API 키 인증이 켜집니다.
`MCP_GATEWAY_HOST`는 `init`이 기록한 루프백 `host`를 덮어써서 공개된 포트로 접근할 수 있게 합니다. stdio 서버는 컨테이너
안에서 실행되며 이미지에는 Node.js / npm이 들어 있습니다. Python, `uvx` 등은 파생 이미지에서 설치하세요. Prometheus가
포함된 Compose 예시는 [`examples/docker`](examples/docker)에 있습니다.

모든 이미지는 cosign으로 키리스 서명(GitHub OIDC)되어 있으며 SLSA 출처 증명과 SBOM 증명이 포함됩니다. 배포 전에
검증하고 출력된 다이제스트로 고정하세요.

```bash
cosign verify ghcr.io/harrisoncn/mcp-gateway:17.1.2 \
  --certificate-identity-regexp '^https://github.com/HarrisonCN/(mcp-gateway|sigilrail)/.github/workflows/docker.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

자세한 내용은 [공급망 보안](docs/security/supply-chain.md)을 참고하세요.

### Kubernetes (Helm)

차트는 이 저장소에 있으며(차트 레지스트리에는 배포하지 않음) API 키가 필수입니다.

```bash
git clone https://github.com/HarrisonCN/sigilrail.git && cd sigilrail
kubectl create secret generic gw-secrets --from-literal=MCP_GATEWAY_API_KEYS=sha256:<gen-key가 출력한 다이제스트>
helm install gw ./deploy/helm/mcp-gateway --set existingSecret=gw-secrets
```

게이트웨이 설정은 차트의 `config:` 값에 씁니다. Pod는 non-root 사용자와 읽기 전용 루트 파일 시스템으로 실행되고, 프로브는
`/api/v1/health/live`와 `/api/v1/health/ready`를 사용합니다. HPA, PDB, `ServiceMonitor`, 오퍼레이터(`McpGateway` CRD)는
기본적으로 꺼져 있습니다. [차트 README](deploy/helm/mcp-gateway/README.md)와
[Kubernetes 가이드](docs/guides/kubernetes.md)를 참고하세요.

## 최소 설정

`mcp-gateway.yml` — 인증을 켠 게이트웨이와 stdio 서버 1개:

```yaml
version: 13            # 설정 스키마 v13(17.0은 v12 파일을 거부: mcp-gateway config migrate --to v13)
host: 127.0.0.1        # 0.0.0.0은 인증과 함께일 때만
port: 4000

auth:
  strategy: api-key
  apiKeys:
    - sha256:<gen-key가 출력한 다이제스트>

security:
  dnsRebindingProtection: true   # /mcp와 API에서 Host / Origin 검사
  authLockout: true              # 인증 실패가 반복된 IP 잠금

servers:
  - id: filesystem
    name: Filesystem
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
```

모든 키, 환경 변수 재정의, 스코프, 모듈 설정은 [설정 레퍼런스](docs/configuration.md)에, 더 완전한 설정 파일은
[`examples/`](examples)에 있습니다.

## 클라이언트와 LLM 연결

```bash
# REST
curl -H "Authorization: Bearer $KEY" http://localhost:4000/api/v1/tools
curl -X POST http://localhost:4000/api/v1/tools/call \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"tool": "read_text_file", "arguments": {"path": "/tmp/hello.txt"}}'

# Claude Code
claude mcp add --transport http gateway http://localhost:4000/mcp --header "Authorization: Bearer $KEY"
```

```jsonc
// Cursor: ~/.cursor/mcp.json
{ "mcpServers": { "gateway": { "url": "http://localhost:4000/mcp", "headers": { "Authorization": "Bearer <key>" } } } }
```

stdio만 지원하는 클라이언트는 [`mcp-remote`](https://www.npmjs.com/package/mcp-remote)로 연결할 수 있습니다:
`npx mcp-remote http://localhost:4000/mcp --header "Authorization: Bearer <key>"`.

**함수 호출을 지원하는 모든 LLM.** 게이트웨이는 직접 모델을 호출하지 않습니다. `GET /api/v1/tools?format=openai`
(Chat Completions — OpenAI, DeepSeek 및 호환 API), `format=openai-responses`(Responses API — OpenAI, xAI Grok),
`format=anthropic`(Claude Messages API)은 호출자가 쓸 수 있는 도구와, LLM 쪽 도구 이름에서 게이트웨이
`{ server, tool }`로의 `mapping`을 반환합니다. 모델의 도구 호출은 `POST /api/v1/tools/call`로 실행합니다. 전체 루프 예시는
[`examples/llm-tools`](examples/llm-tools)에 있으며, [OpenAI 호환 브리지](docs/guides/bridges.md)를 쓰면 게이트웨이 안에서
루프를 실행할 수도 있습니다. 모두 일반적인 HTTP 연동이며 모델 공급사와의 제휴가 아닙니다.

**웹 페이지와 앱.** REST나 클라이언트 라이브러리를 사용하세요 — [JS / TypeScript](clients/js)
(`@winstonsayno/mcp-gateway-client`), [Kotlin / Android](clients/kotlin), [Swift](clients/swift),
[Python](clients/python), [Go](clients/go). 오래 유효한 API 키를 브라우저 번들이나 앱 바이너리에 넣지 마세요. 백엔드를
중간에 두거나, 백엔드에서 짧은 수명과 제한된 스코프의 JWT를 발급하고(`auth.jwt.requireExp`, `maxTokenAgeSeconds`,
`mcp_servers` / `mcp_tools` 클레임) `cors.origins`와 `mcp.allowedOrigins`로 출처를 제한하세요.

## 포스트 양자 보안

포스트 양자 지원은 계층별로 추가하고 있습니다. 각 계층은 특정 부분만 보호하며, 어느 하나만으로 시스템 전체가 포스트 양자 안전해지지는 않습니다. 아직 어느 계층도 독립적인 검토를 받지 않았습니다.

- **키 합의(18.0, 개발 중).** `features.pqTls`는 Streamable HTTP, SSE, WebSocket 업스트림 연결의 TLS 1.3에서 RFC 10024 하이브리드 그룹 `X25519MLKEM768`(기본값), `SecP256r1MLKEM768`, `SecP384r1MLKEM1024`를 사용할 수 있습니다. 모드는 `off`, `prefer`, `require`입니다.
- **서명(실험적).** ML-DSA-44, ML-DSA-65(키 생성 기본값), ML-DSA-87(FIPS 204). 서명된 문서에는 Ed25519와 ML-DSA 서명이 따로 붙으며, 둘 다 별도로 배포한 트러스트 핀으로 검증되어야 합니다.
- **범위 밖.** 클라이언트에서 게이트웨이로의 TLS, 인증서 기반 상대 인증, OAuth·JWT·API 키는 기존 암호를 그대로 씁니다.

자세한 내용(영어): [포스트 양자 보안 기반](docs/v18/security-foundation.md) · [PQ TLS](docs/guides/pq-tls.md) · [PQ ID](docs/guides/pq-identity.md).

## 보안 모델

게이트웨이가 실행하는 도구 호출은 파일을 읽고, API를 호출하고, 비용을 발생시킬 수 있습니다. 특권 서비스로 다루세요.
**운영자는 root와 동등합니다**(stdio 서버가 실행할 명령을 바꿀 수 있음). 최종 사용자에게는 스코프가 제한된 키나 테넌트
역할을 주세요.

**재라우팅 후 다시 인가합니다.** 첫 인가 뒤에 호출은 `routing` 분할, `rollouts`, `blue-green`, `self-healing`,
`realtime-budgets` 다운그레이드로 다른 서버로 옮겨질 수 있습니다. 업스트림으로 보내기 직전에 게이트웨이는 **최종** 대상을
기준으로 호출을 다시 인가하고(호출자 스코프, 도구 노출 범위, 도구 정책, 데이터 상주 위치, 보안 가드 모듈) 그 대상을
고정합니다. 거부된 재라우팅은 `-32003`과 `data.decision: "reroute-denied"`를 반환합니다.

**모듈 장애 시 처리 정책이 명확합니다.** 모든 기능 모듈은 자신의 정책을 선언합니다.

| 정책 | 모듈 | 설정된 모듈이 고장 난 동안 |
|---|---|---|
| `closed` | 보안과 강제: `dlp`, `sanitize`, `agent-identity`, `policy-engine`, `approval-flows`, `confidential`, `privacy`, `anomaly`, `multimodal`. 할당량: `console`, `realtime-budgets` | 담당 호출을 `-32026`(`data.decision: "module-failed"`)으로 거부. 게이트웨이는 계속 동작 |
| `open` | 분석과 최적화. 예: `genai-otel`, `billing`, `sla`, `semantic-cache`, `rollouts` | 훅을 건너뜀 |
| `degrade` | 예: `offline`, `self-healing`, `blue-green`, `edge-autonomy` | 훅을 건너뛰고 결과에 `_meta["mcp-gateway/degraded"]` 추가 |

fail closed는 **범위가 한정됩니다**. 고장 난 모듈은 자신에게 설정된 범위(예: `dlp.servers`)의 호출만 거부하며, 범위를 알 수
없으면 모든 도구 호출을 거부합니다. 보안 모듈은 항상 `closed`이고, `modules.failurePolicy`로 재정의할 수 있는 것은
`console`, `realtime-budgets`, `billing`뿐입니다. `GET /api/v1/admin/kernel`에서 모듈별 상태와 정책을 볼 수 있습니다.

**핫 리로드는 단계적입니다: 준비 → 검증 → 커밋.** 새 연결, 카탈로그, 모듈은 따로 구성됩니다. 리로드로 추가된 서버는 커밋
전까지 숨겨지고(목록, 라우팅, 인가 대상에서 제외), 제거된 서버는 커밋이 성공한 뒤에야 연결이 끊깁니다. 잘못된 설정은
거부되고 실행 중인 설정이 계속 서비스합니다.

**오류 코드**(`/mcp` 기준. REST는 같은 `code`로 `403`을 반환):

| 코드 | 의미 |
|---|---|
| `-32003` | 금지: 호출자 스코프 밖, 정책에 의한 거부, 또는 `reroute-denied` |
| `-32026` | 이 호출을 담당하는 `closed` 모듈이 고장 남(`module-failed`) |

**안전한 기본값과 검사.** 인증이 없으면 루프백 전용입니다. Helm 차트는 API 키가 필수이며, stdio 서버는 `MCP_GATEWAY_*`
환경 변수를 물려받지 않습니다. `mcp-gateway validate --strict`는 보안 경고가 있으면 실패하고, `GET /api/v1/security`는
실행 중인 보안 상태를 보고합니다. CI에서는 CodeQL, OpenSSF Scorecard, Trivy, `npm audit`, 속성 기반 테스트를 실행합니다.
독립적인 제3자 보안 감사는 받지 않았습니다. 자세한 내용은 [위협 모델](docs/security/threat-model.md)과
[배포 체크리스트](docs/deployment.md#security-checklist)를 참고하세요.

**보안 권고와 신고.** 수정된 보안 권고(MGW-2026-001부터)와 각 수정이 포함된 버전은
[SECURITY.md](SECURITY.md#security-advisories)에 있습니다. 취약점은
[GitHub 비공개 취약점 신고](https://github.com/HarrisonCN/sigilrail/security/advisories/new)로 알려 주세요
([SECURITY.md](SECURITY.md#reporting-a-vulnerability) 참고). 공개 이슈에 세부 내용을 적지 마세요.

## 관측성

- **메트릭** — `GET /api/v1/metrics`는 JSON 집계(요청, 오류, 지연 시간, 서버별 상태)를 반환합니다.
  `monitor.prometheus: true`로 설정하면 `/metrics`와 `/api/v1/metrics?format=prometheus`에서 Prometheus 형식을 제공합니다.
  메트릭 이름에는 `mcp_gateway_requests_total`, `mcp_gateway_errors_total`, `mcp_gateway_request_duration_seconds`,
  `mcp_gateway_server_up`, `mcp_gateway_authz_denials_total`, `mcp_gateway_reroute_denials_total`,
  `mcp_gateway_module_failure_denials_total`, `mcp_gateway_degraded_calls_total`이 있습니다. 메트릭은 기본적으로
  공개되며 `auth.protect.metrics`로 인증을 요구할 수 있습니다.
- **감사 로그** — `audit.enabled: true`이면 내장 `node:sqlite`로 SQLite에 요청 메타데이터(인자나 결과는 저장하지 않음)를
  기록합니다. `GET /api/v1/requests`로 필터와 페이지를 지정해 조회하고, `audit.export`로 SIEM에 전달할 수 있습니다. 거부된
  재라우팅과 고장 난 모듈 때문에 거부된 호출도 기록됩니다.
- **트레이싱** — 업스트림 호출마다 OpenTelemetry 스팬을 만들어 SDK 없이 OTLP/HTTP로 내보내며(`observability.tracing`),
  W3C `traceparent`를 전파합니다.
- **헬스** — `/api/v1/health/live`, `/api/v1/health/ready`, `/api/v1/health`. 실시간 통계는 `/api/v1/stats`와 SSE 스트림
  `/api/v1/events`에 있으며 대시보드의 데이터 원천입니다.

[관측성](docs/configuration.md#observability)과 [감사 로그](docs/configuration.md#audit-log)를 참고하세요.

## 지원 버전

| 계열 | 최신 | npm dist-tag | 이미지 태그 | 상태 |
|---|---|---|---|---|
| 17.x | 17.1.2 | `latest`, `next` | `:17`, `:latest` | 현재 버전 — 새 기능, 버그·보안 수정. 프로젝트 소유자의 결정으로 릴리스. 외부 보안 검토와 전용 하드웨어 소크 테스트는 미수행 |
| 18.0 RC | 18.0.0-rc.1 | [GitHub 프리릴리스](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.0.0-rc.1) | `:18.0.0-rc.1` | 테스트 전용. 안정 버전 아님 |
| 15.x / 16.x | — | — | — | 사전 릴리스만 존재(15.0.0-rc.4, 16.0.0-rc.1). 안정 버전으로 출시되지 않았고 변경 사항은 17.0.0에 포함 |
| 14.x | 14.9.2 | `v14-lts` | `:14` | 유지 보수 중 — 기존 사용자를 위한 보안·치명적 버그 수정. 17.x로 업그레이드하세요 |
| 13.x | 13.9.5 | `v13-lts` | `:13` | 유지 보수 중 — 보안·치명적 버그 수정(종료는 2027-04-30 이후). 14.x로 업그레이드하세요 |
| 12.x | 12.0.15 | `v12-0` | `:12` | 대체됨 — 13.x로 업그레이드하세요 |
| 11.x | 11.2.0 | — | `:11` | 대체됨 — 13.x로 업그레이드하세요 |
| 10.x (LTS) | 10.9.16 | `v10-lts` | `:10` | 2027-10-31까지 버그·보안 수정, 이후 2028-10-31까지 보안 수정만 |
| < 10.0 | — | — | — | 지원 종료 — `mcp-gateway migrate`로 업그레이드하세요 |

```bash
npm i @winstonsayno/mcp-gateway            # 17.x
npm i @winstonsayno/mcp-gateway@v14-lts    # 14.9.x
npm i @winstonsayno/mcp-gateway@v10-lts    # 10.x LTS
```

이전 계열에서의 업그레이드는 [버전](docs/versions.md)과 [`docs/guides`](docs/guides)의 마이그레이션 가이드에서 다룹니다.
이 프로젝트는 [유의적 버전](https://semver.org/lang/ko/)을 따릅니다. 같은 메이저 계열 안에서 `/api/v1` REST API, `/mcp`
동작, 설정 스키마, CLI 명령과 플래그, 라이브러리 루트 익스포트, Prometheus 메트릭 이름은 하위 호환되는 방식으로만
바뀝니다. 자세한 내용은 [안정성과 버전 정책](docs/api-reference.md#stability-and-versioning)을 참고하세요.

## 문서

| | |
|---|---|
| [시작하기](docs/guides/getting-started.md) | 첫 게이트웨이를 단계별로 구성 |
| [설정](docs/configuration.md) | 모든 설정 키, 환경 변수 재정의, 스코프, 핫 리로드 |
| [API 레퍼런스](docs/api-reference.md) | REST `/api/v1`, 관리 API, `/mcp`, 오류 코드 |
| [배포](docs/deployment.md) | Docker, Kubernetes, 리버스 프록시, systemd, 보안 체크리스트 |
| [가이드](docs/guides) | 모듈별 문서와 마이그레이션 가이드 |
| [보안](SECURITY.md) · [위협 모델](docs/security/threat-model.md) | 보안 권고, 강화, 신뢰 경계 |
| [변경 이력](CHANGELOG.md) | 모든 릴리스 |
| [대시보드](dashboard/README.md) | 내장 웹 UI |

가이드 등 자세한 문서는 영어로 작성되어 있습니다.

## 기여하기

```bash
git clone https://github.com/HarrisonCN/sigilrail.git && cd sigilrail
npm ci
npm run typecheck && npm test
npm run dev -- start -c examples/basic/mcp-gateway.yml
```

[CONTRIBUTING.md](docs/CONTRIBUTING.md)를 참고하세요. 사용자에게 보이는 변경이라면 모든 README(English, 简体中文, 日本語,
한국어)를 함께 업데이트하세요.

## 라이선스

[MIT](LICENSE) © 2026 HarrisonCN
