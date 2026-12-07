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

PowerShellで `powershell -ExecutionPolicy Bypass -File .\scripts\register-command.ps1` を実行し、Application ID、サーバーID、Bot Tokenを入力します。トークンの入力は画面に表示されません。このスクリプトはコマンドを個別に登録・更新します。

`/イベント登録` でイベント名、開催日（YYYY-MM-DD）、任意の場所をフォームに入力します。登録後の画面か `/イベント一覧` で対象イベントを選ぶと、イベント情報が入力済みのテンプレートを開けます。一覧は前後のボタンで移動します。登録者と承認担当者はイベント詳細から削除できます。

`/テンプレート` からイベント告知、リマインダー、イベントレポートを単独で作成することもできます。本人にだけ表示されるプレビューでXの文字数を確認し、「本文・画像を編集」で文章の修正や画像の追加ができます。「承認に送る」を押すとメインアカウントの申請が承認用チャンネルに届きます。日時は文章に含まれ、予約時刻はBufferのキュー設定に従います。

## 現在の制限

画像付き申請を使うには、Workerに `BUFFER_ORGANIZATION_ID` を設定し、既存の投稿権限に加えて `assets:write` を持つBuffer APIキーを使います。JPEGまたはPNGを1枚、5 MBまで添付できます。テンプレートから画像付き申請を送る場合は、承認用チャンネルでBotに「ファイルを添付」も許可します。Discordの添付URLには有効期限があるため、取得できない場合は画像を添付し直します。

承認後の送信結果が不明な場合は、再申請する前にBufferのキューで登録結果を確認します。
