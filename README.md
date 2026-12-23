# UK Immigration Compass

Live at https://uk-immigration-compass.vercel.app

A free information site:

- **News and rule changes** read from GOV.UK when you open the page, with titles and summaries copied word for word.
- **Sponsor checker and directory** built on the GOV.UK register of licensed sponsors.
- **Petitions** from the UK Parliament petitions API, with the date of the counts.

It is not legal advice.

## Optional AI summaries

The nightly job can write short plain English summaries of GOV.UK documents with the Claude API. It is off unless `ANTHROPIC_API_KEY` is set. Each point must quote the source, code checks the quote, a second call can only remove points, and a monthly call cap applies. Summaries are labelled as AI written and can still be wrong.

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
