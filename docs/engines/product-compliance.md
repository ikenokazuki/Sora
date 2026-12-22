# 商品 1 つを関税・FDA・CPSC まとめて診断する

米国へ商品を送るときは、HTS コード（関税率表の番号）と関税率、FDA の規制、CPSC の証明書という 3 つを確かめます。個別のツールを呼ぶと、前の答えを次へ渡す手順を呼び出し側が間違えます。たとえば、確度の低い HTS コードのまま FDA・CPSC の判定へ進んだり、素材や年齢を文章から勝手に決めたりします。

`check_product_compliance` は、HTS コードの確定、実在確認、FDA、CPSC を一度に回し、全体の状態と通関前の手順（`actionPlan`）を返します。どこで止めるか、どの警告を出すかは Sora が決めます。

## 使うツール

- MCP: `check_product_compliance`（モジュール `trade`。このモジュールの中で、最初から見える唯一のツールです。ほかの `trade` のツールは遅延ツールで、`search_tools` で有効化します）。
- REST: `POST /trade/compliance`。
- 入力は、商品ページの `url`、または `productName`・`description`・`material`・`productCategory`（英語でも日本語でもよい）です。ほかに、`htsCode`・`targetAge`・`foodContact`・`hasBattery`・`batteryType`・`fabricSurface`・`fabricWeightOzPerSqYd` を渡せます。
- `tariff` で国を選びます。`us`（既定）は米国、`eu` は EU の番号の推測と森林破壊防止規則（EUDR）の判定だけ、`both` は米国の答えに EU を足します。
- 一般適合証明書（GCC）は、このツールでは作りません。作るには `generate_gcc_certificate` を使います（[gcc-certificate.md](gcc-certificate.md)）。

## 手元のデータと外への問い合わせ

このツール自身はデータを持たず、次のエンジンのデータを使います。

- HTS コードの推測と実在確認: [hts-prediction.md](hts-prediction.md)（HTS 全件の手元のコピーと、CBP の分類判例の照会）
- FDA の判定: [fda-regulated.md](fda-regulated.md)（コードに書いた表。外への問い合わせなし）
- CPSC の判定: [cpsc-certificate.md](cpsc-certificate.md)（同梱の一覧と条文。外への問い合わせなし）
- EUDR の判定（`tariff` が `eu`・`both` のとき）: [eudr.md](eudr.md)（同梱の附属書 I の表。外への問い合わせなし）

外に出るのは、次の 3 つです。

- `url` を渡したときの、商品ページの取得です。Sora の通常のスクレイプで、本文を 5,000 字まで読みます。静的な取得で足りなければ、ブラウザに切り替えることがあります。
- 関税分類モデルの取得です（サーバーで初めて推測するときだけ。コアと米国の小包で約 81MB。推測は 1 件ごとに zeiban の実行ファイルの子プロセスで動き、子の常駐メモリは最大約 120MB です。[hts-prediction.md](hts-prediction.md)）。EU の小包（約 6MB）は、`tariff` に `eu` か `both` を初めて渡されたときだけ取得します。`htsCode` を渡しても推測するので、取得が起きます。
- 推測のときの、CBP の判例の照会です。`htsCode` を渡した場合も、商品情報から推測した章との食い違いを調べるために推測を試すので、照会が起きます。判例の検索が使えなくても、関税分類モデルの推測だけで進みます。

## 決め方

1. `hasBattery: false` と `batteryType: "button_coin"` は矛盾なので、400 `INVALID_INPUT` で止めます。
2. `url` があれば、商品ページを読みます。題名は `productName` が無いときだけ、説明は `description` が無いときだけ採ります（ページの説明が無ければ、本文の先頭 1,000 字）。読めなくても止めず、渡された情報だけで進みます。
3. 名前・説明・カテゴリ・素材をつないだ文が空なら、`needs_more_info` で止めます（`missingInputs: ["productDetails"]`）。
4. HTS コードの推測を行います。`htsCode` を渡しても行います。
5. `htsCode` が無いときは、確度が `low` なら、`needs_more_info` で止めます。`low` でなければ、最有力のコードを使います。確度が `medium` のときも先へ進みます。関税分類モデルか関税率表を用意できず推測できなければ、エラーで止めます（REST は 500 `TRADE_ERROR`、MCP は `isError`）。`htsCode` があれば、推測できなくても先へ進みます（9 の章の比べを省きます）。
6. 次の 3 つを並行して行います。HTS の実在確認、FDA の判定、CPSC の判定です。`targetAge` が無ければ `unknown` として渡します。年齢と素材を文章から推定することはしません。
7. 3 つの答えを、全体の状態にまとめます。
   - CPSC の証明書か eFiling が要るなら、`action_required` です。証明書の種類（GCC か CCC）、eFiling、当たる規則を `actionPlan` に並べます。大人の衣料で 16 CFR 1610.1(d) の免除なら、要約に書くだけで、状態は上げません。CPSC が `unknown` で確認事項があれば、`potential_action_required` です。
   - FDA の規制対象の可能性があれば、`action_required` です。Prior Notice（FD4 は必須、FD3 は食品用途なら）と、プログラムごとの手順（化粧品・医療機器・医薬品・食品に触れる物質）を足します。
   - HTS コードが表に完全一致すれば、一般関税率と、追加関税（Chapter 99）を通関士に確認する旨を足します。一致しなければ、`potential_action_required` にして、近いコードの確認を足します。
   - どれにも当たらなければ `likely_exempt` です。
