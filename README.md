# ShibaLab Schedule

大学サークル向けの共有カレンダー・イベント管理・日程調整 Web アプリです。  
展示会の会期共有から、メンバー・ゲストを交えた日程調整、確定予定のカレンダー登録（Google Calendar / `.ics`）までを軽量に完結できます。

Cloudflare Workers + D1（SQLite）のフルマネージド構成で動作し、PC・スマートフォンの両方で快適に使えるモノクローム基調のシンプルな UI を目指して設計しています。

## 画面イメージ

> ※ 画面イメージは開発中のものです。デザインやレイアウトは今後変わる場合があります。

### PC

| カレンダー | 日程調整の作成 | 日程調整・集計と回答 |
| :---: | :---: | :---: |
| ![PC カレンダー](docs/screenshots/pc-calendar.png) | ![PC 日程調整の作成](docs/screenshots/pc-poll-new.png) | ![PC 日程調整の詳細](docs/screenshots/pc-poll-detail.png) |

### スマートフォン

| カレンダー | 日程調整の作成 | ゲスト回答（登録不要） |
| :---: | :---: | :---: |
| <img src="docs/screenshots/sp-calendar.png" alt="スマホ カレンダー" width="240" /> | <img src="docs/screenshots/sp-poll-new.png" alt="スマホ 日程調整の作成" width="240" /> | <img src="docs/screenshots/sp-guest.png" alt="スマホ ゲスト回答" width="240" /> |

## システム構成

![ShibaLab Schedule システム構成図](docs/architecture-overview.png)

## 主な機能

- **共有カレンダー（月表示・一覧表示）**
  - 確定予定・イベント／会期・調整候補・回答締切の 4 種別を色と形で区別して表示
  - 種別フィルタによる即時絞り込み、モバイル 1 画面表示と下部タブナビゲーション
  - 7日以上の会期を月の上部に集約し、混み合う日も確定時刻と締切を優先表示。複数日の予定は開始・終了日付きの帯で表示
- **イベント・展示情報の共有（AI 入力補助対応）**
  - 会期・会場・営業時間・休館日・料金・公式リンクの登録と「興味あり」集計
  - 公開 HTTPS の展示ページ URL から `HTMLRewriter`（JSON-LD / OGP / 本文）＋ Cloudflare Workers AI で下書きを自動抽出（空欄のみ反映・記載あり／推定ラベル・引用根拠表示・SSRF 対策）
  - イベント詳細から会期・営業時間を引き継いでそのまま訪問日の日程調整を作成可能
  - CLI（`scripts/schedule.mjs`）で1件ずつ、または JSON から一括で下書き URL を作成し、ブラウザで確認して保存
- **日程調整とゲスト回答**
  - カレンダーの日付タップによる 1 タップ候補追加、曜日・期間からの一括生成、日本語の自然文指定（「来週の平日夕方に2時間ずつ」など、ルール解析＋Workers AI 補完）による最大 30 候補の作成
  - 登録不要で回答できるゲスト用共有リンク（LINE・Discord でタイトル・候補・締切の OGP プレビュー表示対応、同一ブラウザでの再編集・メンバー向けログイン導線）
  - メンバー・ゲスト双方の `○ / △ / ×` 回答・集計・主催者による日程確定
- **確定予定と Google Calendar 連携**
  - 確定後の出欠管理（参加・不参加・未回答）
  - Google Calendar へのワンクリック追加、および更新・中止に追従する `.ics` 出力
  - 任意の Google Calendar 連携（個人 Gmail を含む普段使いの Google アカウントに対応・非機密の最小スコープ分離）：
    - `calendar.freebusy` による主催者の重複候補照合と、同意済み 3 人以上のメンバー空き人数集計（予定名は読み取らず、生の busy 区間は保存しない）
    - `calendar.app.created` によるアプリ専用カレンダー「ShibaLab Schedule」への確定・変更・中止・出欠の一方向 Outbox 自動同期
- **招待制アクセス制御**
  - 大学 Google アカウント（OpenID Connect + PKCE + `hd` ドメイン検証）によるログイン
  - 招待リンク発行によるメンバー追加と権限・利用停止管理（オーナー／管理者／メンバー）。管理画面は管理者だけが「設定 → サークル管理」から開ける
