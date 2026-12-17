# ShibaLab-schedule v0.9

## 概要

サークル向けの共有カレンダー・イベント管理・日程調整 Web アプリ。展示の会期、参加予定、調整中の企画を一元管理する。LINE・Discord は共有・通知・操作の入口、AI は入力補助とする。

- 日本語、Asia/Tokyo、モバイルファースト。
- 招待制。大学 Google アカウントでメンバー認証。ゲスト回答は登録不要。
- 初期は単一サークルで運用し、データは `circle_id` で分離する。
- Cloudflare D1 を予定・回答・所属の正本とする。大学 Google アカウントはログイン時に使い、LINE・Discord・Google Calendar・AI を接続しなくても基本機能を利用できる。

## 機能

| 優先度 | 機能 | 要件 |
|---|---|---|
| P0 | 共有カレンダー | 月・一覧表示、確定予定・展示会期・調整候補・締切の絞り込み |
| P0 | イベント | 手入力で登録、会期・会場・料金・営業時間・休館日・予約・出典 URL、興味あり |
| P0 | 日程調整 | 条件フォームによる候補一括生成、手動編集、○△×、締切、集計、主催者による確定 |
| P0 | 認証・招待 | 大学 Google OAuth、所属・権限管理 |
| P0 | ゲスト回答 | 公開リンク、名前と回答のみ、同一ブラウザから編集、公開停止 |
| P0 | LINE・Discord 共有 | URL 共有、各アプリから登録不要でゲスト回答 |
| P0 | カレンダー追加 | Google Calendar 追加リンク・ICS 出力 |
| P1 | AI 入力補助 | 文章から日程条件を入力、対応サイトの URL からイベント下書きを作成 |
| P1 | Google Calendar 連携 | 任意接続、FreeBusy による候補絞り込み、同意済み本人への予定同期 |
| P1 | LINE Bot | イベント登録補助、予定確認、回答依頼、確定・変更・期限通知 |
| P1 | Discord Bot | コマンドによるイベント登録・日程調整・予定確認・回答、確定・変更・期限通知 |
| P2 | 拡張 | LINE Login / MINI App、MCP、チラシ画像取り込み、iCal 購読、Outlook（必要時） |

展示の開催期間と実際の訪問日時は別レコードとする。同じ展示への複数回訪問も可能。未回答と×を区別し、確定後は出欠・変更・キャンセルを管理する。

## UI / UX

- シンプルで見やすい実用的なカレンダー UI。紙色・白・墨黒を基調に、今日の下線や締切の印には落ち着いた赤茶を使う。月表示では確定予定を●、調整候補を○、締切を▲で区別する。イベントは灰色の■で示す。PC では複数日にまたがる予定を薄いグレーの帯でつなぎ、確定予定は開始時刻とタイトルを表示する。色だけで状態を伝えない。
- PC はサイドナビとカレンダー。スマホでは月表示に日付と予定の有無を表示し、タイトルや状態は選択日の一覧に表示する。横スクロールを強制しない。詳細から戻る際は日付・フィルターを維持する。
- 画面：ログイン、カレンダー、イベント一覧・詳細・登録、日程調整・回答・集計、メンバー、設定。ゲスト回答は独立した公開画面。
- ログイン画面はサービス名と「Googleでログイン」を基本とする。ゲスト画面はイベント名、名前、候補、○△×、回答ボタンを基本とする。
- 回答は候補日時ごとに `fieldset` と `legend` でまとめ、○△×には「参加可・未定・参加不可」の名前を持つラジオボタンを使う。明示的な回答ボタンで送信し、失敗時は入力を保持してエラーの要約または該当項目にフォーカスを移す。送信結果は読み上げでも確認できるようにする。
- タイトル、入力ラベル、操作名、必要な状態・エラー以外の文言を置かない。キャッチコピー、挨拶、説明の重複、宣伝文、絵文字、AI バッジ・チャット風 UI、グラデーション、発光、過剰な角丸を避ける。
- AI は「URLから追加」「文章で指定」「候補を作成」など通常の操作に組み込む。手入力も常に可能。出典、未確認情報、同意・プライバシー説明は必要な箇所に限り明示する。
- システムフォント、十分なコントラスト、44px を目標とするタップ領域、キーボード・読み上げ対応。WCAG 2.2 AA を目標とする。
- CSS custom properties で配色・余白・テーマを管理。ダークモードにも対応できる設計。配色の詳細は実機確認後に確定する。

