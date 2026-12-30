# 静的取得（wreq-js）が使う Chrome プロファイルの上限。Stage 1b でビルドする native（vendor/wreq-js の固定の wreq-util）が持つ最新の版。
# ビルドの時点で native がこのプロファイルを持つことを確かめ、最終段で SORA_FETCH_MAX_CHROME_PROFILE として渡す。
# ブラウザも、この版までしか名乗らない（UA・TLS・ヘッダを、静的取得と同じにするため）。実行時に下げれば、その版の UA・TLS・ヘッダに戻せる。
ARG WREQ_MAX_CHROME_PROFILE=157

# Stage 1: 依存を入れる（Bun）。実行ファイルを作るのは、Stage 1d（wreq-js の native を置き換えたあと）
# Bun の版は固定し、CI の bun-version とそろえる（src/containerfile_pins.test.ts が、食い違いを落とす）。浮動の oven/bun:1 だと、新しい版が出た時点で、
# CI で確かめていない版のイメージになる（2026-12-18 の 1.5.0 で、イメージの確認が落ちて、公開が止まった）。上げるときは、CI の bun-version と一緒に
FROM docker.io/oven/bun:1.5.0 AS builder
WORKDIR /app
COPY package.json bun.lock* ./
# 依存に当てるパッチ（package.json の patchedDependencies）は、bun install の前に要る
COPY patches ./patches
RUN bun install --frozen-lockfile
COPY . .

# Stage 1b: wreq-js の native（静的取得の TLS・HTTP の実装）を、ソースからビルドする。
# npm の wreq-js が持つ native（ビルド済み）は、wreq-js が新しい版を公開しないかぎり古いまま残る（3.2.0 は 2026-08-23 で、それ以降の公開はない）。
# wreq-js のソース（git のタグ）を、コミットを固定してビルドする。依存は、vendor/wreq-js の固定（Cargo.toml.patch と Cargo.lock。
# scripts/wreq-native/update.ts が作る）で、上流の wreq-util（main）の新しい Chrome プロファイル（150〜154。ClientHello が、Debian の
# Chromium 156 を起動引数なしで動かしたものと全項目で同じ）に向ける。wreq・btls の rev は、wreq-util が自分の [patch.crates-io] で使っているものと同じ。
# 版を上げるときは、package.json の wreq-js の版と、WREQ_JS_VERSION・WREQ_JS_REV をそろえ、update.ts で固定を作り直す
# （src/containerfile_pins.test.ts が、そろっていなければ落ちる）。JS（npm の wreq-js）と native の版を食い違わせないためで、
# 食い違うと、プロファイルや引数の扱いが合わなくなる。
FROM docker.io/library/rust:1.100.1-bookworm AS wreq-native
ARG WREQ_JS_VERSION=3.2.0
ARG WREQ_JS_REV=0d52d5fa252841aeef34d4d063b1766a59612bf7
RUN apt-get update && apt-get install -y --no-install-recommends cmake clang libclang-dev perl \
    && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "v${WREQ_JS_VERSION}" https://github.com/sqdshguy/wreq-js /src \
    && cd /src && test "$(git rev-parse HEAD)" = "$WREQ_JS_REV"
# body-cancel.patch は、読み込みをやめた本文の接続が閉じない不具合の直し（中身と確かめ方は、そのファイルの先頭）。上流の版を上げて当たらなくなったら、ここで落ちる
# removed-options.patch は、新しい wreq で無くなった設定の呼び出しを外すもの
COPY vendor/wreq-js/Cargo.toml.patch vendor/wreq-js/Cargo.lock vendor/wreq-js/body-cancel.patch vendor/wreq-js/removed-options.patch /vendor/
RUN cd /src && git apply /vendor/Cargo.toml.patch && git apply /vendor/body-cancel.patch && git apply /vendor/removed-options.patch && cp /vendor/Cargo.lock rust/Cargo.lock
RUN cd /src/rust && cargo build --release --locked \
    && cp target/release/libwreq_js.so /wreq-js.linux-x64-gnu.node

