import "server-only";

import { randomUUID } from "node:crypto";

import type { EmailCampaignControl, EmailMessage } from "@/lib/schemas/email";
import { isMalformedEmail } from "@/lib/email/address";
import { renderEmailHtml } from "@/lib/email/template";
import { COLLECTIONS, type Document, currentTimestampMs, getCollection, toObjectId } from "@/server/db";
import { hasSentCampaignEmail, recordEmail, recordReplayFromEarlier } from "@/server/email/email-log";
import {
  type EmailConfig,
  EmailSendError,
  type SendResult,
  describeSendError,
  isTransientSendError,
  sendEmail,
} from "@/server/email/transport";

/**
 * Walks a campaign's recipient list in the background.
 *
 * The action that starts a run returns as soon as the campaign document exists, and this keeps
 * going afterwards. A server action cannot hold a request open for the minutes a few hundred
 * recipients take at one per second, and a progress bar an admin can watch beats a spinner that
 * eventually times out.
 *
 * "Afterwards" has to be scheduled, not merely left running. A serverless host (Vercel) freezes an
 * invocation once its response is sent, so a bare unawaited promise sits suspended until some
 * other request happens to thaw the instance - a healthy run that reads as interrupted for minutes
 * at a time. The actions therefore pass `after` as the `schedule`, which hands the run to the
 * platform's `waitUntil` and keeps it alive up to the emails page's `maxDuration`. That is also a
 * ceiling: a run longer than it is cut off, shows as interrupted, and Retry sends the rest.
 *
 * The cost of that choice is honest and visible: if the process restarts mid-run, nothing resumes.
 * Every recipient is written to the document before the first send and flipped in place as the run
 * proceeds, so an interrupted campaign still says exactly who was reached, and the stale heartbeat
 * on `updated_at` is what the UI reads to call it interrupted rather than still sending. Retrying
 * the unsent rows afterwards, or resuming a paused campaign, is a second run over the same
 * document (`campaign-control.ts`).
 */

/** What a recipient row and its log row say when the address was malformed and nothing was sent. */
export const MALFORMED_RECIPIENT_ERROR = "Not sent: the address is not a valid email address";

/** Attempts per recipient, the first included. */
export const SEND_MAX_ATTEMPTS = 3;

/**
 * Waits before the second and third attempt. Long enough for a greylisting or rate-limit window to
 * pass, short enough that one bad recipient does not stall the run for a minute.
 */
const RETRY_BACKOFF_MS = [2_000, 8_000] as const;

/**
 * Hard ceiling on one send attempt, enforced by aborting the request. The transport's own 30s
 * request timeout normally fires first; this is what keeps the worst gap between two heartbeats
 * (this plus the longest backoff) under the 60s threshold whatever the transport does.
 */
export const SEND_ATTEMPT_TIMEOUT_MS = 40_000;

/** Runs a campaign after the current response: `after` in an action, plain fire-and-forget in a script. */
export type CampaignScheduler = (task: () => Promise<void>) => void;

