import { z } from "zod";

import { objectIdSchema, timestampsSchema } from "@/lib/schemas/common";

/*
 * `email_logs`, mirroring backend's `app/models/email_log.py`: one row per email. Backend writes one
 * per transactional send attempt, and this app one per campaign recipient (the final outcome) and
 * per test send (see `src/server/email/email-log.ts`), so the collection is the one place every
 * email can be seen.
 */

/**
 * `unconfirmed` is backend's alone: a timeout or a dropped connection after the mail transaction had
 * started, which can come after the server accepted the message. It is kept apart from `failed` so
 * nobody resends a code that probably arrived. This app cannot tell that stage apart (see
 * `recordEmail`), so its own rows are only ever sent or failed.
 */
export const EMAIL_LOG_STATUSES = ["sent", "failed", "unconfirmed"] as const;
export const emailLogStatusSchema = z.enum(EMAIL_LOG_STATUSES);
export type EmailLogStatus = z.infer<typeof emailLogStatusSchema>;

/**
 * What a row's `status` reads as. `unknown` is display-only, like the source's `other`: a status a
 * newer backend added. Shown as unknown rather than guessed, since guessing "sent" would be a lie,
 * and rather than failing the whole page over one row.
 */
export type EmailLogRowStatus = EmailLogStatus | "unknown";

/** The Status filter's choices: the known statuses, and `unknown` for any other. */
export const EMAIL_LOG_FILTER_STATUSES = [...EMAIL_LOG_STATUSES, "unknown"] as const;
export const emailLogFilterStatusSchema = z.enum(EMAIL_LOG_FILTER_STATUSES);

export const EMAIL_LOG_STATUS_LABELS: Record<EmailLogRowStatus, string> = {
  // The mail server took it. A bounce that comes back later is not seen here, so not "Delivered".
  sent: "Sent",
  failed: "Failed",
  unconfirmed: "Unconfirmed",
  unknown: "Unknown",
};

export const EMAIL_LOG_SOURCES = ["backend", "campaign", "test"] as const;
export const emailLogSourceSchema = z.enum(EMAIL_LOG_SOURCES);
export type EmailLogSource = z.infer<typeof emailLogSourceSchema>;

/**
 * What a row's `source` reads as. `other` is display-only: a value a newer writer added that this
 * build does not know. It is not a filter, so it never appears in the source menu or the tabs.
 */
export type EmailLogRowSource = EmailLogSource | "other";

export const EMAIL_LOG_SOURCE_LABELS: Record<EmailLogRowSource, string> = {
  // Sign-up codes, payment receipts, expiry alerts: what an admin calls notifications.
  backend: "Notification",
  campaign: "Campaign",
  test: "Test send",
  other: "Other",
};

/**
 * This app cuts its own rows' bodies at this many code points. Backend cuts its rows at its
 * `EMAIL_LOG_CONTENT_MAX_CHARS`, which defaults to the same 10k but can be changed there, so the
 * dialog reads each row's own `content_length` rather than this. A rendered transactional email is
 * about 5k, so in practice only a long campaign body is ever cut.
 */
export const EMAIL_LOG_CONTENT_MAX_CHARS = 10_000;

/** A list row. `content` is projected out of list reads, since it is the bulk of every document. */
export const emailLogRowSchema = z
  .object({
    _id: objectIdSchema,
    from_email: z.string(),
    from_name: z.string().nullish().default(null),
    to_email: z.string(),
    to_name: z.string().nullish().default(null),
    subject: z.string(),
    email_type: z.string().nullish().default(null),
    // A fallback so one row without it (an older writer) cannot take the page down; 0 only hides
    // the truncation note's figure.
    content_length: z.number().int().nonnegative().catch(0),
    content_truncated: z.boolean().default(false),
    status: emailLogStatusSchema.or(z.literal("unknown")).catch("unknown"),
    error: z.string().nullish().default(null),
    // `.catch` because backend owns the enum: a new source reads as Other rather than taking the
    // whole page down.
    source: emailLogSourceSchema.or(z.literal("other")).catch("other"),
    // Lets a failed campaign row link to its campaign's delivery list, where a later Retry shows.
    campaign_id: objectIdSchema.nullish().default(null),
  })
  .extend(timestampsSchema.shape);

export type EmailLogRow = z.infer<typeof emailLogRowSchema>;

export const emailLogSchema = emailLogRowSchema.extend({ content: z.string() });
export type EmailLog = z.infer<typeof emailLogSchema>;

/**
 * Backend's `BODY_WITHHELD`: stored in place of a body whose one-time code it could not redact,
 * with `content_length` 0. Matched by prefix so a rewording there still reads as withheld here.
 */
const BODY_WITHHELD_PREFIX = "[body withheld";

export function isWithheldBody(log: Pick<EmailLog, "content" | "content_length">): boolean {
  return log.content_length === 0 && log.content.startsWith(BODY_WITHHELD_PREFIX);
}
