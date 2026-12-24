# UK Immigration Compass

Live at https://uk-immigration-compass.vercel.app

A free information site:

- **News and rule changes** read from GOV.UK every night by our server, with official text shown word for word.
- **Sponsor checker and directory** built on the GOV.UK register of licensed sponsors.
- **Petitions** from the UK Parliament petitions API, with the date of the counts.
- **Legal Jargon Buster**: explains the wording of a pasted letter in plain English.

It is not legal advice.

## Optional AI summaries

The nightly job sends public GOV.UK text to Anthropic to write short plain English summaries, check them and spot two pages about the same change. Claude is last in the model list and is the only model on until free models are switched on in `data/news-models.json`. A free model must pass the same test as before it is listed. Free models use Cloudflare Workers AI (`CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_WORKERS_AI_TOKEN`) or OpenRouter (`OPENROUTER_API_KEY`), all optional. Cloudflare calls carry a hard daily neuron budget of 6000 in the nightly run and 2000 in the archive script, so a call that would pass the limit is refused and the next model is tried. Each point must quote the source, code checks the quote, a second model can only remove points, and monthly write and check caps apply to Claude calls. Summaries are labelled as AI written and can still be wrong.

## Jargon Buster

Pasted text goes to Claude Haiku 5.5 with the site's own key, after emails, phone numbers and Home Office style references are blanked. It is not stored or logged. Limits: 8000 characters, 5 uses in 10 minutes and 20 a day for one visitor, 150 a day for the site, and a stop at 1 dollar a month. It needs `ANTHROPIC_API_KEY`, `CRON_SECRET` and Redis; without any of them, or if a counter cannot be read, no call is made.

## Optional backup page reader

If the GOV.UK API returns no usable body text for a page, the nightly job can read a backup copy through Firecrawl (`FIRECRAWL_API_KEYS`) or Apify (`APIFY_API_TOKEN`). Both are optional, backup reading only, and capped per night; with neither key set the backup reader is off. Only public GOV.UK and Parliament page addresses are sent.

## Run locally

Node 20 or later.

```bash
npm install
npm run server   # API and built site on :10000
npm run dev      # front end with hot reload
```

Settings are listed in `.env.example`. All are optional.

## Checks

```bash
npm test
npm run type-check
npm run lint
```
