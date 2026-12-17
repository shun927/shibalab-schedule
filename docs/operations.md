# Cloudflare 版のリリースと運用

v0.9 のステージングと本番をセットアップする手順です。無料枠での開始条件と将来の有料化・P1/P2 拡張方針は [無料枠での開始と将来拡張の設計方針](free-tier-and-scaling.md) を参照してください。

| 環境 | Worker | D1 |
|---|---|---|
| ローカル | `pnpm dev` | Miniflare のローカルストレージ |
| ステージング | `shibalab-schedule-staging` | `shibalab-schedule-staging` |
| 本番 | `shibalab-schedule` | `shibalab-schedule-production` |

## CLI の選択

対応するリソース操作には Cloudflare CLI（`cf`）を優先する。現在のプロジェクトは `wrangler.jsonc` を使うため、開発・ビルド・デプロイは設定を移行するまで既存の Wrangler 手順を使う。

## 環境を設定する

1. ステージングと本番で D1 を個別に作成し、`wrangler.jsonc` の各 `d1_databases` に対象の `database_id` を設定する。マイグレーション前に、対象のデータベース名と ID を照合する。既存のデータを更新する場合は、適用前に Time Travel の復元ポイントを確認する。
2. ステージングでは `https://shibalab-schedule-staging.sk42.workers.dev` とテスト用データを使う。本番用にカスタムドメインを用意する。Google OAuth クライアントと Turnstile ウィジェットは環境別に作る。Google OAuth の同意画面に表示するアプリ名は「ShibaLab Schedule」とし、各環境の `APP_ORIGIN` と `/auth/google/callback` を連結した URL を登録する。大学アカウントへ展開する前に、同意画面の公開ステータス・ブランド表示設定、大学 Google Workspace 側の外部アプリ利用制限、および Google Calendar 連携（別スコープ）の公開・審査要件を確認する。
3. 設定と秘密値を環境別に登録する。本番の `workers.dev` と各環境のプレビュー URL は無効にする。

| 設定 | 用途 |
|---|---|
| `APP_ENV` / `APP_ORIGIN` | 対象環境と正規の HTTPS オリジン |
| `DB` | 対象環境の D1 バインディング |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 環境別の Google OAuth クライアント |
| `ALLOWED_GOOGLE_HOSTED_DOMAINS` | `shibaura-it.ac.jp` を初期値とし、ステージングで学生アカウントの ID トークンの `hd` と一致することを確認する |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | 対象ホスト名の Turnstile |
| Rate Limit bindings | ゲスト読み込み・回答用。環境ごとに異なる名前空間 |

学生は `学籍番号@shibaura-it.ac.jp` で Google にログインする。アプリは Google が署名した ID トークンの `hd` を照合する。 [芝浦工業大学 学術情報センター](https://web.sic.shibaura-it.ac.jp/omedeto_gmail) · [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)

## 初回リリース

1. ローカル D1 で空の DB からのマイグレーションと回帰テストを通す。`pnpm release:check staging` でビルドとドライランを確認する。
2. `pnpm exec wrangler d1 migrations apply shibalab-schedule-staging --env staging --remote` で適用する。設定をビルドに反映した後、`pnpm exec wrangler deploy --config build/staging/server/wrangler.json` を実行する。初回のデプロイで Worker に Secrets が未登録の場合は、環境別の秘密ファイルを `--secrets-file` で渡す。生成済みの設定には環境が反映されているため、デプロイでは `--env` を省く。
3. 初回オーナーを登録し、[移行設計の公開条件](cloudflare-transition.md#公開条件) を確認する。本番ではデータベース名を `shibalab-schedule-production`、環境と成果物ディレクトリを `production` として同じ手順を行う。ドライランに加え、実環境で D1・OAuth・Turnstile の疎通を確認する。
4. Cron は毎時17分に期限切れセッションを、毎日 03:17 JST（18:17 UTC）に開催後90日を過ぎたゲスト回答を、それぞれ最大500件削除する。開催されなかった企画は中止時刻、未確定の企画は最後の候補終了時刻、候補のない企画は締切を基準にする。失敗は Workers Logs で確認する。

### 初回オーナー

指定した大学アカウントで先にログインし、運用者が本人と `profiles` の Google `sub` を照合する。`profiles.id` と新規サークルの UUID を確定し、対象 D1 で次を実行する。ローカルで試す場合も同じ SQL をローカルの `DB` に適用する。以後は画面で発行した招待リンクからメンバーが直接参加できる。承認制から即時参加へ切り替える際は、デプロイ前に既存の有効な招待リンクをすべて失効させ、必要に応じて最小限の期限・人数で再発行する。リンク失効後も参加済みの所属は残るため、不要な所属はメンバー画面から個別に利用停止する。

```sql
insert into circles (id, name)
select '<circle-uuid>', 'ShibaLab' from profiles where id = '<profile-uuid>'
on conflict (id) do nothing;

insert into memberships (circle_id, user_id, display_name, role, status)
select c.id, p.id, '管理者', 'owner', 'active'
from circles c cross join profiles p
where c.id = '<circle-uuid>' and p.id = '<profile-uuid>'
  and not exists (select 1 from memberships m where m.circle_id = c.id and m.role = 'owner')
on conflict (circle_id, user_id) do nothing;
```

## 復旧

- Worker だけに問題がある場合は、DB スキーマと互換性のある直前の Worker に戻す。DB マイグレーションは先に追加・互換化を行い、不要列の削除は後続リリースに分ける。
- データ破損時は書き込みを止め、復元時点以降の正常な更新への影響を確認してから D1 Time Travel を実行する。再開前に読み書きと整合性を確認する。セッションや一度失効した公開リンクが復活し得る場合は、再公開前に失効を反映する。復元の手順と所要時間は検証用 D1 で演習する。
- リクエスト ID、ルート名、状態コードで障害を調査する。URL、トークン、回答内容、個人情報はログに残さない。

[D1 マイグレーション](https://developers.cloudflare.com/d1/reference/migrations/) · [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
