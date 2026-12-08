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

/**
 * The mailbox an address delivers to, stored as `users.email_canonical`. The backend matches
 * signups against it so a plus-tag or a Gmail dot cannot open a second account (and a second free
 * trial) on one inbox, so an admin edit to `email` has to move it too. The backend also re-derives
 * it every few minutes, which corrects anything this misses.
 *
 * Trimmed and lowercased like every stored address; quotes around the local part and a trailing
 * root dot are dropped, since mail to those still reaches the bare address.
 */
export function canonicalEmail(email: string): string {
  const lowered = email.trim().toLowerCase();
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
