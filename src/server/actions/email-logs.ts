"use server";

import { type ActionData, failed, succeeded } from "@/lib/action-result";
import { type EmailLog } from "@/lib/schemas/email-log";
import { objectIdSchema } from "@/lib/schemas/common";
import { denyUnless } from "@/server/auth/guard";
import { AppError } from "@/server/errors";
import { getEmailLog } from "@/server/queries/email-logs";

/**
 * Loads one email with its body, for the email log's detail dialog. Same permission as the page:
 * the body is the content of a customer's inbox.
 */
export async function loadEmailLog(id: unknown): Promise<ActionData<EmailLog>> {
  const denied = await denyUnless("emails:send");
  if (denied) return denied;

  const parsed = objectIdSchema.safeParse(id);
  if (!parsed.success) return failed("That email id is not valid");

  try {
    const log = await getEmailLog(parsed.data);
    // Swept after the retention window, so a row opened from a page loaded earlier can be gone.
    if (!log) return failed("This email is no longer in the log.");
    return succeeded(log);
  } catch (error) {
    return failed(error instanceof AppError ? error.message : "Could not read this email");
  }
}
