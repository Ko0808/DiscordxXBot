# Discord → Buffer → X の接続準備

投稿受付チャンネルで本文と画像に `@xXbot` を添えて送信します。公開に必要な許可を確認した投稿者本人がBotの返信の「メイン」か「サブ」を押すと、素材として受け付けます。広報担当者がWebの「素材を確認」で本文や画像を整えて承認に送り、承認担当者が確認するとBufferへ予約します。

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

メンション受信はDiscord Gateway、投稿先ボタンの処理はWorkerのInteractions Endpointを使います。`/投稿申請` は従来どおり直接承認に送る別経路であり、素材一覧には入りません。

PowerShellで `powershell -ExecutionPolicy Bypass -File .\scripts\register-command.ps1` を実行し、Application ID、サーバーID、Bot Tokenを入力します。トークンの入力は画面に表示されません。このスクリプトはコマンドを個別に登録・更新します。

## 広報パネル

管理者がパネルを置きたいチャンネルで `/広報パネル 設置:true` を実行し、Botが送った案内をピン留めします。Webの設定後に設置すると、案内から「Webで広報管理を開く」を押せます。以前の案内にある「広報パネルを開く」からもWebへ移動できます。「投稿状況」はDiscord内でも確認できます。

## Web広報管理

Cloudflareの本番Workerを使います。たとえばWorkerが `https://discordxxbot.fortuneko.workers.dev` なら、入口は `https://discordxxbot.fortuneko.workers.dev/admin` です。

1. Discord Developer Portalで現在のBotと同じアプリを開き、**OAuth2 → Redirects** に `https://discordxxbot.fortuneko.workers.dev/admin/callback` を登録します。別のドメインを使う場合はWorkerの実際のURLに合わせます。
2. CloudflareのWorkerに `ADMIN_ORIGIN` と `DISCORD_APPLICATION_ID` を **Text** として設定します。前者はWorkerのHTTPS URLのホストまで、後者はDiscord Developer PortalのApplication IDです。
3. 同じWorkerにOAuth2のClient Secretを `DISCORD_CLIENT_SECRET` として **Secret** で設定し、デプロイします。
4. `/広報パネル 設置:true` で案内を再設置し、Webのログインを確認します。

Discordサーバーに所属している人はWebでログインして投稿を申請できます。`DISCORD_APPROVER_ROLE_ID` を持つ人は、DiscordとWebのどちらでも同じ申請を承認・差し戻しできます。Webのイベント登録とテンプレート編集も、初期設定では同じロールで行えます。管理だけ別のロールに割り当てる場合は、そのIDを `DISCORD_WEB_MANAGER_ROLE_ID` に設定します。投稿や承認、編集、削除の直前には現在のロールをBotで確認します。

### Webログインと権限確認

Discord OAuth2 は本人確認（`identify`）に使います。所属とロールは同じサーバーに参加しているBotが個別に確認します。既存の `DISCORD_BOT_TOKEN` と `DISCORD_GUILD_ID` を使います。Webの権限確認はPCのメンション受付プロセスに依存しません。

- 初回ログイン時にD1のセッション・権限・待機時間のテーブルを自動作成します。旧方式から切り替わったら一度ログインし直してください。既存の投稿や素材はそのままです。
- セッションは最長8時間有効です。ブラウザーにはランダムなID、D1にはそのハッシュなどを保存し、DiscordのOAuthトークンはログイン処理後に保存しません。ログアウト時にそのセッションを失効させます。
- 閲覧時はD1に保存したロールを最長60秒使います。30秒経過後の閲覧時にバックグラウンドで更新し、60秒を過ぎたら再確認が完了してから表示します。文字数の計算はログイン状態だけを確認します。
- Discordが権限確認を制限した場合、指定の待ち時間をサーバー単位で共有します。権限を確認できない状態での更新は行いません。表示された秒数が経過したら操作をやり直してください。

Web管理画面の「イベント計画」は月別カレンダーから開催日を選べます。イベント詳細で、告知・リマインダー・レポートの原稿状況を確認できます。開催日を変更したときは、すでにBufferに登録された関連投稿の予定も確認します。

