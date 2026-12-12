# Data Processing Agreement

_Effective: {{EFFECTIVE_DATE}}_

This Data Processing Agreement ("DPA") forms part of the
[Terms of Service](/legal/terms) between the customer who owns a Naykit
account ("Customer", controller) and {{OWNER_NAME}}, NIF {{NIF}}, {{ADDRESS}},
Spain ("Processor"). It applies when the Customer uses Naykit to process
personal data for which the Customer is the controller, as required by
Article 28 of the GDPR. It is accepted together with the Terms; no signature is
needed. A countersigned copy is available on request at [privacy@naykit.com](mailto:privacy@naykit.com).

## 1. Subject and duration

The Processor processes personal data only to provide the Service described in
the Terms, for as long as the Customer's account exists, and then deletes it as
set out in section 9. Details are in Annex I.

## 2. Instructions

The Processor processes the data only on the Customer's documented
instructions. The Terms, this DPA and the Customer's use and configuration of
the Service (including the members, API keys and AI clients the Customer
connects) are those instructions. The Processor tells the Customer without
delay if, in its opinion, an instruction breaks data protection law.

Where Union or Member State law requires other processing, the Processor will
inform the Customer before processing, unless that law forbids it.

## 3. Confidentiality

Everyone authorised to process the data is bound by confidentiality. The
Processor does not access the content of the Customer's account except when
the Customer asks for support, or where required by law.

## 4. Security

The Processor applies the technical and organisational measures in Annex II
and keeps them appropriate to the risk. They may be improved over time, but
not reduced below the level described.

## 5. Sub-processors

The Customer gives general authorisation to the sub-processors in Annex III.
The Processor will announce any new or replaced sub-processor at least
30 days in advance by email to the account owner and on the
[Privacy Policy](/legal/privacy). The Customer may object on reasonable data
protection grounds; if no solution is found, the Customer may terminate and
receives a refund of the unused prepaid period. The Processor imposes the same
data protection obligations on each sub-processor by contract and remains
responsible for them.

Services the Customer connects on its own initiative (AI assistants, the
Customer's own Anthropic API key, the browser's speech recognition) are not
sub-processors of the Processor; the Customer instructs the data transfer to
them and is responsible for its relationship with those providers.

## 6. International transfers

Account data is stored in the European Union. Where a sub-processor in a third
country can access data, the transfer relies on an adequacy decision (including
the EU–US Data Privacy Framework for certified providers) or on the European
Commission's Standard Contractual Clauses, as listed in Annex III.

## 7. Assistance

Taking into account the nature of the processing, the Processor helps the
Customer to:

- answer data subjects' requests: the Service provides export and deletion of
  the account and of individual logins, and editing of all content;
- meet its obligations on security, breach notification, data protection
  impact assessments and prior consultation (GDPR art. 32–36), with the
  information available to the Processor.

## 8. Personal data breaches

The Processor notifies the Customer without undue delay, and where feasible
within 48 hours, after becoming aware of a personal data breach affecting the
Customer's data, with the information available at the time (nature of the
breach, categories and approximate number of people and records concerned,
likely consequences, measures taken or proposed), and supplements it as more
becomes known.

## 9. Deletion and return

The Customer can export all account data at any time (Settings → Your data).
When the Customer deletes the account, the data is deleted from the live
database immediately and disappears from backups within 30 days, unless Union
or Member State law requires the Processor to keep it.

## 10. Audits

The Processor makes available the information needed to demonstrate
compliance with this DPA, in the first place this document, its annexes and
written answers to the Customer's questions. Where that is not sufficient, the
Customer may carry out an audit, or have one carried out by an independent
auditor bound by confidentiality, once a year with at least 30 days' notice,
at the Customer's cost, in a way that does not disrupt the Service or expose
other customers' data.

## 11. Liability and precedence

Liability under this DPA follows the Terms and Article 82 of the GDPR. If this
DPA and the Terms conflict on data protection, this DPA prevails.

> VERIFY (lawyer): whether to reference the European Commission's standard
> contractual clauses for controller–processor relationships (Decision
> 2021/915) instead of, or in addition to, this text.

---

## Annex I: Description of the processing

| | |
|---|---|
| **Data subjects** | The Customer's members and viewers (logins of the account); the Customer's clients and their contacts, as entered by the Customer; any person mentioned in tasks, notes or voice transcripts |
| **Categories of data** | Login emails and roles; names, rates and currency of clients; task and checklist content; time entries (who, when, how long, rate); voice-note transcripts; logs of actions taken by connected AI clients. The Service is not designed for special categories of data (GDPR art. 9); the Customer should not store them |
| **Nature and purpose** | Storage, organisation, display, search, export and deletion of the Customer's data to provide task boards, time tracking, timesheets and AI access, as described in the Terms |
| **Duration** | For the life of the account; see section 9 |

## Annex II: Technical and organisational measures

- **Encryption in transit:** HTTPS (TLS) for every connection; HSTS.
- **Encryption at rest:** the database and backups are stored encrypted by
  the hosting provider; saved third-party API keys are additionally encrypted
  with AES-256-GCM, bound to the user.
- **Credentials:** passwords stored only as salted PBKDF2 hashes; API keys
  and OAuth tokens stored only as hashes; sessions in HttpOnly, Secure cookies.
- **Access control in the Service:** each account's data is separated from
  every other account; owner, member and viewer roles with least privilege;
  scoped API keys; one central permission module; automated tests for
  isolation between accounts and roles on every change.
- **Protection against attacks:** rate limits, a bot check at sign-up and
  sign-in, strict Content Security Policy, protection against cross-site
  requests.
- **Operator access:** limited to the Processor; two-factor authentication on
  all administrative accounts; operator tools show metadata, not content, and
  their use is logged.
- **Availability:** daily backups in the EU, kept 30 days; tested restore
  procedure; uptime monitoring; error reporting that is minimised and pseudonymous
  (no user, email, cookies, request bodies or content; Sentry derives an
  approximate location from the IP address).
- **Development:** code review and automated tests before release;
  dependency updates and vulnerability alerts; separate staging environment
  with its own database.
- **Data minimisation:** no advertising or analytics trackers in the
  app (the public website uses Google Analytics only with the visitor's consent,
  never with Customer Data); error reports
  minimised and pseudonymous; data deleted on account deletion.

## Annex III: Sub-processors

| Sub-processor | Service | Location of data | Transfer basis |
|---|---|---|---|
| Cloudflare, Inc. (USA) | Hosting, database, backups, network security, bot check | Database and backups in the EU; requests through Cloudflare's global network | Data Privacy Framework; Standard Contractual Clauses |
| Functional Software, Inc. (Sentry) (USA) | Error reporting (minimised and pseudonymous: no user, email, cookies or content; approximate location derived from the IP) | Germany | Data Privacy Framework; Standard Contractual Clauses |
| Paddle.com Market Limited (UK) | Payments and subscriptions (account owner's billing data only) | United Kingdom | Adequacy decision |
| Scaleway SAS | Sending service emails | France (EU) | No transfer outside the EU/EEA |

> VERIFY before publishing: check each provider's DPF certification and the
> transfer basis for Scaleway (France, stays in the EU).

"Continue with Google" (optional for each login) is not listed: Google
authenticates the person on its own page as an independent controller and
receives no Customer data from the Provider; the Provider receives the Google
account identifier and email address. VERIFY (lawyer): that Google is not a
sub-processor here, and whether the Customer must be told when its members
use it.