const detach: CampaignScheduler = (task) => {
  void task();
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One row to send, addressed by its position in the document's `recipients` array. */
export interface CampaignTarget {
  index: number;
  email: string;
  /** Already passed through `greetingName`; it is what the row stores. */
  name: string;
}

export interface RunCampaignArgs {
  campaignId: string;
  message: EmailMessage;
  targets: CampaignTarget[];
  config: EmailConfig;
  /** Counters as the document holds them when the run starts: zero for a new campaign, not for a retry. */
  initialSent: number;
  initialFailed: number;
  /** Of `initialFailed`, the rows already failed for a malformed address; 0 when omitted. */
  initialMalformed?: number;
  /**
   * The `run_id` this run was started under. Every write is conditional on the document still
   * holding it, so a run that a retry has superseded stops at its next write instead of carrying on
   * beside the new one.
   */
  runId: string;
  /** Defaults to fire-and-forget, which only a long-running Node process keeps alive. */
  schedule?: CampaignScheduler;
  /** Overridable so the check script does not have to wait out the real ceiling. */
  attemptTimeoutMs?: number;
}

/** A fresh `run_id` for a campaign about to be (re)started. */
export function newRunId(): string {
  return randomUUID();
}

/**
 * Thrown when the document no longer carries this run's id. A retry only claims a campaign whose
 * heartbeat looked stale, and a run stuck in one long send call looks exactly like that while still
 * being alive - without this it would wake up and keep sending, mailing the rows the retry is also
 * walking and overwriting its counters.
 */
class SupersededRun extends Error {}

/** An admin asked this run to pause or stop; seen at the check-in before the next send attempt. */
class ControlRequested extends Error {
  constructor(readonly control: EmailCampaignControl) {
    super(`Campaign ${control} requested`);
  }
}

export function startCampaign({ schedule = detach, ...args }: RunCampaignArgs): void {
  // Nothing awaits this, so an unhandled rejection here would take down the process rather than
  // fail the campaign. `runCampaign` already catches per recipient; this is the last resort.
  //
  // Every email log insert is collected here and settled (for at most `LOG_SETTLE_MS`) before the
  // scheduled work does: `after` keeps the function alive only while this promise is pending.
  const logWrites: Promise<void>[] = [];
  schedule(() =>
    runCampaign(args, logWrites)
      .catch(async (error: unknown) => {
        if (error instanceof SupersededRun) {
          console.warn(`Campaign ${args.campaignId}: run ${args.runId} was superseded by a retry`);
          return;
        }
        console.error(`Campaign ${args.campaignId} stopped unexpectedly`, error);
        await finish(args.campaignId, args.runId, "failed", describeSendError(error));
      })
      .finally(() => settleLogWrites(logWrites)),
  );
}

/**
 * Waits for the run's log inserts, but not past `LOG_SETTLE_MS`: an unreachable database would
 * otherwise hold the scheduled work open for the driver's whole server-selection timeout, out of
 * the same `maxDuration` the sends ran under. Inserts still pending after that may be lost.
 */
async function settleLogWrites(writes: Promise<void>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn("Gave up waiting for email log inserts after a campaign run");
      resolve();
    }, LOG_SETTLE_MS);
  });
  await Promise.race([Promise.allSettled(writes), deadline]);
  clearTimeout(timer);
}

const LOG_SETTLE_MS = 10_000;

