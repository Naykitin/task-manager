# Privacy Policy

_Effective: {{EFFECTIVE_DATE}}_

This policy explains what personal data Naykit processes, why, for how long,
who else receives it, and what your rights are. It follows the EU General Data
Protection Regulation (GDPR) and Spanish Organic Law 3/2018 (LOPDGDD).

Short version: we keep what the service needs to work, store your account and
content in the EU, do not sell it, do not use it for advertising, do not look at your boards, and
delete it when you delete your account.

## 1. Who is responsible

**Controller:** {{OWNER_NAME}}, NIF {{NIF}}, {{ADDRESS}}, Spain.
**Privacy contact:** [privacy@naykit.com](mailto:privacy@naykit.com)

No data protection officer has been appointed; it is not required for this
service. Write to the privacy contact for anything in this policy.

**When you use Naykit for your business** and put data about other people into
it (for example clients, their rates, or members of your team), you are the
controller of that data and we process it on your behalf as a processor. The
[Data Processing Agreement](/legal/dpa) covers that relationship.

## 2. What we process and why

| Data | Purpose | Legal basis (GDPR art. 6) |
|---|---|---|
| **Account:** email, password (stored only as a salted PBKDF2 hash), account creation date, role in an account (owner, member, viewer) | Create and secure your account, sign you in | Contract (6.1.b) |
| **Your content:** boards, columns, tasks, checklists, links, clients and rates, time entries, completed Pomodoro sessions, voice-note transcripts, settings | Provide the service you use | Contract (6.1.b) |
| **Connections:** API keys and AI-client connections (OAuth) you create, stored as hashes; their names, permissions and last use; a log of actions taken through them (tool, time, success, and for a refused action an error code, never its content or arguments) | Let AI assistants and tools act on your boards, and let you see what they did | Contract (6.1.b) |
| **Your Anthropic API key** (optional) | Structure voice notes using Claude with your own key | Contract (6.1.b); the key is stored encrypted (AES-256-GCM) |
| **Signed-in devices:** for each browser session, when it started, when it was last active, and your browser's user agent (to show your devices and let you sign one out) | Keep your account secure; let you see and end sessions | Contract and legitimate interest in security (6.1.b, 6.1.f) |
| **Email preferences and sign-in devices:** which optional emails you want (new sign-in and connection alerts, timer reminder and its threshold, budget alerts, getting-started emails) and when you last changed that; for account owners, which budget alerts were already sent for each client and board budget (so each goes out only once); for each device you sign in from, a label of browser family and operating system (for example "Chrome on Windows", stored as a hash, no IP address) with when it was first and last seen | Send the emails you chose; warn you about a sign-in from a device we have not seen for your account | Contract and legitimate interest in security (6.1.b, 6.1.f) |
| **Sign-in with Google** (only if you use "Continue with Google"): the identifier Google gives your Google account for our app, and the email address Google confirmed, as it was when you connected it; when connected | Let you sign in with your Google account; link it to your login | Contract (6.1.b). We ask Google only for your email address (scopes `openid` and `email`), never for your contacts, files or profile. You can disconnect it in Settings |
| **Acceptance of these terms:** version and time | Prove what you agreed to and when | Legal obligation and legitimate interest (6.1.c, 6.1.f) |
| **Technical data:** IP address, browser user agent, request time, path and query string (including visits to the website and public client links; for example, a one-click unsubscribe link carries a token that identifies your login and the email type) | Keep the service secure: rate limiting, bot checks (sign-up, sign-in, password reset, connecting an AI assistant, contact form), abuse prevention, short-lived logs | Legitimate interest in security (6.1.f) |
| **Error reports:** error message, stack trace, page or API path (without query strings; record ids replaced) and the paths of recent requests, and app version | Find and fix bugs | Legitimate interest (6.1.f). We send no user, email, IP, cookies, request bodies or content, and no details of your device (browser, operating system, device type, screen, language, time zone). Reports from your browser go to our own server first, which checks them, removes anything else and passes them on to Sentry, so Sentry does not see your IP address. Any location Sentry derives from the address a report comes from is that of Cloudflare's network, not yours |
| **Website analytics** (home page naykit.com only, only if you accept the cookie banner): pages and parts of the page you use, page title and address, approximate location, device and browser type and version, screen size, browser language, and Google's random client and visit identifiers, through Google Analytics cookies (see the [Cookie Policy](/legal/cookies)) | Understand which parts of the website help, to improve it | Consent (6.1.a), withdrawable at any time with Cookie settings on the home page. Not used in the app; no account data, no advertising features |
| **Getting-started emails** (only if you tick the box at sign-up or turn them on in Settings → Notifications): your email address and whether you have done the first steps (a task of your own, time tracked, an AI assistant connected), so the one follow-up email lists only the steps still missing | Send a welcome email and at most one email with tips about the free product you already use | Consent (6.1.a). Off unless you turn it on; turn it off at any time in Settings or with the one-click link in each of these emails. No offers, prices or tracking |
| **Billing** (when paid plans start): plan, subscription status and dates, and the identifiers our payment provider gives us | Run your subscription | Contract (6.1.b); invoices: legal obligation (6.1.c) |
| **Support messages** you send us, by email or with the contact form on our website (your email address, your message and, if you give it, your name) | Answer you | Contract (6.1.b) when you are a user asking about your account; otherwise our legitimate interest in answering the person who wrote to us (6.1.f). Contact form messages are not stored in our database: they are sent as an email to our mailbox (see section 4), and the form is protected by the bot check (Turnstile) |

