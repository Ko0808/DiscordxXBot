# Discord → Buffer → X の接続準備

チャンネルに投稿した後、同じチャンネルで `/投稿申請` の投稿先を選択すると、本人の直近の投稿を承認チャンネルに送ります。コマンドへの応答は本人にのみ表示されます。指定した承認担当ロールの人がボタンを押すとBufferの該当Xアカウントのキューへ追加します。公開時刻はBufferのキュー設定に従います。

## 外部サービスで必要なもの

1. CloudflareアカウントとWorkers・D1の利用設定。
2. Discord Developer Portalでアプリを作成し、対象サーバーにアプリを追加。Application ID、Public Key、Bot Tokenを取得します。サーバーIDと、承認担当者に付与するロールのIDも必要です。
3. BufferにXアカウントを接続し、APIキーを作成します。メインとサブそれぞれのBuffer channel IDと、各アカウントのキューの投稿時刻設定が必要です。まず片方だけでも試せます。

**Bot TokenやBuffer APIキーはチャットに貼らないでください。** ローカルの環境変数やCloudflareのSecretsに設定します。

## 実行環境の準備（開発者向け）

Wranglerを用意しCloudflareにログインした後、`npx wrangler d1 create discord-x-bot` を実行し、表示されたIDを `wrangler.toml` の `database_id` に入れます。その後 `npx wrangler d1 execute discord-x-bot --remote --file=worker/schema.sql` を実行します。

WorkerのSecretsとして `DISCORD_PUBLIC_KEY`, `DISCORD_GUILD_ID`, `DISCORD_APPROVER_ROLE_ID`, `BUFFER_API_KEY`, `BUFFER_MAIN_CHANNEL_ID`, `BUFFER_SUB_CHANNEL_ID` を設定します（`npx wrangler secret put 名前`）。未使用の投稿先のChannel IDは省略できます。デプロイ後、DiscordアプリのInteractions Endpoint URLに `https://<workerのURL>/interactions` を設定します。

直近の投稿を取得するため、Workerに `DISCORD_BOT_TOKEN` をSecretとして登録し、`DISCORD_APPROVAL_CHANNEL_ID` に承認担当者用チャンネルのIDを設定します。Discord Developer PortalのBot設定でMessage Content Intentを有効にします。Botに投稿元チャンネルの「チャンネルを見る」「メッセージ履歴を読む」と、承認チャンネルの「チャンネルを見る」「メッセージを送信」「リンクを埋め込む」を許可します。Bot TokenをチャットやGitに貼らないでください。

PowerShellで `powershell -ExecutionPolicy Bypass -File .\scripts\register-command.ps1` を実行し、Application ID、サーバーID、Bot Tokenを入力します。トークンの入力は画面に表示されません。このスクリプトは `/投稿申請` と `/テンプレート` を個別に登録・更新し、他のコマンドを一括置換しません。

`/テンプレート` はイベント告知、リマインダー、イベントレポートの文章を作成します。イベント名と必要な情報を入力すると、文章が本人にのみ表示されます。文章を確認してコピーし、必要な画像と一緒に投稿元チャンネルに投稿して `/投稿申請` を実行します。日時は文章に含まれ、予約時刻はBufferのキュー設定に従います。

`/イベント登録` はイベント名、開催日（YYYY-MM-DD）と任意の場所を保存します。`/イベント一覧` は8件ずつ表示し、ページを指定できます。`/イベント削除` は一覧のIDを指定し、登録者または承認担当ロールが削除できます。イベント情報の保存後、投稿日時の自動決定に使う機能は今後実装します。イベント用テーブルはコマンドを最初に使う際に作成されます。

## 現在の制限

画像付き申請を使うには、Workerに `BUFFER_ORGANIZATION_ID` を設定し、既存の投稿権限に加えて `assets:write` を持つBuffer APIキーを使います。Worker更新後にコマンド登録スクリプトを再実行すると、任意の画像欄が表示されます。JPEGまたはPNGを1枚、5 MBまで添付できます。Discordの添付URLには有効期限があるため、承認時に取得できない場合は画像を添付し直して申請してください。

通常メッセージ・リアクションの監視、任意の日時指定、テンプレート、イベント連動は未対応です。承認後の送信結果が不明な場合は重複防止のため自動再送せず、Bufferでの確認を求めます。
