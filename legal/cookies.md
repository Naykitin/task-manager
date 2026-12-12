# Cookie Policy

_Effective: {{EFFECTIVE_DATE}}_

## What cookies are

Cookies are small files a website stores in your browser and reads back on
later visits. Similar technologies (your browser's local storage, or scripts
that read technical details of your browser) work in a similar way, and this
policy covers them too. Naykit is run by the person named in the
[Legal Notice](/legal/notice); for how we handle personal data and your rights,
see the [Privacy Policy](/legal/privacy).

## In short

- **The app (app.naykit.com)** uses only what it needs to sign you in, keep
  your settings and protect sign-in from bots. We rely on the exemption in
  Article 22.2 of Spanish Law 34/2002 (LSSI-CE) for storage that is strictly
  necessary for a service you asked for, so the app asks no consent.
- **Our website (naykit.com, the home page)** can also use **Google Analytics**
  cookies, but only if you click **Accept** in the banner. Until you do,
  nothing is loaded from Google. Reject is one click too.
- We use no advertising cookies anywhere.

## Cookies in the app

| Name | Purpose | Duration | Type |
|---|---|---|---|
| `__Host-tm_session` | Keeps you signed in, also after you close the browser. HttpOnly, Secure, SameSite=Lax; not readable by scripts | 30 days, or until you sign out | First-party, needed to sign in |
| `__Host-tm_google` | Only while you sign in with Google: holds the state of that sign-in so it cannot be hijacked. HttpOnly, Secure, SameSite=Lax | 10 minutes, deleted when the sign-in finishes | First-party, security |

> VERIFY (lawyer): `__Host-tm_session` lasts 30 days, so you stay signed in
> after closing the browser. The Article 29 Working Party's Opinion 4/2012
> (WP194, section 3.2), which the AEPD cookie guide follows, treats only
> session-length login cookies as exempt and suggests a "remember me" choice
> for longer ones. Is the exemption enough here, or should sign-in offer
> "Keep me signed in" (session cookie unless ticked)?

## Storage in your browser (not cookies)

The app also keeps a few settings in your browser's local storage so it works
the way you left it. They never leave your device.

| Key | Purpose |
|---|---|
| `tm_theme` | Light or dark theme |
| `tm_last_board_id` | The board to open next time |
| `tm_speech_lang` | Language for voice input |
| `tm_skin`, `tm_time_tab`, `tm_only_mine`, `tm_team_mode` | Look of the app, the last Time tab, and board filters |
| `tm_notify`, `tm_notify_fired` | Whether you turned on reminders, and which were already shown |
| other `tm_…` keys | Hints you dismissed (for example the AI assistant tip) |
| `chunk-reload` (session storage, cleared when the tab closes) | When the app reloaded itself after an update, so it does not do it twice in a row |
| `verify-banner-dismissed` (session storage, cleared when the tab closes) | You hid the "confirm your email" banner for now |

The app registers a service worker so you can install it as an app (PWA). It
stores nothing and does not make the app work offline.

## Bot check

At sign-up, sign-in, password reset, when an AI assistant asks to connect,
and in the contact form, Cloudflare Turnstile checks that you are not a bot.
Its script runs in your browser and sends Cloudflare technical signals (your
IP address, TLS fingerprint and user agent, and the site it runs on). We use it
only to protect those forms. On the website its script loads only when you
scroll to the contact form. Cloudflare also uses these signals as an
independent controller to improve its bot detection (see the
[Privacy Policy](/legal/privacy), section 4, and Cloudflare's
[Turnstile privacy addendum](https://www.cloudflare.com/turnstile-privacy-policy/)).

> VERIFY before publishing: whether Turnstile stores anything in the browser
> (check the browser's storage after a check); and (lawyer) whether a bot check
> on sign-up and the contact form counts as strictly necessary security under
> LSSI-CE art. 22.2, as the AEPD guide's "technical cookies" (section 2.1.2,
> fraud control linked to the security of the service) suggest.

## Error reports

If the app hits an error, your browser sends an error report to our own
server (error message, stack trace, page path without query string and app
version). It does not read or send details of your device: no browser,
operating system, device type, screen size, language, time zone or referring
page. Our server checks the report, removes anything else and passes it on to
Sentry, so Sentry does not see your IP address. Nothing is stored in your browser for this, and the report carries no
account data, cookies or content. Details are in the
[Privacy Policy](/legal/privacy), section 2.

> VERIFY (lawyer): the report still uses what the app itself has in the
> browser (the error, the page path, recent requests); whether that is covered
> by the art. 5(3) ePrivacy / LSSI 22.2 exemption as strictly necessary.

## Website analytics (only with your consent)

On the home page naykit.com, if you click **Accept**, Google Analytics 4 counts
visits and which parts of the page are used (for example which button or
question was opened). It does not run in the app and gets no account data.

| Name | Purpose | Duration | Type |
|---|---|---|---|
| `_ga` | Tells visits of the same browser apart | 1 year from your last visit | Set on naykit.com by Google Analytics, which processes the data for us; analytics, only with consent |
| `_ga_<id>` | Keeps the state of the current visit | 1 year from your last visit | Set on naykit.com by Google Analytics, which processes the data for us; analytics, only with consent |

The cookies are set only for naykit.com itself, not for the app. Your choice
is stored in your browser's local storage (`naykit_consent`); we ask again
after one year, so we do not ask on every visit. We switched off Google
signals, advertising features and data sharing with Google. Google keeps
visit-level data for 2 months; only aggregated reports are kept longer.

Google Ireland Ltd processes the data for us, and Google LLC (USA) can receive
it. That transfer relies on the EU–US Data Privacy Framework adequacy decision
(GDPR art. 45; Google LLC is on the
[Data Privacy Framework List](https://www.dataprivacyframework.gov/list)) and on
the Standard Contractual Clauses in Google's data processing terms (GDPR art.
46(2)(c)). See the [Privacy Policy](/legal/privacy), section 4.

> VERIFY before publishing (owner): in the Google Analytics property, data
> retention is 2 months, Google signals and data sharing are off, and Google's
> data processing terms are accepted. These are console settings, not code.

**Change or withdraw your choice** at any time: [open Cookie settings](/#cookie-settings)
(also at the bottom of the home page). Reject stops Google Analytics (the page reloads if it
was running) and deletes the `_ga` cookies. You can also delete them in your
browser settings.

> VERIFY (lawyer, register row 29): banner wording and layout against the AEPD
> cookie guide (checked by us against its sections 3.1.2.2 and 3.2.8–3.2.9;
> not reviewed by a lawyer).

## Managing cookies

You can delete cookies and local storage in your browser settings. Deleting
`__Host-tm_session` signs you out.

If what we store or why changes, we update this policy and, for the analytics
cookies, ask for your choice again.

Questions: [privacy@naykit.com](mailto:privacy@naykit.com).