**What you must give us.** To create an account you need an email address and
a password, or a Google account. Without them we cannot provide the service.
Everything else (content, connections, an Anthropic key, optional emails,
analytics cookies) is up to you.

**Where the data comes from.** Mostly from you. In two cases it comes from
someone else:

- **If an account owner added you as a member or viewer,** the owner gave us
  your email address, your role, which of their clients you can see and a
  first password. The owner's account is where your login lives (see section 6).
- **If you use "Continue with Google",** Google gives us your Google account
  identifier and the email address it confirmed.

We do not make decisions about you based solely on automated processing, and
we do not profile you. The emails we send: to verify your address, reset a
password, confirm security changes (password changed, account or login
deleted, added to or removed from an account, role changed); the optional
alerts and reminders you can switch off in Settings → Notifications or with the
link in each of those emails (new sign-in and connection alerts, a timer still
running, and, to account owners only, budget alerts when a client's or board's
budget reaches 80% and when it is used up, with the hours or amounts used); and,
only if you asked for them, the
getting-started emails described above. No tracking pixels or tracked links.
Any other marketing emails only with your separate consent (we send none today).

**We do not look at your content.** Our operator tools show account metadata
(ids, dates, counts), not boards or tasks. We access content only when you ask
us to in a support request, or when the law requires it.

**Payment card details** never reach us: payments are handled by Paddle (see
section 4).

## 3. How long we keep it

