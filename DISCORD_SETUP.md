# Discord → Buffer → X の接続準備

投稿受付チャンネルで本文と画像に `@xXbot` を添えて送信します。Botの返信にある「メイン」か「サブ」を投稿者本人が押すと、本文と画像を確認して承認チャンネルへ送ります。結果は投稿者本人にだけ表示されます。承認担当ロールの人が承認すると、Botが公開日時を決めてBufferに登録します。

## 外部サービスで必要なもの

1. CloudflareアカウントとWorkers・D1の利用設定。
2. Discord Developer Portalでアプリを作成し、対象サーバーにアプリを追加。Application ID、Public Key、Bot Tokenを取得します。サーバーIDと、承認担当者に付与するロールのIDも必要です。
3. BufferにXアカウントを接続し、APIキーを作成します。メインとサブそれぞれのBuffer channel IDと、各アカウントのキューの投稿時刻設定が必要です。まず片方だけでも試せます。

**Bot TokenやBuffer APIキーはチャットに貼らないでください。** ローカルの環境変数やCloudflareのSecretsに設定します。

## 実行環境の準備（開発者向け）

Wranglerを用意しCloudflareにログインした後、`npx wrangler d1 create discord-x-bot` を実行し、表示されたIDを `wrangler.toml` の `database_id` に入れます。その後 `npx wrangler d1 execute discord-x-bot --remote --file=worker/schema.sql` を実行します。

WorkerのSecretsとして `DISCORD_PUBLIC_KEY`, `DISCORD_GUILD_ID`, `DISCORD_APPROVER_ROLE_ID`, `BUFFER_API_KEY`, `BUFFER_MAIN_CHANNEL_ID`, `BUFFER_SUB_CHANNEL_ID` を設定します（`npx wrangler secret put 名前`）。未使用の投稿先のChannel IDは省略できます。デプロイ後、DiscordアプリのInteractions Endpoint URLに `https://<workerのURL>/interactions` を設定します。

直近の投稿を取得するため、Workerに `DISCORD_BOT_TOKEN` をSecretとして登録し、`DISCORD_APPROVAL_CHANNEL_ID` に承認担当者用チャンネルのIDを設定します。Discord Developer PortalのBot設定でMessage Content Intentを有効にします。Botに投稿元チャンネルの「チャンネルを見る」「メッセージ履歴を読む」と、承認チャンネルの「チャンネルを見る」「メッセージを送信」「リンクを埋め込む」を許可します。Bot TokenをチャットやGitに貼らないでください。

## メンション受付を起動する

1. Workerの変数 `DISCORD_INTAKE_CHANNEL_ID` に、本文と画像を募集するDiscordチャンネルのIDを登録します。Botにそのチャンネルの「チャンネルを見る」「メッセージ履歴を読む」「メッセージを送信」を、承認チャンネルの「ファイルを添付」も許可します。
2. 常時稼働するNode.js 22.13以上の環境でこのリポジトリを開きます。環境変数に `DISCORD_BOT_TOKEN`、`DISCORD_GUILD_ID`、`DISCORD_INTAKE_CHANNEL_ID` を設定します。Workerと同じDiscordアプリ、サーバー、受付チャンネルを指定します。ローカルで試す場合はGit管理外の `.env` でも設定できます。
3. `npm ci` の後に `npm run gateway` を実行します。`Discord mention receiver ready` が出たら受付を開始しています。本番で使う場合はこのプロセスを常時稼働させ、停止後に再起動できるようにします。

メンション受信はDiscord Gateway、投稿先ボタンの処理は既存WorkerのInteractions Endpointを使います。受信用プロセスの起動前は `/投稿申請` を利用できます。

PowerShellで `powershell -ExecutionPolicy Bypass -File .\scripts\register-command.ps1` を実行し、Application ID、サーバーID、Bot Tokenを入力します。トークンの入力は画面に表示されません。このスクリプトはコマンドを個別に登録・更新します。

## 広報パネル

