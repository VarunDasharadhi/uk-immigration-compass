# DECISIONS

Append-only, dated, one line per decision plus the why. Read before reopening a settled call.
Never rewrite or delete an existing dated line; if a decision is later reversed, append a new line
saying so rather than editing the old one.

## 2026-09-11

- 2026-09-11: Email alerts store subscribers in the existing shared Upstash Redis (one hash) and send through Resend, with no new Vercel function files; the signup and confirm/unsubscribe routes ride the api/index.ts catch-all and the digest rides the refresh cron. Why: api/ is at Vercel Hobby's 12-function cap, and reusing the wired Redis keeps new env vars at just the Resend pair.
- 2026-09-11: Alerts use double opt-in with one daily digest (watermark in Redis, capped at 6 updates + 6 register changes, max 90 recipients per run). Why: protects Resend's free-tier quota and deliverability; the watermark only advances after a successful send so a failed run retries rather than skips.
- 2026-09-11: Ko-fi footer button ships hidden behind an empty KOFI_URL constant in App.tsx. Why: no real Ko-fi URL exists anywhere yet and a guessed external link must not ship; one constant flip turns it on.
- 2026-09-11: Affiliate links: Adzuna added as the fourth open-roles destination, routed through AWIN's documented deep-link format when two source constants in utils/companyLinks.ts are filled; LinkedIn, Indeed and Google stay plain. Why: only Adzuna has an openly documented affiliate scheme; Indeed's is invite-only with an unverifiable link format, and import.meta env vars break ts-jest in jest-tested modules.
- 2026-09-11: Alerts deployed to production with Resend still on its sandbox sender. Why: Varun authorised the in-session deploy for verification; the sandbox only reaches the Resend account owner's inbox, so public signups fail honestly until a domain is verified and ALERTS_FROM_EMAIL set, and that trade was accepted knowingly.
- 2026-09-11: Verification of the live email loop uses the local gmail-mcp over its own stdio JSON-RPC (script in .tokensave/gmail-mcp-client.mjs) because that MCP server is attached to Claude Code, not ZCode. Why: no interactive Gmail login needed, and the token store the MCP already holds stays the single auth path.
- 2026-09-12: Per-page analytics uses Vercel's route/pageview API instead of custom events: MainApp passes the active route to <Analytics route path> (which turns off auto-track, so no double-count on load), SponsorChecker reports only its internal check/browse switches, and the archive page sends its own. Why: the app is hash-routed so every tab looked like "/" in the dashboard; routes land in the Pages panel next to real pageviews, and the live insights script's vaq queue makes early events safe before the script loads.
- 2026-09-12: Opening a directory sponsor no longer unmounts the list: it stays mounted (hidden) behind the check view and a "Back to sponsor list" button restores filters, pagination and scroll. Why: users lost their place in a 16k-row filtered list and had to start over; browser Back stays untouched (hash history plumbing would be a bigger change for little gain).
- 2026-09-12: Header and footer Donate buttons hidden by emptying the KOFI_URL constant in App.tsx while the Ko-fi account is unavailable, per Varun. Why: both buttons were already gated on that constant being non-empty, so one line removes them cleanly and the same line restores them when the account is back.

## 2026-09-24

- 2026-09-24: The archive gets static prerendering during the Vite build, with no new Vercel function because the Hobby plan is already at its function cap. Why: the snapshot can refresh only at deployment, so its freshness ceiling is recorded, while display event dates stay separate from sitemap freshness.

## 2026-10-09

- 2026-10-09: No paid domain; wait for the free eu.org delegation and keep vercel.app as the canonical URL. Why: the site earns no income yet, so recurring domain spend is not justified; the Cloudflare zone is re-added only after eu.org approves, because Cloudflare deletes zones whose nameservers are not set within four weeks.

## 2026-12-23

