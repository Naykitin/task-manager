# Cookie Policy

_Effective: {{EFFECTIVE_DATE}}_

Naykit uses **only what is strictly necessary** for the service you asked
for. Under Article 22.2 of Spanish Law 34/2002 (LSSI-CE) and the EU ePrivacy
rules, such storage does not need consent, which is why there is no cookie
banner. We use no analytics, advertising or tracking cookies, and no
third-party cookies.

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

## Managing cookies

You can delete cookies and local storage in your browser settings. Deleting
`__Host-tm_session` signs you out.

Questions: [privacy@naykit.com](mailto:privacy@naykit.com).
