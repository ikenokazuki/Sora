# EU の番号から、森林破壊防止規則（EUDR）の対象かを判定する

EU へ品を出す・EU から輸出するとき、牛・カカオ・コーヒー・油ヤシ・ゴム・大豆・木材から作った品には、EU の森林破壊防止規則（EUDR、規則 (EU) 2023/1115）がかかることがあります。対象の品は、規則の附属書 I に、EU の関税の番号（CN）で挙がっています。ただ、多くの行に「ex」（番号の一部だけが対象）が付き、行ごとに除外や適用日が違うので、番号を見ただけでは決まりません。

`check_regulations` の `eudr` は、番号と、産品・除外についての答えから、対象か・対象外か・何を確かめれば決まるかを返します。産品を使っているかを、商品名や素材から推し量ることはしません。

## 使うツール

- MCP: `check_regulations`（モジュール `trade` の遅延ツールです。`search_tools` で有効化します）。`agencies: ["eudr"]` と `cnCode` を渡します。既定（`cpsc` と `fda`）には入りません。
- REST: `POST /trade/eudr-check`。
- 番号が分からないときは、`check_product_compliance`（REST は `/trade/compliance`）に `tariff: "eu"` を付けると、番号の推測と判定を続けて行います（[product-compliance.md](product-compliance.md)）。番号だけなら `lookup_hs` の `tariff: "eu"` です（[hts-prediction.md](hts-prediction.md)）。

## 手元のデータと外への問い合わせ

外への問い合わせはありません。

- 附属書 I の表（93 行）を `src/services/eudr_annex.ts` に持ちます。EU 出版局が機械向けに公開している窓口から、統合版の本文（2026-09-18 の版。委任規則 (EU) 2026/2102 まで）を取り、台本で表にしたものです。行ごとに、番号・ex・産品・公式の英語・除外・適用日を持ちます。
- 更新は、`bun scripts/eudr-annex.ts --write` で表を作り直したときだけです。`--check` は、今の表が、いちばん新しい統合版と同じかを確かめます。知らない除外の文や読めない行があれば、台本は止まります。
- 応答には、表の版（`annexVersion`）と本文の URL（`sourceUrl`）が付きます。

## 決め方

1. `cnCode` を数字だけにします（点・空白・ハイフン・全角の違いは除きます）。4・6・8・10 桁でなければ、入力の誤りです。
2. 番号が、附属書 I のどの行の下に入るかを調べます。行の番号の末尾の `00` は「そこから先に分かれない」という意味なので、外して比べます。`0206 21 00` の行には、6 桁の `0206.21` も当たります。
3. どの行にも当たらなければ `not_listed` です。
4. 当たる行は無いが、渡された番号の中に、もっと細かい行があれば、`needs_confirmation` にして、細かい番号を聞きます（`missingInputs: ["cnCode"]`。行は `narrowerRows`）。`4012.90`（行は `4012 90 30` の Tyre treads だけ）のような番号です。
5. `usesCommodity: false`（行の産品を使っていない）か、`exclusionApplies: true`（除外に当たる）なら `out_of_scope` です。
6. 行に「ex」があって `usesCommodity` が無ければ、産品を使っているかを聞きます。行に除外があって `exclusionApplies` が無ければ、除外を並べて聞きます。どちらかが残れば `needs_confirmation` です。
7. 聞くことが無ければ `in_scope` です。コーヒー（0901）やチョコレート（1806）のように、ex も除外も無い行は、番号だけで決まります。

適用日は次のとおりです（第 38 条）。

- `appliesFrom`: 2026-12-30。附属書 I に「2027 年 12 月 30 日から」と書かれた 18 行（コーヒーの抽出物・石けん・オレオケミカルの一部など）は 2027-12-30。
- `appliesFromSmall`: 2024-12-31 までに設立された小さい事業者（個人・零細・小規模）の日で、2027-06-30。旧木材規則 (EU) No 995/2010 の附属書に載る木材・紙・家具は、小さい事業者も 2026-12-30 です。

見本・検査用の品、廃棄物だけから作った品、2023-06-29 より前に生産された品の除外は、どの行にもかかります。質問にはせず、`notes` で伝えます。

## 決められないとき

```json
{ "cnCode": "4419.90.00" }
```

木の食卓用品・台所用品です。`needs_confirmation` で、木材（竹・籐などは除く）を使っているかと、中古品かを聞きます。`{ "cnCode": "4419.90.00", "usesCommodity": true, "exclusionApplies": false }` にすると `in_scope`、`usesCommodity: false`（竹製など）にすると `out_of_scope` です。

## 限界

- 番号が商品に合っているかは確かめません。番号が違えば、答えも違います。実在の確認は `lookup_hs` の `tariff: "eu"`（`hsCode` を渡す）です。
- 森林破壊に関わっていないか、生産国の法令に沿っているか、生産国の危険度（低・標準・高）は判定しません。デューデリジェンス申告書も作りません。
- 産品は行ごとに決まります。チョコレート（1806）の産品はカカオで、パーム油が入っていても、油ヤシの行としては扱いません（委員会のガイダンスと同じ読み方）。
- 産品の範囲と除外の日本語は参考訳です。法的に正しいのは官報の本文で、統合版は参考の本文です。
- EUDR 以外の EU の規則（CE マーク・REACH・CBAM など）は見ません。
- 参考情報で、法的助言ではありません（応答の `disclaimer`）。

## 実装とテスト

- `src/services/eudr.ts`（`checkEudr`）、`src/services/eudr_annex.ts`（表。台本が作る）、`scripts/eudr-annex.ts`（表を作る・確かめる台本）
- `src/mcp/tools_trade.ts`、`src/routes/trade.ts`、`src/types.ts`（入力のスキーマ）
- テスト: `src/services/eudr.test.ts`、`scripts/eudr-annex.test.ts`、`src/services/trade.test.ts`（総合判定の `tariff`）

[判断エンジンの一覧に戻る](README.md)
