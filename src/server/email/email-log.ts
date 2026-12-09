import "server-only";

import {
  EMAIL_LOG_CONTENT_MAX_CHARS,
  type EmailLogSource,
  type EmailLogStatus,
} from "@/lib/schemas/email-log";
import { COLLECTIONS, currentTimestampMs, getCollection, toObjectId } from "@/server/db";
import {
  type EmailConfig,
  EmailSendError,
  describeSendError,
  isTransientSendError,
} from "@/server/email/transport";

export interface EmailLogEntry {
  config: EmailConfig;
  toEmail: string;
  /** The name in the message's To header, which is what backend stores too. */
  toName: string | null;
  subject: string;
  html: string;
  emailType: string;
  source: Exclude<EmailLogSource, "backend">;
  /** `null` when Resend accepted the message, otherwise the error the send failed with. */
  error: unknown;
  campaignId?: string;
}

/**
 * Writes one `email_logs` row for a send this app made, in backend's row shape (see
 * `src/lib/schemas/email-log.ts`), so the email log shows campaign and test sends beside
 * transactional mail.
 *
 * Returns the insert, which never rejects: it runs after the send has already happened, and the
 * campaign document is still the authority on who a campaign reached, so failing a recipient or a
 * test send because the log write failed would report the opposite of what the mail server did.
 *
 * Callers do not await it, so a slow database holds up neither a test send's answer nor the next
 * recipient. They keep it alive instead: on a serverless host an insert still pending when the
 * function's work settles is frozen with it and never lands. A test send hands it to `after()`,
 * and the campaign runner settles its writes before its scheduled work ends.
 */
export function recordEmail(entry: EmailLogEntry): Promise<void> {
  // Never `unconfirmed` from here, even for a timeout that may have come after Resend accepted the
  // message: a campaign send carries an idempotency key, so a Retry of a `failed` row within 24
  // hours (how long Resend keeps a key) is replayed rather than sent twice. After that it can send
  // again. These rows say what the campaign's own delivery row says,
  // which is also what its Retry acts on.
  const status: EmailLogStatus = entry.error === null ? "sent" : "failed";
  const now = currentTimestampMs();

  return insert(entry, status, now);
}

/**
 * Logs a changed-body replay as sent with what was actually delivered: the envelope and content of
 * this recipient's latest earlier row in the campaign, when that row's run may have had an attempt
 * Resend accepted. A row records only its run's last attempt, so a retryable last error (a 429, a
 * 5xx, a concurrent-request 409, no answer at all) can follow an accepted attempt whose answer was
 * lost; only a final refusal is the run's one attempt (final refusals are not retried), and it was
 * not accepted. Resolves false, writing nothing, when there is no earlier row (the run died before
 * writing one) or it is a final refusal; the caller then logs it as it would any send. Never rejects.
 */
export async function recordReplayFromEarlier(campaignId: string, toEmail: string): Promise<boolean> {
  try {
    const collection = getCollection(COLLECTIONS.emailLogs);
    const earlier = await collection.findOne(
      { campaign_id: toObjectId(campaignId), to_email: toEmail },
      { sort: { created_at: -1 } },
    );
    if (!earlier || earlier.status !== "failed" || isFinalRefusal(String(earlier.error ?? ""))) {
      return false;
    }
    const now = currentTimestampMs();
    const { _id, ...copy } = earlier;
    void _id;
    await collection.insertOne({ ...copy, status: "sent", error: null, created_at: now, updated_at: now });
    return true;
  } catch (error) {
    console.error(`Could not record the replayed email to ${toEmail} in the email log`, error);
    return false;
  }
}

/** How `describeSendError` words a failure Resend answered: a refusal, or a rejected key. */
const ANSWERED_ERROR = /^Resend (?:refused the email|rejected the API key) \((\d{3}) ([a-z0-9_]+)\)/;

/** Whether a logged error is an answer the runner does not retry, read back from its wording. */
function isFinalRefusal(error: string): boolean {
  const match = ANSWERED_ERROR.exec(error);
  if (!match) return false;
  return !isTransientSendError(new EmailSendError(error, Number(match[1]), match[2]!));
}

/**
 * Whether this campaign already has a `sent` row for the address. Never rejects: on a read error it
 * answers false, so the row is written (a duplicate row is better than a missing one).
 */
export async function hasSentCampaignEmail(campaignId: string, toEmail: string): Promise<boolean> {
  try {
    const row = await getCollection(COLLECTIONS.emailLogs).findOne(
      { campaign_id: toObjectId(campaignId), to_email: toEmail, status: "sent" },
      { projection: { _id: 1 } },
    );
    return row !== null;
  } catch (error) {
    console.error(`Could not check the email log for ${toEmail}`, error);
    return false;
  }
}

async function insert(entry: EmailLogEntry, status: EmailLogStatus, now: number): Promise<void> {
  const characters = Array.from(entry.html);
  try {
    await getCollection(COLLECTIONS.emailLogs).insertOne({
      from_email: entry.config.fromAddress,
      from_name: entry.config.fromName,
      to_email: entry.toEmail,
      to_name: entry.toName,
      subject: entry.subject,
      email_type: entry.emailType,
      // Code points, like backend's `len()`: `.length` counts UTF-16 units, and slicing by them can
      // split an emoji in two.
      // Only a body that was cut can end inside a tag; a whole one may end in a bare `<` of its own.
      content:
        characters.length > EMAIL_LOG_CONTENT_MAX_CHARS
          ? withoutPartialTag(characters.slice(0, EMAIL_LOG_CONTENT_MAX_CHARS).join(""))
          : entry.html,
      content_length: characters.length,
      content_truncated: characters.length > EMAIL_LOG_CONTENT_MAX_CHARS,
      status,
      error: entry.error === null ? null : describeSendError(entry.error),
      source: entry.source,
      campaign_id: entry.campaignId ? toObjectId(entry.campaignId) : null,
      created_at: now,
      updated_at: now,
    });
  } catch (error) {
    console.error(`Could not record the email to ${entry.toEmail} in the email log`, error);
  }
}

/**
 * Drops a tag the cut left open at the end (`<a href="https://...`), which would otherwise swallow
 * the rest of the preview. Backend does the same.
 */
function withoutPartialTag(cut: string): string {
  // Scans the last stretch for a tag start (`<` then a letter, `/` or `!`) still open at the end.
  // Quote-aware, so a `>` inside an attribute value does not count as the tag's end. Only near the
  // end: a bare `<` in earlier text must not cost the body thousands of characters.
  let openAt = -1;
  let quote = "";
  for (let i = Math.max(0, cut.length - PARTIAL_TAG_WINDOW); i < cut.length; i++) {
    const char = cut[i];
    if (openAt < 0) {
      const following = cut[i + 1] ?? "";
      if (char === "<" && (following === "" || /[A-Za-z/!]/.test(following))) openAt = i;
    } else if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      openAt = -1;
    }
  }
  return openAt >= 0 ? cut.slice(0, openAt) : cut;
}

const PARTIAL_TAG_WINDOW = 2000;
