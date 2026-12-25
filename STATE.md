# uk-immigration-compass STATE

Git and any live dashboards outrank this file; check them before trusting a claim here.

This file holds only what is true right now. History and session narrative live in
`docs/journal/`, settled calls live in `DECISIONS.md`, gotcha detail lives in `docs/gotchas/`. It
is size-capped by `.githooks/pre-commit` (see `PROTOCOL.md`); move content out rather than
deleting it. Never describe uncommitted work here, `git status` covers that live and accurately.

## What this is

UK Immigration Compass: official GOV.UK immigration news and rule changes, a sponsor-license
checker, a browsable, industry-filterable sponsor directory and Parliament petitions. React 18 + Vite + TypeScript
frontend, Express (`server.js`) locally, Vercel functions (`api/`) in production. AI is used by the
nightly news job (`services/news/`) and the Jargon Buster, both off unless `ANTHROPIC_API_KEY` is set. No Firebase or GCP dependency despite the leftover
`firebase.json`, that path was removed. Has its own GitHub remote, `main` branch.

## Where the code stands

Branch for review (cut from `main` on 2026-12-23; check git for whether it is merged):

- News: `services/news/` reads GOV.UK, cuts each Statement of Changes into its separate changes and
  keeps one card per real change. Code works out dates and status on every read.
- Writing a card: Claude Sonnet drafts, Sonnet is asked again what deadline, limit or consequence was
  left out, code checks every quote and number, Claude Haiku checks every line. A list of smaller
  changes is shown as GOV.UK lists it and never goes to a model.
- Caps: 60 cards a month (at most 120 Sonnet calls), 600 Haiku calls a month. No key means no calls.
- `data/news-seed.json` holds the first 12 months of cards. It is shown until the nightly job has
  saved cards to Redis (`news:cards:v1`).
- Nightly: `/api/cron/refresh` at 00:00 UTC, then `?step=news` at 03:00, 04:00 and 05:00 UTC.
  `/api/health` shows when each step last succeeded.
- Backup page reader (Firecrawl, then Apify) is off until its keys are set.
- Sponsor movements show names and a date but no totals: the source records the register more than
  once on some days, so a total depends on when our copy was made.
