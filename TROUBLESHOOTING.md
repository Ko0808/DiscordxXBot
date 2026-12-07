# Discord → Buffer → X のトラブル記録

2026年12月7日までの接続試験で発生した問題をまとめています。画像付き投稿がBufferのキューに入ったことを確認済みです。

## 最初に確認すること

Discordで操作した時刻のCloudflare WorkersのObservabilityを開き、対象Workerの `POST /interactions` を探します。見つからない場合は時間範囲とフィルター、DiscordのInteractions Endpoint URL、対象サーバーへのアプリのインストールを確認します。ブラウザでURLを開いた時の `GET /interactions` はDiscordの操作とは別で、この実装では404が返ります。`No event found` は選択条件に一致するログがないことを示します。

POSTが401なら署名検証、200でも処理が終わらない場合は同時刻のWorkerログとDiscordのメッセージを確認します。Bufferへの登録結果が不明な場合は、再申請の前にBufferのキューを確認します。

## Gitの所有者エラー

**見分け方** `fatal: detected dubious ownership in repository` が表示され、Git操作が失敗します。

**原因** リポジトリの所有者とPowerShellを実行するWindowsユーザーが異なっていました。

**解決方法** 自分のPC上でこのフォルダーを信頼する場合、以下をPowerShellで実行します。

```powershell
git config --global --add safe.directory C:/Users/koupe/Documents/MyApp/DiscordXBot
git status
```

コミットには `git add .`、`git commit -m "変更内容"`、`git push` を使います。`note.txt` はGitに含めない設定です。

## CloudflareのD1設定エラー

**見分け方** デプロイ時に `binding DB of type d1 must have a valid database_id specified`、コード `10021` が出ます。

**原因と解決方法** `wrangler.toml` のD1バインディングに実在するデータベースIDを指定する必要がありました。Cloudflareの対象D1のIDを設定して再デプロイします。Worker名の不一致警告については、設定名をCloudflare Builds側の `discordxxbot` に合わせました。

## PowerShellの文字化け

**見分け方** コマンド登録スクリプトの日本語が文字化けし、`UnexpectedToken` や閉じ括弧に関する構文エラーが出ます。

**原因と解決方法** Windows PowerShellがスクリプトの文字コードを正しく解釈できませんでした。表示文言をASCIIにした修正版を使い、`powershell -ExecutionPolicy Bypass -File .\scripts\register-command.ps1` を実行します。

## Discordコマンドの登録エラー

**見分け方** `internal network error`、コード `40333` が返ります。

**原因と解決方法** Discord側や通信経路の一時的な問題が考えられますが、今回のログでは特定できません。時間を置いて再実行し、継続する場合はDiscordの障害状況と通信環境を確認します。

**見分け方** `Missing Access`、コード `50001` が返ります。

**原因と解決方法** 対象サーバーへのアクセス不足などで発生します。アプリIDとサーバーIDを確認し、Developer PortalのInstallationでギルドインストールに `bot` と `applications.commands` を設定します。インストールリンクから、サーバーを管理できるアカウントで対象サーバーに追加します。今回その後コマンドは動作しましたが、直接原因は確定していません。

## Bufferの組織ID取得エラー

**見分け方** GraphQLで `An unexpected error occurred`、`INTERNAL_SERVER_ERROR` が返り、入力欄の `$` に赤線が表示されました。

**原因と解決方法** この情報だけでは原因を特定できません。`$` はGraphQLの変数に使う記号です。クエリ本文と変数のJSONをそれぞれの欄に入力し、APIキーと権限を確認します。組織IDはその後取得できました。

## Discordが時間内に応答しない

**見分け方** 「アプリケーションが応答しませんでした」と表示されます。

**原因と解決方法** 応答の遅延、署名検証の失敗、Workerへの未到達などで起こります。POSTの有無とHTTPステータスを確認します。現在のWorkerは先にDiscordへ応答し、DBや外部通信を後で行います。200でもメッセージが更新されない場合は同時刻の `Post submission` や `Post decision` のエラーログを確認します。

## Discordの署名検証が401

**見分け方** DiscordからのPOSTが401になり、`Discord signature rejected` と理由が記録されます。

**原因と解決方法** 今回、CloudflareのRuntime variables and secretsが空の状態がありました。対象WorkerのProductionに、Discord Developer Portalの対象アプリの公開キーを `DISCORD_PUBLIC_KEY` として設定し、デプロイに反映します。公開キーとBot Tokenは別です。`keep_vars = true` は既存の変数を維持する設定です。Secretsの値をGitに書き込まないでください。

`missing_public_key` は未設定、`invalid_public_key_format` は形式不正、`signature_mismatch` は指定キーで署名が一致しなかったことを示します。Discordによる無効な署名の検査でも不一致が発生するため、単発の警告だけで設定ミスとは断定できません。実際の操作と同時刻の応答を確認します。

## 添付欄がない、または画像が形式エラーになる

**見分け方** 画像欄が表示されない場合は、最新のWorkerをデプロイし、コマンド登録スクリプトを再実行します。

**見分け方と原因** 5 MB以下のPNGやJPEGでも形式エラーが出たときは、Discordの一時添付URLやMIMEタイプの省略に以前の判定が対応していませんでした。

**解決方法** 修正版では一時添付URLとMIME省略を受け付け、取得したデータもJPEGまたはPNGとして確認します。上限は5,000,000バイトです。再発したら表示内容と同時刻の `Discord attachment rejected` の理由を確認します。

## 承認後に画像を取得・送信できない

**見分け方** 「画像を送れなかったため予約していません」や「Discordから添付画像を取得できませんでした」と表示されます。

**原因** 最後に再現したエラーは、Workerの互換日付で未対応の `redirect: 'error'` を指定し、Discordへの通信前に失敗していました。同じ指定はBufferへの画像送信にもありました。以前の汎用エラーには複数の原因が含まれるため、すべての原因が同じとは断定できません。

**解決方法** コミット `76a9f1e` で両方を `manual` に変更しました。本番と同じ互換日付のローカルWorkers環境で修正前のエラーと修正後の画像付き予約を確認し、実際のBufferのキューへの登録も確認できました。

再発時は `Image transfer failed` の理由を確認します。`discord_http_403` や `discord_http_404` の場合は画像URLの期限切れなどを確認し、画像を添付して再申請します。`buffer_http_401` はAPIキー、`buffer_http_403` はAPIキーの `assets:write` 権限と組織IDを確認します。`buffer_asset_not_ready` はBufferが画像の登録完了を返していない状態です。これらの画像処理エラーは予約処理の前に表示されます。

## Bufferの予約結果が不明

**見分け方** 「Bufferへの登録結果を確認できません」と表示されます。

**原因と解決方法** Bufferへの登録要求後、成功したか確認できなかった状態です。重複を避けるためBufferのキューを先に確認します。投稿がなければ再申請し、存在する場合はその投稿を確認します。
