import "server-only";

import {
  EMAIL_LOG_CONTENT_MAX_CHARS,
  type EmailLogSource,
  type EmailLogStatus,
} from "@/lib/schemas/email-log";
import { COLLECTIONS, currentTimestampMs, getCollection, toObjectId } from "@/server/db";
import type { EmailConfig } from "@/server/email/transport";

export interface EmailLogEntry {
  config: EmailConfig;
  toEmail: string;
  toName: string;
  subject: string;
  html: string;
  emailType: string;
  source: Exclude<EmailLogSource, "backend">;
  /** `null` when SMTP accepted the message, otherwise why it did not. */
  error: string | null;
  campaignId?: string;
}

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
  const status: EmailLogStatus = entry.error === null ? "sent" : "failed";
  const now = currentTimestampMs();

  try {
    await getCollection(COLLECTIONS.emailLogs).insertOne({
      from_email: entry.config.fromAddress,
      from_name: entry.config.fromName,
      to_email: entry.toEmail,
      to_name: entry.toName,
      subject: entry.subject,
      email_type: entry.emailType,
      content: entry.html.slice(0, EMAIL_LOG_CONTENT_MAX_CHARS),
      content_length: entry.html.length,
      content_truncated: entry.html.length > EMAIL_LOG_CONTENT_MAX_CHARS,
      status,
      error: entry.error,
      source: entry.source,
      campaign_id: entry.campaignId ? toObjectId(entry.campaignId) : null,
      created_at: now,
      updated_at: now,
    });
  } catch (error) {
    console.error(`Could not record the email to ${entry.toEmail} in the email log`, error);
  }
}
