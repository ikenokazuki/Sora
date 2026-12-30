#!/usr/bin/env bash
# ビルドしたイメージの中で、静的取得の native とブラウザの整合を確かめる。
# .github/workflows/containerfile-check.yml（Containerfile などを変える PR）と、docker-publish.yml（押す候補のイメージ）と、wreq-native-update.yml（上流の新しい rev の試しビルド）が使う。
#   1. Sora の実行ファイル（/app/sora）が版を出し、wreq-js の native（Containerfile で置き換えたもの）を、隣の node_modules から読めて（公開のイメージそのもので）、
#      一時フォルダに書き出さない。確認用の node_modules の native も、置き換えたものである（scripts/image-smoke.ts）
#   2. ブラウザ（イメージの Chromium）と静的取得（自前の native）が、同じ ClientHello を送る（scripts/tls-fingerprint/run.ts。docs/browser-alignment.md）
#   3. Chromium が別 uid で動き、運用者の秘密を読めない（scripts/browser-isolation-check.ts。設計: docs/superpowers/specs/2026-11-12-isolation-design.md）
#   4. --cap-drop=ALL（uid を落とすのに要る capability が無い）でも、ブラウザが起動して描画でき、落とせないことを警告で知らせる（scripts/browser-capdrop-check.ts）
#   5. --cap-drop=ALL に、uid を落とすのに要る 5 つ（CHOWN・DAC_OVERRIDE・KILL・SETGID・SETUID）だけを足した運用でも、3 が通る
#   6. Docker の既定の seccomp を、ユーザー名前空間を許す版（deploy/seccomp-sora.json）に替えると、Chromium のサンドボックスが有効になる（SORA_BROWSER_SANDBOX=on。有効にできなければ失敗する）
#   7. 6 に、--cap-drop=ALL と、uid を落とすのに要る 5 つの capability、no-new-privileges を足した運用でも、サンドボックスが有効になる
#   8. ブラウザの通信を、出口のゲートウェイ（SORA_EGRESS_GATEWAY=on）に通すと、内部の宛先は断られ、名前はゲートウェイが解決し、ClientHello は変わらない（scripts/browser-egress-check.ts）
#   9. 8 を、7 と同じ硬化した運用（サンドボックス有効）でも確かめる
#  10. 静的取得（wreq-js。イメージの自前の native）の通信を、出口のゲートウェイに通すと、DNS rebinding は断られ、名前はゲートウェイが解決し、ClientHello は変わらない（scripts/static-egress-check.ts）
#  11. Bun の fetch と、通信する子プロセス（同梱の Yahoo 検索バイナリ・住所データの構築）の通信を、出口のゲートウェイに通すと、内部の宛先は断られ、NO_PROXY でも迂回せず、名前はゲートウェイが解決し、許す宛先の一覧（SORA_EGRESS_ALLOW_HOSTS）に挙げた宛先だけが内部の IP でも届く（scripts/fetch-egress-check.ts）
#  12. 本物のアプリ（認証のミドルウェア → MCP・REST）を、本物の Bun.serve に載せると、MCP の tenant は認証が決めたものだけ（同じ鍵はどの書き方でも同じ tenant・誤った Bearer と正しい X-API-Key は通らない・匿名は鍵を持つ利用者と別）で、ループバックからでも鍵が要り（鍵なしの通過は廃止）、鍵ファイル（SORA_AUTH_KEYS_FILE）は鍵ごとに別の tenant で、匿名を認めず、読めないときは 503。保存済みのセッションで得たページは、共有キャッシュ経由で別の tenant に返らず、ウォッチは、別の tenant の一覧に出ず、確認も削除もできない。map_site は、呼んだ tenant の保存済みのセッションで取り、結果を別の tenant に返さず、POST /cache/clear は、admin の鍵だけが全員分を消し、ほかの鍵は自分の tenant の分だけ消す。SORA_MODULES で絞ったモジュールの経路は、REST でも閉じる。SORA_ISOLATION=strict では、増幅の上限（サイトマップ・パターン・セレクタ）を締め、ブラウザを利用者ごとに別のプロセスで動かす（セッションを持つ利用者は 4 人まで。5 人目は 429）（scripts/auth-check.ts）
#  13. PDF の解析が、別プロセス（イメージの /app/sora の --sora-child=pdf-parse）で動き、メモリの暴走（Flate で膨らむ PDF）を、その解析のプロセスだけで止める。コンテナのメモリを 1GB に絞る。既定の運用と、推奨の strict の運用（13b）の両方（scripts/pdf-isolation-check.ts）
#  14. PDF の解析の別プロセスが、本体（root）と別の uid（65530・65531）に落ちて動き、権限を持たず、運用者の秘密（環境変数・DB）にも、同時に動くもう 1 件にも届かず、終わったあとにプロセスもファイルも残さない。推奨の strict の運用（14b）と、落とす capability が足りない運用（--cap-drop=ALL。standard は従来どおり動き、strict の起動の確認は断る。14c）も（scripts/pdf-uid-check.ts）
#  15. 実機の確認スクリプト（scripts/vps-check.sh）を、推奨の運用（strict・--cap-drop=ALL に 5 つ・seccomp・no-new-privileges・メモリと PID の上限・読み取り専用・
#      鍵のディレクトリを :ro）で動かした、本物の strict のコンテナに当てる。コンテナの設定（inspect）・起動のログ・HTTP（鍵の関所・内部の宛先の拒否・Chromium の起動）・
#      コンテナの中のプロセスの確認が、FAIL なしで通る。ランナーの外の通信と、ホストのネットワークには依存しない（--offline・--skip-network）
#  16. 本文の抽出（rs-trafilatura）の別プロセスが、本体（root）と別の uid（64000〜。同時の抽出は 1 件ずつ別）に落ちて動き、秘密にも、もう 1 件にも届かず、
#      本物の抽出の結果は落とす前と同じ。推奨の strict の運用（16b）と、落とす capability が足りない運用（16c。strict は抽出コマンドを動かさない）も（scripts/rs-uid-check.ts）
#  17. Sora が起動する Chromium（イメージの版）の WebRTC は、UDP を直接送らない。対照の指定なしの Chromium からは届くことも確かめる（src/browser_webrtc_udp.test.ts。
#      飛ばされたら何も確かめていないので、2 件とも実行されたことも確かめる）
#  18. ページの変換が、別プロセス（イメージの /app/sora の --sora-child=html-convert）で、本体（root）と別の uid（本文の抽出と同じ 64000〜の範囲）に落ちて動き、本体の中の変換と同じ結果を返し、
#      子の中の本文の抽出も動き、メモリの暴走を、その変換のプロセスだけで止める。コンテナのメモリを 1GB に絞る。既定の運用と、推奨の strict の運用（18b）の両方（scripts/convert-isolation-check.ts）
#  19. 静的取得の wreq-js（イメージの自前の native。vendor/wreq-js/body-cancel.patch を当てたもの）で、読み込みをやめた本文（取り消し・読みかけの取り消し・要求の時間切れ）の
#      接続がすぐ閉じ、ふつうの読み込みは変わらない（scripts/wreq-cancel-check.ts）
#  20. HTS の推測に使う zeiban の実行ファイル（/app/node_modules/zeiban-bin-linux-x64/zeiban）が、子の uid（64000）で、distroless の土台で動く
#  21. Sora が起動する Chromium（イメージの版）が、タブを作るたびに、人が見ないブラウザ自身の画面（アドレスバーの候補など）を裏で読み込まない
#      （読み込むと、1 ページあたり CPU を約 1 秒余分に使う。止める機能名は、版が上がると変わりうる。飛ばされたら何も確かめていないので、実行されたことも確かめる）
# 使い方: scripts/verify-image.sh <イメージ>（どれかが失敗すれば、終了コードは 0 でない）。イメージは、この作業ツリーの Containerfile で作ったもの。
# 公開のイメージには、bun も node_modules も無い（Sora の実行ファイルに入っている）。確認のスクリプトはソースから bun で動かすので、
# 公開のイメージに、同じ Containerfile の prod-deps 段の bun と node_modules（本番依存と自前の native）を足した、確認用のイメージを作って使う。
# src と scripts を /app に置くのは、bare の import を、その /app/node_modules から解決させるため。子（PDF の解析・ページの変換）は、
# 確認用のイメージでも、イメージの /app/sora を --sora-child で起動する（src の入口の探し方が /app/sora を見つける）。
# 15（実機の確認）と 20（zeiban）は、公開のイメージそのものを動かす。
set -euo pipefail
cd "$(dirname "$0")/.."
image="${1:?イメージを渡す}"

