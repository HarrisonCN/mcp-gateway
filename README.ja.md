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
  <a href="docs/README.md">ドキュメント</a> ·
  <a href="#クイックスタート">クイックスタート</a> ·
  <a href="https://harrisoncn.github.io/sigilrail/dashboard/">ライブデモ</a> ·
  <a href="#アーキテクチャ">アーキテクチャ</a> ·
  <a href="SECURITY.md">セキュリティ</a> ·
  <a href="https://github.com/HarrisonCN/sigilrail/releases">リリース</a> ·
  <a href="docs/CONTRIBUTING.md">コントリビュート</a> ·
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ko.md">한국어</a>
</p>

# Sigilrail

**AI エージェントのための信頼レイヤー。** Sigilrail は、AI エージェントと MCP のためのオープンソースのセキュリティゲートウェイです。すべての MCP サーバーの前に、認証・ポリシー検査・可観測性を備えたエンドポイントをひとつだけ置きます。エージェント間通信のための A2A ブリッジを備え、ハイブリッドなポスト量子暗号を開発中です。

Sigilrail は、AI クライアント（Claude Code、Cursor、自作エージェント、LLM アプリ、Web・モバイルのフロントエンド）と、
それらが使う [Model Context Protocol](https://modelcontextprotocol.io) サーバーの間に入ります。クライアントは `/mcp` の
MCP Streamable HTTP か `/api/v1` の REST API に一度つなぐだけです。ゲートウェイが呼び出し元を確認し、何を許可するかを判断し、
正しい上流サーバーへルーティングし、起きたことを記録します。キー、スコープ、レート制限、ポリシー、ログ、メトリクスを
クライアントごとに設定する必要はなく、一か所で管理できます。

> **Sigilrail は mcp-gateway の新しい名前です。** 名前の変更はプロジェクト、リポジトリ、ドキュメントが対象です。npm
> パッケージ `@winstonsayno/mcp-gateway`、`mcp-gateway` コマンド、`ghcr.io/harrisoncn/mcp-gateway` イメージ、設定ファイル
> `mcp-gateway.yml`、環境変数、メトリクス名、プロトコル識別子は名前を変えないため、以下のコマンドは書かれたとおりに動きます。
> 詳しくは [Sigilrail への名称移行](docs/migration/sigilrail.md) を参照してください。

> **現在のリリースは 17.1.2 です。オーナーの判断でリリースしたもので、外部セキュリティレビューと専用ハードウェアでの
> 長時間ソークテストはまだ実施していません。** 15.0.0 と 16.0.0 は安定版として出ていないため、17.0.0 が 14.9 以降で最初の
> 安定メジャー版となり、15.0・16.0・17.0 の破壊的変更をすべて含みます（Node.js ≥ 24、設定スキーマは v13 のみ、
> プラグイン API は v6 のみ、インラインのモジュールプラグインは廃止）。まずステージング環境で検証してください。詳しくは
> [リリースゲート](docs/release-gates.md)を参照してください。14.9 からの移行：[v15](docs/migrating-to-v15.md) ·
> [v16](docs/migrating-to-v16.md) · [v17](docs/migrating-to-v17.md)。14.9 を使い続ける場合：
> `npm i @winstonsayno/mcp-gateway@v14-lts`、イメージ `:14`。`main` ブランチでは 18.0（ポスト量子セキュリティ基盤）を
> 開発中です。[18.0.0-rc.1](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.0.0-rc.1) はテスト用の GitHub プレリリースです。安定版ではありません。

npm の現在のリリースは **17.1.2** です。[GitHub の最新リリース](https://github.com/HarrisonCN/sigilrail/releases/latest)。

## 目次

- [Sigilrail を選ぶ理由](#sigilrail-を選ぶ理由)
- [アーキテクチャ](#アーキテクチャ)
- [主な機能](#主な機能)
- [クイックスタート](#クイックスタート)
- [最小構成](#最小構成)
- [クライアントと LLM の接続](#クライアントと-llm-の接続)
- [ポスト量子セキュリティ](#ポスト量子セキュリティ)
- [セキュリティモデル](#セキュリティモデル)
- [可観測性](#可観測性)
- [サポート中のバージョン](#サポート中のバージョン)
- [ドキュメント](#ドキュメント)
- [コントリビュート](#コントリビュート)
- [ライセンス](#ライセンス)

## Sigilrail を選ぶ理由

MCP のツール呼び出しは、ファイルを読み、API を呼び、お金を使うことがあります。Sigilrail はすべての呼び出しを特権操作として扱います。

- **二重のチェック。** 呼び出しは受け付けた時点で認可され、上流へ送る直前にも最終的な送信先に対してもう一度認可されます。
  ルーティング、段階的ロールアウト、フェイルオーバーで別のサーバーに移った場合も同様です。
- **失敗時は拒否（fail closed）。** 設定済みのセキュリティモジュール（DLP、プロンプトインジェクション対策、ポリシーエンジン、
  承認フローなど）が故障すると、そのモジュールが担当する呼び出しは素通りせず拒否されます。
- **ツールそのものも監視。** ツールのタイトル、説明、スキーマはモデルに渡る前にプロンプトインジェクションを検査されます。
  最初に一覧に載った後で説明が変わる「ラグプル」は、警告またはツールの非表示で対処します。
- **稼働中でも安全に設定変更。** 設定のリロードは段階的（準備 → 検証 → コミット）で、不正な設定は拒否され、
  稼働中の設定がそのまま動き続けます。
- **どのモデル・フロントエンドにも対応。** OpenAI、OpenAI Responses、Anthropic 形式のツールスキーマ、REST API、
  JavaScript / TypeScript・Kotlin・Swift・Python・Go のクライアントライブラリを用意しています。
- **インフラとして出荷。** SLSA 来歴と SBOM 付きの署名済みマルチアーキテクチャイメージ、Helm チャートと Kubernetes
  オペレーター、Prometheus メトリクス、OpenTelemetry トレース、監査ログ。

## アーキテクチャ

<p align="center">
  <img alt="Sigilrail のアーキテクチャ" src="assets/brand/architecture.svg" width="880">
</p>

各呼び出しは、認証、呼び出し元のスコープに基づく認可、ルーティング（ルーティング分割は**キャッシュ参照の前に**決定・認可されます）、
設定済みのセキュリティモジュールを順に通り、上流へ送る直前に最終的な送信先に対してもう一度認可されます。機能モジュールは
必要なときだけ読み込まれ、設定にそのセクションがある場合にのみインポートされます。 図の破線の段階は `main` で開発中です。

## 主な機能

**ゲートウェイのコア**
- `/mcp` の MCP エンドポイント（Streamable HTTP、プロトコルリビジョン `2025-11-25`・`2025-06-18`・`2025-03-26`）。
  すべての上流のツール、リソース、プロンプトを集約し、進捗、キャンセル、ログ、補完、購読に対応します。
- 上流トランスポート：`stdio`、`streamable-http`、レガシー `sse`（`2024-11-05` のサーバーも引き続き対応）、`websocket`。
  サーバーごとにヘッダーと環境変数を設定できます。
- `/api/v1` の REST API：ツールの検出と呼び出し、リソース、プロンプト、リクエスト履歴、リアルタイム統計（SSE）。
  `GET /api/v1/tools?format=openai|openai-responses|anthropic` は LLM API 向けの関数呼び出しスキーマを返します。
- バックオフとジッター付きの再接続、MCP `ping` によるヘルスチェック、サーバーごとの同時実行数上限とキュー、
  再接続をまたいでも守られるタイムアウト、ツールの許可 / 拒否フィルター。
- 設定ファイルの変更時にサーバー、キー、制限、CORS をホットリロード（`start --no-watch` で無効化）。
- エッジランタイム：`@winstonsayno/mcp-gateway/edge` で、Streamable HTTP の上流向けゲートウェイを Cloudflare Workers、
  Deno、Bun 上で動かせます（[`examples/edge`](examples/edge)）。

**アクセス制御**
- API キー（定数時間比較、`sha256:` ダイジェスト、有効期限 / 無効化）、JWT（HMAC、PEM、JWKS。issuer / audience /
  exp を検証）、MCP 認可仕様に沿った OAuth 2.1 リソースサーバー。設定ミスがあれば起動を拒否します（fail closed）。
- キーと JWT クレームごとのスコープ（サーバー・ツールのグロブ、個別のレート制限）を REST と `/mcp` の両方で適用。
  ロール付きテナント、スライディングウィンドウ方式のレート制限、総当たり攻撃のロックアウト。
- ネットワーク防御：IP 許可リスト、DNS リバインディング対策の Host / Origin 検査、ボディと引数のサイズ制限、
  ハッシュベースの CSP を含むセキュリティヘッダー。stdio サーバーは環境変数の許可リスト付きで動き、uid / gid、作業
  ディレクトリ、サンドボックスラッパーも指定できます（[stdio の分離](docs/security/stdio-isolation.md)）。
- ツール説明のスキャン（17.1）：`policy.toolDescriptions` は汚染されたツール説明を非表示・除去・警告し、最初に一覧に
  載った後の説明の変化も検出します（[ガイド](docs/guides/tool-descriptions.md)）。

**運用**
- Prometheus メトリクス、OpenTelemetry トレース、オプションの SQLite 監査ログ。ログ、履歴、API 出力のシークレットは
  マスクされます。
- `/dashboard` の Web ダッシュボード：ガイド付きセットアップ、リアルタイムのトラフィック、レイテンシとエラー、
  サーバーの状態、ツールのプレイグラウンド、リクエスト履歴。
- Liveness / Readiness プローブ、署名済みコンテナイメージ、Helm チャート、Kubernetes オペレーター。
- GitOps：環境ごとのオーバーレイを持つ設定ディレクトリ、参照によるシークレット、環境間の差分、ポリシーシミュレーション
  付きのリリース計画、承認者必須の ed25519 署名付きリリース、強制適用とドリフト検出（[GitOps ガイド](docs/guides/gitops.md)）。
- 運用コンソール：クラスターの状態、ステップごとの所要時間付きトレース、設定パス付きのポリシー拒否の説明、
  インシデントのタイムラインとトラブルシューティングウィザード、オペレーター / 閲覧者ロール
  （[運用コンソール](docs/guides/operations-console.md)）。
- CLI：`init`、`desktop`、`validate`、`diff` / `apply`、`gen-key` / `hash-key`、`config migrate`、`bench`、
  `conformance`、`policy test`、`tenancy report`、`tasks`、`regions`、`edge`、`gitops`、`plugin`、`pq`、`operator`。
- ライブラリとして組み込み可能：`import { Gateway, loadConfig } from '@winstonsayno/mcp-gateway'`。

**拡張モジュール** — `features:` の下で個別に有効化します。各モジュールには [`docs/guides`](docs/guides) にガイドがあります。
例：[Cedar / OPA ポリシー](docs/guides/policy-engine.md)、[DLP](docs/guides/dlp.md)、
[プロンプトインジェクション対策](docs/guides/sanitize.md)、[承認フロー](docs/guides/approval-flows.md)、
[セマンティックキャッシュ](docs/guides/semantic-cache.md)、[段階的ロールアウト](docs/guides/rollouts.md)と
[ブルー / グリーン](docs/guides/blue-green.md)、[タイムトラベル再生](docs/guides/time-travel.md)、
[リアルタイム予算](docs/guides/realtime-budgets.md)、[タスクグラフ](docs/guides/task-graphs.md)、
[OpenAI / A2A ブリッジ](docs/guides/bridges.md)、[カーネルプラグイン SDK](docs/guides/plugin-sdk.md)、
[マルチリージョン](docs/guides/multi-region.md)。これらは小さくまとまりユニットテストもありますが、実運用での利用は
コアよりはるかに少ないため、頼る前にご自身の環境で検証してください。

**実験的機能** — [コンフィデンシャルコンピューティング / TEE アテステーション](docs/guides/confidential.md)、
[ポスト量子 TLS](docs/guides/pq-tls.md)、[エッジ自律](docs/guides/edge-autonomy.md)、
[プライバシー計算](docs/guides/privacy.md)、[ポスト量子 ID](docs/guides/pq-identity.md)。有効にすると、`validate`、
起動ログ、`GET /api/v1/security` で実験的モジュールが明示されます。
[ポスト量子セキュリティ基盤](docs/v18/security-foundation.md)には、実行時の根拠、移行手順、信頼境界をまとめています。

## クイックスタート

Node.js 24 以降が必要です。

### npm / npx

```bash
npx @winstonsayno/mcp-gateway init      # mcp-gateway.yml を生成（ループバックのみ、stdio サーバーの例を 2 つ）
npx @winstonsayno/mcp-gateway gen-key   # クライアント用のキーと、設定に書く sha256 ダイジェストを表示
# ダイジェストを mcp-gateway.yml に追加して（下の「最小構成」を参照）から：
npx @winstonsayno/mcp-gateway validate --strict   # スキーマ検査。セキュリティ警告があれば終了コード 2
npx @winstonsayno/mcp-gateway start
```

グローバルにインストールする場合：`npm i -g @winstonsayno/mcp-gateway && mcp-gateway start`。ダッシュボードは
`http://localhost:4000/dashboard` です。

Claude Desktop、Cursor、Windsurf、VS Code をすでに使っているなら、`mcp-gateway desktop` がループバック専用で
キーを生成した設定を書き出し、そのクライアントに登録済みの MCP サーバーを取り込みます。

> 認証なしでは、ゲートウェイはループバック以外のアドレスでの**起動を拒否**します。`0.0.0.0` にバインドする前に認証を
> 設定してください。信頼できるネットワークに限り、`start --insecure`（`security.insecure: true`）で回避できます。

### Docker（GHCR）

マルチアーキテクチャイメージ（`linux/amd64`、`linux/arm64`）は `ghcr.io/harrisoncn/mcp-gateway` として、タグ
`<version>`、`<major>.<minor>`、`<major>`、`latest` で公開しています。非特権ユーザー `node` で動き、
`/app/mcp-gateway.yml` を読み込みます。

```bash
docker run -d -p 4000:4000 \
  -v "$PWD/mcp-gateway.yml:/app/mcp-gateway.yml:ro" \
  -v mcp-gateway-data:/app/data \
  -e MCP_GATEWAY_HOST=0.0.0.0 \
  -e MCP_GATEWAY_API_KEYS=sha256:<gen-key が出力したダイジェスト> \
  ghcr.io/harrisoncn/mcp-gateway:17
```

`MCP_GATEWAY_API_KEYS`（カンマ区切り、平文または `sha256:<hex>`）を指定すると、ファイルを編集せずに API キー認証が
有効になります。`MCP_GATEWAY_HOST` は `init` が書き込んだループバックの `host` を上書きし、公開ポートに到達できるように
します。stdio サーバーはコンテナ内で動き、イメージには Node.js / npm が入っています。Python や `uvx` などは派生イメージで
インストールしてください。Prometheus 付きの Compose の例は [`examples/docker`](examples/docker) にあります。

すべてのイメージは cosign でキーレス署名（GitHub OIDC）され、SLSA 来歴と SBOM のアテステーションが付いています。
デプロイ前に検証し、表示されたダイジェストで固定してください。

```bash
cosign verify ghcr.io/harrisoncn/mcp-gateway:17.1.2 \
  --certificate-identity-regexp '^https://github.com/HarrisonCN/(mcp-gateway|sigilrail)/.github/workflows/docker.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

詳しくは[サプライチェーン](docs/security/supply-chain.md)を参照してください。

### Kubernetes（Helm）

チャートはこのリポジトリにあり（チャートレジストリには公開していません）、API キーが必須です。

```bash
git clone https://github.com/HarrisonCN/sigilrail.git && cd sigilrail
kubectl create secret generic gw-secrets --from-literal=MCP_GATEWAY_API_KEYS=sha256:<gen-key が出力したダイジェスト>
helm install gw ./deploy/helm/mcp-gateway --set existingSecret=gw-secrets
```

ゲートウェイの設定はチャートの `config:` 値に書きます。Pod は非 root、読み取り専用のルートファイルシステムで動き、
プローブは `/api/v1/health/live` と `/api/v1/health/ready` を使います。HPA、PDB、`ServiceMonitor`、オペレーター
（`McpGateway` CRD）は既定でオフです。[チャートの README](deploy/helm/mcp-gateway/README.md)と
[Kubernetes ガイド](docs/guides/kubernetes.md)を参照してください。

## 最小構成

`mcp-gateway.yml` — 認証付きのゲートウェイと stdio サーバー 1 台：

```yaml
version: 13            # 設定スキーマ v13（17.0 は v12 を読み込まない：mcp-gateway config migrate --to v13）
host: 127.0.0.1        # 0.0.0.0 にするのは認証と併用するときだけ
port: 4000

auth:
  strategy: api-key
  apiKeys:
    - sha256:<gen-key が出力したダイジェスト>

security:
  dnsRebindingProtection: true   # /mcp と API で Host / Origin を検査
  authLockout: true              # 認証失敗が続いた IP をロックアウト

servers:
  - id: filesystem
    name: Filesystem
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
```

すべてのキー、環境変数による上書き、スコープ、モジュールの設定は[設定リファレンス](docs/configuration.md)に、
より完全な設定ファイルは [`examples/`](examples) にあります。

## クライアントと LLM の接続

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
// Cursor：~/.cursor/mcp.json
{ "mcpServers": { "gateway": { "url": "http://localhost:4000/mcp", "headers": { "Authorization": "Bearer <key>" } } } }
```

stdio にしか対応していないクライアントは [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) で橋渡しできます：
`npx mcp-remote http://localhost:4000/mcp --header "Authorization: Bearer <key>"`。

**関数呼び出しに対応したあらゆる LLM。** ゲートウェイ自身はモデルを呼び出しません。`GET /api/v1/tools?format=openai`
（Chat Completions — OpenAI、DeepSeek などの互換 API）、`format=openai-responses`（Responses API — OpenAI、xAI Grok）、
`format=anthropic`（Claude Messages API）は、呼び出し元が使えるツールと、LLM 側のツール名からゲートウェイの
`{ server, tool }` への `mapping` を返します。モデルのツール呼び出しは `POST /api/v1/tools/call` で実行します。
完全なループの例は [`examples/llm-tools`](examples/llm-tools) にあり、[OpenAI 互換ブリッジ](docs/guides/bridges.md)を使えば
ループをゲートウェイ内で実行することもできます。いずれも通常の HTTP 連携であり、モデルベンダーとの提携ではありません。

**Web ページとアプリ。** REST またはクライアントライブラリを使います — [JS / TypeScript](clients/js)
（`@winstonsayno/mcp-gateway-client`）、[Kotlin / Android](clients/kotlin)、[Swift](clients/swift)、
[Python](clients/python)、[Go](clients/go)。長期間有効な API キーをブラウザのバンドルやアプリのバイナリに含めないでください。
バックエンドを間に置くか、バックエンドで短期間・スコープ限定の JWT を発行し（`auth.jwt.requireExp`、`maxTokenAgeSeconds`、
`mcp_servers` / `mcp_tools` クレーム）、`cors.origins` と `mcp.allowedOrigins` でオリジンを制限してください。

## ポスト量子セキュリティ

ポスト量子対応は層ごとに追加しています。どの層も特定の部分だけを守るもので、単独でシステム全体がポスト量子安全になるわけではありません。いずれも独立したレビューはまだ受けていません。

- **鍵合意（18.0、開発中）。** `features.pqTls` は、Streamable HTTP・SSE・WebSocket の上流接続の TLS 1.3 で RFC 10024 のハイブリッドグループ `X25519MLKEM768`（既定）、`SecP256r1MLKEM768`、`SecP384r1MLKEM1024` を使えます。モードは `off`、`prefer`、`require` です。
- **署名（実験的）。** ML-DSA-44、ML-DSA-65（鍵生成の既定）、ML-DSA-87（FIPS 204）。署名済みドキュメントには Ed25519 と ML-DSA の署名が別々に付き、両方とも別途配布したトラストピンで検証されなければなりません。
- **対象外。** クライアントからゲートウェイへの TLS、証明書による相手認証、OAuth・JWT・API キーは従来の暗号のままです。

詳細（英語）：[ポスト量子セキュリティ基盤](docs/v18/security-foundation.md) · [PQ TLS](docs/guides/pq-tls.md) · [PQ ID](docs/guides/pq-identity.md)。

## セキュリティモデル

ゲートウェイが実行するツール呼び出しは、ファイルを読み、API を呼び、お金を使うことがあります。特権サービスとして扱ってください。
**オペレーターは root 相当**です（stdio サーバーが実行するコマンドを変更できます）。エンドユーザーにはスコープ付きのキーか
テナントロールを渡してください。

**再ルーティング後に再認可。** 最初の認可の後、呼び出しは `routing` の分割、`rollouts`、`blue-green`、`self-healing`、
`realtime-budgets` のダウングレードによって別のサーバーへ移ることがあります。上流へ送る直前に、ゲートウェイは**最終的な**
送信先に対して呼び出しを再認可し（呼び出し元のスコープ、ツールの公開範囲、ツールポリシー、データの所在地、セキュリティ
ガードモジュール）、その送信先を固定します。拒否された再ルーティングは `-32003` と `data.decision: "reroute-denied"` を返します。

**モジュール故障時の扱いを明示。** すべての機能モジュールが故障時のポリシーを宣言しています。

| ポリシー | モジュール | 設定済みのモジュールが故障している間 |
|---|---|---|
| `closed` | セキュリティと強制：`dlp`、`sanitize`、`agent-identity`、`policy-engine`、`approval-flows`、`confidential`、`privacy`、`anomaly`、`multimodal`。クォータ：`console`、`realtime-budgets` | 担当する呼び出しを `-32026`（`data.decision: "module-failed"`）で拒否。ゲートウェイは動き続ける |
| `open` | 分析と最適化。例：`genai-otel`、`billing`、`sla`、`semantic-cache`、`rollouts` | フックをスキップ |
| `degrade` | 例：`offline`、`self-healing`、`blue-green`、`edge-autonomy` | フックをスキップし、結果に `_meta["mcp-gateway/degraded"]` を付与 |

fail closed は**範囲限定**です。故障したモジュールが拒否するのは、そのモジュールに設定された範囲（例：`dlp.servers`）の呼び出し
だけで、範囲を判断できない場合はすべてのツール呼び出しを拒否します。セキュリティモジュールは常に `closed` で、
`modules.failurePolicy` で上書きできるのは `console`、`realtime-budgets`、`billing` だけです。
`GET /api/v1/admin/kernel` で各モジュールの状態とポリシーを確認できます。

**ホットリロードは段階的：準備 → 検証 → コミット。** 新しい接続、カタログ、モジュールは脇で構築されます。リロードで追加された
サーバーはコミットまで非表示（一覧に出ず、ルーティングも認可もされない）で、削除されたサーバーはコミットが成功してから
切断されます。不正な設定は拒否され、稼働中の設定がそのまま動き続けます。

**エラーコード**（`/mcp`。REST は同じ `code` で `403` を返します）：

| コード | 意味 |
|---|---|
| `-32003` | 禁止：呼び出し元のスコープ外、ポリシーによる拒否、または `reroute-denied` |
| `-32026` | この呼び出しを担当する `closed` モジュールが故障中（`module-failed`） |

**安全な既定値とチェック。** 認証なしならループバックのみ。Helm チャートは API キー必須。stdio サーバーは `MCP_GATEWAY_*`
環境変数を引き継ぎません。`mcp-gateway validate --strict` はセキュリティ警告で失敗し、`GET /api/v1/security` は稼働中の
セキュリティ状態を報告します。CI では CodeQL、OpenSSF Scorecard、Trivy、`npm audit`、プロパティテストを実行しています。
独立した第三者による監査は受けていません。詳しくは[脅威モデル](docs/security/threat-model.md)と
[デプロイ時のチェックリスト](docs/deployment.md#security-checklist)を参照してください。

**セキュリティアドバイザリと報告。** 修正済みのアドバイザリ（MGW-2026-001 以降）と、各修正を含むバージョンは
[SECURITY.md](SECURITY.md#security-advisories) にあります。脆弱性は
[GitHub の非公開脆弱性報告](https://github.com/HarrisonCN/sigilrail/security/advisories/new)から報告してください
（[SECURITY.md](SECURITY.md#reporting-a-vulnerability) 参照）。公開 issue に詳細を書かないでください。

## 可観測性

- **メトリクス** — `GET /api/v1/metrics` は JSON の集計（リクエスト、エラー、レイテンシ、サーバーごとの状態）を返します。
  `monitor.prometheus: true` にすると、`/metrics` と `/api/v1/metrics?format=prometheus` で Prometheus 形式を出力します。
  メトリクス名には `mcp_gateway_requests_total`、`mcp_gateway_errors_total`、`mcp_gateway_request_duration_seconds`、
  `mcp_gateway_server_up`、`mcp_gateway_authz_denials_total`、`mcp_gateway_reroute_denials_total`、
  `mcp_gateway_module_failure_denials_total`、`mcp_gateway_degraded_calls_total` があります。メトリクスは既定で公開され、
  `auth.protect.metrics` で認証を必須にできます。
- **監査ログ** — `audit.enabled: true` で、組み込みの `node:sqlite` を使い SQLite にリクエストのメタデータ（引数や結果は
  保存しません）を記録します。`GET /api/v1/requests` でフィルターとページングを使って検索でき、`audit.export` で SIEM に
  転送できます。拒否された再ルーティングや、故障モジュールによって拒否された呼び出しも記録されます。
- **トレース** — 上流呼び出しごとに OpenTelemetry スパンを生成し、SDK なしで OTLP/HTTP にエクスポートします
  （`observability.tracing`）。W3C `traceparent` を伝播します。
- **ヘルス** — `/api/v1/health/live`、`/api/v1/health/ready`、`/api/v1/health`。リアルタイム統計は `/api/v1/stats` と
  SSE ストリーム `/api/v1/events` で、ダッシュボードのデータ源になっています。

[可観測性](docs/configuration.md#observability)と[監査ログ](docs/configuration.md#audit-log)を参照してください。

## サポート中のバージョン

| 系列 | 最新 | npm dist-tag | イメージタグ | 状態 |
|---|---|---|---|---|
| 17.x | 17.1.2 | `latest`、`next` | `:17`、`:latest` | 現行 — 新機能、バグ修正、セキュリティ修正。オーナーの判断でリリース。外部セキュリティレビューと専用ハードウェアでのソークテストは未実施 |
| 18.0 RC | 18.0.0-rc.1 | [GitHub プレリリース](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.0.0-rc.1) | `:18.0.0-rc.1` | テスト用。安定版ではありません |
| 15.x / 16.x | — | — | — | プレリリースのみ（15.0.0-rc.4、16.0.0-rc.1）。安定版としては出ておらず、変更は 17.0.0 に含まれる |
| 14.x | 14.9.2 | `v14-lts` | `:14` | 保守中 — 既存ユーザー向けのセキュリティ修正と重大なバグ修正。17.x へ移行してください |
| 13.x | 13.9.5 | `v13-lts` | `:13` | 保守中 — セキュリティ修正と重大なバグ修正（終了は 2027-04-30 以降）。14.x へ移行してください |
| 12.x | 12.0.15 | `v12-0` | `:12` | 後継あり — 13.x へ移行してください |
| 11.x | 11.2.0 | — | `:11` | 後継あり — 13.x へ移行してください |
| 10.x（LTS） | 10.9.16 | `v10-lts` | `:10` | 2027-10-31 までバグ修正とセキュリティ修正、その後 2028-10-31 までセキュリティ修正のみ |
| < 10.0 | — | — | — | サポート対象外 — `mcp-gateway migrate` で移行してください |

```bash
npm i @winstonsayno/mcp-gateway            # 17.x
npm i @winstonsayno/mcp-gateway@v14-lts    # 14.9.x
npm i @winstonsayno/mcp-gateway@v10-lts    # 10.x LTS
```

古い系列からの移行は[バージョン](docs/versions.md)と [`docs/guides`](docs/guides) の移行ガイドで説明しています。本プロジェクトは
[セマンティック バージョニング](https://semver.org/lang/ja/)に従います。同じメジャー系列の中では、`/api/v1` の REST API、
`/mcp` の挙動、設定スキーマ、CLI のコマンドとフラグ、ライブラリのルートエクスポート、Prometheus のメトリクス名は
後方互換な形でのみ変更されます。詳しくは[安定性とバージョニング](docs/api-reference.md#stability-and-versioning)を
参照してください。

## ドキュメント

| | |
|---|---|
| [はじめに](docs/guides/getting-started.md) | 最初のゲートウェイを順を追って構築 |
| [設定](docs/configuration.md) | すべての設定キー、環境変数による上書き、スコープ、ホットリロード |
| [API リファレンス](docs/api-reference.md) | REST `/api/v1`、管理 API、`/mcp`、エラーコード |
| [デプロイ](docs/deployment.md) | Docker、Kubernetes、リバースプロキシ、systemd、セキュリティチェックリスト |
| [ガイド](docs/guides) | モジュールごとに 1 ページ、移行ガイドも含む |
| [セキュリティ](SECURITY.md) · [脅威モデル](docs/security/threat-model.md) | アドバイザリ、ハードニング、信頼境界 |
| [変更履歴](CHANGELOG.md) | すべてのリリース |
| [ダッシュボード](dashboard/README.md) | 組み込みの Web UI |

ガイドなど詳細なドキュメントは英語で書かれています。

## コントリビュート

```bash
git clone https://github.com/HarrisonCN/sigilrail.git && cd sigilrail
npm ci
npm run typecheck && npm test
npm run dev -- start -c examples/basic/mcp-gateway.yml
```

[CONTRIBUTING.md](docs/CONTRIBUTING.md) を参照してください。ユーザーに見える変更では、すべての README（English、简体中文、
日本語、한국어）を更新してください。

## ライセンス

[MIT](LICENSE) © 2026 HarrisonCN
