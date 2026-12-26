# Legal texts (drafts)

**Status: ready for the owner's last checks, not published, not reviewed by a
lawyer.** They describe the free launch as built (data, processors, retention).
On 2026-12-26 the owner decided that Free goes out without a lawyer's review; paid
plans, client links and live team activity wait for one (`private/legal-launch-plan.md`).

Every text exists twice: English here, Spanish in `es/` (served at `/legal/es/<name>`).
**Change both together**: the build fails when their headings, rows or list items do not match.
What was taken out for the free launch is in `later.md` (not published).

| File | Published at | Purpose |
|---|---|---|
| `legal-notice.md` | `/legal/notice` | Aviso legal (LSSI-CE art. 10): who runs the site |
| `privacy.md` | `/legal/privacy` | Privacy Policy (GDPR art. 13–14, LOPDGDD) |
| `terms.md` | `/legal/terms` | Terms of Service: plans, payment, cancellation, use, liability |
| `cookies.md` | `/legal/cookies` | Cookie Policy (LSSI-CE art. 22): strictly necessary only |
| `dpa.md` | `/legal/dpa` | Data Processing Agreement for business customers (GDPR art. 28) |

## How they are served

`scripts/legal-pages.ts` (run by the Vite config on every dev start and build)
turns each file into `public/legal/<name>.html` and `public/legal/es/<name>.html`,
served at the paths above and linked from the landing footer; each page links to its
other language. While a text still has a `{{PLACEHOLDER}}` or a `VERIFY` note, its page
shows a "Draft, not in effect" banner, highlights the open items and is kept out of
search engines (`noindex`). A production build with `SITE_HOST` refuses such pages
(`scripts/strip-unreleased.mjs`).

## Before publishing

1. Put the owner's data and the effective date in `private/legal-identity.json` (below).
2. Do what each `VERIFY` note asks and delete the note: provider agreements accepted,
   Data Privacy Framework checked, daily backups switched on.
3. Set `TERMS_VERSION` in `wrangler.jsonc` to the same date, deploy. Everyone is asked
   to accept on their next visit (`worker/lib/terms.ts`).
4. Whenever a text changes materially: new date, new `TERMS_VERSION`.

## Placeholders

The owner's identity stays out of git because this repository is public: the texts keep
the placeholders, and `scripts/legal-pages.ts` fills them at build from
`private/legal-identity.json` (local only). The same file names the controller under the
landing's contact form.

| Placeholder | What |
|---|---|
| `{{OWNER_NAME}}` | Full legal name (as on the NIF) |
| `{{NIF}}` | NIF |
| `{{ADDRESS}}` | Full postal address, with floor and door |
| `{{COURTS_CITY}}` | Court city for business customers outside Spain (`terms.md`) |
| `{{EFFECTIVE_DATE}}` | `YYYY-MM-DD`; each language writes it out |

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

- **Daily backups** (privacy, terms, DPA Annex II): code ready, needs Workers Paid and
  the EU R2 bucket.
- **Service emails** (verification, password reset) and their sender
  (privacy §2, DPA Annex III).
- **Continue with Google** (privacy §2 and §4, DPA Annex III note): code ready,
  off until `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are set; needs the
  Google Cloud OAuth client, its consent screen published (External, scopes
  `openid` + `email`, privacy and terms links) and the VERIFY notes cleared.
- **naykit.com / app.naykit.com** (domain bought 2026-12-11; staging runs on
  app-staging/staging.naykit.com, production is not served there yet). The
  `@naykit.com` mailboxes (hello, support, privacy, security) receive mail since
  2026-12-11; since 2026-12-12 they are aliases of one Zoho Mail mailbox (EU data
  centre, free plan; MX mx.zoho.eu, SPF zohomail.eu + Scaleway, DKIM selector zmail).