8. 電池の注意を 1 行足します。`batteryType: "button_coin"` なら 16 CFR 1263 の確認、`hasBattery: true` と `batteryType: "other"` なら、DOT/PHMSA の危険物表示の確認です。状態は変えません。
9. `htsCode` を渡していて、推測（確度が `low` でない。判例を参照できないときは `low` なので比べない）の章が、渡されたコードの章（先頭 2 桁）と違えば、`【HTSコード乖離注意】` の警告を `actionPlan` の先頭と `impactExplanation` に足します。状態は変えません。
10. 推測（`htsCode` が無いときだけ。空白だけの `htsCode` は無いのと同じ）・CPSC・FDA・HTS の実在確認が返した不足情報と質問を、重複を除いてまとめます。

### `tariff` が `eu`・`both` のとき

- `eu` は、1〜3 のあと EU の番号（CN・TARIC）を推測し、確度が `low` なら `needs_more_info` で止め、そうでなければ CN の 8 桁で EUDR を判定します。HTS の実在確認・CPSC・FDA・判例の照会はしません。`htsCode` は米国のコードなので、400 `INVALID_INPUT` で断ります。
- `both` は、上の手順をそのまま行い、EUDR の判定を足します。使う番号は、`htsCode` があればその頭の 6 桁（世界共通。4 桁しか無ければ 4 桁）、無ければ推測した CN の 8 桁です。`htsCode` が 4 桁に足りず推測もできなかったときは、EUDR を判定していないことを `warnings` で知らせます。
- EUDR の答えが `in_scope` なら `action_required`、`needs_confirmation` なら `potential_action_required` で、`both` では米国の状態と比べて重い方にします。
- 番号が確かでないときは、対象・対象外と言い切りません。次のどれかなら、`eudr.status` を `needs_confirmation`、全体を `potential_action_required` にして、番号を確かめる質問（`classificationDetail`）を足します。
  - 確度が `low`（`both` だけ。`eu` はその前に止まります）。
  - 1 位の CN は附属書 I に無いが、同じ 6 桁のほかの 8 桁が載っている（`9401 91`・`4012 90`・`2916 19`）。確度は 6 桁までのもので、8 桁がどちらかは表さないので、`high` でも聞きます。
  - 1 位の CN は附属書 I に無いが、ほかの候補が関わる（確度が `high` のときを除く）。
  - 渡された `htsCode` の 6 桁は附属書 I に無いが、商品の説明から推測した CN は関わる。
- EUDR の質問（`usesCommodity`・`exclusion`）の答えは、このツールでは受け取りません。`product.cnCode` と一緒に `check_regulations`（`agencies: ["eudr"]`）か `POST /trade/eudr-check` へ渡します。推測のやり直しが要らず、いつも載るこのツールの定義も大きくしないためです。

## 決められないとき

状態は 4 つです。`action_required`（対応が要る）、`potential_action_required`（対応が要るかもしれない）、`likely_exempt`（対応は要らないと見られる）、`needs_more_info`（質問を返して止めた）です。

`needs_more_info` になるのは、次の場合です。

- 商品の情報が何も無いとき。「商品名または商品説明を教えてください」と返します。
- `htsCode` を省いていて、推測の確度が `low` のとき。推測の候補（`htsPrediction`）と、分岐点の質問を返します。商品名・説明が日本語でも推測します（モデルが日本語用の層で読みます）。

  ```json
  { "productName": "おもちゃ" }
  ```

`htsCode` を省いていて、関税分類モデルを用意できないときは、`needs_more_info` でなくエラーです（REST は 500 `TRADE_ERROR`、MCP は `isError`）。サーバー側の失敗で、利用者に商品の情報を聞いても直らないためです。

質問の答えは、`description` や `material`・`targetAge` に足して、再実行します。

`likely_exempt` の例は、大人用のポリエステルの T シャツです。`productName: "Adult Polyester T-Shirt"`、`htsCode: "6109.90.10.07"`、`targetAge: "adult"`、`material: "100% polyester"` を渡すと、CPSC は免除、FDA は対象外、HTS コードは表に実在するので、`likely_exempt` になります。

## 限界

- `htsCode` を省いたときの精度は、[hts-prediction.md](hts-prediction.md) の限界のとおりです。確度が `low` のときは先へ進まず、`needs_more_info` で聞き返します。`medium` のときは先へ進むので、`htsPrediction.bestMatch.confidence` を見て、`medium` は人が確かめてください。
- 追加関税（Section 301、アンチダンピング税、相殺関税など）は対象外です。`likely_exempt` は、何も規則が当たらないという意味ではありません。CPSC と FDA の判定がそれぞれの表の範囲で当たらない、という意味です。
- 章の食い違いの警告は、章（先頭 2 桁）だけを比べます。同じ章の中の違いは検知しません。
- 商品ページの題名には、宣伝文句やブランド名が入ります。推測が外れやすくなるので、一般名（英語でも日本語でもよい）を `productName` に渡すほうが確かです。
- CPSC と FDA の限界も、そのまま引き継ぎます（[cpsc-certificate.md](cpsc-certificate.md)、[fda-regulated.md](fda-regulated.md)）。
- EU で見るのは EUDR だけです。ほかの EU の規則・関税は見ません（[eudr.md](eudr.md)）。
- 参考情報で、法的助言でも通関の確定情報でもありません（応答の `disclaimer`）。

## 実装とテスト

- `src/services/trade.ts`（`checkProductCompliance`、`buildIntegratedActionPlan`、`eudrOfPrediction`）
- `src/mcp/tools_trade.ts`、`src/routes/trade.ts`、`src/types.ts`（入力のスキーマ）
- テスト: `src/services/trade.test.ts`（統合の判定を含む）、`src/trade_tracking_watch_params.test.ts`（引数名）、`src/response_schema_contract.test.ts`（応答の形）

[判断エンジンの一覧に戻る](README.md)