- **改善提案フォーム**
  - メンバーが改善点や不具合を投稿し、同じサークルの管理者だけが閲覧（180日後に自動削除）
- **Discord 連携（HTTP Interactions）**
  - 管理者がメンバー画面で発行する一回限りの連携コードと `/連携`（`/link`）で、Discord のチャンネルをサークルに紐付け
  - 連携したチャンネルで `/予定`（`/schedule`）を実行すると、今後30日の確定予定のタイトルと日時を本人にだけ表示

## 技術スタック

| レイヤー | 採用技術 |
| --- | --- |
| フロントエンド / SSR | React 19, React Router v8 (Framework Mode), TypeScript, CSS, Lucide Icons, FullCalendar |
| ランタイム / DB / AI | Cloudflare Workers, Cloudflare D1 (SQLite), Workers AI, HTMLRewriter, Static Assets, Cron Triggers |
| 認証 / 外部連携 | Google OpenID Connect (`jose`), Google Calendar API (`calendar.freebusy` / `calendar.app.created`), 任意で OpenAI Responses API 切替可 |
| セキュリティ | AES-256-GCM トークン暗号化, Cloudflare Turnstile, Workers Rate Limiting, CSRF / Origin / SSRF 検証 |
| バリデーション / 日時 | Zod, Luxon (`Asia/Tokyo`) |
| テスト / CI | Vitest, Miniflare (D1 統合テスト), Playwright (E2E), GitHub Actions |

## ディレクトリ構成

| パス | 役割 |
| --- | --- |
| `app/` | 画面コンポーネント、ルート（`loader` / `action`）、サーバー側ロジック、スタイル |
| `workers/` | Cloudflare Workers エントリーポイント・Cron 定期処理（Outbox 同期回収、期限切れセッション／下書き／ゲスト回答削除） |
| `db/migrations/` | D1 用 SQL マイグレーション |
| `public/` | 静的アセット・レスポンスヘッダー（`_headers`）・Web App Manifest |
| `tests/` | 単体テスト、Miniflare による D1 統合テスト、Playwright E2E テスト |
| `scripts/` | ステージング／本番向けビルドおよびリリース前検証スクリプト |
| `docs/` | 仕様書、システム構成図、運用手順、スケーリング設計 |

## ローカル開発・セットアップ

### 前提環境

- Node.js 24（`>=22.22.0`）
- pnpm `10.34.9`

pnpm が未導入の場合は、`package.json` の `packageManager` に合わせて次のいずれかで導入してください。

```sh
# 推奨（CI と同じ方法）
npm install --global pnpm@10.34.9
pnpm --version
```

Corepack を使う場合は `corepack enable`（Node.js 25 以降では事前に `npm install --global corepack` が必要）、グローバル導入せずに実行する場合は `npx pnpm@10.34.9 <command>` も利用できます。

### 1. 依存関係のインストール

```sh
pnpm install --frozen-lockfile
```

### 2. 環境変数の設定

`.dev.vars.example` を `.dev.vars` にコピーし、Google OAuth クライアント情報などを設定します。

```sh
cp .dev.vars.example .dev.vars
```

| 変数名 | 説明 |
| --- | --- |
| `APP_ORIGIN` | アプリのオリジン（ローカル例：`http://127.0.0.1:5173`） |
| `ALLOWED_GOOGLE_HOSTED_DOMAINS` | 許可する Google Workspace ドメイン（例：`shibaura-it.ac.jp`） |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | ログイン用 Google OAuth 2.0 クライアント情報（コールバック URL：`<APP_ORIGIN>/auth/google/callback`） |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile のキー（ローカル開発時は `.dev.vars.example` のテスト用キーを利用可能） |
| `GOOGLE_CALENDAR_CLIENT_ID` / `GOOGLE_CALENDAR_CLIENT_SECRET`（任意） | Google Calendar 連携用 OAuth クライアント（ログイン用とは別プロジェクト推奨、コールバック URL：`<APP_ORIGIN>/auth/google-calendar/callback`） |
| `CALENDAR_TOKEN_KEY`（任意） | Google Calendar の refresh token 暗号化用 32 バイト鍵（base64） |
| `AI_PROVIDER` / `AI_MODEL` / `OPENAI_API_KEY`（任意） | 既定は Cloudflare Workers AI（`env.AI`）。`AI_PROVIDER=openai` と `OPENAI_API_KEY` を設定すると OpenAI Responses API（`store: false`）へ切替可 |
| `EVENT_IMPORT_ALLOWLIST`（任意） | URL 取り込み対象を特定ドメインに限定したい場合のカンマ区切りホスト一覧（未設定時は公開 HTTPS サイト全般を SSRF 検証付きで許可） |
| `DISCORD_PUBLIC_KEY`（任意） | Discord アプリの Public Key。設定すると `/api/v1/webhooks/discord` が有効になる |
| `DISCORD_APPLICATION_ID` / `DISCORD_BOT_TOKEN`（任意） | スラッシュコマンド登録（`pnpm discord:commands`）用。Worker は使わない |

