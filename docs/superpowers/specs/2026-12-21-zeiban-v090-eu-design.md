# 関税分類モデルを zeiban v0.9.0 に上げ、新しい質問と EU の CN・TARIC に対応する（設計）

2026-12-21。PR 1（この文書）と PR 2（EUDR の判定、別の設計）の 2 つに分けて進める。

## ねらい

- Sora の HTS の推測は、関税分類モデル zeiban の v0.2.1 の一式（2026-11）を使っている。zeiban はその後 v0.9.0 まで進み、次のことができるようになった。
  - 質問がよくなった。属性（素材など）→ 6 桁 → 10 桁の順に、最大 5 択で聞く。「どれでもない」を選べて、日本語の問いと選択肢が付く。
  - EU の CN（8 桁）・TARIC（10 桁）を答えられる。
- EU のコードは、EUDR（森林破壊防止規則）など、EU の規則の対象かを調べるために使う。EUDR の附属書 I は、品目を CN の番号で挙げている。
  - 規則との照合は PR 2 で作る。PR 1 は、その土台になる CN の番号を、確度と質問つきで出す。

## 目標

1. モデルを v0.9.0 に上げる。米国の推測は今の形のまま、v0.9.0 の答えを使う。
2. 新しい質問（属性・6 桁・10 桁・EU の 8 桁と「どれでもない」）を、利用者が答えて呼び直せる形で返す。
3. 国を選べるようにする。米国（既定）・EU・両方。
4. EU を選んだときは、CN 8 桁・TARIC 10 桁・説明・確度・候補・質問を返す。

## 目標にしないこと

- EUDR など、EU の規則の判定（PR 2）。
- EU の税率。小包に税率は入っていない。
- EU の公式の表（TARIC）との照合。Sora は EU の公式の表を持たない（照合は、モデルの小包の表で行う。下の「照合」）。
- check_product_compliance での EU。EUDR と一緒に PR 2 で足す。
- 米国・EU のほかの国、zeiban の画像の入力、zeiban の参照データベース（zeiban-ref.sqlite）。

## してはいけないこと

- EU を使わない人に負担をかけること。EU の小包（5.8MB）は、EU を選んだ要求が来るまで取らない。起動時の処理・タイマーは持たない（今と同じ）。
- AI に推測させること。質問の選択肢には、呼び直すときに渡す引数をそのまま付ける。附属書や番号を AI が埋める余地を作らない。
- 米国の答えを悪くすること。Sora の評価（`scripts/eval-hts-predict.ts`）の dev で、v0.2.1 より下がっていないことを確かめる。

## 制約

- 公開の OSS。文書・PR・コミットに、Sora の外の自分のサービスの名前を書かない。
- 新しい環境変数は足さない。`SORA_HTS_MODEL_URL`（鏡・手元のフォルダ）はそのまま使い、SHA-256 はコードに固定する。
- イメージは AOT の実行ファイル（#247）。HTS は zeiban の実行ファイルの子で動く（#246）。linux-x64 でない環境（ソースからの開発など）のために、WebAssembly の経路も残す。
- 試験は通信なしで通る（モデルは差し替え口で偽物にする）。全体を走査する検査の表（cache_scope_coverage・parser_contract・singleflight_caller など）に、新しい状態と読み口を載せる。
- MCP の定義の大きさ。lookup_hs は遅延のツールで、check_product_compliance は最初から載るツール。足す引数の説明は短くする。

## 作り方の案（ユーザーが 1 を選んだ）

1. **2 つの PR に分ける（選んだ）**: PR 1 がモデルの更新・質問・EU のコード、PR 2 が EUDR の判定。PR 1 は EUDR がなくても役に立ち、PR 2 は PR 1 の答えを使うだけで済む。
2. **1 つの PR にまとめる**: 早いが大きく、確かめが重い。
3. **CN だけ出し、規則の照合は呼んだ AI に任せる**: 小さいが、AI が附属書を推測で埋めるので、Sora の「推測厳禁」に反する。

## zeiban v0.9.0 の形（手元の実行ファイルで確かめたこと）

