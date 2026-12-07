import "server-only";

import { createHash } from "node:crypto";

import nodemailer, { type Transporter } from "nodemailer";

import { campaignHeartbeatTimeoutMs } from "@/lib/schemas/email";

/**
 * SMTP settings, read from the environment at call time rather than module scope so editing
 * `.env.local` does not need a rebuild to take effect.
 *
 * Nothing here may reach a client: the password is a live API key and the host names the provider.
 * `describeEmailSetup()` below is the only shape the UI ever sees.
 */
export interface EmailConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  fromAddress: string;
  fromName: string;
  appName: string;
  /** Pause between recipients, holding the run under the provider's rate limit. */
  delayMs: number;
  /** Prefills the composer's test-send box. */
  testAddress: string;
}

const DEFAULT_FROM_ADDRESS = "noreply@vectorleappulse.xyz";
const DEFAULT_FROM_NAME = "Power Interview AI Team";
const DEFAULT_APP_NAME = "Power Interview AI";
const DEFAULT_DELAY_MS = 1000;
const IMPLICIT_TLS_PORT = 465;

export type EmailConfigResult = { ok: true; config: EmailConfig } | { ok: false; error: string };

function readNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readEmailConfig(): EmailConfigResult {
  const host = process.env.SMTP_HOST?.trim() ?? "";
  const user = process.env.SMTP_EMAIL?.trim() ?? "";
  const password = process.env.SMTP_PASSWORD ?? "";
  const port = readNumber(process.env.SMTP_PORT, 0);

  const missing = [
    host ? null : "SMTP_HOST",
    port ? null : "SMTP_PORT",
    user ? null : "SMTP_EMAIL",
    password ? null : "SMTP_PASSWORD",
  ].filter((name): name is string => name !== null);

  if (missing.length > 0) {
    return {
      ok: false,
      error: `Email sending is not configured: ${missing.join(", ")} ${
        missing.length === 1 ? "is" : "are"
      } missing from .env.local`,
    };
  }

  return {
    ok: true,
    config: {
      host,
      port,
      user,
      password,
      fromAddress: process.env.EMAIL_FROM_ADDRESS?.trim() || DEFAULT_FROM_ADDRESS,
      fromName: process.env.EMAIL_FROM_NAME?.trim() || DEFAULT_FROM_NAME,
      appName: process.env.APP_NAME?.trim() || DEFAULT_APP_NAME,
      delayMs: readNumber(process.env.EMAIL_SEND_DELAY_MS, DEFAULT_DELAY_MS),
      testAddress: process.env.EMAIL_TEST_ADDRESS?.trim() ?? "",
    },
  };
}

/**
 * How stale a campaign's heartbeat has to be before it counts as interrupted, given the pace this
 * install actually sends at. Falls back to the default pace when SMTP is unconfigured, which is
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
  appName: string;
  host: string;
  delayMs: number;
  testAddress: string;
}

export function describeEmailSetup(): EmailSetup {
  const result = readEmailConfig();

  if (!result.ok) {
    return {
      configured: false,
      error: result.error,
      fromAddress: DEFAULT_FROM_ADDRESS,
      fromName: DEFAULT_FROM_NAME,
      appName: process.env.APP_NAME?.trim() || DEFAULT_APP_NAME,
      host: "",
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
    appName: config.appName,
    host: config.host,
    delayMs: config.delayMs,
    testAddress: config.testAddress,
  };
}

declare global {
  var __adminMailTransport: { key: string; transporter: Transporter } | undefined;
}

/**
 * Includes the credential, because a pooled transporter fixes its `auth` at creation. Keying on
 * host/port/user alone meant a rotated Resend key kept failing against the old one until the
 * process restarted - which contradicts `readEmailConfig` reading the environment at call time so
 * that editing `.env.local` takes effect without a rebuild.
 *
 * Hashed rather than concatenated: the key lives on `globalThis` for the life of the process, and
 * there is no reason to keep a second plaintext copy of an API key there.
 */
function transportKey(config: EmailConfig): string {
  const secret = createHash("sha256").update(config.password).digest("hex");
  return `${config.host}:${config.port}:${config.user}:${secret}`;
}

/**
 * One pooled transporter per process, cached on `globalThis` for the same reason the Mongo client
 * is: Next re-evaluates modules on every edit in development, and a module-scoped transporter
 * would leak a connection pool per reload.
 *
 * `maxConnections: 1` is deliberate. Campaigns send one recipient at a time behind a delay, so a
 * wider pool would only add idle sockets while making the provider's rate limit easier to trip.
 */
