// Mirrors `canonical_email` in the backend's `app/utils/email.py`; a change to the rule is both
// files. Gmail ignores dots in the local part. JavaScript's trim() and toLowerCase() differ from
// Python's strip() and lower() at the edges (a final Greek sigma, U+FEFF, U+001C-U+001F), which no
// address that passes the email schema contains; the backend's pass re-derives the value anyway.
const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

// Providers that deliver `name+tag@` to `name@`. Only these have the tag stripped: elsewhere `+`
// can be part of a different mailbox's name.
const PLUS_TAG_DOMAINS = new Set([
  ...GMAIL_DOMAINS,
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
  "fastmail.com",
  "fastmail.fm",
  "zohomail.com",
  "yandex.com",
  "yandex.ru",
  "ya.ru",
  "yandex.by",
  "yandex.kz",
  "yandex.ua",
  "outlook.co.uk",
  "outlook.de",
  "outlook.fr",
  "outlook.es",
  "outlook.it",
  "hotmail.co.uk",
  "hotmail.de",
  "hotmail.fr",
  "hotmail.es",
  "hotmail.it",
  "live.co.uk",
  "live.de",
  "live.fr",
]);

// Domains one provider serves the same inbox under, folded onto one. Outlook, Hotmail and Live
// are absent on purpose: the same name on each is a different account.
const DOMAIN_FAMILIES: Record<string, string> = {
  "googlemail.com": "gmail.com",
  "protonmail.com": "proton.me",
  "protonmail.ch": "proton.me",
  "pm.me": "proton.me",
  "me.com": "icloud.com",
  "mac.com": "icloud.com",
  "yandex.ru": "yandex.com",
  "ya.ru": "yandex.com",
  "yandex.by": "yandex.com",
  "yandex.kz": "yandex.com",
  "yandex.ua": "yandex.com",
};

// What UTS #46 drops from a domain beyond NFKC (the soft hyphen, zero-width space, word joiners,
// variation selectors and the rest of its ignored set), and the two ideographic full stops it reads
// as a dot (the fullwidth one is NFKC's). Derived from the backend's `idna.uts46_remap`.
const UTS46_IGNORED =
  /[­͏ᅟᅠ឴឵᠋-᠏​⁠-⁤⁪-⁯ㅤ︀-️﻿ﾠ\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0100}-\u{E01EF}]/gu;
const UTS46_DOTS = /[。｡]/g;
const ASCII = /^[\x00-\x7F]*$/;

/**
 * Mirrors `normalize_email` in the backend: NFKC-folded, trimmed and lowercased, with the domain
 * mapped the way UTS #46 does before mail is routed, so `a@gmail。com` (an ideographic full stop) is
 * `a@gmail.com` here as it is there. Stored documents can hold such spellings until the backend's
 * canonical pass rewrites them, and the inbox checks judge stored documents.
 *
 * Only the mappings that end in ASCII are ported. UTS #46 also maps a few hundred non-ASCII
 * characters NFKC leaves alone; an address this leaves non-ASCII is one `isCertain` reports this
 * mirror may disagree on, and the callers then trust the backend's stored value instead.
 */
export function normalizeEmail(email: string): string {
  const folded = email.normalize("NFKC").trim().toLowerCase();
  const at = folded.lastIndexOf("@");
  if (at < 0) return folded;
  const domain = folded.slice(at + 1).replace(UTS46_IGNORED, "").replace(UTS46_DOTS, ".");
  return `${folded.slice(0, at)}@${domain}`;
}

/**
 * Whether this mirror is sure to agree with the backend on the address: true for anything that
 * normalizes to ASCII. A stored non-ASCII address may fold differently there, so a check that
 * would rewrite or ignore another account on its strength must fail closed instead.
 */
export function isCertain(email: string): boolean {
  return ASCII.test(normalizeEmail(email));
}

/**
 * The mailbox an address delivers to, stored as `users.email_canonical`. The backend matches
 * signups against it so a plus-tag or a Gmail dot cannot open a second account (and a second free
 * trial) on one inbox, so an admin edit to `email` has to move it too. The backend also re-derives
 * it every ten minutes or so, which corrects anything this misses.
 *
 * Normalized (`normalizeEmail`) like every stored address; quotes around the local part and a trailing
 * root dot are dropped, since mail to those still reaches the bare address.
 */
export function canonicalEmail(email: string): string {
  const lowered = normalizeEmail(email);
  const at = lowered.lastIndexOf("@");
  if (at <= 0) return lowered;
  let local = lowered.slice(0, at);
  let domain = lowered.slice(at + 1);
  if (local.startsWith('"') && local.endsWith('"') && local.replaceAll('"', "")) {
    local = local.replace(/^"+|"+$/g, "");
  }
  if (domain.endsWith(".")) domain = domain.slice(0, -1);
  domain = DOMAIN_FAMILIES[domain] ?? domain;
  if (PLUS_TAG_DOMAINS.has(domain)) local = local.split("+", 1)[0] || local;
  if (domain === "gmail.com") {
    local = local.replaceAll(".", "") || local;
  } else if (domain === "proton.me") {
    // Proton ignores periods, hyphens and underscores in a username.
    local = local.replace(/[._-]/g, "") || local;
  } else if (domain === "yandex.com") {
    // Yandex treats a period and a hyphen in a login as the same character.
    local = local.replaceAll(".", "-");
  }
  return `${local}@${domain}`;
}
