# Garbage Collector

Appraise estate clear-outs and barn finds from photos. Take pictures of the things in front of you; the app tells
you what each one is, what it goes for used, how many are on offer, and whether listing it is worth your time.

It is a self-hosted web app (installable PWA, German and English) for one household, not a hosted service.

## What it does

- **Batch capture.** Take photos on the phone or upload a batch of thirty. Photos taken offline are sent when the connection is back.
- **Several photos per object.** A cutlery set needs an overview, the hallmark and a detail. The app can sort a batch
  into objects on its own, or you tell it that every photo is its own thing, or that all of them show one thing.
  Sorting is done by a model and is sometimes wrong: you can merge items and split photos off with one tap.
- **Several objects in one photo.** Photograph a whole shelf: a model lists what is in the picture, and each book, jug
  or set of cups becomes an item of its own with a cut-out, its own identification and its own price. See
  [below](#several-objects-in-one-photo).
- **Identification.** A vision model sees all photos of an object in one call, names the object, brand and model, judges
  the visible condition and writes search queries. A fast model can go first, with a second opinion from a stronger one
  when the first is less than, say, 80 % sure. That certainty is the model's own estimate: it saves quota, it does not
  catch every mistake.
- **Quick checks.** Where it moves the price, the app asks two or three yes/no questions that fit the object: does it
  power on, is the charging cable there, is the set complete. "No" on function compares with defective offers; a
  missing cable takes off a percentage. Unanswered, the price assumes a working item and says so.
- **Set or single.** The app says whether something is one thing or a set, and for sets of similar pieces whether the lot
  or its pieces would bring more. See [below](#set-or-single).
- **Categories.** Every item gets one of 23 fixed categories. Items from older versions can be sorted afterwards in one go,
  without looking at the photos again.
- **Prices.** Current offers from Kleinanzeigen (crawled, see below) and eBay (official Browse API), plus numbers you type in yourself.
  A second model pass sorts out accessories, defective items, wanted ads and different models.
- **Verdict.** You set a threshold (default 20 EUR, shipping on top). The realistic price is the cheapest comparable
  offer minus 1 EUR, so yours is the cheapest. Below the threshold by more than 20 %: red. Within 20 %: yellow. Above: green.
  You also get the highest price, the number of offers and a rough sale chance.
- **Create listing.** One button writes a German title and description from what is established: function is called
  "untested" unless you said it works. Edit, copy, download the photos, open the marketplace. You post it yourself;
  nothing is posted automatically.
- **Photo clean-up.** "Basic" fixes rotation, light and sharpness. With the Codex CLI there is also a generative
  clean-up with a plain background; it redraws the picture and can smooth away small scratches, so compare it with the
  original before you use it. The original is never changed.
- **Generated sales picture.** With the Codex CLI, an image model can draw a clean picture of the object for the ad. It is
  not a photo; see [below](#generated-sales-pictures).
- **Export.** CSV of the whole batch for the estate paperwork.

The prompts are plain skill files in [`skills/`](skills): `appraise-item`, `find-objects`, `group-photos`, `write-listing`,
`sales-picture`, `second-look`, `assign-categories`.

Known limits: the price for a defective item without defective offers to compare with is a flat 30 % of the working
price, an assumption, not data. The relevance check does not separate new from used offers. In batches of more than 20
photos, pictures of one object that are far apart in upload order can stay separate.

The sale chance is a heuristic from supply, price spread and identification confidence. It is not based on sold
items; neither marketplace makes those available to an app like this.

## Several objects in one photo

When a held batch is processed, every item with exactly one photo is checked first. If the photo shows more than one
thing that would be sold separately, the item is replaced by one item per object. Each gets a cut-out as its cover and
keeps the overview photo. Things sold as one lot stay together: numbered volumes, a coffee service, six matching cups.
You can switch the check off for a batch, or start it for a single item later. Uploads that are processed at once are
not checked.

- **Unreadable things get a second look.** A spine that is too dark, small or partly covered is cut out again, enlarged,
  given more contrast and shown once to the model for second opinions. It may complete a title only when the visible
  letters leave exactly one known work; the item then says "Title completed from a partly covered spine - check it".
  Things that are clearly nothing to sell are dropped at this point.
- **What stays unreadable is not guessed.** It becomes an item that asks for a close-up and is not priced. Photograph it
  alone and merge the two, name it yourself, or delete it. Retry repeats the second look.
- **There is a limit**, 30 objects per photo by default (2 to 60 in the settings). Things that are completely in the
  picture come first, rows cut off by its edge last. The last item says when there was more.
- **Every object costs** one identification (two with a second opinion) and one price lookup. A shelf of 30 books takes
  a while, because the pauses between Kleinanzeigen requests stay.
- **It makes mistakes.** Titles can be misread, sets split or combined wrongly. Merge what belongs together: objects
  from the same overview then count as one lot. For books, the edition is usually unknown, because only the spine is
  visible, and the price is that of any edition.
- If the check fails, the photo is processed as one item and says so.

Photos are stored with up to 4000 px, cut-outs come from that file; the search itself uses 2000 px. That is up to four times
the disk space of earlier versions, typically 1 to 4 MB per photo. One shelf board per photo, from the front and in good light, reads much better than a
whole bookcase.

## Set or single

Six matching cups, a coffee service or volumes 1 to 6 are appraised as a set: the search looks for sets, and offers for a
single piece do not count. The verdict is always about the set as one lot.

If the pieces are about alike and also sell one by one, the app looks up a second time what ONE piece costs, multiplies
it by the number of pieces and tells you which way brings more. "More" means at least 15 % and 3 EUR; anything in between
is "similar". It also says when a single piece alone would be below your threshold: six small ads, parcels and
chats for a few euros each are rarely worth it. Discounts from the quick checks apply to both sides alike.

- **It rests on asking prices, often on few offers.** One cheap or unusual ad can turn the result. Look at the offers
  behind it; you can exclude any of them by hand, on both sides.
- **It assumes that every piece finds a buyer** at the price of the cheapest single offer. In practice the best pieces go
  and the rest stays.
- **Mixed sets get no comparison.** The pot of a coffee service is not worth the same as a saucer, so one price times
  the number of pieces would be wrong.
- Whether an ad is for one piece or for several is read from its title, by the model and by a few fixed rules. Titles that
  say nothing about it count as one piece.
- Sets with a comparison need two Kleinanzeigen searches instead of one, with the usual pause in between.

## Generated sales pictures

"Generate picture" lets the image model of the Codex CLI draw the object on a plain background from your photos; for a
set, all its pieces. It takes one to five minutes. Up to six pictures are kept per item, your photos are not changed.

**A generated picture is not a photo.** The model draws the object anew. It can smooth away scratches and chips,
change patterns and lettering, or invent parts that no photo shows. Compare it with the original before you use it, and do
not use it if it shows the object better than it is. Buyers on Kleinanzeigen expect real photos of the real thing: put
those in the ad as well, and say that the picture was generated.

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

Tested end to end: `claude-cli` for everything, `codex-cli` for identification, photo clean-up and sales pictures. The API and Ollama
providers are covered by unit tests only so far.

## Price sources and their limits

**Kleinanzeigen is crawled, and that conflicts with its terms of use** (section 5: no crawlers, scrapers or other
automated access without written consent). There is no official API. If you switch this source on, that is your
decision and your risk; the site may block your address or your account. You can switch it off in the settings and
type in what you see instead: every item has a link that opens the search for you.

The crawler is deliberately modest and these limits are fixed in the code:

- no login, public search result pages only, one request per item (two for a set whose pieces are priced as well)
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
- `skills/`: the prompts for identification, finding objects, photo sorting and listing texts, each with its JSON schema

## Roadmap

- More languages
- eBay verified against the live API
- A built and tested Docker image

## License

MIT
