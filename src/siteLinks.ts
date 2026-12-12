// Links from the app to the public site: the landing, the legal texts and support.
// Shown only where the server serves the site (`site_url` in /api/auth/config):
// before the launch on naykit.com there is nothing to link to.
import { useEffect, useState } from "react";
import { api } from "./api.ts";

export interface SiteLinks {
  about: string;
  terms: string;
  privacy: string;
  /** mailto: link, or null when the server names no support address. */
  support: string | null;
}

let cached: Promise<SiteLinks | null> | null = null;

function load(): Promise<SiteLinks | null> {
  cached ??= api
    .authConfig()
    .then((c) => {
      const site = c.site_url;
      if (!site || !/^https:\/\/[a-z0-9.-]+$/i.test(site)) return null;
      return {
        about: site + "/",
        terms: site + "/legal/terms",
        privacy: site + "/legal/privacy",
        support: c.support_email && /^[^\s@<>"]+@[^\s@<>"]+$/.test(c.support_email) ? `mailto:${c.support_email}` : null,
      };
    })
    .catch(() => {
      cached = null; // try again next time
      return null;
    });
  return cached;
}

export function useSiteLinks(): SiteLinks | null {
  const [links, setLinks] = useState<SiteLinks | null>(null);
  useEffect(() => {
    let live = true;
    void load().then((l) => live && setLinks(l));
    return () => {
      live = false;
    };
  }, []);
  return links;
}
