# Garbage Collector

Appraise estate clear-outs and barn finds from photos. Take pictures of the things in front of you; the app tells
you what each one is, what it goes for used, how many are on offer, and whether listing it is worth your time.

It is a self-hosted web app (installable PWA, German and English) for one household, not a hosted service.

## What it does

- **Batch capture.** Take photos on the phone or upload a batch. Photos taken offline are sent when the connection is back.
- **Identification.** A vision model names the object, brand and model, judges the visible condition and writes search queries.
  The prompt is a plain skill file, [`skills/appraise-item/SKILL.md`](skills/appraise-item/SKILL.md).
- **Prices.** Current offers from Kleinanzeigen (crawled, see below) and eBay (official Browse API), plus numbers you type in yourself.
  A second model pass sorts out accessories, defective items, wanted ads and different models.
- **Verdict.** You set a threshold (default 20 EUR, shipping on top). The realistic price is the cheapest comparable
  offer minus 1 EUR, so yours is the cheapest. Below the threshold by more than 20 %: red. Within 20 %: yellow. Above: green.
  You also get the highest price, the number of offers and a rough sale chance.
- **Export.** CSV of the whole batch for the estate paperwork.

The sale chance is a heuristic from supply, price spread and identification confidence. It is not based on sold
items; neither marketplace makes those available to an app like this.

## AI providers

Choose per task in the settings. Secrets come from environment variables only.

| Provider | Uses | Needs |
|---|---|---|
| `claude-cli` | your own Claude subscription through the `claude` CLI | CLI installed and logged in on the server |
| `codex-cli` | your own ChatGPT subscription through the `codex` CLI | CLI installed and logged in on the server |
| `anthropic-api` | Anthropic API | `ANTHROPIC_API_KEY` |
| `openai-compatible` | any OpenAI-compatible endpoint | `OPENAI_API_KEY`, optionally `OPENAI_BASE_URL` |
| `ollama` | a local vision model | a running Ollama |
| `mock` | demo data | nothing |

The CLI providers are meant for your own use with your own login. Do not put an instance that runs on your
subscription in front of other people. The CLIs are started without tools, without your user configuration and in an
empty directory; the photo is treated as data.

Tested end to end: `claude-cli` and `codex-cli`. The API and Ollama providers are covered by unit tests only so far.

## Price sources and their limits

**Kleinanzeigen is crawled, and that conflicts with its terms of use** (section 5: no crawlers, scrapers or other
automated access without written consent). There is no official API. If you switch this source on, that is your
decision and your risk; the site may block your address or your account. You can switch it off in the settings and
type in what you see instead: every item has a link that opens the search for you.

The crawler is deliberately modest and these limits are fixed in the code:

- no login, public search result pages only, one request per item
- one request at a time, with a pause in between (at least 2 s, default 4 s), results cached for 24 hours
- only title, price, date and link are kept; no seller names, phone numbers, locations or pictures
- no evasion: no captcha solving, no proxies, no fake browser fingerprints. When the site says no, the app stops asking for 30 minutes.

**eBay** uses the official Browse API with keys from your own developer account (`EBAY_CLIENT_ID`,
`EBAY_CLIENT_SECRET`). It returns active listings only. This adapter has not been run against the live API yet.

## Run it

With Docker:

```sh
cp .env.example .env      # optional: keys, CLI switches
docker compose up -d --build
```

Without Docker (Node 20 or newer; 22 recommended):

```sh
npm ci
npm run build
PORT=8787 GC_DATA_DIR=./data npm start
```

Then open `http://localhost:8787`. The app has **no login**. Keep it on localhost or your home network, behind a
reverse proxy with HTTPS; phones need HTTPS for the camera and for installing the app. All settings are in
[`.env.example`](.env.example).

The Docker image has not been built by the maintainers yet; the same build steps were run by hand on Node 20.

## Development

```sh
npm ci
npm run build -w @gc/shared
npm run dev          # server on :8787, Vite on :5173
npm test
npm run typecheck
```

- `packages/shared`: types and the HTTP contract shared by both sides
- `apps/server`: Fastify, SQLite, job queue, provider and price source adapters, valuation
- `apps/web`: React PWA; `VITE_MOCK=1 npm run dev -w @gc/web` runs it with sample data and no server
- `skills/appraise-item`: the identification prompt and its JSON schema

## Roadmap

- Listing kit: title, description and cleaned-up photos for your own listing
- More languages
- Several photos per item

## License

MIT