verify="sora-verify-image:$$"
deps="sora-verify-deps:$$"
vps_name="sora-vps-check-$$"
vps_keys=''
verify_ctx="$(mktemp -d)"
cleanup() {
  docker rm -f "$vps_name" >/dev/null 2>&1 || true
  [ -z "$vps_keys" ] || rm -rf "$vps_keys"
  rm -rf "$verify_ctx"
  docker rmi -f "$verify" "$deps" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker build -q -f Containerfile --target prod-deps -t "$deps" . >/dev/null
printf 'FROM %s AS deps\nFROM %s\nCOPY --from=deps /usr/local/bin/bun /usr/local/bin/bun\nCOPY --from=deps /app/node_modules /app/node_modules\n' "$deps" "$image" >"$verify_ctx/Containerfile"
docker build -q -f "$verify_ctx/Containerfile" -t "$verify" "$verify_ctx" >/dev/null

# 1. 公開のイメージそのもの（確認用の node_modules を重ねない）で、実行ファイルが、イメージに置いた native を読む
native_report="$(docker run --rm "$image" --check-native 2>&1)" || { echo "公開のイメージの実行ファイルが、wreq-js の native を読めない: $native_report" >&2; exit 1; }
grep -qF '"loaded":["/app/node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node"]' <<<"$native_report" \
  || { echo "公開のイメージの実行ファイルが、native を想定の場所から読んでいない: $native_report" >&2; exit 1; }
docker run --rm \
  -v "$PWD/scripts/image-smoke.ts:/app/image-smoke.ts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/image-smoke.ts

docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/tls-fingerprint/run.ts

# 3. Chromium が root でなく別 uid で動き、運用者の秘密（ここでは偽の値）を読めず、プロファイルが後始末される（scripts/browser-isolation-check.ts）
docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_API_KEY=sk-verify-image-fake-secret \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/browser-isolation-check.ts

# 4. --cap-drop=ALL のコンテナ（uid を落とせない）でも、ブラウザが起動して描画でき、従来どおり（root）に戻る。既定の挙動が、硬化した運用を壊さないことの確認
docker run --rm --cap-drop=ALL \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/browser-capdrop-check.ts

# 5. --cap-drop=ALL に、uid を落とすのに要る 5 つだけを足した運用（硬化した Docker の例）でも、3 の確認が通る。KILL が無いと、root の Sora が、別 uid の
#    Chromium に信号を送れず、puppeteer の後始末の kill が EPERM になって、Bun が異常終了する（起動に失敗したときなどに、2 回に 1 回ほど）
docker run --rm --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=KILL --cap-add=SETGID --cap-add=SETUID \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_API_KEY=sk-verify-image-fake-secret \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/browser-isolation-check.ts

# 6. Docker の既定の seccomp は、ユーザー名前空間を作る syscall を止めるので、Chromium のサンドボックスが使えない（3 の既定では、使えなければ off に戻る）。
#    それを許す版（deploy/seccomp-sora.json。docs/reference.md 4.5）を渡すと、有効になる。SORA_BROWSER_SANDBOX=on なので、有効にできなければ、起動に失敗する
docker run --rm --security-opt "seccomp=$PWD/deploy/seccomp-sora.json" \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_API_KEY=sk-verify-image-fake-secret -e SORA_BROWSER_SANDBOX=on \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/browser-isolation-check.ts

# 7. 6 に、硬化した運用（--cap-drop=ALL に 5 つだけを足す・no-new-privileges）を重ねても、サンドボックスが有効になる
docker run --rm --security-opt "seccomp=$PWD/deploy/seccomp-sora.json" --security-opt no-new-privileges \
  --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=KILL --cap-add=SETGID --cap-add=SETUID \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_API_KEY=sk-verify-image-fake-secret -e SORA_BROWSER_SANDBOX=on \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/browser-isolation-check.ts

# 8. ブラウザの通信を、出口のゲートウェイ（SORA_EGRESS_GATEWAY=on。確認のスクリプトが設定する）に通す。内部の宛先（ループバック）はゲートウェイが断り、名前はゲートウェイが解決し、
#    ブラウザの ClientHello は、ゲートウェイ越しでも直接のときと変わらない（scripts/browser-egress-check.ts。設計 1）
docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/browser-egress-check.ts

# 9. 8 を、7 と同じ硬化した運用（サンドボックス有効・--cap-drop=ALL に 5 つだけ・no-new-privileges）でも確かめる。サンドボックスの中のブラウザも、ゲートウェイに届くこと
docker run --rm --security-opt "seccomp=$PWD/deploy/seccomp-sora.json" --security-opt no-new-privileges \
  --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=KILL --cap-add=SETGID --cap-add=SETUID \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_BROWSER_SANDBOX=on \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/browser-egress-check.ts

# 10. 静的取得（wreq-js。イメージの自前の native）の通信を、出口のゲートウェイ（SORA_EGRESS_GATEWAY=on。確認のスクリプトが設定する）に通す。DNS rebinding（検査のときは解決できない名前が、
#     ゲートウェイの解決では内部の IP になる）は断られ、名前はゲートウェイが解決し、TLS の ClientHello は、ゲートウェイ越しでも直接のときと変わらない（scripts/static-egress-check.ts。設計 1）
docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/static-egress-check.ts

# 11. Bun の fetch（固定の提供元・webhook など）と、通信する子プロセス（同梱の Yahoo 検索バイナリ・住所データの構築）の通信を、出口のゲートウェイ（SORA_EGRESS_GATEWAY=on。
#     確認のスクリプトが設定する）に通す。内部の宛先は断られ、環境変数 NO_PROXY が挙げていても、迂回せず（Bun も、Yahoo のバイナリも、NO_PROXY の宛先には、プロキシを使わず直接つなぐ）、
#     名前はゲートウェイが解決する（scripts/fetch-egress-check.ts。設計 1）
docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/fetch-egress-check.ts

# 12. 認証の入口（設計 4。E20・E22〜E24）。本物のアプリを、src/index.ts と同じ待ち受けの本物の Bun.serve に載せて、HTTP で叩く。
#     MCP の tenant は認証が決めたものだけ（同じ鍵は X-API-Key でも Bearer の大文字小文字違いでも同じ tenant。誤った Bearer と正しい X-API-Key は 401。匿名は鍵を持つ利用者と別の scope）。
#     ループバックは特別ではない（127.0.0.1・::1 から、X-Forwarded-For・X-Real-IP つきでも、廃止した鍵なしの通過の設定を置いたままでも、鍵が要る）。
#     鍵ファイル（SORA_AUTH_KEYS_FILE）は鍵ごとに別の tenant（MCP のセッションも、サイトごとの Cookie も）で、匿名は SORA_ALLOW_ANONYMOUS=true でも 401、最初から読めないときは 503
#     共有キャッシュ（設計 5。E25）: ある tenant が、保存済みのセッション（Cookie）で得た個人向けのページを、別の tenant に返さない（ログインしていない tenant どうしは共有する）
#     ウォッチ（設計 5。E26）: ある tenant が登録したウォッチは、別の tenant の一覧に出ず（通知先・取得した内容も）、確認も削除もできない。id を省いた確認は、呼んだ tenant の分だけ
#     map_site（設計 5。E27）: robots.txt・サイトマップを、呼んだ tenant の保存済みのセッションで取り、保存済みのセッションで見えた map を、別の tenant に返さない（ログインしていない tenant どうしは共有する）
#     管理者の鍵と POST /cache/clear（設計 5。E28）: 鍵ファイルの admin: true の鍵だけが、全員分（共有のキャッシュも）を消せる。ほかの鍵は、自分の tenant のキャッシュだけ。admin は鍵ごとの属性。鍵ファイルを使わない運用（鍵が 1 つ）は、これまでどおり全体
#     REST のモジュール（設計 5。E29）: SORA_MODULES=web にすると、/watch/*・/trade/* など web 以外の経路は、REST でも 404（MODULE_DISABLED）。認証のあとに検査する（鍵のない要求は 401）。/openapi.json にも載らない。既定（all）では開いている
#     増幅の上限（設計 6。E30）: SORA_ISOLATION=strict で、map_site は robots.txt の Sitemap: 行の先頭 5 つだけを取り（100 行並べた悪意のあるサイトでも、通信は 5 回）、crawl のパターンとセレクタは 20 個まで（21 個は 400）。既定（standard）では、緩い値（51 個のセレクタは通り、Sitemap: は 5 行より多く取る）
#     ブラウザの枠（設計 6。E31・E32）: SORA_ISOLATION=strict で、枠を全部埋め、ある tenant の待ちを上限（10 件）まで埋めると、その tenant の /browser/action・荷物追跡（UPS）・楽曲認識（アップロード）は、待たされず 429（Retry-After つき）。browser_action の入力の上限（21 個のアクション）は、枠の待ちより先に検査して 400。別の tenant は断られない（main の src に当てると、待たされて失敗する）
#     ブラウザセッション（設計 6。E34）: SORA_ISOLATION=strict で、本物のブラウザ（イメージの Chromium）に、同じ ID を別の tenant が使え（403 にならない）、bob が閉じても alice のセッションは残り、1 人は 5 件まで（6 件目は、その人の一番使われていないセッションだけを閉じる）、全体が 20 件になったら 429（Retry-After: 30）で断り、ほかの tenant のセッションを閉じない
#     アプリ全体（src/index.ts）を読み込むので、楽曲認識の指紋のパッケージ（packages/audio-signature。src が相対で読む）も /app に置く
docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" -v "$PWD/packages:/app/packages:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/auth-check.ts

# 13. PDF の解析が、別プロセス（イメージの /app/sora の --sora-child=pdf-parse）で動き、メモリの暴走を、その解析のプロセスだけで止める。コンテナのメモリを 1GB に絞る:
#     止められなければ、1.6GB に膨らむ PDF が、確認ごとコンテナを落とす（隔離の前は、そうなった）。止めたあと、別プロセスが残らず、本体は無事で、次の解析が動く
docker run --rm --memory=1g --memory-swap=1g \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/pdf-isolation-check.ts

# 13b. 13 を、推奨の strict の運用（deploy/seccomp-sora.json・no-new-privileges・--cap-drop=ALL に 5 つだけ）でも確かめる。この運用でも、別プロセスを起こせ、
#      メモリを読めて、カーネルが選ぶのが別プロセスで（oom_score_adj を 1000 にできる）、止められること
docker run --rm --memory=1g --memory-swap=1g \
  --security-opt "seccomp=$PWD/deploy/seccomp-sora.json" --security-opt no-new-privileges \
  --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=KILL --cap-add=SETGID --cap-add=SETUID \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/pdf-isolation-check.ts

# 14. PDF の解析の別プロセスが、別の uid に落ちて動く。同時の 2 件が別々の uid で、お互いにも、本体の環境変数・メモリ・DB にも届かない。終わったあとに、プロセスもファイルも残らない
#     SORA_API_KEY は、本体の環境変数に秘密がある状態の再現（偽の値）。子の環境にも、/proc/<本体>/environ からも読めてはいけない
docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_API_KEY=sk-verify-image-fake-secret \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/pdf-uid-check.ts

# 14b. 14 を、推奨の strict の運用（deploy/seccomp-sora.json・no-new-privileges・--cap-drop=ALL に 5 つだけ）でも確かめる。strict の起動の確認と同じ試し読みも通る
docker run --rm \
  --security-opt "seccomp=$PWD/deploy/seccomp-sora.json" --security-opt no-new-privileges \
  --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=KILL --cap-add=SETGID --cap-add=SETUID \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_API_KEY=sk-verify-image-fake-secret \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/pdf-uid-check.ts

# 14c. 落とす capability が足りない運用（--cap-drop=ALL）: standard は警告して従来どおり読め、strict の起動の確認は、足りない capability を挙げて断る
docker run --rm --cap-drop=ALL \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/pdf-uid-check.ts

# 15. 実機の確認スクリプトを、推奨の運用の strict のコンテナに当てる（イメージそのまま。src は重ねない）。
#     鍵は、ハッシュだけを書いた鍵ファイル（管理者 1 つ・一般 2 つ）。確認用の使い捨てのコンテナは、Sora のコンテナのネットワークと PID の名前空間を共有する
vps_keys="$(mktemp -d)"
vps_admin='vps-check-admin-key-0123456789abcdef'
vps_a='vps-check-alice-key-0123456789abcdef'
vps_b='vps-check-bob-key-0123456789abcdef'
vps_hash() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
cat >"$vps_keys/keys.json" <<JSON
{ "keys": [
  { "name": "ops", "keyHash": "sha256:$(vps_hash "$vps_admin")", "admin": true },
  { "name": "alice", "keyHash": "sha256:$(vps_hash "$vps_a")" },
  { "name": "bob", "keyHash": "sha256:$(vps_hash "$vps_b")" }
] }
JSON
chmod 600 "$vps_keys/keys.json"
docker run -d --name "$vps_name" --memory=2g --pids-limit=512 --restart unless-stopped --read-only --tmpfs /tmp --tmpfs /data \
  --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=KILL --cap-add=SETGID --cap-add=SETUID \
  --security-opt no-new-privileges --security-opt "seccomp=$PWD/deploy/seccomp-sora.json" \
  -v "$vps_keys:/run/secrets/sora-keys:ro" \
  -e SORA_ISOLATION=strict -e SORA_AUTH_KEYS_FILE=/run/secrets/sora-keys/keys.json -e SORA_BROWSER_SANDBOX=on -e SORA_EGRESS_GATEWAY=on -e SORA_ALLOWED_HOSTS=sora.example.com \
  "$image" >/dev/null
# strict の起動の確認が通るのを待つ（通らなければ、コンテナが止まる）
vps_ready=false
for _ in $(seq 1 120); do
  vps_logs="$(docker logs "$vps_name" 2>&1 || true)"
  if grep -q '起動の確認が通りました' <<<"$vps_logs"; then vps_ready=true; break; fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$vps_name")" != true ]; then break; fi
  sleep 1
