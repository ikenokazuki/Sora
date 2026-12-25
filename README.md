# Sora (空)

**日本の住所・天気・法令・Web ページを、AI が元のデータから調べられるようにする MCP サーバー。**

日本語 | [English](README.en.md)

![Claude に京都の通り名つきの住所を聞くと、Sora を使って郵便番号・緯度経度・天気を答える](docs/images/demo-ja.gif)

<sub>Claude Code（Haiku 5.5）と Sora の実際の実行です（1.5 倍速）。</sub>

AI は、日本の細かい情報を思い込みで答えがちです。Sora をつなぐと、デジタル庁・日本郵便・気象庁・e-Gov などの元のデータを調べて答えられるようになります。自分のパソコンやサーバーで、コンテナ 1 つで動きます。API キーの契約は要りません。

## はじめかた

**1. 起動する**（Docker。Podman なら `docker` を `podman` に）

```bash
docker run -d --name sora -p 127.0.0.1:3016:8000 \
  -v sora-data:/data -e SORA_MCP_DEFER_TOOLS=false \
  ghcr.io/ikenokazuki/sora:latest
```

**2. AI につなぐ**

Claude Code:

```bash
claude mcp add --transport http sora http://localhost:3016/mcp
```

Cursor など、設定ファイルに書くもの:

```json
{ "mcpServers": { "sora": { "url": "http://localhost:3016/mcp" } } }
```

**3. 聞いてみる**

- 「京都市中京区寺町通御池上る上本能寺前町488 の郵便番号と緯度経度は？」
- 「個人情報保護法 第26条の、いま施行されている条文を e-Gov で調べて見せて」
- 「札幌の明日の天気と、いま出ている警報は？」
- 「この PDF を読んで要点をまとめて: https://…」

> [!NOTE]
> 上の起動の例は、このパソコンの中からだけ使えます。ほかの機械から使うときは、API キー（`SORA_API_KEY`）を設定してから公開してください。手順は[詳しい手引き](docs/reference.md#1-クイックスタート)にあります。
>
> `SORA_MCP_DEFER_TOOLS=false` は、33 個のツールを最初から全部見せる設定です。外すと最初に見えるのは 13 個だけになり、AI が読む量は減りますが、使うクライアントによっては、住所などの専用のツールに気づかず、Web 検索で答えることがあります（[測定](docs/evaluations/tool-discovery/README.md)）。
>
> ツールを使うかどうかは AI が決めます。記憶で答えているようなら、「Sora で調べて」と添えてください。

## できること

| 分野 | 内容 | おもな取得元 |
|---|---|---|
| **住所** | 表記ゆれの正規化、郵便番号、緯度経度と住所の相互変換 | デジタル庁、日本郵便、国土交通省 |
| **天気・防災** | 1,805 市区町村の予報、警報・注意報、地震 | 気象庁 |
| **法令・国会** | 法令の検索と条文、国会の会議録 | e-Gov、国会会議録検索システム |
| **Web** | ページ・PDF を読みやすい Markdown に、検索、ブラウザの操作、更新の見張り | 指定したサイト |
| **貿易** | HS コードの推測と照合（米国・EU）、米国の CPSC・FDA、EU の EUDR | USITC、CBP など |
| **くらし** | 乗換案内、荷物の追跡、フライト、施設 | 各サービスの公開ページと API |
| **SNS・動画** | X などの公開投稿、YouTube の字幕 | 各サービスの公開ページ |

33 個のツールの一覧は[こちら](docs/reference.md#2-提供-mcp-ツール一覧-全-33-ツール--12-のモジュール--ハイブリッド-13-コア構成)。使わない分野は `SORA_MODULES` で外せます。MCP を使わずに、[REST API](docs/reference.md#3-rest-api-仕様) として呼ぶこともできます。

## 特長

- **根拠をたどれます。** 住所には、出典・データの更新日・どの細かさまで一致したかが付きます。決め方は[機能ごとに公開](docs/engines/README.md)しています。
- **軽く動きます。** 待機中のメモリは約 60MB です（[実測](docs/reference.md#-パフォーマンスと構成sora-の実測値)）。ブラウザは必要なときだけ起動し、使わなければ閉じます。Redis や PostgreSQL は要りません。
- **手元で動きます。** 質問や履歴を預かる Sora のサーバーはありません。調べるための問い合わせは、上の表の取得元などへ直接送ります。

## 知っておいてほしいこと

- 非公式のツールで、上に挙げた機関や会社とは関係ありません。公開ページを読む機能（乗換案内・SNS など）は、相手の変更で動かなくなることがあります。各サービスの利用規約と robots.txt を確かめて使ってください（[免責事項](docs/reference.md#6-免責事項-disclaimer)）。
- 法令・関税・規制の結果は調べものの助けです。最終の判断は、原文や専門家に確かめてください。
- 公開イメージは x86-64（amd64）用です。

## もっと詳しく

- [詳しい手引き](docs/reference.md): 全部のツール、REST API、環境変数
- [小さな VPS で動かす](docs/operations/vps.md)・[複数の人で安全に使う](docs/operations/strict.md)
- [更新の記録](RELEASE_NOTES.md)・[開発に参加する](CONTRIBUTING.md)

不具合や「この情報も引けるようにしてほしい」は、[Issue](https://github.com/ikenokazuki/Sora/issues) へどうぞ。

## ライセンス

[Apache License 2.0](LICENSE)。商用でも無料で使え、改変・再配布・サービスへの組み込みもできます。

名前は、アイドルグループ「[君と見るそら](https://x.com/kimisora_jpn)」からもらいました。
