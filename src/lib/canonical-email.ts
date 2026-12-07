// Gmail ignores dots in the local part and serves googlemail.com as the same mailbox.
const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * The mailbox an address delivers to. Mirrors `canonical_email` in the backend's
 * `app/utils/email.py`, which stores it as `users.email_canonical` and matches signups against it
 * so a plus-tag or a Gmail dot cannot open a second account (and a second free trial) on one
 * inbox. An admin edit to `email` has to move it too, or the old mailbox stays reserved and the
 * new one is not.
 */
export function canonicalEmail(email: string): string {
  const lowered = email.trim().toLowerCase();
  const at = lowered.lastIndexOf("@");
  if (at <= 0) return lowered;
  let local = lowered.slice(0, at);
  let domain = lowered.slice(at + 1);
  local = local.split("+", 1)[0] || local;
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replaceAll(".", "") || local;
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}