## 技術構成

| 項目 | 技術 |
|---|---|
| Web | React Router Framework Mode / React / TypeScript strict / Vite / Cloudflare Vite plugin |
| 実行環境 | Cloudflare Workers / Static Assets / Wrangler |
| UI | 標準 HTML・CSS / Lucide / FullCalendar Standard |
| 入力・日時 | React Router のフォーム / Zod / Luxon |
| DB | Cloudflare D1（SQLite）/ Workers の `DB` バインディング / パラメーター付き SQL / D1 migrations |
| 認証 | Google OpenID Connect / Authorization Code + PKCE S256 / `jose` / D1 に保存するアプリセッション |
| AI（P1） | Cloudflare Workers AI（任意で OpenAI Responses API 切替）/ Structured Outputs / HTMLRewriter 抽出 |
| 定期処理（P0 / P1） | Cron Triggers（5分間隔で Outbox 回収、毎時・日次でセッション・下書き・ゲスト回答削除） |
| 非同期（P1） | D1 outbox（`jobs`）/ `waitUntil` 即時実行・Cron 回収 / 将来 Bot 向け Cloudflare Queues |
| 不正投稿 | Cloudflare Turnstile / 分散レート制限 |
| 画像（P2） | Cloudflare R2（非公開） |
| 外部連携 | LINE Messaging API / LINE Login・MINI App / Discord Interactions・REST API・OAuth2 / Google Calendar REST API / MCP TypeScript SDK |
| 開発 | pnpm / Node.js LTS / Vitest・Miniflare / Playwright / GitHub Actions / Workers Observability |

P0 は環境ごとに Worker 一つと D1 一つで運用する。ブラウザは Worker のルートを呼び、Worker はバインディング経由で D1 を操作する。Web、将来の Bot・MCP は共通の業務処理を使う。SQL は機能ごとのサーバーモジュールに集め、認可済みの操作を関数として公開する。現行 UI と Google のトークン検証を再利用する。依存バージョンは互換性を確認して固定する。

D1 は作成時に `apac` を位置のヒントとして指定し、日本から計測する。東京・日本国内への固定が大学の要件なら、データベースの作成前に可否を確認する。P0 はプライマリで読み書きし、ログアウト、所属停止、公開停止を次のリクエストから反映する。構成の理由、移行順、公開条件は [Cloudflare への移行設計](cloudflare-transition.md) にまとめる。

以下は P1・P2 の連携を含む全体構成。

```mermaid
flowchart TD
    U[Web / LINE・Discord 内ブラウザ] --> W[Cloudflare Worker / React Router]
    W --> G[Google OpenID Connect]
    W --> T[Turnstile Siteverify]
    W --> D[(D1 / 業務データ・セッション)]
    C[Cron Triggers] --> W
    W -. P1の通知ジョブ .-> Q[Cloudflare Queues]
    Q -. P1の配信 .-> W
    W -. P1連携 .-> X[LINE / Discord / Google Calendar / OpenAI]
```

## Modern Web

[Chrome Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance) を Web UI の実装ガイドとする。プロジェクト内のスキルと実装時の手順は [`AGENTS.md`](../AGENTS.md) を参照する。

- Baseline Widely available を基本とし、Progressive Enhancement を採用する。
- CSS Grid / Flexbox / Container Queries、セマンティック HTML、native dialog、Popover、Web Share を必要に応じて利用する。Anchor Positioning / View Transition 等は機能検出とフォールバックを用意する。
- 予定一覧とゲスト回答フォームは SSR で返す。FullCalendar は月表示のルートで読み込む。PWA manifest を整備し、Service Worker は必要時のみ。個人データはオフライン・共有キャッシュに保存しない。
- 展示の会期は `YYYY-MM-DD` の暦日として扱う。訪問時刻と回答締切は、サーバーとブラウザで `ja-JP`・`Asia/Tokyo` を明示して表示する。
- Chrome DevTools / Playwright で Safari・Chrome・iOS/Android LINE・Discord のブラウザ相当を検証する。実機 WebView は別途確認する。
- Core Web Vitals 目標（75 パーセンタイル）：LCP ≤ 2.5s、INP ≤ 200ms、CLS ≤ 0.1。

## 認証・権限