| Data | Kept |
|---|---|
| Account and content | Until you delete it or your account. Deletion is immediate in the live database. |
| Backups | When enabled: daily backups in the EU, each encrypted with our own key (AES-256-GCM) before storage, kept 30 days, then deleted. A deleted account disappears from all backups within 30 days. VERIFY (backups are not enabled yet). |
| Ids of deleted logins | 90 days, only to delete them again if a backup ever has to be restored; removed by the next account deletion after that. No email or content. |
| Connection activity log | 90 days, then deleted automatically. |
| Signed-in devices (sessions) | A session works until you sign out (or sign out everywhere), at most 30 days. Your browser deletes the sign-in cookie when it closes, unless you ticked "Keep me signed in" (see the Cookie Policy). The record of an ended session (times and user agent) is deleted the next time you sign in, or with your login or account. |
| Email preferences (including your choice about getting-started emails) | Until you delete your login or account. |
| Sign-in device labels | Deleted at your next sign-in once the device has not been used for a year, or with your login or account. |
| Email send counters (a keyed hash of the recipient address, the email type and the day; no content) | About three days (removed when later emails are sent). |
| Operator log (ids of accounts looked up or deleted on request) | 2 years. |
| Security logs (IP, path) at our hosting provider | At most 7 days (the longest Cloudflare Workers Logs keeps them). |
| Error reports | Up to 90 days (Sentry's retention: 30 days on its free plan, 90 days on its Team plan). |
| Website analytics (Google Analytics) | Visit-level data 2 months at Google (Google keeps only aggregated reports longer); the cookies up to 13 months (400 days) from your last visit, deleted when you reject them, or at your first visit after your consent expires (1 year); your choice in your browser for 1 year |
| Billing and invoice records | 6 years under Spanish commercial law (Código de Comercio art. 30; tax limitation is 4 years under LGT art. 66). VERIFY (gestor). |
| Support messages | Up to 2 years after the conversation ends, unless needed longer for a claim. |

Members added to an account are deleted with the account. A member who leaves
or is removed is deleted; the hours they tracked stay in the owner's account,
because they are part of the owner's business records.

## 4. Who else receives data

We use these providers (processors) under GDPR art. 28 agreements. They may only
use the data to provide their service to us.

| Provider | Role | Where |
|---|---|---|
| **Cloudflare, Inc.** | Hosting, database and backups, network security, bot check (Turnstile) | Database and backups stored in the EU (EU jurisdiction). Requests are served from Cloudflare's global network. US company: EU–US Data Privacy Framework and Standard Contractual Clauses. |
| **Google Ireland Ltd / Google LLC** (Google Analytics) | Website analytics on naykit.com, only with your consent | Google LLC is a US company: Data Privacy Framework and Standard Contractual Clauses (Google's data processing terms). |
| **Zoho Corporation B.V.** (Zoho Mail) | Our mailbox: emails to our @naykit.com addresses and contact form messages arrive and are kept there | Zoho's EU data centre (zoho.eu). Zoho's data processing addendum includes EU Standard Contractual Clauses (GDPR art. 46(2)(c)) for any remote support or maintenance access by Zoho Corporation Pvt. Ltd. (India). VERIFY (owner: accept Zoho's DPA in the Zoho Mail admin). |
| **Functional Software, Inc. (Sentry)** | Error reports (no account data and no device details; reports from your browser reach Sentry through our server, so Sentry does not see your IP address, see above) | Stored in Germany (EU region). US company: Data Privacy Framework and Standard Contractual Clauses. |
| **Scaleway SAS** | Sending service emails, and delivering contact form messages to our mailbox: recipient address, subject and text. The message content is deleted after delivery; delivery records (recipient, subject, status, time) are kept while our sending domain is active | France (EU). No transfer outside the EU. |

**Transfers outside the EU.** Where a provider above is in the USA, the transfer
relies on the European Commission's adequacy decision for the EU–US Data
Privacy Framework (GDPR art. 45) for companies certified under it (you can
check a company on the [Data Privacy Framework List](https://www.dataprivacyframework.gov/list)),
and on the Commission's Standard Contractual Clauses (GDPR art. 46(2)(c),
[Decision (EU) 2021/914](https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj))
in each provider's data processing terms. Write to us for a copy of the clauses
that apply.

> VERIFY before publishing: each provider's current DPA is accepted in its
> dashboard; Cloudflare, Google and Sentry Data Privacy Framework certification
> is active; Scaleway DPA accepted (legal register item 21).

**Cloudflare's bot check.** For Turnstile, Cloudflare also uses the signals of
the check (IP address, TLS fingerprint, user agent, the site it runs on) as an
independent controller to improve its bot detection, under its
[Turnstile privacy addendum](https://www.cloudflare.com/turnstile-privacy-policy/).

**Paddle as merchant of record** (when paid plans start). Paddle.com Market
Limited (United Kingdom, covered by an EU adequacy decision) sells the
subscription to you and is responsible for checkout, payment, invoice, VAT and
subscription management. For that Paddle acts as an independent controller
under its own [privacy notice](https://www.paddle.com/legal/privacy), not as
our processor. You give your payment details to Paddle, not to us; Paddle tells
us your plan, subscription status and its identifiers.

**Data you choose to send elsewhere:**

- **Anthropic (Claude).** If you save your own Anthropic API key and choose to
  structure a voice note, the note's text and an overview of the board you structure it for (board
  and column names, task ids, titles, the start of each description, and
  links between those tasks) are sent to
  Anthropic PBC (USA) with your key, under your own agreement with Anthropic,
  so it can suggest where the note belongs. We send nothing to Anthropic
  without your key and your action.
- **AI assistants and tools you connect** (for example Claude, ChatGPT or
  Cursor through MCP or an API key) receive the data you let them read, under
  the permissions you grant. Those services are run by their providers, under
  their terms.
- **Google, if you choose "Continue with Google".** You sign in on Google's own
  page; Google (Google Ireland Limited for users in the EEA) processes that
  sign-in as an independent controller under its own privacy policy, and tells
  us only your Google account identifier and your confirmed email address. Our
  use of that data follows the Google API Services User Data Policy, including
  its Limited Use requirements. VERIFY (lawyer: Google's role as independent
  controller, not our processor; whether the Google entity and the DPF/SCC
  wording need naming; the consent screen's links point to this policy).
- **Voice input** uses your browser's or device's speech recognition. Depending
  on your browser, the audio may be processed by its maker (for example Google
  for Chrome); it never reaches us as audio, only the text you save.

We disclose data to authorities only when the law requires it. We never sell
personal data.

## 5. Security

Data travels encrypted (HTTPS). Passwords are hashed; API keys and tokens are
stored as hashes; saved Anthropic keys are encrypted. Each account's data is
isolated from other accounts and covered by automated tests. Administrative
accounts use two-factor authentication. If a breach affects your data and is
likely to put you at risk, we will tell you and the Spanish Data Protection
Agency as the law requires.

## 6. Your rights

You can, at any time:

- **Access your data and take it with you (portability):** Settings → Your
  data → Download (a complete JSON export), or by writing to us.
- **Correct it:** in the app, or by writing to us.
- **Delete it:** Settings → Your data → Delete account (immediate), or by
  writing to us.
- **Restrict** processing in the cases GDPR art. 18 provides (for example
  while we check a correction you asked for).
- **Withdraw consent** where processing is based on it (getting-started emails:
  Settings → Notifications or the link in the email; analytics cookies: Cookie
  settings on the home page), without affecting what was done before.

**Right to object.** You can object at any time, on grounds relating to your
situation, to processing based on our legitimate interest (security logs,
error reports, answering messages); we then stop unless we have compelling
legitimate grounds or need the data for a legal claim.

Write to [privacy@naykit.com](mailto:privacy@naykit.com) from the email of your account. We answer within
one month; for a complex request we can take up to two more months and will tell
you why within the first month. If you think we have not handled your data properly, you can
complain to the **Agencia Española de Protección de Datos** (www.aepd.es) or to
the authority of the EU country where you live.

Members and viewers of an account can export and delete their own login; the
account's content belongs to its owner.

## 7. Age

Naykit is only for people aged 18 and over, mainly for professional use; you
confirm your age when you accept the Terms. We do not knowingly accept users
under 18. If you think someone under 18 has an account, write to
[privacy@naykit.com](mailto:privacy@naykit.com) and we will delete it.

## 8. Changes

If this policy changes materially, we will tell you in the app or by email
before the change takes effect, and show the new version when you next sign in.