- 一式は、コア `zeiban.bin`（74,985,864 B）・目録 `zeiban.json` と、国ごとの小包 `tariff-us.bin`・`tariff-us.json`（6.3MB）、`tariff-eu.bin`・`tariff-eu.json`（5.8MB）。同じフォルダに置く。WebAssembly で動かすときは `zeiban.wasm` も要る。SHA-256 は v0.9.0 のリリースの表のとおり。
  - `tokenizer.json`・`bmx-tokenizer.json` は要らない（6 つのファイルだけのフォルダで動いた）。
- 頼みの `tariff` は `"us"`・`"eu"`・`["us", "eu"]`。フォルダに小包が 2 つあると、`tariff` を省けない（エラーになる）。Sora は毎回 `tariff` を渡す。
- 1 件にかかる時間とメモリ（実行ファイルの子 1 回、起動と読み込みを含む）: 0.06〜0.12 秒、RSS 65〜74MB。v0.2.1 は 30〜40ms・29MB。子の上限（256MB・15 秒）の中に収まる。待機中の本体のメモリは変わらない（子は 1 件ごとに終わる）。
- 応答の形（1 か国）: `hsCode`（`code`・`description`・`descriptionJa`）・`sixDigit`・`confidenceScore`・`sixDigitConfidence`・`dutyRate`（EU は 3 つとも空）・`units`（EU は空）・`alternates`・`questions`・`htsRelease`（EU は `XI-20261216` の形）・`tariff`・`codes`・`scores`。
- 応答の形（2 か国）: `{ sixDigit, sixDigitConfidence, questions, tariffs: { us: {…}, eu: {…} } }`。
  - 上の段の `questions` は、`prefix` が 6 桁未満のときだけの、2 か国をまとめた 6 桁の質問。`noneOfThese` を使う前提（使わないと、米国の 10 桁が下がる）。
  - 6 桁が決まると上の段は `[]` になり、国ごとの `tariffs.<国>.questions` に進む。
  - 英語の入力では、米国の 6 桁がコアの 6 桁と違うことがある（米国の小包は、v0.7.0 と同じく 10 桁の点で 6 桁も決めるため）。
- 質問の種類（`kind`）:
  - `attribute`（初回だけ）: `attr`・`prompt`・`promptJa`・`ask`・`confidence`・`options[]`。選択肢は `value`（文字列。「その他」は文字列の並びで `isOther: true`）・`label`・`labelJa`・`probabilityMass`。**`digits`・`prefix`・`code` が無い。** 答えは頼みの `attrs`（`{ "<attr>": <value> }`。`null` で飛ばす）で渡す。
  - `heading6`: 選択肢は `prefix`・`label`・`diffLabel`・`labelJa`・`diffLabelJa`・`code`・`probabilityMass`・`dutyRate`。`noneOfThese`（`label`・`labelJa`・`skip`）が付くことがある。「どれでもない」は、頼みの `skip` に `noneOfThese.skip` を足して呼び直す。
  - `leaf10`: 残った 10 桁から最大 5 択。
  - `heading8`（EU だけ）: 6 桁のあとに 8 桁を先に聞く。
- **今の Sora のまま一式だけを替えると、壊れる。** 子の答えの形の確かめ（`hts_model.ts` の ResponseSchema）が、質問に `digits`・選択肢に `prefix`・`code`・`dutyRate` を求めるので、属性の質問を含む答えを「答えの形が正しくない」として捨てる（手元で、米国も EU も最初の質問が属性だった）。

## PR 1 で決めたこと

### 名前（ユーザーの指示）

