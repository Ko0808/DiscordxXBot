# Discord → Buffer → X の接続準備

この版は `/投稿申請` でテキストを受け付け、指定した承認担当ロールの人がボタンを押すとBufferの該当Xアカウントのキューへ追加します。公開時刻はBufferのキュー設定に従います。まだ実アカウントでの接続試験はしていません。

## 外部サービスで必要なもの

1. CloudflareアカウントとWorkers・D1の利用設定。
2. Discord Developer Portalでアプリを作成し、対象サーバーにアプリを追加。Application ID、Public Key、Bot Tokenを取得します。サーバーIDと、承認担当者に付与するロールのIDも必要です。
3. BufferにXアカウントを接続し、APIキーを作成します。メインとサブそれぞれのBuffer channel IDと、各アカウントのキューの投稿時刻設定が必要です。まず片方だけでも試せます。

**Bot TokenやBuffer APIキーはチャットに貼らないでください。** ローカルの環境変数やCloudflareのSecretsに設定します。

## 実行環境の準備（開発者向け）

Wranglerを用意しCloudflareにログインした後、`npx wrangler d1 create discord-x-bot` を実行し、表示されたIDを `wrangler.toml` の `database_id` に入れます。その後 `npx wrangler d1 execute discord-x-bot --remote --file=worker/schema.sql` を実行します。

WorkerのSecretsとして `DISCORD_PUBLIC_KEY`, `DISCORD_GUILD_ID`, `DISCORD_APPROVER_ROLE_ID`, `BUFFER_API_KEY`, `BUFFER_MAIN_CHANNEL_ID`, `BUFFER_SUB_CHANNEL_ID` を設定します（`npx wrangler secret put 名前`）。未使用の投稿先のChannel IDは省略できます。デプロイ後、DiscordアプリのInteractions Endpoint URLに `https://<workerのURL>/interactions` を設定します。

`worker/commands.json` の内容をDiscordの `PUT /applications/{application.id}/guilds/{guild.id}/commands` にBot認証で登録します。既存のギルドコマンドを置き換えるAPIなので、既存コマンドがあるアプリではそのまま使わないでください。

## 現在の制限

テキストのみ。画像、通常メッセージ・リアクションの監視、文字数の正式判定、任意の日時指定、テンプレート、イベント連動は未対応です。承認後の送信結果が不明な場合は重複防止のため自動再送せず、Bufferでの確認を求めます。WorkersやD1の設定、登録方法、実際のサービス条件は接続試験時に確認します。