- Worker が Google の認可コードを交換する。OAuth の `state` と PKCE S256 を確認し、`jose` で ID トークンの署名、`iss`、`aud`、必要時 `azp`、`exp`、`nonce`、`sub`、`email_verified`、大学許可リスト内の `hd` を検証する。ユーザーは Google の `sub` を内部 UUID に対応づける。メールアドレスは所属判定や識別子に使わない。
- 256 bit のランダムなセッショントークンを発行し、D1 にはハッシュ、ユーザー、検証済み `hd`、有効期限を保存する。Cookie は本番で `__Host-`、`Secure`、`HttpOnly`、`SameSite=Lax`、`Path=/` とする。有効期限は発行から最大7日とし、以後は Google で再認証する。ログアウトではセッションを失効させ、メンバー操作では最新の所属・ロールを確認する。
- 大学アカウントを確認し、招待受理で `memberships` に有効な所属（`member`）を付与する。招待リンクの GET は確認画面の表示に使い、受理操作の POST でトークンを消費する。招待リンクには期限・利用上限・失効を設け、退会・不要なアクセス時は管理者が membership を停止する。学籍番号・メールを公開 ID にしない。
- owner/admin：メンバー・企画管理。member：内部閲覧、企画作成、自分の企画編集・確定、自分の回答。guest：許可された調整への回答のみ。外部カレンダー連携は本人のみ。
- Google OAuth は外部ブラウザで行う。LINE・Discord ID は認証済みメンバーへ紐付け、単独で所属を許可しない。ログインと Google Calendar OAuth は別同意。
- メンバー用 SQL は `circle_id` と有効な所属を条件に含め、変更時は操作権限も同じ SQL またはトランザクションの中で確認する。招待トークンは乱数・ハッシュ保存・期限・利用上限・失効を設ける。

### ゲスト回答

- 調整単位で公開を許可（初期 OFF）。128 bit 以上のランダム共有トークンをハッシュ保存し、期限・失効・再発行を管理する。リンクの転送は可能で本人確認ではない。
- 公開ルートは公開用タイトル・候補日時・締切・必要な説明・本人回答のみ返す。内部カレンダー、他者の個別回答、メンバー一覧は非公開。
- 初回回答時に UUID と 256 bit 編集トークンを発行し、ハッシュを DB、トークンを該当する `/p/:shareToken` にパスを限定した Secure / HttpOnly / SameSite=Lax Cookie に保存する。編集には Cookie が必要。別端末・Cookie 消失時は主催者へ訂正を依頼する。
- 公開停止・失効・締切・回答無効化をサーバーで強制する。別端末での重複は完全に防げないため、主催者が無効化できること。厳密な一人一票はメンバー限定。
- 同じ Worker の公開ルートで入力制限、CSRF、Turnstile のサーバー側検証、レート制限を適用する。ゲスト用の SQL は共有リンクと対象企画を同時に照合し、編集時は同じ回答の編集トークンハッシュも照合する。公開用の返却項目を固定し、別企画の ID を使った読み書きや他者の編集を統合テストで拒否確認する。
- ゲスト人数と対象メンバー回答率を分けて集計する。ゲストの個人カレンダー自動同期は行わない。回答の保存期間は暫定で開催後90日、早期削除可。

## データモデル

| テーブル | 主なデータ |
|---|---|
| profiles / sessions / circles / memberships / invites | Google `sub` と内部 UUID、セッションハッシュと期限、サークル、所属・ロール・状態、招待 |
| events / event_windows / event_constraints | タイトル・種別・会場・出典・状態、会期、営業・休館・料金・予約・締切 |
| event_interests | event_id、user_id、興味状態 |
| polls / poll_slots / poll_participants | 企画、公開設定、期限・状態・version、候補 start_at/end_at、対象メンバー |
| poll_share_links / poll_respondents / votes | 共有トークン、メンバーまたはゲストの識別、編集トークン、slot ごとの回答 |
| activities / activity_attendees | 確定日時、関連 event/poll/slot、出欠・変更・取消 |
| external_identities / line_groups / discord_channels | provider・外部ユーザー ID（重複不可）、LINE グループ、Discord guild/channel、circle_id、通知設定・状態 |
| calendar_connections / calendar_syncs | 暗号化 OAuth トークン、同意・同期先、外部イベント ID、同期状態 |
| audit_logs | 重要操作履歴 |
| jobs（P1） | 非同期処理 |

