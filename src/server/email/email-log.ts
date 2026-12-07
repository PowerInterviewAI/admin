import "server-only";

import {
  EMAIL_LOG_CONTENT_MAX_CHARS,
  type EmailLogSource,
  type EmailLogStatus,
} from "@/lib/schemas/email-log";
import { COLLECTIONS, currentTimestampMs, getCollection, toObjectId } from "@/server/db";
import { type EmailConfig, describeSmtpError } from "@/server/email/transport";

export interface EmailLogEntry {
  config: EmailConfig;
  toEmail: string;
  /** The name in the message's To header, which is what backend stores too. */
  toName: string | null;
  subject: string;
  html: string;
  emailType: string;
  source: Exclude<EmailLogSource, "backend">;
  /** `null` when SMTP accepted the message, otherwise the error the send failed with. */
  error: unknown;
  campaignId?: string;
  /**
   * Keeps the insert alive past the response on a serverless host. A test send passes `after`: once
   * the action has answered, an insert still waiting on a slow database would otherwise be frozen
   * with the function and never land. The campaign runner collects its writes and awaits them
   * before the work it scheduled with `after` settles.
   */
  keepAlive?: (write: Promise<void>) => void;
}

/**
 * How long a send waits for its log row. The insert carries on past this, so an unreachable
 * database does not hold a test send's spinner, or a campaign's next recipient, for the driver's
 * 30s server-selection timeout.
 */
const RECORD_WAIT_MS = 2000;

/**
 * Writes one `email_logs` row for a send this app made, in backend's row shape (see
 * `src/lib/schemas/email-log.ts`), so the email log shows campaign and test sends beside
 * transactional mail.
 *
 * Never throws. It runs after the send has already happened, and the campaign document is still
 * the authority on who a campaign reached: failing a recipient, or a test send, because the log
 * write failed would report the opposite of what the mail server did.
 */
export async function recordEmail(entry: EmailLogEntry): Promise<void> {
  // Never `unconfirmed` from here: nodemailer tags every socket error and timeout as connection
  // phase, so it cannot say whether the mail transaction had started. These rows say what the
  // campaign's own delivery row says, which is also what its Retry acts on.
  const status: EmailLogStatus = entry.error === null ? "sent" : "failed";
  const now = currentTimestampMs();

  const write = insert(entry, status, now);
  entry.keepAlive?.(write);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([write, new Promise<void>((resolve) => (timer = setTimeout(resolve, RECORD_WAIT_MS)))]);
  clearTimeout(timer);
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
      content: characters.slice(0, EMAIL_LOG_CONTENT_MAX_CHARS).join(""),
      content_length: characters.length,
      content_truncated: characters.length > EMAIL_LOG_CONTENT_MAX_CHARS,
      status,
      error: entry.error === null ? null : describeSmtpError(entry.error),
      source: entry.source,
      campaign_id: entry.campaignId ? toObjectId(entry.campaignId) : null,
      created_at: now,
      updated_at: now,
    });
  } catch (error) {
    console.error(`Could not record the email to ${entry.toEmail} in the email log`, error);
  }
}