done
if [ "$vps_ready" != true ]; then
  echo "strict のコンテナが、起動の確認を通らない（または待ちきれない）。ログの末尾:" >&2
  tail -n 30 <<<"$vps_logs" >&2
  exit 1
fi
VPS_CHECK_ADMIN_KEY="$vps_admin" VPS_CHECK_KEY_A="$vps_a" VPS_CHECK_KEY_B="$vps_b" bash scripts/vps-check.sh "$vps_name" --offline --skip-network

# 16. 本文の抽出の別プロセスが、別の uid に落ちて動く（14 と同じ形。SORA_API_KEY は、本体の環境変数に秘密がある状態の再現）
docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_API_KEY=sk-verify-image-fake-secret \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/rs-uid-check.ts

# 16b. 16 を、推奨の strict の運用でも
docker run --rm \
  --security-opt "seccomp=$PWD/deploy/seccomp-sora.json" --security-opt no-new-privileges \
  --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=KILL --cap-add=SETGID --cap-add=SETUID \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' -e SORA_API_KEY=sk-verify-image-fake-secret \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/rs-uid-check.ts

# 16c. 落とす capability が足りない運用（--cap-drop=ALL）: standard は従来どおり抽出でき、strict は抽出コマンドを動かさない
docker run --rm --cap-drop=ALL \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/rs-uid-check.ts