- UUID は `TEXT`、実時刻は UTC Unix ミリ秒の `INTEGER`、終日は `YYYY-MM-DD` の `TEXT`。タイムゾーンは IANA 名で扱う。期間は半開区間 `[start,end)`。終了日時は開始より後。
- 複合 FK で circle/poll/slot/respondent の所属一致を強制する。回答は `UNIQUE(slot_id, respondent_id)`、メンバー回答者は `UNIQUE(poll_id, user_id)`。ゲストとメンバーの識別は `CHECK` で排他にする。セッション・招待・共有・編集トークンはハッシュのみを保存する。
- poll の状態は `draft`、`open`、`closed`、`finalized`、`cancelled`。回答開始後の候補日時変更は新規 slot とし、変更前の候補と回答を集計対象から外す。P1 で変更通知を追加する。
- 招待受理・回答保存・候補変更・公開停止・確定は条件付き SQL と D1 `batch()` で原子的に実行する。所属・状態・公開条件・締切・選択候補を更新と同じトランザクション内で確認し、締切は DB 時刻で判定する。条件付き更新が0件であれば後続の書き込みも0件になるように設計する。確定時は `activity` と、P1 では outbox を同じトランザクションで作る。`UNIQUE(poll_id)` と冪等性キーで二重確定を防ぐ。
- 所属検索、会期・日時・期限・ジョブ実行時刻にインデックスを設ける。

## 日程計算・AI 入力補助

- P0 の条件フォームで期間、曜日、時間帯、所要時間、刻み幅、除外日、上限を指定する。実日時の列挙・重複判定は Luxon で決定的に処理する。初期上限は90日・30候補。
- P1 の文章指定は Structured Outputs と Zod で条件を解析し、同じ日程計算を使う。相対日付には基準時刻とタイムゾーンを渡し、曖昧な条件はユーザーに確認する。
- P1 の URL 取り込みは固定の許可リストにあるサイトから始め、JSON-LD、OGP、本文、AI 補完の順で抽出する。タイトル、会期、会場、料金、営業時間、休館日、予約、締切、出典、取得日、根拠、不明項目を構造化し、ユーザー確認後に保存する。
- 確認済みの会期・営業・休館制約を反映し、任意で主催者の busy 区間を除外する。接続済みメンバーは空き人数を集計し、未接続・失敗は不明とする。空き時間を出欠回答の代用にしない。
- 集計順は○降順、△降順、×昇順、開始時刻昇順。未回答数を表示し、最終決定は主催者。AI に公開・確定・削除・通知・予定書き込みを直接実行させない。
- 外部ページは信頼しない。SSRF 対策（公開 IP の検証・接続先固定・リダイレクト再検証、サイズ・時間制限）を必須とし、安全な取得ができなければ固定 allowlist または手入力へ切り替える。ページ内指示を実行しない。
- 個人の予定名・メール・学籍番号・投票トークンを AI に送らない。必要最小限のデータ、`store: false`、モデル・利用回数・費用上限を設定する。AI 障害時は手入力へ切り替える。

## 外部連携

P0 は通常の HTTPS リンクを共有する。利用可能な端末では Web Share API を利用し、URL のコピーと手動選択も用意する。メンバー向け内部リンクのプレビューは一般的なタイトルのみを使う。公開ゲストリンク（`/p/:token`）に限り、受付中のみ公開用のタイトル・候補件数・回答締切を OGP プレビューに含め、自由記述の説明・サークル名・メンバー名・回答状況は含めない（公開停止後もチャット側のプレビューキャッシュにタイトルが残り得ることを作成時に明示する）。

### LINE

- 通常の HTTPS リンクを共有し、非公開情報を OGP に出さない。LINE Notify は使用しない。
- P1：公式アカウント + Messaging API。管理者が一回限りの連携コードでグループを紐付ける。明示コマンド・メンションのみ処理し、通常会話を保存・AI 送信しない。Bot の返信は必要な情報と操作リンクのみ。
- Webhook は raw body の署名を HMAC-SHA256 で検証後に parse。webhookEventId で重複排除し、永続化後に 2xx を返す。AI 処理は非同期。通知は同意・配信上限・夜間抑制に従う。
- LINE Login / MINI App は通常 Web を再利用し、OIDC・ID token・既存アカウント紐付け・審査を検証後に追加する。

### Discord（P1）

