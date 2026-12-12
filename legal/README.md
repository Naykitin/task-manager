# Legal texts (drafts)

**Status: DRAFTS, not published, not reviewed by a lawyer.** They describe the
service as built (data, processors, retention) so a reviewer starts from facts,
not a template.

| File | Published at | Purpose |
|---|---|---|
| `legal-notice.md` | `/legal/notice` | Aviso legal (LSSI-CE art. 10): who runs the site |
| `privacy.md` | `/legal/privacy` | Privacy Policy (GDPR art. 13–14, LOPDGDD) |
| `terms.md` | `/legal/terms` | Terms of Service: plans, payment, cancellation, use, liability |
| `cookies.md` | `/legal/cookies` | Cookie Policy (LSSI-CE art. 22): strictly necessary only |
| `dpa.md` | `/legal/dpa` | Data Processing Agreement for business customers (GDPR art. 28) |

## How they are served

`scripts/legal-pages.ts` (run by the Vite config on every dev start and build)
turns each file into `public/legal/<name>.html`, served at the path above and
linked from the landing footer. While a text still has a `{{PLACEHOLDER}}` or a
`VERIFY` note, its page shows a "Draft, not in effect" banner, highlights the
open items and is kept out of search engines (`noindex`). Resolve them all and
the page is published as final with the next deploy, with no other change.

## Before publishing

1. Fill every `{{PLACEHOLDER}}` (list below).
2. Resolve every `VERIFY` note (each says who to ask) and delete the note.
   Check that the external links (Paddle's terms and privacy notice) still work.
3. Have a GDPR lawyer review the texts once; ask the gestor about the tax and
   records items marked for them.
4. Make a Spanish version from the reviewed English text (Aviso legal and the
   privacy policy at least; Spanish consumers must be able to read the terms).
5. Publish at the paths above, set `"TERMS_VERSION"` in `wrangler.jsonc` to the
   effective date, deploy. Everyone is asked to accept on their next visit
   (`worker/lib/terms.ts`).
6. Whenever a text changes materially: new effective date, new `TERMS_VERSION`.

## Placeholders

The owner's identity (`OWNER_NAME`, `NIF`, `ADDRESS`, `PHONE`, `COURTS_CITY`) stays out of git
because this repository is public: the texts keep the placeholders, and
`scripts/legal-pages.ts` fills them at build from `private/legal-identity.json`
(local only). Without that file the pages build as drafts, and a production build with
SITE_HOST refuses them (`scripts/strip-unreleased.mjs`).

| Placeholder | What | Source |
|---|---|---|
| `{{OWNER_NAME}}` | Your full legal name (as on the NIF) | you |
| `{{NIF}}` | NIF | you |
| `{{ADDRESS}}` | Postal address for legal notices | you / gestor |
| `{{PHONE}}` | A phone number for customers (TRLGDCU arts. 21.3, 97.1.c) | you |
| `{{EFFECTIVE_DATE}}` | Date the texts take effect, e.g. 15 January 2027 | at publishing |
| `{{PRICE_MONTHLY}}` / `{{PRICE_YEARLY}}` | Pro prices incl. VAT, e.g. €2.99 / €24 | pricing decision |
| `{{TRIAL_DAYS}}` | Free Pro trial length, e.g. 14 | pricing decision |
| `{{COURTS_CITY}}` | Court city for business customers (`terms.md`) | lawyer |

Already filled (domain naykit.com, bought 2026-12-11): the site
`https://naykit.com`, the app `https://app.naykit.com` (MCP endpoint
`https://app.naykit.com/mcp`) and the contact addresses `hello@`, `support@`,
`privacy@` and `security@naykit.com`. **These mailboxes must exist and be
tested before publishing** (Zoho Mail since 2026-12-12, aliases of one
mailbox): the texts name them as the way to exercise rights, report misuse and
ask for refunds.

## What the texts promise (keep the code true to it)

- No access to account content by the operator except at the user's request
  or when the law requires it; admin tools show metadata only (`scripts/admin`).
- Deletion is immediate in the live database; backups expire after 30 days.
- The app: only strictly necessary cookies. The website (landing only): Google
  Analytics with consent (banner, `public/landing/analytics.js`, register row 29).
- Error reports are minimised and pseudonymous: no user, email, cookies or
  content, no device details (`worker/lib/monitoring.ts`, `src/sentryClient.ts`);
  browser reports go through our Worker (`worker/routes/monitoring.ts`), so Sentry
  never sees the visitor's IP; any location it derives is Cloudflare's network
  address (privacy §2).
- The sub-processor lists in `privacy.md` and `dpa.md` match what the code
  calls. Adding a provider (Google sign-in, an email sender, analytics) means
  updating both lists, and the DPA promises notice before it happens.

## Not true yet (must be before publishing)

The texts describe the service at launch. These parts are not built or not
switched on yet; publish only when they are, or edit the texts:

- **Daily backups** (privacy, DPA Annex II): code ready, needs Workers Paid and
  the EU R2 bucket.
- **Plans, trial, Settings → Billing, read-only over the Free limits, refunds
  through Paddle** (terms §3–4, §6): the subscription stage.
- **Service emails** (verification, password reset) and their sender
  (privacy §2, DPA Annex III).
- **Bot check** (cookies, DPA Annex II): on in production (Turnstile).
- **Continue with Google** (privacy §2 and §4, DPA Annex III note): code ready,
  off until `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are set; needs the
  Google Cloud OAuth client, its consent screen published (External, scopes
  `openid` + `email`, privacy and terms links) and the VERIFY notes cleared.
- **naykit.com / app.naykit.com** (domain bought 2026-12-11; staging runs on
  app-staging/staging.naykit.com, production is not served there yet). The
  `@naykit.com` mailboxes (hello, support, privacy, security) receive mail since
  2026-12-11; since 2026-12-12 they are aliases of one Zoho Mail mailbox (EU data
  centre, free plan; MX mx.zoho.eu, SPF zohomail.eu + Scaleway, DKIM selector zmail).