- 2026-12-23: News is paused, and the letter tool and new email sign-ups are switched off; preview deploys only read the shared cache. Why: keep the site to the parts that stay correct without weekly attention (sponsor checker, directory, petitions).
- 2026-12-23: News returns as official GOV.UK items shown word for word (Immigration Rules changes and news), with no AI, storage or nightly job; this replaces the pause above. Why: Varun asked for working, precise news.
- 2026-12-23: Claude may add labelled plain English summaries on top of GOV.UK items, nightly only, each point quoting the source, with call caps; it stays off until the site has its own key. Why: Varun asked for the Anthropic API in place of Gemini.
- 2026-12-23: The original news screens stay as they were on main; only words that were untrue changed, and only the email box and the letter box are missing. Why: Varun did not ask for a new design ("dont chnage the ui").
- 2026-12-23: One card per real change: rules documents are cut into their separate changes by code, status and start dates are worked out by code on every read, and a page about a change already on a card joins that card. Why: the old feed showed one rule five times and another four times.
- 2026-12-23: Free models do not write news cards. Groq gpt-oss-120b and gpt-oss-20b (the only free service whose terms clearly allow a public site) let wrong claims through in the first full test and gave a clean card for 3 of the 11 documents reached; they may check and compare. Hetzner's key no longer works, NVIDIA's trial terms forbid production, OrcaRouter and OpenRouter say their free models are not for production.
- 2026-12-23: A sponsor is only reported as licensed when the query identifies one legal name (ltd/limited, punctuation, a leading 'the' and trading-name suffixes aside); anything else is 'not sure' with choices. Why: a wrong 'licensed' answer is worse than 'not sure'.
- 2026-12-23: The backup page reader may rotate between the keys it is given; free use only, a cap per night, off when no key is set. Why: the owner decided it.
- 2026-12-23: Every written card is also asked what deadline, limit or consequence it left out, and the parts of one Bill share one card unless a part has its own rules or start date. Why: the Skilled Worker settlement card passed every check while leaving out that the five year chance is one-off, because the checks only tested what was written.
- 2026-12-23: The sponsor page shows no totals for a day's register changes. Why: the source recorded 22 December twice (01:03 and 23:37 UTC) and our copy fell between, so the same day gave 92 and 158 or 140 and 194.

## 2026-12-24

- 2026-12-24: The Legal Jargon Buster is back, reversing the 23 December switch-off. Why: the owner wants it kept; it now goes only to Claude with the site's own key, blanks personal references first, explains wording without advice, and has visitor, daily and monthly limits that fail closed.
- 2026-12-24: Sponsor searches read a copy prepared by the nightly job, and the edge keeps an answer for at most an hour and never past midnight UTC. Why: each new server instance downloaded the whole register and read 79 MB of history before its first answer (12.6 seconds), and a removed company could show as licensed for days.
- 2026-12-25: The "Road to a Commons Debate" panel is off the Petitions page and no replacement is drawn; the date the signatures were counted moved above the cards. Why: Varun disliked the panel and every redesign, and each card already shows its signatures and progress.
- 2026-12-26: A sponsor's date and history come only from records of the same body. Ltd, LLP and plc names count as unique; a bare name must also match in town, and dates are never taken from an older town or name, even when one body left and one arrived on the same day. Instead the page shows a later "on the register since at least" date or none. Why: the history is kept by name, so namesakes in other towns lent each other dates.
- 2026-12-26: Rule changes laid before Parliament show "Laid" until their start date, then "Active"; "Passed" is only for an Act. Why: a Statement of Changes is laid, not voted on, and Parliament can still reject it (Varun's choice).
- 2026-12-26: The Firecrawl and Apify keys stay off the live site. Why: they are only a backup for GOV.UK pages that cannot be read directly, and the news job treats missing keys as normal (Varun's choice).
- 2026-12-26: All stored sign-up email addresses are to be deleted, and the privacy page says none are held; it must not go live before the deletion is done (Varun's choice).
- 2026-12-26: "Date granted" is the start of the licence held now, so the first grant after the last recorded removal; when the last event known is a removal, no date is shown. Why: about 1,500 entries showed the day a sponsor was removed as the day it was granted.