- EU のコードも返すので、HTS（米国の表）の名前を、HS（国際の 6 桁と、それを基にした国の表）の名前に変える。互換は考えない（ユーザーの指示）。旧名の別名は残さない。
  - MCP のツール `lookup_hts` → `lookup_hs`（ユーザーの指示）。`lookup_hts` は v5.0.0 で生まれた名前で、まだリリースしていない。
  - 次は、同じ理由で設計者が決めた。
    - REST の `POST /trade/hts-predict` → `POST /trade/hs-predict`。
    - 引数の `htsPrefix` → `hsPrefix`（`lookup_hs`・`check_product_compliance`・`/trade/hs-predict`・`/trade/compliance`）。`htsPrefix` も v5.0.0 で生まれた名前。
    - `decisionPoints` の選択肢の欄（下の「質問の返し方」）。
  - 照合も HS・EU に広げる（ユーザーの指示「/trade/hts-verify など HTS 固有のものも、HS コードや EU に拡張してほしい」）。
    - REST の `POST /trade/hts-verify` → `POST /trade/hs-verify`。体の `htsCode` → `hsCode`。
    - `lookup_hs` の照合の引数 `htsCode` → `hsCode`。
    - 照合の答えの欄（下の「照合」）。
- 変えないもの（米国の法令の判定で、HTS のままで正しい。EU の規則は PR 2）: `check_regulations`（CPSC・FDA）・`check_product_compliance`・`generate_gcc_certificate` の `htsCode`、`check_product_compliance` の答えの `htsVerification`・`htsPrediction`、モジュール `hts-archive`（米国の HTS の版の保存）、推測の米国の答えの欄（`bestMatch.htsCode`・`candidates[].htsCode` など。EU は `eu` の欄に分かれる）。
- 中の名前（`predictHtsCode`・`hts_model.ts`・`HTS_MODEL_VERSION`）と、運用者の環境変数 `SORA_HTS_DIR`・`SORA_HTS_MODEL_URL` は変えない（呼ぶ側に見えない。環境変数を変えると運用者に負担がかかる）。
- 過去の記録（`docs/superpowers` の 11-11 の設計・計画、`docs/evaluations/tool-selection/results-v5.json`）は書き換えない。ツールの選び方の評価の問い（`prompts.json`）の期待するツール名は、新しい名前にする。
- `search_tools` の検索語には、旧ツール名（`predict_hts_code`・`verify_hts_code`）を今のまま入れておく。`lookup_hts` はリリースしていないので入れない。

### 入力

- lookup_hs（推測のとき）と REST の `/trade/hs-predict` に、次を足す。
  - `tariff`: `"us"`（既定）・`"eu"`・`"both"`。
  - `attrs`: 属性の質問の答え。`{ "<attr>": <value> }`（値は文字列か文字列の並び。`null` で飛ばす）。
  - `skip`: 「どれでもない」で外す頭の桁の並び。
- check_product_compliance と REST の `/trade/compliance` には、`attrs` と `skip` だけを足す（米国の推測の質問に答えられるようにするため。国は PR 2）。
- `tariff` が `"both"` のとき、`hsPrefix` は 6 桁まで。8 桁から先は国ごとに違うので、国を 1 つ選んで呼び直す（下の `next` が国を含む）。
- `hsCode` を渡す照合のとき、`tariff` は `"us"`（既定）か `"eu"`。`"both"` は入力の誤り（照合するコードは、どちらか 1 つの国の表のもの）。

### 質問の返し方

- `decisionPoints` の各質問に、`kind`（`attribute`・`heading6`・`heading8`・`leaf10`）と、国ごとの質問なら `tariff` を付ける。問いの文は `promptJa` を使う。
- 各選択肢に `next` を付ける。**次に呼ぶときに足す引数の全部**（それまでの `attrs`・`hsPrefix`・`skip` を合わせたもの、国ごとの質問なら `tariff` も）。呼ぶ側は、`next` を引数にそのまま重ねればよい。zeiban は状態を持たないので、Sora が今の要求の引数から作る。
- 選択肢の文は、日本語（`diffLabelJa` か `labelJa`）があれば日本語を先に、公式の英語（`diffLabel` か `label`）を添える。8・10 桁は英語だけ（国ごとの区分で、公式の日本語が無い）。
- `noneOfThese` があれば、`noneOfThese: { text, next }` として返す。
- 属性の質問には、選択肢の最後に「分からない（飛ばす）」を足す（設計者の判断）。`next` は、その属性を `null` にした `attrs`。zeiban は `null` を「答えない」として、6 桁の質問に進む。
- 選択肢の欄は、`text`・`code`（その選択肢の国の代表コード。今の `htsCode`）・`generalRate`（米国だけ）・`next` にする。今の `htsCode`・`htsPrefix` の欄は消す（互換は考えない。選び直しは `next` で足りる）。属性の質問の選択肢は `code`・`generalRate` が無い。
- 利用者に確かめるよう促す条件（`missingInputs` の `classificationDetail`・`clarifyingQuestions`）は今のまま。モデルの `ask` か、確度が low のとき。
- 2 か国で `prefix` が 6 桁未満のときは、上の段のまとめた 6 桁の質問を使う（`noneOfThese` も返すので、上の注意の前提を満たす）。

