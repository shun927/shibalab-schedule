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
- **イベント・展示情報の共有**
  - 会期・会場・営業時間・休館日・料金・公式リンクの登録と「興味あり」集計
  - イベント詳細から会期・営業時間を引き継いでそのまま訪問日の日程調整を作成可能
- **日程調整とゲスト回答**
  - カレンダーの日付タップによる 1 タップ候補追加、曜日・期間からの一括生成（最大 30 候補）
  - 登録不要で回答できるゲスト用共有リンク（LINE・Discord でタイトル・候補・締切の OGP プレビュー表示対応）
  - メンバー・ゲスト双方の `○ / △ / ×` 回答・集計・主催者による日程確定
- **確定予定とカレンダー連携**
  - 確定後の出欠管理（参加・不参加・未回答）
  - Google Calendar へのワンクリック追加、および更新・中止に追従する `.ics` 出力
- **招待制アクセス制御**
  - 大学 Google アカウント（OpenID Connect + PKCE + `hd` ドメイン検証）によるログイン
  - 招待リンク発行と管理者承認によるメンバー管理（オーナー／管理者／メンバー）

## 技術スタック

| レイヤー | 採用技術 |
| --- | --- |
| フロントエンド / SSR | React 19, React Router v8 (Framework Mode), TypeScript, CSS, Lucide Icons, FullCalendar |
| ランタイム / DB | Cloudflare Workers, Cloudflare D1 (SQLite), Static Assets, Cron Triggers |
| 認証 / セキュリティ | Google OpenID Connect (`jose`), Cloudflare Turnstile, Workers Rate Limiting, CSRF / Origin 検証 |
| バリデーション / 日時 | Zod, Luxon (`Asia/Tokyo`) |
| テスト / CI | Vitest, Miniflare (D1 統合テスト), Playwright (E2E), GitHub Actions |

## ディレクトリ構成

| パス | 役割 |
| --- | --- |
| `app/` | 画面コンポーネント、ルート（`loader` / `action`）、サーバー側ロジック、スタイル |
| `workers/` | Cloudflare Workers エントリーポイント・Cron 定期処理（期限切れセッション／ゲスト回答削除） |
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
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth 2.0 クライアント情報（コールバック URL：`<APP_ORIGIN>/auth/google/callback`） |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile のキー（ローカル開発時は `.dev.vars.example` のテスト用キーを利用可能） |

### 3. ローカル D1 のマイグレーションと起動

```sh
pnpm db:migrate:local
pnpm dev
```

起動後、`http://127.0.0.1:5173` でアクセスできます。初回オーナーの登録手順は [Cloudflare 版のリリースと運用](docs/operations.md#初回オーナー) を参照してください。

`APP_ENV=development`（`wrangler.jsonc` の既定値）かつ `.dev.vars` に `ALLOWED_GOOGLE_HOSTED_DOMAINS` が設定されている場合、ログイン画面に「開発用ログイン（ローカル専用）」が表示されます。Google OAuth を設定しなくても、固定のローカル開発者として `ALLOWED_GOOGLE_HOSTED_DOMAINS` の先頭ドメインでログインし、ローカル用サークル「ShibaLab（ローカル）」のオーナーになります（ローカルの所属状態などを初期化したい場合は `.wrangler/state` を削除して再マイグレーションしてください）。staging・production では表示されず、直接送信しても 404 になります。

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
- **トークン管理**：セッショントークン・招待リンク・ゲスト共有リンク・ゲスト編集 Cookie はすべて SHA-256 ハッシュ化して D1 に保存します。
- **ゲスト回答保護**：Cloudflare Turnstile、接続元 IP・リンク単位の Rate Limiting、CSRF・Origin 検証、および動的応答への `private, no-store` / `no-referrer` 付与を行います。
- **自動保持期限管理**：Cron Triggers により期限切れセッションと開催後 90 日を過ぎたゲスト回答を自動削除します。

## ドキュメント

- [現行仕様 v0.9](docs/specification.md)
- [技術・システム構成図](docs/architecture.md)
- [Cloudflare 版のリリースと運用](docs/operations.md)
- [Cloudflare への移行設計](docs/cloudflare-transition.md)
- [無料枠での開始と将来拡張の設計方針](docs/free-tier-and-scaling.md)
