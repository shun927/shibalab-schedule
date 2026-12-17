# ShibaLab Schedule v0.9 技術・システム構成図

ShibaLab Schedule は、サークルの展示会期・調整中の候補・確定した訪問予定をまとめる Web アプリです。**Cloudflare Worker が画面表示と業務処理を担当し、Cloudflare D1 が予定・回答・所属・ログイン状態を保管します。**

- [1. システム全体](#1-システム全体)
- [2. メンバーのログインと招待](#2-メンバーのログインと招待)
- [3. ゲスト回答](#3-ゲスト回答)
- [4. 候補作成から予定確定まで](#4-候補作成から予定確定まで)
- [5. D1 のデータ構造](#5-d1-のデータ構造)
- [6. 開発環境と公開確認](#6-開発環境と公開確認)
- [7. 今後の拡張設計](#7-今後の拡張設計)

## 1. システム全体

```mermaid
flowchart TB
    Browser[利用者のブラウザ<br/>メンバー · 大学 Google<br/>ゲスト · 共有リンク<br/>LINE・Discord など]
    Cron[Cron Triggers<br/>毎時17分]
    Assets[Static Assets<br/>JavaScript・CSS を配信]
    Worker[Cloudflare Worker<br/>React Router<br/>画面・権限・入力検証]
    Google[Google OpenID Connect<br/>大学アカウントの本人確認]
    DB[(Cloudflare D1 · SQLite<br/>予定・回答・所属<br/>ログイン状態)]
    Protection[Turnstile / Rate Limiting<br/>投稿確認・回数制限]
    Browser -->|静的ファイルを取得| Assets
    Browser -->|画面表示・フォーム送信| Worker
    Cron -->|期限切れデータの削除| Worker
    Worker -->|ログイン時| Google
    Worker -->|DB バインディング| DB
    Worker -->|ゲストルート| Protection
    classDef core fill:#ddebfa,stroke:#4e78a5,color:#142b45,stroke-width:2px
    class Worker,DB core
```

[全体図を画像で開く](architecture-overview.png)

P0 は環境ごとに Worker と D1 を各1つ使います。Worker は画面へのアクセス時にデータを取得し、初回の HTML をサーバーで生成します（SSR）。React Router の `loader` が読み込みを、`action` がフォーム送信を担当します。たとえばゲスト回答は、同じ `/p/:token` に対して `GET` でフォームを表示し、`POST` で回答を保存します。

| 担当 | 技術 | コードの入口 |
| --- | --- | --- |
| 画面と操作 | React、TypeScript、標準 HTML/CSS、Lucide、月表示の FullCalendar | [`app/routes.ts`](../app/routes.ts)、[`app/routes/`](../app/routes/)、[`app/components/`](../app/components/) |
| アプリ実行・配信 | React Router Framework Mode、Cloudflare Workers / Static Assets、Vite と Cloudflare Vite plugin | [`workers/app.ts`](../workers/app.ts)、[`react-router.config.ts`](../react-router.config.ts)、[`vite.config.ts`](../vite.config.ts) |
| 検証・日時 | Zod でフォーム入力を検証。Luxon で候補計算・日本時間への変換 | [`app/lib/forms.ts`](../app/lib/forms.ts)、[`app/lib/schedule.ts`](../app/lib/schedule.ts) |
| 認証と業務処理 | `jose` で Google の ID トークンを検証。サーバー専用モジュールが権限・SQL を管理 | [`app/lib/google.server.ts`](../app/lib/google.server.ts)、[`app/lib/access.server.ts`](../app/lib/access.server.ts)、[`app/lib/db.server.ts`](../app/lib/db.server.ts) |
| 保存と運用 | D1（SQLite）、パラメーター付き SQL、Wrangler と SQL マイグレーション | [`wrangler.jsonc`](../wrangler.jsonc)、[`db/migrations/0001_initial.sql`](../db/migrations/0001_initial.sql) |

依存ライブラリとバージョンは [`package.json`](../package.json) にあります。

## 2. メンバーのログインと招待

```mermaid
sequenceDiagram
    autonumber
    actor M as メンバー
    participant W as Worker
    participant G as 大学 Google
    participant D as D1
    M->>W: ログイン開始（招待リンクからも開始可能）
    W-->>M: 短期 Cookie を発行して Google へ転送
    M->>G: 大学アカウントでログイン
    G-->>M: 認可コード付きの転送先を返す
    M->>W: コールバックに認可コードを送る
    W->>G: PKCE を使ってコードを交換
    G-->>W: ID トークン
    Note over W: 署名・対象アプリ・期限・nonce・大学ドメイン等を検証
    W->>D: Google sub でユーザーを識別し、セッションを保存
    W-->>M: セッション Cookie を発行
    opt 初めて招待を受ける
        M->>W: 招待リンクから表示名を登録
        W->>D: 招待枠を1つ消費し、有効な所属（active）を作成
    end
    M->>W: サークルページを開く
    W->>D: セッション・対象サークル・所属状態を確認
    D-->>W: 有効な所属とロール
    W-->>M: カレンダーを表示
```

Google は本人確認を行います。画面や操作へのアクセスは、アプリが D1 の `memberships` を確認して決めます。未招待・承認待ち・停止中のアカウントはサークル内部に入れません。オーナーと管理者は招待リンクの発行・失効やメンバーの権限・利用停止を扱い、主催者または管理権限を持つメンバーが調整を確定できます。ログイン用 Cookie のトークンは D1 にハッシュで保存され、セッションの有効期限は7日です。ログアウト時は D1 のセッションを削除します。 [`google.server.ts`](../app/lib/google.server.ts) · [`session.server.ts`](../app/lib/session.server.ts) · [`members.server.ts`](../app/lib/members.server.ts)

## 3. ゲスト回答

```mermaid
sequenceDiagram
    autonumber
    actor O as 主催者
    actor G as ゲストのブラウザ
    participant W as Worker<br/>公開回答ルート
    participant T as Turnstile
    participant D as D1
    O->>W: 公開リンクを発行
    W->>D: URL に使うトークンのハッシュを保存
    W-->>O: 共有用 HTTPS リンク
    O-->>G: LINE・Discord などでリンクを共有
    G->>W: GET /p/:token
    W->>D: リンクの有効性・候補・本人の保存済み回答を確認
    W-->>G: 回答フォーム。初回は編集用 Cookie を設定
    G->>T: ウィジェットで投稿トークンを取得
    G->>W: POST 同じ URL（名前・○△×・投稿トークン）
    Note over W: CSRF・送信回数・入力内容・編集用 Cookie を確認
    W->>T: Siteverify で投稿トークンを検証
    T-->>W: 検証結果
    W->>D: リンク・受付状態・締切・候補を確認し、票を保存または更新
    W-->>G: 保存済み画面へ。以降は同じブラウザで編集
```

**共有リンクは企画の閲覧・回答に、編集用 Cookie は同じブラウザの回答の識別に使います。** Google ログインは不要です。投稿の回数制限は接続元とリンクの両方に適用されます。公開停止後はそのリンクでフォームを開けません。締切後は受付を終了し、有効なリンクから受付終了を確認できます。回答ページなどの動的応答には `private, no-store` と `no-referrer` が付きます。 [`guest.tsx`](../app/routes/guest.tsx) · [`vote.server.ts`](../app/lib/vote.server.ts) · [`workers/app.ts`](../workers/app.ts)

## 4. 候補作成から予定確定まで

```mermaid
flowchart TB
    Event[展示イベント<br/>会期・会場・営業時間・休館日] -->|任意で調整に紐づける| Slots[条件から候補を生成・手動編集<br/>1〜30件]
    Slots --> Draft[下書き]
    Slots -->|そのまま受付開始| Open[回答受付中]
    Draft --> Open
    Open --> Ballot[メンバー・ゲストが ○△× を回答]
    Ballot --> Rank[候補ごとに集計]
    Open -->|主催者が締め切る| Closed[受付終了]
    Rank --> Select[主催者が候補を1件選ぶ]
    Closed --> Select
    Select --> Confirm[調整を確定し、確定予定を作成]
    Confirm --> Calendar[共有カレンダーに表示]
    Confirm --> Manage[出欠・日時変更・中止]
    Confirm --> Export[Google Calendar 追加リンク・ICS]
```

- **集計と確定**　候補は○が多い順、同数なら△が多い順、次に×が少ない順、最後に開始時刻順です。メンバーの未回答は別枠で数えます。主催者が将来の候補を選び、確定操作で調整の状態と確定予定を同時に保存します。 [`poll-read.server.ts`](../app/lib/poll-read.server.ts) · [`poll-write.server.ts`](../app/lib/poll-write.server.ts)
- **同時操作**　投票・確定・招待消費では、D1 の `batch()` の先頭で条件を照合し、通過時にだけ後続の更新が実行されるようにします。制約エラーが発生するとまとめて取り消します。同じ候補の確定を再送した場合は既存の確定予定を返します。 [`db.server.ts`](../app/lib/db.server.ts) · [`database.test.ts`](../tests/integration/database.test.ts)
- **カレンダー表示**　対象サークルと日本時間の表示範囲に絞って、展示会期・確定予定・調整候補・締切を取得します。展示会期は暦日、候補・確定予定・締切はミリ秒の時刻として保存し、日本時間で表示します。 [`calendar.server.ts`](../app/lib/calendar.server.ts) · [`schedule.ts`](../app/lib/schedule.ts)
- **外部カレンダー**　Google Calendar 追加リンクは利用者が登録画面を開く機能で、ICS は予定を取り込めるファイルです。本人の空き時間照会や自動同期は P1 に含まれます。 [`schedule.ts`](../app/lib/schedule.ts) · [`ics.ts`](../app/routes/ics.ts)

## 5. D1 のデータ構造

```mermaid
erDiagram
    PROFILES ||--o{ SESSIONS : "ログイン"
    PROFILES ||--o{ MEMBERSHIPS : "所属"
    CIRCLES ||--o{ MEMBERSHIPS : "メンバー"
    CIRCLES ||--o{ INVITES : "招待"
    CIRCLES ||--o{ EVENTS : "展示"
    CIRCLES ||--o{ POLLS : "日程調整"
    EVENTS o|--o{ POLLS : "任意で紐づく"
    POLLS ||--o{ POLL_SLOTS : "候補"
    POLLS ||--o{ POLL_PARTICIPANTS : "回答対象"
    POLLS ||--o{ POLL_SHARE_LINKS : "公開リンク"
    POLLS ||--o{ POLL_RESPONDENTS : "回答者"
    POLL_RESPONDENTS ||--o{ VOTES : "回答"
    POLL_SLOTS ||--o{ VOTES : "候補ごとの票"
    POLLS ||--o| ACTIVITIES : "確定予定"
    POLL_SLOTS ||--o| ACTIVITIES : "選ばれた候補"
    EVENTS o|--o{ ACTIVITIES : "任意で紐づく"
    ACTIVITIES ||--o{ ACTIVITY_ATTENDEES : "出欠"
```

線は主な関係を示します。`||` は1件、`o|` は0〜1件、`o{` は0件以上です。小文字にすると SQL のテーブル名になります。

| データ | 例と役割 |
| --- | --- |
| `events` | 「展示が5月1日〜5月10日に開催される」。展示情報を保存し、同じ展示に複数の訪問企画を紐づけられます。 |
| `polls` / `poll_slots` | 「展示に行く日を決める」という調整と「5月3日13時」「5月6日15時」といった候補。 |
| `poll_participants` / `poll_respondents` / `votes` | 回答対象のメンバー、実際の回答者、各候補への○△×。回答者はメンバー ID またはゲストの編集トークンのハッシュで識別します。 |
| `activities` / `activity_attendees` | 「5月6日15時に訪問する」という確定予定と、その後のメンバーの出欠。1回の調整から作られる確定予定は最大1件です。 |
| `circles` / `memberships` / `sessions` | サークル、各サークルでの所属とロール、ログイン状態。業務データは `circle_id` で分離し、複合外部キーで別サークルへの誤った紐づけも防ぎます。 |

この図では業務上の主な関係を描いています。イベントへの「興味あり」、監査ログ、書き込み条件の確認用テーブルもスキーマにあります。 [`0001_initial.sql`](../db/migrations/0001_initial.sql)

## 6. 開発環境と公開確認

```mermaid
flowchart TB
    Code[アプリのコードと SQL マイグレーション]
    Code --> CI[GitHub Actions · push・PR<br/>型検査・Vitest・Playwright・デプロイのドライラン]
    Code --> Local[ローカル開発・自動テスト<br/>Vite / Miniflare]
    Local --> LocalDB[(ローカル D1)]
    Code --> Stage[ステージング Worker<br/>公開された検証用 URL]
    Stage --> StageDB[(ステージング D1)]
    Code --> Prod[本番 Worker の設定<br/>カスタムドメインで公開する設計]
    Prod --> ProdDB[(本番用 D1 の設定)]
```

| 項目 | 確認範囲 |
| --- | --- |
| ローカル・自動テスト | Vitest で日時・設定や D1 の整合性を検証。Playwright はローカル Worker・D1 を通して招待、30候補、回答・再編集、確定、ICS を検証します。Google と Turnstile の応答はテスト環境で再現します。 |
| ステージング | 移行設計に、D1 適用と Worker 公開、実際の大学アカウントでのログイン、デスクトップでの実 Turnstile を通した1候補への回答・再編集・公開停止の確認記録があります。 |
| 本番 | リポジトリには環境の設定とドライランの記録があります。確認した `wrangler.jsonc` の本番設定には D1 の `database_id` とカスタムドメインのルートがなく、掲載資料で確認できる公開環境はステージングです。 |
| 公開前に残る実環境の確認 | iOS・Android の LINE・Discord 内ブラウザでの30候補の回答・再編集・共有・文字拡大、公開環境の応答性能と D1 の復旧は、移行設計で未確認とされています。 |

ステージング・本番用の Cron は毎時17分に期限切れのセッションと保存期限を過ぎたゲスト回答を、それぞれ最大500件削除します。ゲスト回答は原則として確定予定の終了から90日で削除し、中止や未確定の場合は対応する終了時刻や締切を使います。監視には Workers Logs を使い、障害時はルート名・状態コード・リクエスト ID を記録します。 [`CI 設定`](../.github/workflows/ci.yml) · [`運用`](operations.md) · [`移行後の検証記録`](cloudflare-transition.md#実装後の検証) · [`retention.server.ts`](../app/lib/retention.server.ts)

D1 への移行では、従来の Supabase Auth と PostgreSQL を、Google OIDC を検証する Worker と D1 のセッション・業務テーブルに置き換えました。旧 DB に移すべきデータがある場合の移行手順は、移行設計に記載されています。 [Cloudflare への移行設計](cloudflare-transition.md)

## 7. 今後の拡張設計

```mermaid
flowchart TB
    Web[Web・Worker の業務処理]
    DB[(D1<br/>予定・所属・回答の正本)]
    Web --> DB
    Web -.->|P1 · 業務更新と一緒にジョブを記録| Outbox[D1 outbox<br/>処理待ちジョブの記録]
    Outbox -.->|ジョブ ID を配送| Queue[Cloudflare Queues]
    Queue -.-> Consumer[非同期処理<br/>再試行・重複防止]
    Consumer -.-> Bot[LINE・Discord Bot<br/>通知とコマンド操作]
    Consumer -.-> AI[OpenAI<br/>文章や URL から下書き作成]
    Consumer -.->|予定を同期| Cal[Google Calendar API]
    Web -.->|P1 · 本人同意のもとで空き時間を照会| Cal
    Web -.->|P2| MCP[MCP<br/>認証付きの参照・下書き操作]
    Web -.->|P2| R2[非公開 R2<br/>画像を扱う段階で追加]
```

点線は仕様上の拡張です。P1 では通知や AI 抽出などを Queue で非同期化します。下書きの公開、日程の確定、カレンダーへの書き込みは、それぞれ主催者の操作や本人の同意に従います。P2 では、必要に応じて LINE Login / MINI App、MCP、画像取り込み、iCal 購読などを追加する設計です。 [v0.9 仕様](specification.md#外部連携)
