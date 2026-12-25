# Sora (空)

**An MCP server that lets AI agents look up Japanese addresses, weather, laws and web pages from the original sources.**

[日本語](README.md) | English

![Asked about a Kyoto street-style address, Claude uses Sora to answer with the postal code, coordinates and weather](docs/images/demo-en.gif)

<sub>A real run of Claude Code (Haiku 5.5) with Sora, at 1.5x speed.</sub>

AI models tend to guess at the details of life in Japan. With Sora connected, they can check the original source instead: the Digital Agency, Japan Post, the Japan Meteorological Agency (JMA), e-Gov (the government law database) and more. It runs on your own machine as a single container, with no API keys to sign up for.

## Get started

**1. Run it** (Docker; for Podman, replace `docker` with `podman`)

```bash
docker run -d --name sora -p 127.0.0.1:3016:8000 \
  -v sora-data:/data -e SORA_MCP_DEFER_TOOLS=false \
  ghcr.io/ikenokazuki/sora:latest
```

**2. Connect your AI**

Claude Code:

```bash
claude mcp add --transport http sora http://localhost:3016/mcp
```

Cursor and other clients with a config file:

```json
{ "mcpServers": { "sora": { "url": "http://localhost:3016/mcp" } } }
```

**3. Ask something**

- "What are the postal code and coordinates of 京都市中京区寺町通御池上る上本能寺前町488?"
- "Look up the current text of Article 26 of Japan's personal information protection law on e-Gov, and explain it in English."
- "What's tomorrow's weather in Sapporo, and are any warnings in effect?"
- "Read this PDF and summarize it: https://…"

> [!NOTE]
> The command above only accepts connections from your own machine. Before opening it to others, set an API key (`SORA_API_KEY`). See the [reference](docs/reference.md#1-クイックスタート) (Japanese).
>
> `SORA_MCP_DEFER_TOOLS=false` shows all 33 tools from the start. Without it, only 13 are visible at first. That saves context, but the AI may miss a dedicated tool, such as address lookup, and fall back to web search.
>
> The AI decides when to use a tool. If it seems to answer from memory, add "use Sora" to your question.

## What it can do

| Area | What you get | Main sources |
|---|---|---|
| **Addresses** | Normalization, postal codes, geocoding and reverse geocoding | Digital Agency, Japan Post, MLIT |
| **Weather and disasters** | Forecasts for 1,805 municipalities, warnings, earthquakes | JMA |
| **Law and parliament** | Statute search and full articles, Diet minutes | e-Gov, National Diet Library |
| **Web** | Pages and PDFs as clean Markdown, search, browser automation, change monitoring | The sites you choose |
| **Trade** | HS code prediction and lookup (US and EU), US CPSC and FDA, EU EUDR | USITC, CBP and others |
| **Daily life** | Train routes, parcel tracking, flights, places | Public pages and APIs of each service |
| **Social and video** | Public posts on X and other networks, YouTube transcripts | Public pages of each service |

See the [full list of 33 tools](docs/reference.md#2-提供-mcp-ツール一覧-全-33-ツール--12-のモジュール--ハイブリッド-13-コア構成) (Japanese). Turn off the areas you don't need with `SORA_MODULES`. You can also skip MCP and call the [REST API](docs/reference.md#3-rest-api-仕様) directly.

## Why Sora

- **Answers you can trace.** Address results include the source, the date of the data and how precisely the address matched. [How each feature decides](docs/engines/README.md) is documented (Japanese).
- **Light.** It uses about 60 MB of memory when idle ([measurements](docs/reference.md#-パフォーマンスと構成sora-の実測値)). The browser starts only when needed and closes when unused. No Redis or PostgreSQL.
- **Self-hosted.** There is no Sora cloud holding your questions or history. Lookups go straight to the sources above.

## Good to know

- Sora is unofficial and not affiliated with any organization listed here. Features that read public pages, such as train routes and social posts, can break when those pages change. Check each service's terms and robots.txt before use ([disclaimer](docs/reference.md#6-免責事項-disclaimer), Japanese).
- Legal, tariff and regulatory results are research aids. Confirm final decisions against the original text or with a professional.
- The published image is for x86-64 (amd64).

## Learn more

- [Reference](docs/reference.md): every tool, the REST API and all settings (Japanese)
- [Running on a small VPS](docs/operations/vps.md) and [sharing one server safely](docs/operations/strict.md) (Japanese)
- [Release notes](RELEASE_NOTES.md) and [contributing](CONTRIBUTING.md) (Japanese)

Found a bug, or want another source covered? [Open an issue](https://github.com/ikenokazuki/Sora/issues). English is welcome.

## License

[Business Source License 1.1](LICENSE). Free for personal use and inside your company, and you may modify it. The one thing you may not do is offer Sora's functionality to third parties as a paid service. It becomes MIT on 2030-08-01.