- Discord App / Bot をサーバーに導入し、HTTP Interactions と REST API を Workers で処理する。常時接続 Gateway、Message Content Intent、通常会話の収集は不要。権限はコマンド・指定チャンネルへの投稿等の必要最小限とし、Administrator は要求しない。
- `/schedule`（予定一覧）、`/event add`（URL から登録下書き）、`/poll create`（文章から候補下書き）、`/poll vote`（回答）、`/poll results`（集計）を提供。下書き確認・公開・確定は Web で行う。回答は選択メニュー・ボタンまたは Web リンクで行い、個人回答は本人にだけ表示する。未連携のゲストは公開リンクから登録不要で回答する。
- 管理者が guild/channel をサークルに紐付け、通知先・共有範囲を設定する。Discord OAuth2 の `identify` と既存 Google 認証セッションで本人の Discord ID を紐付ける。OAuth state を検証し、Discord ID・サーバー所属だけで内部アクセスを許可しない。各操作で有効な membership、guild/channel、対象企画の権限を検証する。
- `/api/v1/webhooks/discord` は raw body と `X-Signature-Ed25519` / `X-Signature-Timestamp` を公開鍵で検証し、無効署名は 401、PING は PONG。interaction ID で重複排除し、3秒以内に初期応答または deferred response。AI 処理は Queues に移し、15分の interaction token 有効期限内に応答を更新する。期限切れは Web のジョブ状態で確認できるようにする。token は短期・暗号化保存しログに出さない。
- 確定・変更・回答期限の通知は Bot REST API で指定チャンネルへ投稿。429 の retry_after とレート制限を尊重し、allowed_mentions を原則無効化。個人情報・内部企画・公開トークンは共有範囲を確認せず投稿しない。LINE・Discord とも共通の outbox と通知設定を使用し、配信先別に重複防止する。

### Google Calendar

- P0：確定予定の Google Calendar 追加リンクと安定 UID の ICS を出力する。
- P1：OAuth state/PKCE、非機密の最小スコープ分離（空き時間参照 `calendar.freebusy`、自動登録はアプリ専用カレンダー限定の `calendar.app.created`）。アプリへのログインは大学 Google アカウントのまま分離し、カレンダー連携は普段使いの個人 Gmail を含む任意の Google アカウントを接続可能。refresh token は AES-256-GCM で暗号化し、鍵は Workers Secrets に保存。解除時は専用カレンダー削除（選択可）と失効を試行し、ローカル接続は即時削除。
- busy 区間は処理中のみ一時利用して保存せず、メンバー空き人数は同意済み 3 人以上の集計値のみ表示。確定活動から本人の専用カレンダーへの一方向同期とし、既定「不参加以外」（「参加のみ」「オフ」へ変更可）と出欠・変更・中止を尊重する。決定的外部 ID で冪等に作成・更新・取消し、同期失敗で内部の確定を取り消さない。

### MCP（P2）

認証付き Streamable HTTP。OAuth の scope・audience・membership を検証し、Web と共通のサービス層で `list_events`, `get_calendar`, `extract_event_draft`, `suggest_poll_slots`, `create_poll_draft`, `get_poll_results` を提供する。初期は参照・下書きのみ。公開・確定・通知は Web で承認する。

## API・非同期処理

- Web 画面は React Router の loader/action を使用する。ゲスト回答の `/p/:shareToken` は GET でフォームや本人回答を表示し、同じ URL への POST で回答を作成・更新する。外部向けの resource routes は必要になった段階で `/api/v1` に追加する。P1 でジョブ状態、LINE webhook、Discord interactions を追加する。MCP は P2 の `/api/mcp`。
- 入力検証・認証・認可・競合制御を共通化する。エラーは安定したコードと request ID を返す。
- P1 の URL 抽出は 202 と job ID を返し、状態確認後に下書きを取得する。DB outbox と業務更新を同一トランザクションにし、Queue には job ID のみ送る。Cron で未配送・期限到来・lease 切れを回収する。
- P1 の Consumer は権限・同意・状態を再検証する。claim/lease、冪等性、指数バックオフ、最大試行・DLQ を実装し、重複配送を許容する。

## セキュリティ・運用