# 17. WebRTC の UDP（ネットワークのインターフェースが要るので、docker の既定のネットワークで動かす。受け口はコンテナの中の 127.0.0.1 で、外へは送らない）
webrtc=$(docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" \
  --entrypoint /usr/local/bin/bun "$verify" test /app/src/browser_webrtc_udp.test.ts --timeout 60000 2>&1) || { echo "$webrtc" >&2; exit 1; }
echo "$webrtc"
grep -qE '^ *2 pass$' <<<"$webrtc" || { echo "WebRTC の確認の 2 件が、実行されていない（飛ばされた）" >&2; exit 1; }

# 18. ページの変換が、別プロセス（イメージの /app/sora の --sora-child=html-convert）で、別の uid に落ちて動き、メモリの暴走を、その変換のプロセスだけで止める。コンテナのメモリを 1GB に絞る:
#     止められなければ、大きいページの変換が、確認ごとコンテナを落とす。止めたあと、子が残らず、本体は無事で、次の変換が動く
docker run --rm --memory=1g --memory-swap=1g \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/convert-isolation-check.ts

# 18b. 18 を、推奨の strict の運用（deploy/seccomp-sora.json・no-new-privileges・--cap-drop=ALL に 5 つだけ）でも確かめる
docker run --rm --memory=1g --memory-swap=1g \
  --security-opt "seccomp=$PWD/deploy/seccomp-sora.json" --security-opt no-new-privileges \
  --cap-drop=ALL --cap-add=CHOWN --cap-add=DAC_OVERRIDE --cap-add=KILL --cap-add=SETGID --cap-add=SETUID \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/convert-isolation-check.ts

# 19. 静的取得の wreq-js（イメージの自前の native）で、読み込みをやめた本文の接続が、すぐ閉じる。パッチ（vendor/wreq-js/body-cancel.patch）の前は、
#     サーバーが本文を止めると、取り消しても、要求の時間切れのエラーでも、native の Cache の time_to_idle（300 秒）まで残った
docker run --rm \
  -v "$PWD/scripts:/app/scripts:ro" \
  --entrypoint /usr/local/bin/bun "$verify" /app/scripts/wreq-cancel-check.ts

# 20. HTS の推測に使う zeiban の実行ファイル（/app/node_modules/zeiban-bin-linux-x64/zeiban）が、distroless の土台で動く（共有ライブラリが足りる）。
#     子は本文の抽出と同じ範囲の uid に落ちて起動するので、その uid（64000）で動かす。一式のフォルダを渡さないと、使い方を出して終わる
zeiban_out="$(docker run --rm --user 64000:64000 --entrypoint /app/node_modules/zeiban-bin-linux-x64/zeiban "$image" 2>&1 || true)"
grep -q '使い方: zeiban' <<<"$zeiban_out" || { echo "zeiban の実行ファイルが、イメージの中で動かない: $zeiban_out" >&2; exit 1; }

# 21. ブラウザ自身の画面（browser_ui）を、裏で読み込まない
hidden_ui=$(docker run --rm \
  -e NODE_ENV=test -e SORA_DB_PATH=':memory:' \
  -v "$PWD/src:/app/src:ro" \
  --entrypoint /usr/local/bin/bun "$verify" test /app/src/browser_hidden_ui.test.ts --timeout 60000 2>&1) || { echo "$hidden_ui" >&2; exit 1; }
echo "$hidden_ui"
grep -qE '^ *1 pass$' <<<"$hidden_ui" || { echo "ブラウザ自身の画面の確認が、実行されていない（飛ばされた）" >&2; exit 1; }