# Stage 1c: 実行に要る node_modules だけ。公開のイメージには入れない（実行ファイルに入っている）。イメージの確認（scripts/verify-image.sh）が、
# 公開のイメージに、この node_modules と bun を足した確認用のイメージを作り、ソース（src・scripts）をそこで動かす。
# wreq-js の native は、npm のビルド済みのもの（@wreq-js/binding-linux-x64-gnu の中のファイル）を、Stage 1b で作ったものに置き換える
# （wreq-js のパッチで、固定の名前 @wreq-js/binding-linux-x64-gnu から読む）。ファイルが無ければ、ここで落とす
# （wreq-js のパッケージの構成が変わったとき、黙って npm のものを使い続けないため）。
FROM docker.io/oven/bun:1.5.0 AS prod-deps
WORKDIR /app
COPY package.json bun.lock* ./
COPY patches ./patches
RUN bun install --frozen-lockfile --production \
    && rm -rf node_modules/@wreq-js/binding-*-musl \
    && test -f node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node \
    && test -x node_modules/zeiban-bin-linux-x64/zeiban
COPY --from=wreq-native /wreq-js.linux-x64-gnu.node /app/node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node

# Stage 1d: Sora を 1 つの実行ファイルにする（bun build --compile --aot。JS と TypeScript を、ビルドの時点で機械語にする。Bun の実験的な機能）。
# 本体と子（PDF の解析・ページの変換・住所データの構築）は、同じ実行ファイルを、先頭の引数で起動し分ける（src/compiled_main.ts）。
# wreq-js の native（Stage 1b で作ったもの）は、中に入れず（--external）、最終段で実行ファイルの隣の node_modules に置く（patches/wreq-js@3.2.0.patch が
# 絶対パスで読む）。中に入れると、起動のたびに一時フォルダ（共有の /tmp）へ書き出してから読む（AOT は memfd を使わない）。
# AOT は JIT を持たないので、WebAssembly は遅い（HTS の推測は zeiban の実行ファイルで動かす）。
# .env と bunfig.toml は、AOT では読まない（既定）
FROM builder AS compile
COPY --from=wreq-native /wreq-js.linux-x64-gnu.node /app/node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node
# 読み込めて、上限に決めたプロファイルがあることを、ビルドの時点で確かめる（distroless の最終段は、シェルが無く、ビルド中に実行して確かめられない。
# 実行ファイルの中の native の確認は、イメージを作ったあとの scripts/verify-image.sh）
ARG WREQ_MAX_CHROME_PROFILE
RUN WREQ_MAX="$WREQ_MAX_CHROME_PROFILE" bun -e "const w = await import('wreq-js'); const p = w.getProfiles(); const max = 'chrome_' + process.env.WREQ_MAX; if (p.length < 100 || !p.includes(max)) { console.error('wreq-js native: no ' + max + ' (' + p.length + ' profiles)'); process.exit(1); } console.log('wreq-js native ok:', p.length, 'profiles, up to', max)"
RUN bun build ./src/compiled_main.ts --compile --aot --external @wreq-js/binding-linux-x64-gnu --outfile /app/sora \
    && test -x node_modules/zeiban-bin-linux-x64/zeiban

# Stage 2: 本文の取り出しに使う rs-trafilatura（https://github.com/Murrough-Foley/rs-trafilatura、MIT OR Apache-2.0）。
# 版はコミットで固定する。上流は Cargo.lock を持たない（.gitignore）ので、依存の版は vendor/rs-trafilatura/Cargo.lock で固定する
# （2026-10-28 に Cargo 1.91 で作ったもの）。rust-toolchain.toml の 1.85 の指定は消して、この Cargo.lock を作った版でビルドする。
# 評価は docs/evaluations/main-content/results.md
FROM docker.io/library/rust:1.91-slim-bookworm AS rs-trafilatura
ARG RS_TRAFILATURA_REV=2a4f56eef84cca2d319d27c9108373d593110355
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git clone https://github.com/Murrough-Foley/rs-trafilatura /src \
    && cd /src && git checkout "$RS_TRAFILATURA_REV" \
    && rm -f rust-toolchain.toml