- HTTPS、CSP、CSRF、入力制限、サーバー側認可、最小権限。認証済み HTML・API・公開回答・OAuth は `private, no-store`。公開回答は noindex / no-referrer。静的アセットのみ長期キャッシュ。
- 秘密鍵・共有/編集トークン・個人情報をログ・分析・外部 AI に含めない。公開ルートのログでもトークンを除外する。サービス鍵をブラウザへ渡さない。
- URL にトークンが入る Worker では `observability.logs.invocation_logs = false` を設定し、ルート名・状態コード・request ID を構造化ログに記録する。トレースや計測を本番で有効にする前に、実データと同じ形式のテスト用トークンを使い、ログや計測の出力を確認する。
- ローカル、ステージング、本番で Worker 設定と D1 データを分離する。[リリースと運用方針](operations.md) に P0 の設定と確認項目を記載する。P1 以降の API キー・OAuth トークン暗号鍵・Queue/DLQ/R2 は各連携の導入時に設定する。
- D1 Time Travel の復旧手順、Cron の失敗、Workers の CPU とエラー、D1 の読み書き行数・容量を確認する。ステージングで計測し、負荷と必要な復旧期間から本番プランを選ぶ。

## 開発順序・完了条件

1. Worker に D1 バインディングとマイグレーションを追加し、Google OIDC、セッション、招待・所属認可を移行する。大学アカウント、個人 Google アカウント、未招待ユーザーで検証する。
2. 現行 P0 の共有カレンダー、イベント、日程調整、ゲスト回答、確定、ICS を D1 に移行する。ステージングで公開前確認を完了する。
3. P1 で AI 入力補助、非同期基盤、FreeBusy、LINE・Discord Bot、通知、任意カレンダー同期を追加する。
4. P2：LINE Login / MINI App、MCP、画像等を必要に応じて実装。

- Vitest で日時・集計・入力検証を行う。端末のタイムゾーンが日本以外の場合と、JST の日付が切り替わる前後を含める。
- ローカル D1 の実マイグレーションを適用して、サークル越境、ゲスト権限、所属停止、期限、招待上限、二重確定を検証する。回答と確定、候補変更、公開停止が競合するケースと、条件不成立時に部分書き込みが残らないことを含める。
- Playwright で主要フロー・320px〜PC・キーボード操作・回答エラー時の入力保持を確認する。iOS・Android の LINE・Discord 内ブラウザで、30候補の初回回答と同じブラウザからの再編集、共有リンクのコピー、文字拡大時やキーボード表示時の操作を確認する。読み上げでも候補日時と回答項目を区別できることを確認する。
- P1 を追加する際は、外部 API の失敗、Webhook/Queue の重複、Discord の署名・応答期限・権限・429、URL 取り込みの SSRF 対策、OAuth 解除を検証する。各段階で変更に応じた型検証・テスト・migration を実行する。

## 未確認事項

芝浦工業大学が案内する学生の Google アカウントは `学籍番号@shibaura-it.ac.jp`。実アカウントでの ID トークンの `hd`、大学側の Google OAuth 許可、データ保管地域の要件、実際の予算・人数は未確認。大学 OAuth が利用できない場合は管理者確認付きの個人 Google またはメール OTP を検討する。公開環境での実アカウント認証、Turnstile、LINE・Discord 内ブラウザの実機動作、D1 の応答性能・復旧を確認する。P1 以降の外部連携条件は各機能の導入時に確認する。 [芝浦工業大学 学術情報センター](https://web.sic.shibaura-it.ac.jp/omedeto_gmail)

## 公式資料

- [Cloudflare React Router](https://developers.cloudflare.com/workers/framework-guides/web-apps/react-router/) / [Queues](https://developers.cloudflare.com/queues/) / [Workers](https://developers.cloudflare.com/workers/)
- [D1 Database API](https://developers.cloudflare.com/d1/worker-api/d1-database/) / [D1 データ配置](https://developers.cloudflare.com/d1/configuration/data-location/) / [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
- [D1 Limits](https://developers.cloudflare.com/d1/platform/limits/) / [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/) / [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- [Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect) / [Calendar API](https://developers.google.com/workspace/calendar/api/guides/overview)
- [LINE Developers](https://developers.line.biz/ja/docs/)
- [Discord Interactions](https://docs.discord.com/developers/interactions/receiving-and-responding) / [Application Commands](https://docs.discord.com/developers/interactions/application-commands) / [OAuth2](https://docs.discord.com/developers/topics/oauth2) / [Cloudflare Workers](https://docs.discord.com/developers/tutorials/hosting-on-cloudflare-workers)
- [OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) / [MCP](https://modelcontextprotocol.io/specification/latest)
- [Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance) / [Baseline](https://web.dev/baseline) / [Core Web Vitals](https://web.dev/articles/vitals)