async function runCampaign({
  campaignId,
  message,
  targets,
  config,
  initialSent,
  initialFailed,
  initialMalformed = 0,
  runId,
  attemptTimeoutMs = SEND_ATTEMPT_TIMEOUT_MS,
}: Omit<RunCampaignArgs, "schedule">, logWrites: Promise<void>[]): Promise<void> {
  const collection = getCollection(COLLECTIONS.emailCampaigns);
  const owned = { _id: toObjectId(campaignId), run_id: runId };

  const write = async (update: Document) => {
    const result = await collection.updateOne(owned, { $set: update });
    if (result.matchedCount === 0) throw new SupersededRun();
  };

  // Runs before every send attempt: the heartbeat, the ownership check, and the one place a pause
  // or stop is picked up. Checking here rather than mid-send is what lets the message in flight
  // finish and be recorded, so nothing is left `pending` that was actually delivered.
  const checkIn = async () => {
    const doc = await collection.findOneAndUpdate(
      owned,
      { $set: { updated_at: currentTimestampMs() } },
      { projection: { control: 1 } },
    );
    if (!doc) throw new SupersededRun();
    if (doc.control === "pause" || doc.control === "stop") {
      throw new ControlRequested(doc.control);
    }
  };
  const year = new Date().getFullYear();

  // Counted here and written as absolute values rather than `$inc`ed. This loop is the only writer
  // of the document while it runs, so there is nothing to race with, and it keeps the counters
  // consistent with the per-recipient rows even if one update is retried.
  let sent = initialSent;
  let failed = initialFailed;
  let malformed = initialMalformed;

  try {
    await sendAll();
  } catch (error) {
    if (!(error instanceof ControlRequested)) throw error;
    // Rows not reached stay `pending`: Resume sends exactly those, and for a stopped campaign they
    // are what Retry would offer.
    const now = currentTimestampMs();
    await write({
      status: error.control === "pause" ? "paused" : "stopped",
      control: null,
      finished_at: error.control === "stop" ? now : null,
      updated_at: now,
    });
    return;
  }

  // A run where every single recipient failed is a configuration problem, not a campaign that went
  // out with some bounces, and the history table should not show it as completed.
  await finish(campaignId, runId, sent === 0 ? "failed" : "completed", null);

  async function sendAll() {
    for (const [position, target] of targets.entries()) {
      const { index } = target;

      // Rendered per recipient because the greeting is baked into the body; everything else about
      // the document is identical between them.
      const html = renderEmailHtml({
        appName: config.appName,
        name: target.name,
        subject: message.subject,
        body: message.body,
        template: message.template,
        year,
        supportEmail: config.replyTo,
      });

      // Before Resend: a malformed address can only be refused or bounce, spending quota and the
      // domain's reputation. New campaigns never list one (`email-recipients.ts` leaves them out),
      // but a campaign written before that, retried or resumed, still can. Failed at once with no
      // attempt, no retry and no pacing wait, since no request was made.
      if (isMalformedEmail(target.email)) {
        failed += 1;
        malformed += 1;
        const update: Document = {
          [`recipients.${index}.status`]: "failed",
          [`recipients.${index}.error`]: MALFORMED_RECIPIENT_ERROR,
          [`recipients.${index}.attempts`]: 0,
          failed_count: failed,
          malformed_count: malformed,
          updated_at: currentTimestampMs(),
        };
        // Logged only once the row is written: unlike a send, nothing happened that a superseded
        // run must still record, and the run that superseded it settles the row and logs it.
        await write(update);
        logWrites.push(
          recordEmail({
            config,
            toEmail: target.email,
            toName: target.name,
            subject: message.subject,
            html,
            emailType: message.template,
            source: "campaign",
            error: new Error(MALFORMED_RECIPIENT_ERROR),
            campaignId,
          }),
        );
        continue;
      }

      const outcome = await sendWithRetry(
        (signal) =>
          sendEmail({
            config,
            toEmail: target.email,
            subject: message.subject,
            html,
            // One key per campaign row, the same across attempts, runs and Retry: a send whose
            // answer was lost (a timeout after Resend accepted it) is replayed, not sent twice.
            idempotencyKey: `campaign/${campaignId}/${index}`,
            signal,
          }),
        checkIn,
        attemptTimeoutMs,
      );

      // The campaign document first: it is the authority on who a campaign reached, and a run cut
      // off between the two writes must not leave a delivered recipient pending for Retry to mail
      // again. The log row follows even when that write finds the run superseded, since the send
      // still happened. One row per recipient for the final outcome, not per attempt: the retries
      // already show on the campaign's delivery row. Not awaited: the run's 300s budget is for
      // sending, and `startCampaign` settles every collected write before the work ends.
      const logOutcome = () => {
        // A replay delivered nothing. When an earlier run already logged this recipient as sent
        // (it was superseded after the send), a second row would count one email twice. A replay
        // with no such row (a lost answer earlier in this run) is the only record, so it is kept.
        // A changed-body replay delivered an earlier attempt, sent before the envelope or content
        // changed: its row copies that attempt's, so the log does not claim today's sender.
        if (outcome.ok && outcome.replayed) {
          const replayed = outcome.replayed;
          logWrites.push(
            hasSentCampaignEmail(campaignId, target.email).then(async (logged) => {
              if (logged) return;
              if (replayed === "changed" && (await recordReplayFromEarlier(campaignId, target.email))) return;
              await recordSent();
            }),
          );
          return;
        }
        logWrites.push(recordSent());
      };
      const recordSent = () =>
        recordEmail({
          config,
          toEmail: target.email,
          toName: target.name,
          subject: message.subject,
          html,
          emailType: message.template,
          source: "campaign",
          error: outcome.ok ? null : (outcome.error ?? new Error("The send failed")),
          campaignId,
        });

      if (outcome.ok) {
        sent += 1;

        // Typed as `Document` so the driver's `MatchKeysAndValues` sees an index signature: a
        // literal mixing dotted recipient paths with plain fields does not satisfy it.
        const update: Document = {
          [`recipients.${index}.status`]: "sent",
          [`recipients.${index}.error`]: null,
          [`recipients.${index}.sent_at`]: currentTimestampMs(),
          [`recipients.${index}.attempts`]: outcome.attempts,
          sent_count: sent,
          updated_at: currentTimestampMs(),
        };
        await write(update).finally(logOutcome);
      } else {
        failed += 1;

        const update: Document = {
          [`recipients.${index}.status`]: "failed",
          [`recipients.${index}.error`]: describeSendError(outcome.error),
          [`recipients.${index}.attempts`]: outcome.attempts,
          failed_count: failed,
          updated_at: currentTimestampMs(),
        };
        await write(update).finally(logOutcome);
      }

      // Paces the run under the provider's rate limit, the same way the Python sender's `sleep(1)`
      // does. Skipped after the last recipient so a one-off send does not sit idle for a second.
      if (position < targets.length - 1) {
        await sleep(config.delayMs);
      }
    }
  }
}

