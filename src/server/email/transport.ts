import "server-only";

import { campaignHeartbeatTimeoutMs } from "@/lib/schemas/email";
import { MARKETING_FROM_ADDRESS, SUPPORT_EMAIL } from "@/lib/site";

/**
 * Resend settings, read from the environment at call time rather than module scope so editing
 * `.env.local` does not need a rebuild to take effect.
 *
 * Nothing here may reach a client: the API key is a live credential. `describeEmailSetup()` below
 * is the only shape the UI ever sees.
 */
export interface EmailConfig {
  apiKey: string;
  /** Resend's API origin. Overridable (`RESEND_API_URL`) so the check script can point at a fake. */
  apiUrl: string;
  fromAddress: string;
  fromName: string;
  /** Where a reply goes: the support inbox, never the no-reply sender. */
  replyTo: string;
  appName: string;
  /** Pause between recipients, holding the run under the provider's rate limit. */
  delayMs: number;
  /** Prefills the composer's test-send box. */
  testAddress: string;
}

const DEFAULT_API_URL = "https://api.resend.com";
const DEFAULT_FROM_ADDRESS = MARKETING_FROM_ADDRESS;
const DEFAULT_FROM_NAME = "Power Interview AI Team";
// Every email the product sends, backend or campaign, takes replies at the support inbox.
const DEFAULT_REPLY_TO = SUPPORT_EMAIL;
const DEFAULT_APP_NAME = "Power Interview AI";
const DEFAULT_DELAY_MS = 1000;

/** One request's budget, the response body included. The runner adds its own ceiling on top. */
const REQUEST_TIMEOUT_MS = 30_000;

/** Resend refuses an idempotency key longer than this. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

export type EmailConfigResult = { ok: true; config: EmailConfig } | { ok: false; error: string };

function readNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readEmailConfig(): EmailConfigResult {
  const apiKey = process.env.RESEND_API_KEY?.trim() ?? "";

  if (!apiKey) {
    return {
      ok: false,
      error: "Email sending is not configured: RESEND_API_KEY is missing from .env.local",
    };
  }

  return {
    ok: true,
    config: {
      apiKey,
      apiUrl: (process.env.RESEND_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, ""),
      fromAddress: process.env.EMAIL_FROM_ADDRESS?.trim() || DEFAULT_FROM_ADDRESS,
      fromName: process.env.EMAIL_FROM_NAME?.trim() || DEFAULT_FROM_NAME,
      replyTo: process.env.EMAIL_REPLY_TO?.trim() || DEFAULT_REPLY_TO,
      appName: process.env.APP_NAME?.trim() || DEFAULT_APP_NAME,
      delayMs: readNumber(process.env.EMAIL_SEND_DELAY_MS, DEFAULT_DELAY_MS),
      testAddress: process.env.EMAIL_TEST_ADDRESS?.trim() ?? "",
    },
  };
}

/**
 * How stale a campaign's heartbeat has to be before it counts as interrupted, given the pace this
 * install actually sends at. Falls back to the default pace when sending is unconfigured, which is
 * the only state in which no campaign can be running anyway.
 */
export function heartbeatTimeoutMs(): number {
  const result = readEmailConfig();
  return campaignHeartbeatTimeoutMs(result.ok ? result.config.delayMs : DEFAULT_DELAY_MS);
}

/** Everything about the mail setup that is safe to render in the browser. */
export interface EmailSetup {
  configured: boolean;
  error: string | null;
  fromAddress: string;
  fromName: string;
  replyTo: string;
  appName: string;
  delayMs: number;
  testAddress: string;
}

export function describeEmailSetup(): EmailSetup {
  const result = readEmailConfig();

  if (!result.ok) {
    return {
      configured: false,
      error: result.error,
      fromAddress: process.env.EMAIL_FROM_ADDRESS?.trim() || DEFAULT_FROM_ADDRESS,
      fromName: process.env.EMAIL_FROM_NAME?.trim() || DEFAULT_FROM_NAME,
      replyTo: process.env.EMAIL_REPLY_TO?.trim() || DEFAULT_REPLY_TO,
      appName: process.env.APP_NAME?.trim() || DEFAULT_APP_NAME,
      delayMs: DEFAULT_DELAY_MS,
      testAddress: process.env.EMAIL_TEST_ADDRESS?.trim() ?? "",
    };
  }

  const { config } = result;
  return {
    configured: true,
    error: null,
    fromAddress: config.fromAddress,
    fromName: config.fromName,
    replyTo: config.replyTo,
    appName: config.appName,
    delayMs: config.delayMs,
    testAddress: config.testAddress,
  };
}

/**
 * A failed call to Resend. `status` is the HTTP status, `null` when no response arrived; `code` is
 * Resend's error `name` (`validation_error`, `rate_limit_exceeded` ...), or `timeout` / `network`
 * for a request that never got an answer.
 */
export class EmailSendError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string,
  ) {
    super(message);
    this.name = "EmailSendError";
  }
}

/**
 * `"Name" <address>`. Quoted, so a comma or angle bracket in a configured name cannot turn the
 * header into a list.
 */