### EU の答え

- 応答に `eu` を足す。中身:
  - `cnCode`（8 桁）・`taricCode`（10 桁）・`description`（小包の表の英語の道筋）・`descriptionJa`（6 桁までの日本語）・`sixDigit`。
  - `score`（10 桁の確率）・`confidence`（6 桁の確度から high・medium・low。米国と同じ線）・`candidates`（代わりの候補）。
  - `tableVersion`（`XI-20261216` の形）と、出どころの表示（英国の Trade Tariff の北アイルランド版の表を、モデルの小包に収めたもの。Sora は EU の公式の表で照合していない。税率は無い）。
- `tariff` が `"eu"` だけのとき、米国にしか無い部分（`bestMatch`・`candidates`・CPSC・FDA・CBP の判例）は出さない。`detectedSubheading` は EU の 6 桁。
- `"both"` のとき、上の段の米国の部分は今のまま、`eu` を足す。米国と EU で 6 桁が違うことがあると、応答の説明に書く。

### 照合（ユーザーの指示で足した）

- `lookup_hs` に `hsCode` を渡したとき（と REST の `/trade/hs-verify`）、`tariff` で国を選ぶ。`description`（REST は `productDescription`）は今と同じく必須。
- 米国（`"us"`）: 今と同じく、手元の USITC の表で確かめる。
- EU（`"eu"`）: モデルの EU の小包の表で確かめる。zeiban に `prefix` として渡すと、木にあればその下の行が返り、無ければ空の答えが返る（手元で確かめた。10 桁の実在の TARIC は確度 1.0・説明つきで返る）。
  - 受けるのは 6・8・10 桁。10 桁が返れば `exact`。8 桁（CN）の下に 10 桁が分かれていれば、`exact` に細分の候補を添え、`partial` で 10 桁を聞く（米国の 8 桁と同じ扱い）。
  - 無ければ、6 桁で引き直し、あれば `6-digit-category` と候補、それも無ければ `unmatched`。
  - モデルの `name` には `description` を渡す。候補は上位 5 件まで（木の全部ではない）。
  - 出どころは、推測の `eu` と同じ表示（英国の Trade Tariff の北アイルランド版の表をモデルの小包に収めたもの。EU の公式の表とは照合していない。税率は無い）と、表の版（`tableVersion`）。
  - EU の照合は、コアと EU の小包を取る（推測の EU と同じ。米国の照合は取らない）。
- 答えの欄（互換は考えない）: 入力の写しを `hsCode`、6 桁を `sixDigit`、説明を `description`（米国は公式の説明、EU は小包の表の説明）、位置を `path`（米国だけ）、候補を `nearbyCandidates[].code`。`tariff` と、`source`（`"usitc-hts"`・`"zeiban-eu-pack"`）を付ける。`missingInputs` の `hts10DigitSubdivision`・`validHtsCode` は `codeSubdivision`・`validCode` にする。税率の欄は米国だけ。
- `check_product_compliance` の中の照合は、米国のまま（`htsVerification` の中身は上の新しい欄になる）。

### モデルの用意

