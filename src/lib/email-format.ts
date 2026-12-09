// Mirrors `valid_email` in the backend's `app/utils/email.py`; a change to the rule is both files.
// The backend's mailer puts the address in a `To` header, which is a list: a comma or semicolon in
// a stored address mails two recipients. This app writes users straight to MongoDB, so it has to
// refuse what the backend's own endpoints refuse.
const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;
const FORBIDDEN_EMAIL_CHARS = /[\s,;<>"()[\]\\\x00-\x1f\x7f]/;

/** Lengths in code points, as Python's `len` counts them. */
function codePoints(value: string): number {
  return [...value].length;
}

/**
 * Exactly one plain address: one `@`, none of the characters that split a header or quote a local
 * part, a local part of at most 64 and a whole of at most 254 characters, and a dotted domain.
 * Shape only, never deliverability.
 */
export function isValidEmailFormat(email: string): boolean {
  if (codePoints(email) > MAX_EMAIL_LENGTH || FORBIDDEN_EMAIL_CHARS.test(email)) return false;
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || codePoints(local) > MAX_LOCAL_LENGTH) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every(Boolean);
}

// Mirrors `MAX_USERNAME_LENGTH` and `_printable_name` in the backend's `app/schemas/user.py`.
export const MAX_USERNAME_LENGTH = 64;
// Format characters (Cf) stay allowed there: emoji sequences and some scripts need zero-width joiners.
const UNPRINTABLE_USERNAME_CHARS = /[\p{Cc}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;

/**
 * Why a (trimmed) username would be refused by the backend, or null when it would not. The name is
 * the greeting in every email and the display name on its `To` line, so a line break in it lays
 * out text of the writer's choosing in mail the product sends.
 */
export function usernameProblem(username: string): string | null {
  if (!username) return "Username is required";
  if (codePoints(username) > MAX_USERNAME_LENGTH) {
    return `Use a name of at most ${MAX_USERNAME_LENGTH} characters`;
  }
  if (UNPRINTABLE_USERNAME_CHARS.test(username)) {
    return "Use a name without line breaks or control characters";
  }
  return null;
}