「投稿を作る」からテンプレートや自由投稿を選び、本文・画像をプレビューして承認に送ります。Webから送った投稿もDiscordの承認チャンネルに届きます。過去の申請でWebから承認カードが見つからない場合は、Discordに残っている元のカードを確認してください。

「素材を確認」は広報管理ロールのみ利用できます。素材から投稿案を作るときは、元画像を使用、差し替え、または除外できます。送信結果が不明になった素材は「送信結果を要確認」と表示し、自動で再送しません。Discordの承認チャンネルと投稿状況を確認してください。

「素材を募集する」で内容と締切を指定すると、素材受付チャンネルに募集が届きます。メンバーはその募集に返信し、本文にも明示的に `@xXbot` を入れて送信してから投稿先を選びます。募集ごとの提出数と締切をWebで確認でき、早めに締め切ることもできます。募集への返信以外の投稿は自主提出として扱います。

素材の見送り、承認担当による差し戻し、Bufferへの登録成功時には、元の受付チャンネルで提出者にメンション付きで結果を伝えます。差し戻し理由は通知に含めません。通知に失敗しても処理は取り消さず、Workerのログに記録します。

自動配置では開始と期限を入力すると最初の空き枠が表示されます。申請と承認の両方で再確認します。承認前に枠が埋まった場合や差し戻された場合は「投稿状況」から該当の申請を開き、広報担当が「修正して再申請」を選びます。前の承認カードを取得できない場合は画像を再添付するか、画像なしを明示してください。再申請すると旧申請は履歴に残り、旧カードからの承認は無効になります。予約済みやBufferへの登録結果が不明な申請は再申請できません。

## 自動予約

Webで作成する投稿は、日時指定、イベント日からの逆算（18時）、投稿可能期間内の自動配置を選べます。自動配置はBufferの予定とこのシステムで確保した枠を確認し、日本時間12・15・18・21時のうち、既存の投稿から1時間以上離れた最初の枠を選びます。予定を取得できない場合や期間内に空きがない場合は予約しません。Bufferへの登録と他の利用者によるBuffer上での直接予約は原子的に連携できないため、同時操作時はBufferで予定を確認してください。

以下は従来のDiscord直接申請など、予約方法を指定していない投稿の動作です。

- メインの本文に「開催3日前！」や「あと3日！」といった表記があれば、登録された開催日から投稿日を逆算します。テンプレートから選択したイベントや、本文から一意に一致するイベントを使います。対象を特定できないときは承認担当者がカードで選びます。予定時刻が過ぎていれば「要対応」として表示します。実績が少ないときの時刻は日本時間18時です。
- それ以外のメイン投稿とサブ投稿は、実績が少ない間はBufferの次の空き枠に入ります。インプレッションで判断する場合は、WorkerにGeminiの個人用APIキーを `GEMINI_API_KEY` Secretとして、利用する構造化出力対応モデル名を `GEMINI_MODEL` として登録します。Bufferの個人APIキーで過去投稿のインプレッションを取得できることも確認します。
- 初期設定では、公開後3日以上が経過した投稿のうち、インプレッションが取得できる投稿がアカウントごとに8件以上になったらAI判断を使います。メインは本文と実績、サブは曜日・時刻とインプレッションだけをGeminiに渡します。候補は日本時間12時、15時、18時、21時で、カウントダウンは逆算した日に限定します。

## 現在の制限

画像付き申請を使うには、Workerに `BUFFER_ORGANIZATION_ID` を設定し、既存の投稿権限に加えて `assets:write` を持つBuffer APIキーを使います。JPEGまたはPNGを1枚、5 MBまで添付できます。テンプレートから画像付き申請を送る場合は、承認用チャンネルでBotに「ファイルを添付」も許可します。Discordの添付URLには有効期限があるため、取得できない場合は画像を添付し直します。

素材の画像は元のDiscordメッセージを参照します。広報が承認に送る前に元メッセージや画像が削除・差し替えされた場合は使えないため、投稿者に再送を依頼してください。システムが素材画像の永続コピーを保存するわけではありません。

承認後の送信結果が不明な場合は、再申請する前にBufferのキューで登録結果を確認します。