管理者がパネルを置きたいチャンネルで `/広報パネル 設置:true` を実行し、Botが送った案内をピン留めします。Webの設定後に設置すると、案内から「Webで広報管理を開く」を押せます。以前の案内にある「広報パネルを開く」からもWebへ移動できます。「投稿状況」はDiscord内でも確認できます。

## Web広報管理

Cloudflareの本番Workerを使います。たとえばWorkerが `https://discordxxbot.kouperc2004.workers.dev` なら、入口は `https://discordxxbot.kouperc2004.workers.dev/admin` です。

1. Discord Developer Portalで現在のBotと同じアプリを開き、**OAuth2 → Redirects** に `https://discordxxbot.kouperc2004.workers.dev/admin/callback` を登録します。別のドメインを使う場合はWorkerの実際のURLに合わせます。
2. CloudflareのWorkerに `ADMIN_ORIGIN` と `DISCORD_APPLICATION_ID` を **Text** として設定します。前者はWorkerのHTTPS URLのホストまで、後者はDiscord Developer PortalのApplication IDです。
3. 同じWorkerにOAuth2のClient Secretを `DISCORD_CLIENT_SECRET` として **Secret** で設定し、デプロイします。
4. `/広報パネル 設置:true` で案内を再設置し、Webのログインを確認します。

Discordサーバーに所属している人はWebでログインして投稿を申請できます。`DISCORD_APPROVER_ROLE_ID` を持つ人は、DiscordとWebのどちらでも同じ申請を承認・差し戻しできます。Webのイベント登録とテンプレート編集も、初期設定では同じロールで行えます。管理だけ別のロールに割り当てる場合は、そのIDを `DISCORD_WEB_MANAGER_ROLE_ID` に設定します。各操作でDiscordの現在のロールを確認します。

Web管理画面の「イベント計画」は月別カレンダーから開催日を選べます。イベント詳細で、告知・リマインダー・レポートの原稿状況を確認できます。開催日を変更したときは、すでにBufferに登録された関連投稿の予定も確認します。

「投稿を作る」からテンプレートや自由投稿を選び、本文・画像をプレビューして承認に送ります。Webから送った投稿もDiscordの承認チャンネルに届きます。過去の申請でWebから承認カードが見つからない場合は、Discordに残っている元のカードを確認してください。

## 自動予約

- メインの本文に「開催3日前！」や「あと3日！」といった表記があれば、登録された開催日から投稿日を逆算します。テンプレートから選択したイベントや、本文から一意に一致するイベントを使います。対象を特定できないときは承認担当者がカードで選びます。予定時刻が過ぎていれば「要対応」として表示します。実績が少ないときの時刻は日本時間18時です。
- それ以外のメイン投稿とサブ投稿は、実績が少ない間はBufferの次の空き枠に入ります。インプレッションで判断する場合は、WorkerにGeminiの個人用APIキーを `GEMINI_API_KEY` Secretとして、利用する構造化出力対応モデル名を `GEMINI_MODEL` として登録します。Bufferの個人APIキーで過去投稿のインプレッションを取得できることも確認します。
- 初期設定では、公開後3日以上が経過した投稿のうち、インプレッションが取得できる投稿がアカウントごとに8件以上になったらAI判断を使います。メインは本文と実績、サブは曜日・時刻とインプレッションだけをGeminiに渡します。候補は日本時間12時、15時、18時、21時で、カウントダウンは逆算した日に限定します。

## 現在の制限

画像付き申請を使うには、Workerに `BUFFER_ORGANIZATION_ID` を設定し、既存の投稿権限に加えて `assets:write` を持つBuffer APIキーを使います。JPEGまたはPNGを1枚、5 MBまで添付できます。テンプレートから画像付き申請を送る場合は、承認用チャンネルでBotに「ファイルを添付」も許可します。Discordの添付URLには有効期限があるため、取得できない場合は画像を添付し直します。

承認後の送信結果が不明な場合は、再申請する前にBufferのキューで登録結果を確認します。
