# Cloudflare への移行設計

P0 の本番構成には Cloudflare Workers、Static Assets、D1、Turnstile、Rate Limiting、Cron Triggers を採用する。大学 Google は本人確認の外部サービスとして使う。既存の画面、日時計算、Google トークン検証を再利用し、Supabase の DB・認証セッションを D1 に移す。

## 採用理由

- サークル単位の予定・回答・招待にはリレーショナル DB が必要で、P0 のクエリは D1 の SQLite で実装できる。Worker からバインディングでアクセスでき、アプリ実行・DB・定期削除・監視を Cloudflare に集約する。DB の固定費を抑えやすい。 [Cloudflare の DB 選択ガイド](https://developers.cloudflare.com/workers/platform/storage-options/) · [D1 の料金](https://developers.cloudflare.com/d1/platform/pricing/)
- メンバー認証の必要範囲は大学 Google アカウントに限られる。現行 Worker が行っている OIDC 検証の後に、D1 でアプリセッションを発行する。公開リンクからのゲスト回答は従来どおりログインなしで使う。 [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
- 現在の React Router と Workers をそのまま使い、画面とサーバー処理を一つのアプリとして運用する。P1 の通知は D1 outbox・Queues を使い、画像を扱う P2 で非公開 R2 を追加する。 [Cloudflare の React Router ガイド](https://developers.cloudflare.com/workers/framework-guides/web-apps/react-router/)

## D1 への置き換え

| 現行実装 | v0.9 の実装 |
|---|---|
| Supabase Auth と大学ドメイン確認 Cookie | Google OIDC 検証後に発行する単一の D1 セッション。Google `sub` で内部ユーザーを識別する |
| PostgreSQL の関数・RLS | サーバー専用の DB モジュール。対象と所属を結びつけた SQL と、DB の外部キー・一意制約・検査制約を組み合わせる |
| PostgreSQL の行ロック | 条件付きの更新と D1 `batch()`。変更の条件と効果を同じトランザクションに置く |
| PostgreSQL の月間取得 RPC | JST の半開区間をサーバーで生成し、期間・`circle_id` を指定した SQL で月間データを取得する |
| PostgreSQL の定期削除 | Worker の Cron でセッションとゲスト回答を件数を区切って削除する |
| PGlite と Supabase API のテスト用サーバー | Miniflare に D1 の本番用 SQL を適用する。Playwright はローカル Worker と D1 を通す |

権限を伴う書き込みは、同じトランザクションで有効なセッション・所属、対象企画、状態、締切を照合する。複数の書き込みは、条件付きで作成した操作 ID を全後続文の条件にするか、制約エラーで処理全体を取り消す。D1 の `batch()` は文の失敗時にロールバックする一方、0件更新は成功扱いなので、0件時に票・確定予定・招待消費が残らないことを統合テストで確認する。30候補の投票は D1 の1文あたり100パラメーター上限も踏まえ、検証済み JSON を一括で展開する方法または複数のバインド文を使う。 [D1 Database API](https://developers.cloudflare.com/d1/worker-api/d1-database/) · [D1 の上限](https://developers.cloudflare.com/d1/platform/limits/)

## 実装順

1. `db/migrations/` に SQLite の初期スキーマを作り、ローカルと各環境の `DB` バインディングを設定する。既存の Postgres マイグレーションは移行中の参照に使う。
2. Google コールバック、セッションの発行・失効、ログアウト、招待、承認、ロールの確認を D1 に切り替える。`state`・`nonce`・PKCE の一時値は短い有効期限の Cookie で管理し、ログイン時に新しいセッションを発行する。
3. カレンダーとイベント、日程調整とゲスト、確定と ICS を順に移す。認可・競合・期限を D1 の統合テストで確認する。
4. 既存の業務データを確認する。保存対象がない場合は D1 を空から初期化する。保存対象がある場合は対象 DB への書き込みを停止してエクスポートし、試験環境で内部 ID、参照関係、日時と件数を照合してから本番に移す。セッションは再発行し、メンバーは Google で再ログインする。
5. P0 の全ルートが D1 を使う構成でステージング確認を通し、実行時の Supabase 依存・設定を取り除く。対象データの保存と復旧を確認してから本番を公開する。

## 公開条件

- 実際の大学 Google アカウントでログインでき、個人 Google アカウントと未招待アカウントは内部データへアクセスできない。ログアウト、セッション期限、所属停止を反映できる。
- 最後の招待枠への同時アクセス、回答と確定・候補変更・公開停止との競合、確定の再送で業務データが矛盾しない。JST の月をまたぐ予定・締切を正しく取得できる。
- Playwright で招待から確定・ICS までを通す。iOS・Android の LINE・Discord 内ブラウザで30候補への回答・再編集、Turnstile、共有、文字拡大の動作を確認する。
- 日本からのカレンダー表示・回答の応答時間、ログインと30候補表示・投稿の Workers CPU、D1 の行数と容量を計測する。Free の CPU 上限は1 HTTP リクエストあたり10 ms。余裕が足りない場合や7日を超える復元期間が必要な場合は Workers Paid を選ぶ。Paid はアカウントあたり月5ドルから。 [Workers の上限](https://developers.cloudflare.com/workers/platform/limits/) · [Workers の料金](https://developers.cloudflare.com/workers/platform/pricing/) · [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
- `apac` は配置のヒント。大学に日本国内への保存要件がある場合は、要件を満たせることを確認してから実データを登録する。環境の分離、期限切れデータの削除と復旧手順も確認する。 [D1 のデータ配置](https://developers.cloudflare.com/d1/configuration/data-location/) · [リリースと運用](operations.md)

## 実装後の検証

- 2026年12月2日に、空のローカル D1 へのマイグレーション、型チェック、単体・D1 統合テスト13件、Chromium の E2E 2件、ステージングと本番のデプロイドライランを確認した。
- 同日に、ステージング D1 の初期マイグレーションと Worker の公開を完了した。`/healthz` と `/login` の HTTP 200、未ログイン時のリダイレクト、Google OAuth の正規コールバックと PKCE を公開 URL で確認した。[ステージング](https://shibalab-schedule-staging.sk42.workers.dev/login)
- ステージングで大学 Google の実アカウントによるログインと、初回オーナーのメンバー管理画面を確認した。
- Turnstile を準備完了通知の後に初期化する修正をステージングに反映した。Playwright の回帰テスト2件が通過した。公開 URL ではログインしていないデスクトップの別ブラウザで、実際の Turnstile を通して候補1件に回答し、同じブラウザから再編集した。主催者の画面でゲスト1人と更新後の票を確認し、テスト用の公開リンクを停止してゲストがアクセスできなくなったことを確認した。
- 2026年12月4日に日程調整とゲスト回答の UI をステージングに反映した。ステージングでカレンダーから作成画面を開き、受付終了後に確定へ進める表示を確認した。ローカルの Playwright Chromium では幅 320・390px の30候補フォーム、2日分の候補表示、キーボードでの選択、入力件数、送信後の再編集、主催者によるリンクのコピー・確定・ICS 出力を確認した。
- 同日にカレンダーの「今日」ボタンを削除し、日時入力と日程調整フォームを更新した。ステージングの Edge で月移動と日付選択画面を確認した。ローカルの型検査、単体・D1 統合テスト14件と Playwright Chromium 3件が通過した。幅390pxでの日付選択とキーボード操作、翌日までの候補、候補作成後の締切入力、30候補のゲスト回答・再編集と ICS 出力を確認した。
- 2026年12月10日にスイス・モノクローム＋赤（ライト固定・外枠なし）の UI へ刷新し、ステージングへ反映した。ステージングの実 URL と D1（`APAC / NRT`、258 kB、SQL 0.26 ms、24h 読み取り 5,629 行・書き込み 107 行、期限切れセッション 0 件で Cron 削除稼働）を自動スクリプトで検証し、`/healthz`（46〜103 ms）・`/login`（122 ms）・セキュリティヘッダー・Discordbot／LINE クローラー向け OGP（83〜277 ms）・30 候補ゲスト画面の 320/390px・150% 文字拡大・OS ダーク設定下での `only light` 表示・Turnstile スクリプト読込（JS エラー 0 件）を確認した。
- iOS・Android の実機 LINE・Discord 内ブラウザでの実 Turnstile 通過・共有シート・WebView 固有挙動、および D1 Time Travel 復旧演習は未確認。ローカルの E2E では Google OAuth と Turnstile の外部応答をテスト用に再現した。