COPY vendor/rs-trafilatura/Cargo.lock /src/Cargo.lock
# early-page-type.patch は、判定したページの種類を、本文の抽出の前に 1 行で出すもの（中身は、そのファイルの先頭）
COPY vendor/rs-trafilatura/early-page-type.patch /vendor/early-page-type.patch
RUN cd /src && git apply /vendor/early-page-type.patch
# 上流は release の設定を持たない。LTO と codegen-units=1 で、出力は同じまま約 2 割速く、約 1.4MB 小さくなる（ビルドは少し長い）
RUN cd /src && CARGO_PROFILE_RELEASE_LTO=fat CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 cargo build --release --locked --bin extract_stdin

# Stage 3: Harvest Chromium and required dependencies (Debian Bookworm)
FROM docker.io/library/debian:bookworm-slim AS browser-harvester
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    chromium-sandbox \
    fonts-noto-cjk \
    fonts-ipafont-gothic \
    ca-certificates \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    tini \
    && rm -rf /var/lib/apt/lists/*

# Stage 3b: Chromium が実際に使う共有ライブラリだけを /out に集める。
# 以前は Debian の /usr/lib/x86_64-linux-gnu（約 300MB）を丸ごと、さらに /lib/x86_64-linux-gnu としてもう一度コピーして、
# イメージに約 600MB 入っていた（distroless の /lib は実ディレクトリなので、2 回目は重複した別の層になる）。
# 実際に読み込まれるのは、Chromium の依存の閉包（ldd）と、dlopen される NSS・SQLite・udev・Wayland で約 45MB
# （screenshot・日本語・WebGL・WebRTC・Web Audio・Worker を動かして LD_DEBUG=libs で確かめた。ldd の閉包は全部読み込まれていた）。
# glibc・libstdc++・libgcc・OpenSSL は distroless のベースが持つので、ここでは持ち込まない（loader と libc の版を食い違わせない）。
FROM browser-harvester AS browser-libs
RUN set -eu; \
    mkdir -p /out/usr/lib; \
    cp -a /usr/lib/chromium /out/usr/lib/chromium; \
    rm -f /out/usr/lib/chromium/libVkLayer_khronos_validation.so* /out/usr/lib/chromium/libVkICD_mock_icd.so*; \
    L=/usr/lib/x86_64-linux-gnu; \
    EXTRA="$(ls $L/libnss*.so $L/libsoftokn3.so $L/libfreebl*.so $L/libsqlite3.so.0 $L/libwayland-client.so.0 $L/libwayland-server.so.0 $L/libudev.so.1 2>/dev/null || true)"; \
    { ldd /usr/lib/chromium/chromium; \
      for f in /usr/lib/chromium/*.so* $EXTRA; do ldd "$f" 2>/dev/null || true; done; } \
      | awk '$3 ~ /^\// {print $3}' | sort -u > /tmp/libs.txt; \
    printf '%s\n' $EXTRA >> /tmp/libs.txt; \
    SKIP='^(ld-linux-x86-64\.so\.2|libc\.so\.6|libm\.so\.6|libdl\.so\.2|libpthread\.so\.0|librt\.so\.1|libresolv\.so\.2|libutil\.so\.1|libnss_[a-z]+\.so\.2|libstdc\+\+\.so\.6|libgcc_s\.so\.1|libgomp\.so\.1|libssl\.so\.3|libcrypto\.so\.3)$'; \
    sort -u /tmp/libs.txt | while read -r p; do \
      name="$(basename "$p")"; \
      if printf '%s' "$name" | grep -Eq "$SKIP"; then continue; fi; \
      real="$(readlink -f "$p")"; \
      case "$real" in /usr/lib/chromium/*) continue;; esac; \
      pdir="$(readlink -f "$(dirname "$p")")"; rdir="$(dirname "$real")"; \
      mkdir -p "/out$rdir"; cp -a "$real" "/out$rdir/$(basename "$real")"; \
      if [ "$pdir/$name" != "$real" ]; then mkdir -p "/out$pdir"; ln -sf "$(realpath --relative-to="$pdir" "$real")" "/out$pdir/$name"; fi; \
    done; \
    test -e /out$L/libnss3.so; test -e /out$L/libsoftokn3.so

# Stage 3c: 静的取得（wreq-js）が信頼する root の一覧。wreq-js の既定（同梱の root + システムの root）は、同梱の root が wreq-js を
# 作った時点のままで、あとから信頼を外された root が残る（2026-10 に鍵が漏れた eMudhra の emSign ECC Root CA - G3 など）。
# この Bun（builder と同じもの）が持つ最新の root に、Debian の root を合わせ、信頼を外した root（src/tls_trust.ts の DISTRUSTED_ROOTS）を除く。
# 最終段で /etc/ssl/certs/ca-certificates.crt をこれに置き換え、SORA_FETCH_TRUST_STORE=defaultPaths で、wreq-js にこれだけを使わせる。
FROM builder AS ca-bundle
COPY --from=browser-harvester /etc/ssl/certs/ca-certificates.crt /tmp/system-ca.crt
RUN bun scripts/build-ca-bundle.ts /tmp/system-ca.crt /tmp/ca-bundle.pem

# Stage 3d: Chromium を root のまま動かさないための起動用バイナリ（native/chromium-launcher）。
# root の Sora 本体が、これを puppeteer の executablePath にして、uid 65532（distroless の nonroot）に落としてから Chromium を exec する
# （src/browser_launch_plan.ts。SORA_BROWSER_UID=off で従来どおり root）。wreq-native と同じ Rust のイメージ（glibc が最終段と同じ）。
FROM docker.io/library/rust:1.100.1-bookworm AS chromium-launcher
COPY native/chromium-launcher/main.rs /src/main.rs
RUN rustc -O -C panic=abort -C strip=symbols -o /sora-chromium-launch /src/main.rs

# Stage 4: Final Minimal Distroless Image
FROM gcr.io/distroless/cc-debian12:latest
WORKDIR /app

# Sora の実行ファイル（Stage 1d。Bun の実行系と、本体・子の入口・依存が入っている）。イメージに bun と node_modules の全体は無い
COPY --from=compile /app/sora /app/sora
# 静的取得の wreq-js の native（Stage 1b）。実行ファイルが、隣の node_modules のこの場所から読む（root の持ち物で、子の uid は書き換えられない）
COPY --from=wreq-native /wreq-js.linux-x64-gnu.node /app/node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node
# HTS の推測に使う zeiban の実行ファイル（npm の zeiban-bin-linux-x64）。src/services/hts_model.ts が、実行ファイルの隣の node_modules から探し、1 件ごとに起動する
COPY --from=compile /app/node_modules/zeiban-bin-linux-x64/zeiban /app/node_modules/zeiban-bin-linux-x64/zeiban
# MCP リソースとして配るスキル（src/mcp/resources.ts が、実行ファイルの隣の plugins/ から読む）
COPY --from=builder /app/plugins/sora-deep-research/skills /app/plugins/sora-deep-research/skills
COPY --from=builder /app/bin/yahoo-search-mcp /app/yahoo-search-mcp

# Copy Chromium and the shared libraries & assets it actually uses
COPY --from=browser-harvester /usr/bin/chromium /usr/bin/chromium
COPY --from=browser-libs /out/ /
COPY --from=browser-harvester /usr/share/fonts /usr/share/fonts
COPY --from=browser-harvester /etc/fonts /etc/fonts
COPY --from=browser-harvester /etc/ssl/certs /etc/ssl/certs
# wreq-js が既定のファイルとして読む一覧を、Stage 3c で作ったものに置き換える（Chromium は NSS の組み込みの root を使うので、これは読まない）
COPY --from=ca-bundle /tmp/ca-bundle.pem /etc/ssl/certs/ca-certificates.crt
# 本文の取り出し（src/extractor/rs_trafilatura.ts が SORA_RS_TRAFILATURA_PATH から呼ぶ）
COPY --from=rs-trafilatura /src/target/release/extract_stdin /usr/local/bin/rs-trafilatura
COPY --from=rs-trafilatura /src/LICENSE-MIT /src/LICENSE-APACHE /usr/share/licenses/rs-trafilatura/
# HTS の推測に使う zeiban の実行ファイル（npm の zeiban-bin-linux-x64。node_modules の中にあり、src/services/hts_model.ts が 1 件ごとに起動する）のライセンス
COPY --from=compile /app/node_modules/zeiban-bin-linux-x64/LICENSE /usr/share/licenses/zeiban/LICENSE
# Sora のライセンスと NOTICE。NOTICE が挙げる Apache-2.0 の部品（wreq-js の native に静的に入る wreq・wreq-util・btls・BoringSSL）のため、
# Apache License 2.0 の本文も置く（Stage 1b の Debian の base-files が持つもの）
COPY LICENSE NOTICE /usr/share/licenses/sora/
COPY --from=wreq-native /usr/share/common-licenses/Apache-2.0 /usr/share/licenses/sora/Apache-2.0
# PID 1 で孤児プロセスを回収する init。Sora が PID 1 だと、共有 Chromium を閉じるたびに
# 補助プロセス（zygote・crashpad）がゾンビとして残る
COPY --from=browser-harvester /usr/bin/tini-static /usr/bin/tini
# Chromium を別 uid に落として起動する（Stage 3d）。Sora 本体は root のまま
COPY --from=chromium-launcher /sora-chromium-launch /usr/local/bin/sora-chromium-launch

# SQLite（キャッシュ・監視対象・Cookie など）と、その隣の住所データ・HTS は、末尾の VOLUME の /data に置く
ENV PORT=8000 \
    NODE_ENV=production \
    SORA_DB_PATH=/data/sora.db \
    CHROME_PATH=/usr/lib/chromium/chromium \
    SORA_YAHOO_MCP_PATH=/app/yahoo-search-mcp \
    SORA_RS_TRAFILATURA_PATH=/usr/local/bin/rs-trafilatura \
    SORA_FETCH_TRUST_STORE=defaultPaths

# 実行ファイルに埋め込んだ native を、共有の /tmp に書き出させない。Bun の既定は /tmp に .bun-<uid>-<hash>.node と書き出して読むが、/tmp は
# 別の uid の子（Chromium・PDF の解析など）と共有なので、先に置かれたファイルを読まされうる。書き出せない場所（ディレクトリでない /dev/null）を
# 指すと、AOT の実行ファイルは、埋め込んだ native の読み込みに失敗する（wreq-js の native は埋め込まないので、いまは該当なし）。os.tmpdir() には効かない
ENV BUN_TMPDIR=/dev/null

# 静的取得とブラウザが名乗る Chrome の版の上限（src/http_fetcher.ts）。Stage 1b の native が持つ最新のプロファイル。
# 下げれば、その版の UA・TLS・ヘッダに戻せる（例: docker run -e SORA_FETCH_MAX_CHROME_PROFILE=149 …。npm の wreq-js が持っていた最新）
ARG WREQ_MAX_CHROME_PROFILE
ENV SORA_FETCH_MAX_CHROME_PROFILE=$WREQ_MAX_CHROME_PROFILE

# MCP の公式レジストリが、イメージの持ち主を確かめる名前（レジストリに登録するファイルの name と同じ）
LABEL io.modelcontextprotocol.server.name="io.github.ikenokazuki/sora"

EXPOSE 8000
ENTRYPOINT ["/usr/bin/tini", "--", "/app/sora"]

VOLUME ["/data"]