function formatAddress(name: string, address: string): string {
  const quoted = name.replace(/[\\"]/g, "\\$&").replace(/[\r\n]+/g, " ");
  return quoted ? `"${quoted}" <${address}>` : address;
}

async function callResend(
  config: EmailConfig,
  path: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await fetch(`${config.apiUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        ...init.headers,
      },
      // Next caches GET fetches by default; a key check must ask Resend every time.
      cache: "no-store",
      signal: combined,
    });
  } catch (error) {
    if (combined.aborted) {
      throw new EmailSendError("Resend did not respond in time", null, "timeout");
    }
    const cause = (error as { cause?: { message?: string } })?.cause?.message;
    throw new EmailSendError(
      `Could not reach Resend: ${cause ?? (error as Error)?.message ?? String(error)}`,
      null,
      "network",
    );
  }
}

/** Reads Resend's `{ statusCode, name, message }` error body, falling back to the raw text. */
async function toSendError(response: Response): Promise<EmailSendError> {
  const text = await response.text().catch(() => "");
  let name = "";
  let message = text.trim();
  try {
    const body = JSON.parse(text) as { name?: unknown; message?: unknown };
    if (typeof body.name === "string") name = body.name;
    if (typeof body.message === "string") message = body.message;
  } catch {
    // Not JSON: a proxy or an outage page. The text is still the best description there is.
  }
  return new EmailSendError(
    message || response.statusText || `HTTP ${response.status}`,
    response.status,
    name || `http_${response.status}`,
  );
}

export interface SendEmailArgs {
  config: EmailConfig;
  toEmail: string;
  subject: string;
  html: string;
  /**
   * Sent as `Idempotency-Key`: a repeat with the same key within 24 hours returns the first
   * success instead of sending again, so a retry after a timeout cannot mail the recipient twice.
   */
  idempotencyKey?: string;
  /** Aborts the request; the runner's hard ceiling per attempt. */
  signal?: AbortSignal;
}

/**
 * `replayed` is set when Resend answered from an earlier success under the same idempotency key:
 * nothing was delivered by this call, because the recipient already had the email. `"same"` is its
 * `idempotent-replayed` header (the earlier request had this body); `"changed"` is the 409 for a
 * body that differs from the one it accepted, so what the recipient got is the earlier attempt's
 * envelope and content, not this call's.
 */
export interface SendResult {
  replayed: false | "same" | "changed";
}

/**
 * Sends one message and lets failures propagate.
 *
 * Backend and the Python bulk sender both swallow every send failure into a log line, which is
 * why neither can say afterwards who actually received a campaign. Here the caller records the
 * failure against the recipient, so the reason survives in the campaign document.
 *
 * The recipient is the bare address: it is one plain address already (see `user.ts`), and the
 * greeting inside the body is where the name goes.
 */
export async function sendEmail({
  config,
  toEmail,
  subject,
  html,
  idempotencyKey,
  signal,
}: SendEmailArgs): Promise<SendResult> {
  const headers: Record<string, string> = {};
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey.slice(0, MAX_IDEMPOTENCY_KEY_LENGTH);

  const response = await callResend(
    config,
    "/emails",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: formatAddress(config.fromName, config.fromAddress),
        to: [toEmail],
        reply_to: [config.replyTo],
        subject,
        html,
      }),
    },
    signal,
  );

  if (!response.ok) {
    const error = await toSendError(response);
    // Resend keeps only successful requests under a key, so this 409 means an earlier send under
    // the same key went out and the body has changed since (the sender or app name, the template,
    // the footer's year). The recipient already has the email; sending again would duplicate it.
    if (idempotencyKey && error.status === 409 && error.code === "invalid_idempotent_request") {
      return { replayed: "changed" };
    }
    throw error;
  }
  // Drained so the connection goes back to the pool; the email id is not used.
  await response.text().catch(() => "");
  return { replayed: response.headers.get("idempotent-replayed") === "true" ? "same" : false };
}

/**
 * Checks the key without sending, so a bad key fails before any recipient. A key restricted to
 * sending cannot list domains and answers 401 `restricted_api_key`, which proves it is a real key.
 * Resend uses the same name, with a 403, for a key that is no longer active: that one fails.
 */
export async function verifyTransport(config: EmailConfig): Promise<void> {
  const response = await callResend(config, "/domains", { method: "GET" });
  if (response.ok) {
    await response.text().catch(() => "");
    return;
  }
  const error = await toSendError(response);
  if (error.status === 401 && error.code === "restricted_api_key") return;
  throw error;
}

/** 429s that waiting a few seconds will not clear. */
const QUOTA_ERRORS = new Set(["daily_quota_exceeded", "monthly_quota_exceeded"]);

/**
 * Whether sending the same message again a few seconds later could plausibly succeed.
 *
 * No answer at all (a timeout, a dropped connection), a rate limit, a 5xx, or Resend still busy
 * with the first request under the same idempotency key are worth another attempt - the key makes
 * the repeat safe even when the first one did go out. A 4xx is a refusal that repeating will only
 * repeat, and so is a used-up daily or monthly quota.
 */
export function isTransientSendError(error: unknown): boolean {
  if (!(error instanceof EmailSendError)) return false;
  if (error.status === null) return true;
  if (error.status === 429) return !QUOTA_ERRORS.has(error.code);
  if (error.status === 409) return error.code === "concurrent_idempotent_requests";
  return error.status >= 500;
}

const KEY_ERRORS = new Set(["missing_api_key", "invalid_api_key", "restricted_api_key"]);

/** Turns a failure into something an admin can act on, naming the setting to look at. */
export function describeSendError(error: unknown): string {
  if (!(error instanceof EmailSendError)) {
    return (error as Error)?.message ?? String(error);
  }
  if (error.code === "timeout") return "Resend did not respond in time.";
  if (error.code === "network") {
    return `${error.message}. Check your network and firewall (and RESEND_API_URL, if set).`;
  }
  if (error.status === 401 || KEY_ERRORS.has(error.code)) {
    return `Resend rejected the API key (${error.status} ${error.code}). Check RESEND_API_KEY in .env.local.`;
  }
  return `Resend refused the email (${error.status} ${error.code}): ${error.message}`;
}
