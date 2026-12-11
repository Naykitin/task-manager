// RFC 9116 security.txt, served by the Worker on every host (site, app, workers.dev)
// so researchers find the contact wherever they land. hosts.ts answers it before
// any host redirect; OAuth discovery under /.well-known is untouched.

export const SECURITY_TXT_PATH = "/.well-known/security.txt";

/**
 * When this file stops being valid (RFC 9116 2.5.5: less than a year ahead).
 * MUST be renewed before then: test/security-txt.test.ts fails once it is less
 * than 30 days away.
 */
export const SECURITY_TXT_EXPIRES = "2027-12-31T23:00:00.000Z";

/**
 * The file for `hosts` (the configured public hosts, site first, then app), or for
 * the request's own origin when none are configured.
 */
export function securityTxt(hostsInOrder: string[], origin: string): string {
  const bases = hostsInOrder.length ? hostsInOrder.map((h) => `https://${h}`) : [origin];
  return [
    "Contact: mailto:security@naykit.com",
    `Expires: ${SECURITY_TXT_EXPIRES}`,
    "Preferred-Languages: en, es, ru",
    ...bases.map((b) => `Canonical: ${b}${SECURITY_TXT_PATH}`),
    "",
  ].join("\n");
}
