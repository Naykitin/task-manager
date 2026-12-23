// /settings/<section> links: emails, "Connect Google" and the phone app use them.
import { expect, it } from "vitest";
import { sectionOfPath } from "../src/settingsSections.ts";

it.each([
  ["/settings/members", "members"],
  ["/settings/account/", "account"],
  ["/settings/integrations", "integrations"],
  ["/settings", null],
  ["/settings/nonsense", null],
  ["/settings/members/x", null],
  ["/", null],
])("%s -> %s", (path, section) => expect(sectionOfPath(path)).toBe(section));