- 取るファイル: いつもコアの 2 つと、要求した国の小包の 2 つ。実行ファイルが無いときだけ `zeiban.wasm`。
- 保存先は今と同じ（`SORA_HTS_DIR` の下の `zeiban/`）。v0.2.1 のファイルは SHA-256 が合わないので、取り直して置き換わる。
- 小包ごとに、使われたときに取る（取得のまとめ・失敗のあとの 1 時間の待ち・混み合いの扱いは、今の `ensureHtsModel` と同じ考え方）。EU の小包の取得に失敗しても、米国の推測は止めない。
- WebAssembly の経路: `zb_load`（コア）のあと、小包ごとに `zb_load_tariff`。保存先が無い（DB がメモリの上）ときは、今と同じく中身をメモリで渡す。

### 版の表示と文書

- `HTS_MODEL_VERSION` を 0.9.0 に。応答の `evidence.model` に国ごとの表の版（`htsRelease`）を出す。
- v0.9.0 は `reader`（日本語用の層で読んだ印）を返さない（v0.7.0 から、日本語の入力は同じ読み手が読む）。`evidence.model.reader` の欄と、理由の文の「日本語の文として読みました」を消す（設計者の判断。v5.0.0 は互換を切る版なので、RELEASE_NOTES に書く）。
- README・`docs/engines/hts-prediction.md`・RELEASE_NOTES（v5.0.0）・ツールの説明を直す。評価の数は、下の測り直しの結果で書き直す。

### 評価

- **最初に関門を置く（設計者の判断）。** 質問や EU を作り込む前に、一式を v0.9.0 に替えて応答の形を合わせるところまでを先に作り、dev で v0.2.1 と比べる。
  - 比べ方: 今の関税率表と今の判例の索引で、v0.2.1 と v0.9.0 の両方を同じ台本で測り直す（11-17 の記録の数とは比べない）。見る数は、1 位の 6 桁の一致・候補 5 件に正解の 6 桁が入る割合・確度ごとの的中。
  - 通る線: 1 位の 6 桁の一致が、v0.2.1 より 2 件以上（52 件のうち）下がらないこと。1 件の差は揺れとみなす。
  - 下がったら、その時点で数を見せてユーザーに相談する（作り込みを止める）。米国だけ v0.2.1 を残す形は、一式が 2 組になり作りが変わるので、相談のときの選択肢の 1 つとして出す。
- Sora の評価の台本で、dev を v0.9.0 で測る（作りながら何度でも）。test は、PR の報告のために最後に 1 回だけ流す（11-17 の入れ替えのときと同じ）。test だけが下がったときは、数をそのまま書いて相談する。holdout は使わない。
- 測る前に、Sora の評価セットの品が zeiban v0.3〜v0.9 の学習・調整に使われていないことを、zeiban のデータの出どころの記録で確かめる。
- EU の精度は、zeiban の README の数（英国の裁定の取り分けの 296 件）を引用する。Sora の側では測らない（EU の正解の付いた品が手元に無い）。

## 作る人に任せること

- 型と関数の分け方（`hts_model.ts` の国の扱い、`trade.ts` の EU の組み立て）。
- `next` の組み立てを、どこに置くか。
- 試験の作り方（偽物のモデルの答えの例は、v0.9.0 の実際の応答の形から作る）。
- ツールの説明の文言（短く）。

## 確かめ

- 全体の試験・型の検査・lint。
- 手元の v0.9.0 の一式（`file://`）で、本物の子を動かす試験。米国・EU・両方、属性の答え・「どれでもない」・8 桁の質問の呼び直し。
- AOT のイメージで、REST の `/trade/hs-predict` を米国・EU・両方で呼ぶ。`/trade/hs-verify` を米国・EU で呼ぶ。旧い `/trade/hts-predict`・`/trade/hts-verify` と MCP の `lookup_hts` が無いこと（404・`Tool lookup_hts not found`）。EU を選ばない要求では、EU の小包を取っていないこと。
- linux-x64 でない経路（WebAssembly）の試験。
- 子が同時に何件も動いたときのメモリの合計を測る（子 1 つが 29MB から約 70MB に増える。Sora は小さい機械でも使うので、同時数の上限に収まるかを確かめ、要れば上限の決め方を直す）。
