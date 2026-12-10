import "server-only";

import type { Filter } from "mongodb";

import { isMalformedEmail } from "@/lib/email/address";
import { escapeRegExp } from "@/lib/regex";
import type { RecipientOption } from "@/lib/schemas/email";
import { COLLECTIONS, type Document, getCollection, toObjectId } from "@/server/db";

/** One resolved mailbox: who it belongs to, and how the greeting will address them. */
export interface EmailRecipient {
  user_id: string | null;
  email: string;
  username: string;
}

export const RECIPIENT_SEARCH_LIMIT = 25;

/**
 * Only active users are ever mailable, matching the query the Python bulk sender runs, and only
 * ones with a usable address: a blank or missing `email` is rejected by Resend per recipient,
 * which would fill a campaign's delivery log with failures the admin cannot fix. A malformed one
 * (`isMalformedEmail`) is the same failure and cannot be expressed as a query, so every read below
 * drops it after the fetch.
 */
const MAILABLE: Filter<Document> = {
  status: "active",
  email: { $type: "string", $ne: "" },
};

function toRecipient(doc: Document): EmailRecipient {
  return {
    user_id: String(doc._id),
    email: String(doc.email ?? ""),
    username: String(doc.username ?? ""),
  };
}

/**
 * Counts mailable *addresses*, not mailable users.
 *
 * The send path deduplicates by address, so counting documents would promise an admin more
 * messages than the run delivers: the confirmation dialog and its duration estimate would both
 * overstate, and the progress bar would then top out below the number they agreed to.
 *
 * Computed the way the send computes it: drop malformed addresses, then dedupe on
 * `dedupeByEmail`'s key. The database only collapses identical strings first, so what comes back
 * is the distinct stored spellings rather than every user document. Mongo's `$trim` and `$toLower`
 * are not used for the key: they leave U+3000 and non-ASCII capitals alone where JavaScript's
 * `trim` and `toLowerCase` do not, which counted one inbox twice.
 */
export async function countMailableUsers(): Promise<number> {
  const spellings = await getCollection(COLLECTIONS.users)
    .aggregate<{ _id: unknown }>([{ $match: MAILABLE }, { $group: { _id: "$email" } }])
    .toArray();

  const keys = new Set<string>();
  for (const { _id: email } of spellings) {
    if (typeof email !== "string" || isMalformedEmail(email)) continue;
    const key = emailKey(email);
    if (key) keys.add(key);
  }
  return keys.size;
}

/**
 * Backs the recipient picker. Capped rather than paginated: the picker is for finding a handful of
 * named people, and anyone reaching for more than that wants the "all active users" audience.
 *
 * Read from a cursor until the cap is reached rather than with a `limit`, because a malformed
 * address is only recognised after the fetch: a limit would count the ones dropped and show a
 * short list while more matches exist.
 */
export async function searchMailableUsers(query: string): Promise<RecipientOption[]> {
  const filter: Filter<Document> = { ...MAILABLE };

  const trimmed = query.trim();
  if (trimmed) {
    const pattern = new RegExp(escapeRegExp(trimmed), "i");
    filter.$or = [{ username: pattern }, { email: pattern }];
  }

  const cursor = getCollection(COLLECTIONS.users).find(filter, {
    projection: { username: 1, email: 1 },
    sort: { username: 1 },
  });
  const options: RecipientOption[] = [];
  try {
    for await (const doc of cursor) {
      if (isMalformedEmail(doc.email)) continue;
      options.push({
        id: String(doc._id),
        username: String(doc.username ?? ""),
        email: String(doc.email ?? ""),
      });
      if (options.length === RECIPIENT_SEARCH_LIMIT) break;
    }
  } finally {
    await cursor.close();
  }
  return options;
}

/**
 * Resolves ids the picker handed back, dropping any that have since been deleted or deactivated,
 * or whose address is malformed.
 */
export async function getMailableUsersByIds(userIds: string[]): Promise<EmailRecipient[]> {
  if (userIds.length === 0) return [];

  const docs = await getCollection(COLLECTIONS.users)
    .find(
      { ...MAILABLE, _id: { $in: userIds.map(toObjectId) } },
      { projection: { username: 1, email: 1 } },
    )
    .toArray();

  return docs.filter((doc) => !isMalformedEmail(doc.email)).map(toRecipient);
}

/**
 * The whole active user base, resolved at send time rather than when the campaign was composed, so
 * an account created while the admin was writing still gets the announcement.
 */
export async function getAllMailableUsers(): Promise<EmailRecipient[]> {
  const docs = await getCollection(COLLECTIONS.users)
    .find(MAILABLE, { projection: { username: 1, email: 1 }, sort: { created_at: 1 } })
    .toArray();

  return docs.filter((doc) => !isMalformedEmail(doc.email)).map(toRecipient);
}

/**
 * Collapses duplicate mailboxes. Two accounts can share an address in this database (there is no
 * unique index on `email` in backend's schema), and sending the same announcement twice to one
 * inbox is what gets a sending domain reported.
 */
export function dedupeByEmail(recipients: EmailRecipient[]): EmailRecipient[] {
  const seen = new Set<string>();
  return recipients.filter((recipient) => {
    const key = emailKey(recipient.email);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** One inbox's key for deduplication, shared by the send list and the count so they agree. */
function emailKey(email: string): string {
  return email.trim().toLowerCase();
}