type SendOutcome =
  | { ok: true; attempts: number; replayed: SendResult["replayed"] }
  | { ok: false; attempts: number; error: unknown };

/**
 * Retries only what `isTransientSendError` says could succeed on a second try. A validation error
 * or a bad key is recorded on the first attempt: repeating it would only slow the run down and
 * hit the provider with the same refused message.
 *
 * `heartbeat` runs before every attempt, the first included, and doubles as the ownership check.
 * Checking only when a result is written would let a superseded run send its next recipient first -
 * a recipient the retry that superseded it is about to send to as well. It also keeps the heartbeat
 * fresh across backoffs and up to three request timeouts, which would otherwise outlast the
 * interrupted threshold and make a healthy run look dead.
 */
async function sendWithRetry(
  send: (signal: AbortSignal) => Promise<SendResult>,
  heartbeat: () => Promise<unknown>,
  timeoutMs: number,
): Promise<SendOutcome> {
  for (let attempt = 1; ; attempt += 1) {
    if (attempt > 1) {
      await sleep(RETRY_BACKOFF_MS[attempt - 2] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1]);
    }
    // A failed heartbeat write is not worth failing the recipient over. Being superseded, or asked
    // to pause or stop, must end the run before it sends again.
    await heartbeat().catch((heartbeatError: unknown) => {
      if (heartbeatError instanceof SupersededRun || heartbeatError instanceof ControlRequested) {
        throw heartbeatError;
      }
    });
    try {
      const { replayed } = await withTimeout(send, timeoutMs);
      return { ok: true, attempts: attempt, replayed };
    } catch (error) {
      if (attempt >= SEND_MAX_ATTEMPTS || !isTransientSendError(error)) {
        return { ok: false, attempts: attempt, error };
      }
    }
  }
}

/**
 * Aborts the attempt after `timeoutMs`. The abort ends the request itself rather than leaving it
 * running behind a rejected race, and it reads as a timeout, which `isTransientSendError` retries
 * (the idempotency key makes that safe) and `describeSendError` words as such. Raced as well, so
 * a send that ignored the signal still cannot hold the run.
 */
async function withTimeout(
  send: (signal: AbortSignal) => Promise<SendResult>,
  timeoutMs: number,
): Promise<SendResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new EmailSendError(`The send timed out after ${timeoutMs}ms`, null, "timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([send(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function finish(
  campaignId: string,
  runId: string,
  status: "completed" | "failed",
  error: string | null,
): Promise<void> {
  try {
    await getCollection(COLLECTIONS.emailCampaigns).updateOne(
      { _id: toObjectId(campaignId), run_id: runId },
      {
        $set: {
          status,
          // A pause or stop that arrived after the last check-in has nothing left to act on.
          control: null,
          error,
          finished_at: currentTimestampMs(),
          updated_at: currentTimestampMs(),
        },
      },
    );
  } catch (writeError) {
    console.error(`Could not close out campaign ${campaignId}`, writeError);
  }
}