### 3. ローカル D1 のマイグレーションと起動

```sh
pnpm db:migrate:local
pnpm dev
```

起動後、`http://127.0.0.1:5173` でアクセスできます。初回オーナーの登録手順は [Cloudflare 版のリリースと運用](docs/operations.md#初回オーナー) を参照してください。

`APP_ENV=development`（`wrangler.jsonc` の既定値）かつ `.dev.vars` に `ALLOWED_GOOGLE_HOSTED_DOMAINS` が設定されている場合、ログイン画面に「開発用ログイン（ローカル専用）」が表示されます。Google OAuth を設定しなくても、固定のローカル開発者として `ALLOWED_GOOGLE_HOSTED_DOMAINS` の先頭ドメインでログインし、ローカル用サークル「ShibaLab（ローカル）」のオーナーになります（ローカルの所属状態などを初期化したい場合は `.wrangler/state` を削除して再マイグレーションしてください）。staging・production では表示されず、直接送信しても 404 になります。

## 予定が多い月の表示と改善提案

月表示では、会期が7日以上のイベントを月の上部にまとめる。スマホでは常に、PC では4件以上なら初期状態で折りたたむ。見出しを開くと全件を確認できる。PC は日ごとに最大3件を表示し、その日最初の確定予定と締切を優先する。「ほか○件」で省略された予定を開ける。日付を選ぶと「予定・締切」と「イベント・会期」に分けて表示する。絞り込みは「すべて表示」で解除できる。

「設定」→「改善提案・不具合を送る」から投稿できる。試用中は PC のプロフィールの上、スマホの名前の左にある「改善提案」からも開ける。投稿にはサークル内の表示名が付き、同じサークルの owner/admin だけがこの画面で読める。投稿は1人あたり1時間に5件まで、各2,000文字まで。外部通知や AI への転送は行わない。180日経過後に定期処理で削除する。更新時は Worker の切り替え前に D1 の `0003_feedback.sql` まで適用する。

## イベント下書き CLI

Node.js 22.22 以上で依存関係をインストールし、プロジェクト直下で実行する。URL は対象サークルのカレンダーを開いたときのものに置き換える。

```sh
node scripts/schedule.mjs draft "https://example.com/c/CIRCLE_ID" --title "冬の展示" --start 2027-01-10 --end 2027-01-24 --venue "展示室" --open 10:00 --close 18:00 --deadline 2027-01-08T17:00
node scripts/schedule.mjs batch "https://example.com/c/CIRCLE_ID" events.json
```

`batch` は以下のような UTF-8 の JSON 配列を読み、1件につき1行の URL を出力する。ファイル名を `-` にすると標準入力から読める。

```json
[
  { "title": "冬の展示", "start": "2027-01-10", "end": "2027-01-24" },
  { "title": "制作会", "start": "2027-01-12", "kind": "other", "venue": "部室" }
]
```

日付・時刻は日本時間。最終日を含み、終了日の省略時は単日になる。種類は既定で `exhibition`。出力した URL をログイン済みのブラウザで開き、登録内容を確認して「保存」を押す。ログイン画面に移動した場合はログイン後に元の URL を開き直す。CLI は通信せず、下書きを URL のフラグメントに含める。履歴や共有したリンクには入力内容が残るので取り扱いに注意する。

## Discord 連携

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリを作り、Public Key・Application ID・Bot Token を `.dev.vars`（staging・production では Workers の Secrets）に設定する。
2. Interactions Endpoint URL に `<APP_ORIGIN>/api/v1/webhooks/discord` を登録する。Discord から届く必要があるため、公開環境（staging など）で設定する。
3. `pnpm discord:commands` でコマンドを登録する。全サーバーへの反映には時間がかかるため、試すときは `pnpm discord:commands --guild <サーバーID>` でそのサーバーにだけ登録する。登録はアプリのコマンド一覧を丸ごと上書き（`PUT`）するため、このプロジェクト専用の Discord アプリを使う（既存のコマンドは消える）。
4. OAuth2 の URL Generator で `applications.commands` スコープを選んだ招待 URL からサーバーに追加する。Bot 権限と Message Content Intent は不要。
5. サークルの管理者が「設定 → サークル管理」のメンバー画面で連携コードを発行し、「サーバー管理」権限を持つ人が連携したいチャンネルで `/連携` にコードを入力する。コードの有効期限は15分で、1回だけ使える。解除はメンバー画面から行う。

Webhook は署名（Ed25519）と5分以内のタイムスタンプを検証し、interaction ID で重複を排除する。返信はすべて実行した人にだけ表示し、メンションを無効にする。Discord ID やサーバーへの参加を Web の所属としては扱わない。連携したチャンネルでは誰でも `/予定` を実行できるが、表示するのは確定予定のタイトルと日時、サークル名、Web のカレンダーへのリンクだけで、メンバー名・回答・調整中の企画は含めない。更新時は Worker の切り替え前に D1 の `0004_discord.sql` まで適用する。

## テスト・検証

```sh
# 型生成・TypeScript 型チェック
pnpm typecheck

# 単体テスト + Miniflare D1 統合テスト
pnpm test

# Playwright E2E テスト（初回のみブラウザ導入が必要）
pnpm exec playwright install chromium
pnpm test:e2e

# ステージング／本番向けビルド & Wrangler ドライラン検証
pnpm release:check staging
pnpm release:check production
```

D1 統合テスト・E2E テストは本番と同一の SQL マイグレーションをローカル Miniflare 上の D1 に適用して実行され、Google OAuth・Turnstile はテスト用フィクスチャで再現されます（外部キー未設定でもそのまま実行できます）。

## セキュリティ・プライバシー設計

- **認証・認可**：Google OIDC（PKCE + `nonce` + `hd` ドメイン検証）で本人確認し、サークル内部へのアクセスは D1 の所属状態（`active`）とロールで制御します。
- **トークン管理**：セッショントークン・招待リンク・ゲスト共有リンク・ゲスト編集 Cookie はすべて SHA-256 ハッシュ化して D1 に保存します。Google Calendar の refresh token は Web Crypto の AES-256-GCM（行ごとの AAD 付き）で暗号化し、鍵は Workers Secrets に分離します。
- **ゲスト回答保護**：Cloudflare Turnstile、接続元 IP・リンク単位の Rate Limiting、CSRF・Origin 検証、および動的応答への `private, no-store` / `no-referrer` 付与を行います。
- **AI・URL 取り込み保護**：`global_fetch_strictly_public`、プライベート IP・自オリジン・非 HTTPS 拒否、DoH 公開 IP 確認、リダイレクト再検証、512 KB 上限で SSRF を防ぎ、引用照合できない AI 出力は「推定・要確認」として区別します。個人データ（氏名・メール・トークン等）は AI に送信しません。
- **自動保持期限管理**：Cron Triggers により Outbox ジョブの再試行回収、期限切れセッション・下書き・空きフラグ、および開催後 90 日を過ぎたゲスト回答を自動削除します。

## ドキュメント

- [現行仕様 v0.9](docs/specification.md)
- [技術・システム構成図](docs/architecture.md)
- [Cloudflare 版のリリースと運用](docs/operations.md)
- [Cloudflare への移行設計](docs/cloudflare-transition.md)
- [無料枠での開始と将来拡張の設計方針](docs/free-tier-and-scaling.md)