- Sponsors: the nightly job writes a versioned copy to Redis (`sponsor-store:v1:*`: exact-name
  shards, name lists by first letter, directory, sidebar list), checks it and switches a pointer.
  Visitors read only that; GOV.UK is downloaded in a request only while no copy exists. Second try
  at 01:00 UTC (`?step=sponsors`, skips when today's copy exists).
- Jargon Buster: on, Claude Haiku 5.5 only (`services/jargon.ts`), needs `ANTHROPIC_API_KEY`,
  `CRON_SECRET` and Redis, else it says it is not available. Monthly stop 1 dollar.
- Email sign-ups are off and no digest is sent, so the email notes below are history. Preview
  deploys only read the shared cache, except keys starting `preview:` when a flag allows it.

`origin/main` includes the reviewed archive indexing fix `cbd22d4` and its deployment
checkpoint (2026-09-24). The 2026-09-13 baseline recorded per-page view analytics, the
sponsor list back button, digest dedupe, the Donate restore and the
donate_click/sponsor_check events as deployed and live-bundle-verified, with 128/128 tests,
type-check and lint green at that point. `docs/journal/2026-09-24.md` is the latest session
narrative. `docs/journal/2026-09-13.md` preserves the earlier checkpoint, and
`docs/journal/2026-09-11.md` covers alerts and petitions. Highlights:

- Email alerts LIVE and verified in production (2026-09-11): double opt-in capture card on the
  News tab, `/api/alerts/*` routes riding the api/index catch-all (api/ sits at Vercel Hobby's
  12-function cap, no new function files), subscribers in the shared Upstash Redis, daily digest
  sent from the nightly refresh cron via Resend. RESEND_API_KEY is in Vercel production (added
  via CLI, Sensitive). Subscribe, Gmail delivery of the confirmation, and confirm-link round
  trip all verified live; first digest fires on the nightly cron (00:00 UTC) with a Gmail check
  scheduled the next morning. Resend is still on the sandbox sender (onboarding@resend.dev), so
  only the Resend account owner's address receives mail until a domain is verified at
  resend.com/domains and ALERTS_FROM_EMAIL is set; other signups get an honest send-failure error.
- Ko-fi account restored (appeal upheld 2026-09-13); Donate buttons live again via KOFI_URL,
  with donate_click (from = route) and sponsor_check (found = status) events feeding the
  Events panel. Adzuna added to the sponsor card's open-roles links, routed through AWIN once
  both ID constants in `utils/companyLinks.ts` are filled (source constants, not env vars).
- Mature navy palette everywhere (sky/cyan/teal fully retired); light-mode header is white
  with navy logo tile + `#16243d` nav tray; every tab opens a dark PageHero band with themed
  silhouette art (`components/bandArt.tsx`).
- Petitions: cards only, with the count date above them (the milestone panel was removed on
  2026-12-25); Recharts dropped from bundle; news-style detail modal.
  The refresh now follows Parliament pagination and stores the top 100 relevant open petitions
  (74 today) under petitions:v3; the tab reveals twelve at a time behind Show more. Verified
  live in production 2026-09-11.
- Sponsors: sidebar lists real register movements (`/api/sponsor-changes`, ledger-backed).
- Perf: session cache (`utils/cache.ts`) + directory prefetch; orbs are radial gradients.
- SEO layer live: per-tab titles/canonicals, soft-404 noindex, sitemap+robots, self-hosted
  Inter, FAQ+JSON-LD, Search Console verified. Homepage indexed on Google. The archive prerender
  is deployed from production commit `cbd22d4` (`fix: prerender archive for search indexing`) in
  Vercel deployment `dpl_3faUA28ALsbpLGu6ZuLiYNKW54z5`, Ready and aliased to
  `https://uk-immigration-compass.vercel.app`. The generator wrote 20 static items. Raw HTML for
  `/updates/archive` and `/updates/archive/` returned HTTP 200 with archive metadata, one H1,
  crawlable homepage link, exact self-canonical, 20 ItemList entries plus static markup and no
  FAQ schema; the Googlebot no-JavaScript structural check and JSON-LD parsing also passed. The
  hydrated page loaded 72 live API items, displayed 12 initially, expanded to 24, and passed
  search, category, modal, metadata, asset and browser-error checks. Sitemap and robots returned
  HTTP 200; archive lastmod is `2026-09-24T01:46:06.237Z`, and robots allows all. Search Console
  still showed `Discovered - currently not indexed` immediately after deployment. One Request
  Indexing attempt ran the live test but failed with `Quota exceeded`; the interface asked to try
  tomorrow. `Validate Fix` was started successfully on 24/09/2026, after which Search Console
  displayed `Validation started`. At immediate verification, the URL still had Last crawled N/A and
  was not indexed. No indexing or ranking outcome is claimed; Google can take days or weeks.
- eu.org domain: request 20260911175705-arf-8129 (handle VD565-FREE) still pending at EU.org as of
  24 Nov 2026, confirmed by resubmitting the New Domain form: the nameserver check passed and
  EU.org answered "IGNORED: you already have a pending request 20260911175705-arf-8129", so no
  duplicate was filed. The form checks nameservers before duplicates, so it cannot confirm a
  pending request unless the zone resolves. Cloudflare free zone re-created 24 Nov 2026 (the
  first was auto-deleted 9 Oct): nameservers suzanne.ns.cloudflare.com and yew.ns.cloudflare.com
  (same pair as September), records DNS only: A @ 76.76.21.21 and CNAME www cname.vercel-dns.com.
  Cloudflare removed that zone on 22 Dec 2026, as expected; EU.org has still not approved the
  domain. Add the zone again only after EU.org approves (decision of 9 October). Vercel lists the two
  eu.org entries as misconfigured until delegation; the live site at
  uk-immigration-compass.vercel.app is unaffected. Staying free: no paid domain. Do not file a
  duplicate EU.org request. When EU.org approves, update SITE_URL/canonicals/sitemap/robots in
  code (all hardcode the vercel.app URL) and set up redirects.
- Monitoring: weekly indexing check runs Mondays 10am (automation automation-3b7a8467). The
  Search Console request-indexing quota exhausted again on 2026-09-11; per-account Google-side,
  retry when it lets you.
- URL hash restores tab + sponsors view on refresh.
- Per-page analytics (2026-09-12, deployed): `<Analytics route path>` per view makes Vercel's
  Pages panel split the hash-routed app into /, /sponsors, /sponsors/browse, /sponsors/check,
  /petitions, /jargon-buster, /updates/archive, /404; the route prop disables auto-track.
- Sponsor browse back button (2026-09-12, deployed): opening a sponsor from the directory keeps
  the list mounted (hidden) and a "Back to sponsor list" button restores filters, loaded pages
  and scroll position.

Design gotcha that bit twice this session: when converting `bg-gradient-to-*` to a solid
colour, the dead gradient class must be removed or it inherits the page gradient's white
stops (caused the "white logo tile / washed pills" bugs).

User rules (strict): deploy only on an explicit "deploy"; commit locally otherwise. UK
English, no em dashes, professional navy look (bright cyan and flag colours both rejected).

Verification gate: `npm test` (jest), `npm run type-check` (`tsc --noEmit`), `npm run lint`
(`eslint src --ext .ts,.tsx`). All three are real, codified npm scripts.

Last verified: 2026-12-24 (news, sponsor and Jargon Buster parts; the rest 2026-09-24)
