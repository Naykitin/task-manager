# Cookie Policy

_Effective: {{EFFECTIVE_DATE}}_

The app (app.naykit.com) uses **only what is strictly necessary** for the
service you asked for. Under Article 22.2 of Spanish Law 34/2002 (LSSI-CE) and
the EU ePrivacy rules, such storage does not need consent.

Our website (naykit.com, the home page) can also use **Google Analytics**
cookies, but only if you accept them in the banner. Until you do, nothing is
loaded from Google. We use no advertising cookies anywhere.

## Cookies

| Name | Purpose | Duration | Type |
|---|---|---|---|
| `__Host-tm_session` | Keeps you signed in. HttpOnly, Secure, SameSite=Lax; not readable by scripts | 30 days, or until you sign out | First-party, strictly necessary |
| `__Host-tm_google` | Only while you sign in with Google: holds the state of that sign-in so it cannot be hijacked. HttpOnly, Secure, SameSite=Lax | 10 minutes, deleted when the sign-in finishes | First-party, strictly necessary |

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

The app registers a service worker so you can install it as an app (PWA). It
stores nothing and does not make the app work offline.

## Bot check

At sign-up, sign-in, password reset, when an AI assistant asks to connect,
and in the contact form, Cloudflare Turnstile checks that you are not a bot.
On the website its script loads only when you scroll to the contact form.
Cloudflare states that Turnstile does not use cookies for this.

> VERIFY before publishing: Cloudflare's current Turnstile privacy statement;
> if visitor analytics are added later (for example Cloudflare Web Analytics,
> which is cookieless), list them here.

## Website analytics (only with your consent)

On the home page naykit.com, if you click **Accept**, Google Analytics 4 counts
visits and which parts of the page are used (for example which button or
question was opened). It does not run in the app and gets no account data.

| Name | Purpose | Duration | Type |
|---|---|---|---|
| `_ga` | Tells visits of the same browser apart | 2 years | Third-party service (Google), analytics, only with consent |
| `_ga_<id>` | Keeps the state of the current visit | 2 years | Third-party service (Google), analytics, only with consent |

The cookies are set only for naykit.com itself, not for the app. Your choice
is stored in your browser's local storage (`naykit_consent`, one year), so we
do not ask again on every visit. We switched off Google signals, advertising
features and data sharing with Google; Google deletes the analytics data after
2 months. Google Ireland Ltd / Google LLC (USA) processes it for us under
Google's data processing terms (EU-US Data Privacy Framework and Standard
Contractual Clauses).

**Change or withdraw your choice** at any time with **Cookie settings** at the
bottom of the home page. Rejecting deletes the `_ga` cookies.

> VERIFY (lawyer, register row 29): banner wording and layout against the AEPD
> cookie guide; whether a 1-year renewal is right.

## Managing cookies

You can delete cookies and local storage in your browser settings. Deleting
`__Host-tm_session` signs you out.

Questions: [privacy@naykit.com](mailto:privacy@naykit.com).