export function getTransporter(config: EmailConfig): Transporter {
  const key = transportKey(config);
  const cached = globalThis.__adminMailTransport;

  if (cached && cached.key === key) {
    return cached.transporter;
  }

  cached?.transporter.close();

  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    // 465 is implicit TLS; anything else negotiates STARTTLS after connecting.
    secure: config.port === IMPLICIT_TLS_PORT,
    auth: { user: config.user, pass: config.password },
    pool: true,
    maxConnections: 1,
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    socketTimeout: 30_000,
  });

  globalThis.__adminMailTransport = { key, transporter };
  return transporter;
}

/**
 * Drops the cached transporter so the next send opens a fresh connection. Used when an attempt
 * hits the runner's hard timeout: the pool has one connection, and it is the stuck one.
 */
export function resetTransporter(): void {
  const cached = globalThis.__adminMailTransport;
  globalThis.__adminMailTransport = undefined;
  cached?.transporter.close();
}

export interface SendEmailArgs {
  config: EmailConfig;
  toEmail: string;
  toName: string;
  subject: string;
  html: string;
}

/**
 * Sends one message and lets failures propagate.
 *
 * Backend and the Python bulk sender both swallow every SMTP exception into a log line, which is
 * why neither can say afterwards who actually received a campaign. Here the caller records the
 * failure against the recipient, so the reason survives in the campaign document.
 */
export async function sendEmail({
  config,
  toEmail,
  toName,
  subject,
  html,
}: SendEmailArgs): Promise<void> {
  const transporter = getTransporter(config);

  await transporter.sendMail({
    from: { name: config.fromName, address: config.fromAddress },
    to: { name: toName, address: toEmail },
    subject,
    html,
  });
}

/** Opens a connection and authenticates without sending, so a bad key fails before any recipient. */
export async function verifyTransport(config: EmailConfig): Promise<void> {
  await getTransporter(config).verify();
}

interface SmtpError {
  code?: string;
  responseCode?: number;
  response?: string;
  message?: string;
}

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNECTION",
  "ETIMEDOUT",
  "EDNS",
  "ESOCKET",
  "ECONNRESET",
  "EMAXLIMIT",
]);

const POOL_CLOSED_MESSAGE = "Connection pool was closed";

/**
 * Whether sending the same message again a few seconds later could plausibly succeed.
 *
 * The SMTP reply code decides first when there is one: 4xx is the protocol's own "try again later"
 * (greylisting, a provider's rate limit, a full queue), 5xx is a refusal that repeating will only
 * repeat. Without a reply the failure happened below SMTP, and only the network-level codes are
 * worth another attempt - a bad credential or a TLS mismatch fails identically every time.
 */
export function isTransientSmtpError(error: unknown): boolean {
  const smtp = error as SmtpError;
  const responseCode = smtp?.responseCode;

  if (typeof responseCode === "number" && responseCode > 0) {
    return responseCode >= 400 && responseCode < 500;
  }
  // nodemailer fails every message still queued in a pool when the pool is closed, with no code.
  // Those messages were never attempted, and `resetTransporter` closing the pool under a concurrent
  // campaign must not record its next recipient as a permanent failure.
  if (smtp?.message === POOL_CLOSED_MESSAGE) return true;
  return typeof smtp?.code === "string" && TRANSIENT_ERROR_CODES.has(smtp.code);
}

const INTERRUPTION_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "ESOCKET"]);

/**
 * Whether a failed send may still have been delivered: a timeout or a lost connection with no SMTP
 * reply, outside the connection phase (nodemailer tags that phase `command: "CONN"`). The run's own
 * attempt ceiling (`withTimeout` in the runner) is one, since it gives up on a send that may be
 * past DATA. The email log records these as `unconfirmed`, the same as backend does, so the Failed
 * tab does not invite a resend of a message that probably arrived.
 */
export function isUnconfirmedSmtpError(error: unknown): boolean {
  const smtp = error as SmtpError & { command?: string };
  if (typeof smtp?.responseCode === "number" && smtp.responseCode > 0) return false;
  if (smtp?.command === "CONN") return false;
  return typeof smtp?.code === "string" && INTERRUPTION_CODES.has(smtp.code);
}

/**
 * Turns a driver-level failure into something an admin can act on. The generic nodemailer message
 * for a bad Resend key is `Invalid login: 535 ...`, which does not say which of the four settings
 * to go and look at.
 */
export function describeSmtpError(error: unknown): string {
  const smtp = error as SmtpError;

  switch (smtp?.code) {
    case "EAUTH":
      return "SMTP authentication failed. Check SMTP_EMAIL and SMTP_PASSWORD in .env.local.";
    case "ECONNECTION":
    case "ESOCKET":
      return "Could not reach the SMTP server. Check SMTP_HOST, SMTP_PORT, and your firewall.";
    case "ETIMEDOUT":
    case "ECONNRESET":
      return "The SMTP server did not respond in time.";
    case "EENVELOPE":
      return smtp.response ?? "The SMTP server rejected the sender or recipient address.";
    default:
      return smtp?.response ?? smtp?.message ?? String(error);
  }
}
