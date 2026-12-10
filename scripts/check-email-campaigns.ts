/**
 * Drives the campaign runner and `campaign-control.ts` against a fake Resend API and a real
 * MongoDB. Covers the runner's automatic retry of transient failures (and not of permanent ones),
 * the idempotent replay of a retry whose first answer was lost, the manual retry of a finished,
 * stopped, or interrupted campaign, a run superseded by a retry, and pause, resume and stop -
 * throughout, that a row already sent is never sent again.
 *
 * Needs a reachable MongoDB (`MONGO_URL`, default `mongodb://127.0.0.1:27017`). It always works in
 * its own database, whatever `MONGO_DB` says, and drops that database when it finishes. Takes about
 * 50 seconds, most of it the real retry backoff and send pacing. Run with
 * `pnpm check:email-campaigns`.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

import { COLLECTIONS, currentTimestampMs, getCollection, getDb, toObjectId } from "../src/server/db";
import {
  pauseCampaign,
  resumeCampaign,
  retryCampaign,
  stopCampaign,
} from "../src/server/email/campaign-control";
import { isMalformedEmail } from "../src/lib/email/address";
import { campaignUnsentCount, canRetryCampaign } from "../src/lib/schemas/email";
import { MALFORMED_RECIPIENT_ERROR, newRunId, startCampaign } from "../src/server/email/campaign-runner";
import {
  countMailableUsers,
  dedupeByEmail,
  getAllMailableUsers,
  getMailableUsersByIds,
  searchMailableUsers,
} from "../src/server/queries/email-recipients";
import {
  type EmailConfig,
  EmailSendError,
  describeSendError,
  isTransientSendError,
  sendEmail,
  verifyTransport,
} from "../src/server/email/transport";

// ---- fake Resend API --------------------------------------------------------------------------
// Each address maps to a list of replies consumed one per attempt; the last one repeats.
// 200 delivers. 0 never answers, which is how a stalled API looks to the client. -1 delivers and
// then never answers: the response lost after Resend accepted the message. Any other number is
// that HTTP error. An idempotency key that already succeeded is replayed without delivering again,
// as Resend does.
const API_KEY = "selftest";
const RESTRICTED_KEY = "selftest-restricted";
const INACTIVE_KEY = "selftest-inactive";
const script = new Map<string, number[]>();
const sendAttempts = new Map<string, number>();
const delivered = new Map<string, number>();
// Each successful key, with the body it succeeded with: Resend refuses the same key with another body.
const replyTos = new Set<string>();
const replyToByAddr = new Map<string, string>();
const succeededKeys = new Map<string, string>();
const inFlightKeys = new Set<string>();

function nextReply(addr: string): number {
  const n = sendAttempts.get(addr) ?? 0;
  sendAttempts.set(addr, n + 1);
  const plan = script.get(addr) ?? [200];
  return plan[Math.min(n, plan.length - 1)]!;
}

const ERROR_NAMES: Record<number, string> = {
  422: "validation_error",
  429: "rate_limit_exceeded",
  500: "internal_server_error",
};

const NO_VALID_ADDRESS_LEFT_TEXT = "The recipients not yet reached have no valid email address";

// Every request that reached the fake API, sends and key checks alike.
let apiRequests = 0;

const server = http.createServer((req, res) => {
  apiRequests += 1;
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const fail = (status: number, name: string, message: string) =>
    reply(status, { statusCode: status, name, message });

  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const auth = req.headers.authorization ?? "";
    if (auth === `Bearer ${INACTIVE_KEY}`) {
      return fail(403, "restricted_api_key", "API key is not active");
    }
    if (auth !== `Bearer ${API_KEY}` && auth !== `Bearer ${RESTRICTED_KEY}`) {
      return fail(403, "invalid_api_key", "API key is invalid");
    }
    if (req.method === "GET" && req.url === "/domains") {
      if (auth === `Bearer ${RESTRICTED_KEY}`) {
        return fail(401, "restricted_api_key", "This API key is restricted to only send emails");
      }
      return reply(200, { data: [] });
    }
    if (req.method !== "POST" || req.url !== "/emails") return fail(404, "not_found", "Not found");

    const body = JSON.parse(raw) as { to: string[]; from: string; subject: string; html: string; reply_to?: string[] };
    const addr = body.to[0] ?? "";
    replyTos.add(JSON.stringify(body.reply_to ?? null));
    replyToByAddr.set(addr, JSON.stringify(body.reply_to ?? null));
    const key = req.headers["idempotency-key"];
    const idemKey = typeof key === "string" ? key : null;
    if (idemKey && succeededKeys.has(idemKey)) {
      sendAttempts.set(addr, (sendAttempts.get(addr) ?? 0) + 1);
      if (succeededKeys.get(idemKey) !== raw) {
        return fail(409, "invalid_idempotent_request", "Same idempotency key used with a different request payload");
      }
      res.setHeader("idempotent-replayed", "true");
      return reply(200, { id: `replayed-${idemKey}` });
    }
    if (idemKey && inFlightKeys.has(idemKey)) {
      return fail(409, "concurrent_idempotent_requests", "Same idempotency key used while original request is still in progress");
    }

    const code = nextReply(addr);
    if (code === 200 || code === -1) {
      delivered.set(addr, (delivered.get(addr) ?? 0) + 1);
      if (idemKey) succeededKeys.set(idemKey, raw);
      if (code === 200) return reply(200, { id: `email-${addr}` });
      return; // accepted, but the answer never comes
    }
    if (code === 0) {
      if (idemKey) {
        inFlightKeys.add(idemKey);
        req.socket.on("close", () => inFlightKeys.delete(idemKey));
      }
      return;
    }
    fail(code, ERROR_NAMES[code] ?? `http_${code}`, code === 422 ? "Invalid `to` field" : "try again later");
  });
});

// ---- helpers ----------------------------------------------------------------------------------
let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
}

const collection = () => getCollection(COLLECTIONS.emailCampaigns);

async function insertCampaign(
  recipients: { email: string; status?: string; sent?: boolean }[],
  extra: Record<string, unknown> = {},
): Promise<string> {
  const now = currentTimestampMs();
  const rows = recipients.map((r) => ({
    email: r.email,
    name: r.email.split("@")[0],
    user_id: null,
    status: r.status ?? "pending",
    error: r.status === "failed" ? "earlier failure" : null,
    sent_at: r.status === "sent" ? now : null,
    attempts: r.status && r.status !== "pending" ? 1 : 0,
  }));
  const result = await collection().insertOne({
    audience: "selected",
    subject: "Selftest",
    body: "<p>hi</p>",
    template: "info",
    status: "sending",
    total: rows.length,
    sent_count: rows.filter((r) => r.status === "sent").length,
    failed_count: rows.filter((r) => r.status === "failed").length,
    from_email: "noreply@example.test",
    from_name: "Selftest",
    finished_at: null,
    error: null,
    retry_count: 0,
    recipients: rows,
    created_at: now,
    updated_at: now,
    ...extra,
  });
  return result.insertedId.toHexString();
}

async function waitDone(id: string) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const doc = await collection().findOne({ _id: toObjectId(id) });
    if (doc && doc.status !== "sending") return doc;
    if (Date.now() > deadline) throw new Error(`campaign ${id} never finished`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const rowsOf = (doc: Record<string, unknown>) =>
  (doc.recipients as { email: string; status: string; attempts: number; error: string | null }[]).map(
    (r) => `${r.email.split("@")[0]}:${r.status}:${r.attempts}`,
  );

// Set before anything reads them: `getDb` resolves the name per call, and this script drops it.
process.env.MONGO_URL ??= "mongodb://127.0.0.1:27017";
process.env.MONGO_DB = "pia_email_campaigns_check";
process.env.ADMIN_MONGO_DB = "pia_email_campaigns_check_admin";

// ---- run --------------------------------------------------------------------------------------
async function main() {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const config: EmailConfig = {
    apiKey: API_KEY,
    apiUrl: `http://127.0.0.1:${port}`,
    fromAddress: "noreply@example.test",
    fromName: "Selftest",
    replyTo: "support@example.test",
    appName: "Selftest",
    delayMs: 50,
    testAddress: "",
  };

  console.log("\n== 1. automatic retry inside a run ==");
  script.set("ok@t.test", [200]);
  script.set("flaky@t.test", [429, 500, 200]);
  script.set("bounce@t.test", [422]);
  script.set("down@t.test", [500]);
  const emails = ["ok@t.test", "flaky@t.test", "bounce@t.test", "down@t.test"];
  const runId = newRunId();
  const id = await insertCampaign(emails.map((email) => ({ email })), { run_id: runId });
  const started = Date.now();
  startCampaign({
    campaignId: id,
    message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
    targets: emails.map((email, index) => ({ index, email, name: email.split("@")[0]! })),
    config,
    initialSent: 0,
    initialFailed: 0,
    runId,
  });
  let doc = await waitDone(id);
  console.log(`   (run took ${((Date.now() - started) / 1000).toFixed(1)}s)`);
  check("rows (name:status:attempts)", rowsOf(doc), [
    "ok:sent:1",
    "flaky:sent:3",
    "bounce:failed:1",
    "down:failed:3",
  ]);
  check("counters", [doc.status, doc.sent_count, doc.failed_count], ["completed", 2, 2]);
  check("send attempts seen by the API", emails.map((e) => sendAttempts.get(e)), [1, 3, 1, 3]);

  // One email log row per recipient with the final outcome, not one per attempt.
  const logRows = async (campaignId: string) =>
    (
      await getDb()
        .collection("email_logs")
        .find({ campaign_id: toObjectId(campaignId) })
        .sort({ created_at: 1, _id: 1 })
        .toArray()
    ).map((row) => `${String(row.to_email).split("@")[0]}:${row.status}:${row.source}`);
  // The campaign reads completed before its last log insert has landed: the run settles those
  // after `finish`, so wait for the count rather than read once.
  const waitForLogRows = async (campaignId: string, count: number) => {
    for (let tries = 0; tries < 50; tries += 1) {
      const rows = await logRows(campaignId);
      if (rows.length >= count) return rows;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return logRows(campaignId);
  };
  check("email log rows", await waitForLogRows(id, 4), [
    "ok:sent:campaign",
    "flaky:sent:campaign",
    "bounce:failed:campaign",
    "down:failed:campaign",
  ]);

  console.log("\n== 2. manual retry of the failed rows ==");
  script.set("bounce@t.test", [200]);
  script.set("down@t.test", [200]);
  sendAttempts.clear();
  // The campaign recorded another Reply-To than the setting now: a Retry sends with the current one
  // (a refused sender must be fixable with a setting) and records it.
  await collection().updateOne({ _id: toObjectId(id) }, { $set: { reply_to: "stored@example.test" } });
  const [a, b] = await Promise.all([retryCampaign(id, config), retryCampaign(id, config)]);
  check("exactly one of two concurrent retries claims the run", [a.ok, b.ok].filter(Boolean).length, 1);
  const loser = a.ok ? b : a;
  console.log(`   loser said: ${loser.ok ? "-" : loser.error}`);
  const winner = a.ok ? a : b;
  check(
    "retry starts from resumed counters",
    winner.ok ? [winner.data.sent_count, winner.data.failed_count] : null,
    [2, 0],
  );
  doc = await waitDone(id);
  check("rows after retry", rowsOf(doc), ["ok:sent:1", "flaky:sent:3", "bounce:sent:1", "down:sent:1"]);
  check("counters after retry", [doc.status, doc.sent_count, doc.failed_count, doc.retry_count], [
    "completed",
    4,
    0,
    1,
  ]);
  check("already-sent rows were not re-sent", [sendAttempts.get("ok@t.test") ?? 0, sendAttempts.get("flaky@t.test") ?? 0], [0, 0]);
  check("deliveries per address overall", emails.map((e) => delivered.get(e) ?? 0), [1, 1, 1, 1]);
  check("email log adds a row per retried recipient", await waitForLogRows(id, 6), [
    "ok:sent:campaign",
    "flaky:sent:campaign",
    "bounce:failed:campaign",
    "down:failed:campaign",
    "bounce:sent:campaign",
    "down:sent:campaign",
  ]);

  check(
    "a retry sends with the current Reply-To",
    ["bounce@t.test", "down@t.test"].map((e) => replyToByAddr.get(e)),
    [JSON.stringify(["support@example.test"]), JSON.stringify(["support@example.test"])],
  );
  check(
    "and records it on the campaign",
    (await collection().findOne({ _id: toObjectId(id) }))?.reply_to,
    "support@example.test",
  );

  const again = await retryCampaign(id, config);
  check("retry on a fully sent campaign is refused", again.ok ? "ok" : again.error, "Every recipient of this campaign was already reached");

  console.log("\n== 3. interrupted run ==");
  sendAttempts.clear();
  const stale = currentTimestampMs() - 10 * 60_000;
  const intId = await insertCampaign(
    [
      { email: "was-sent@t.test", status: "sent" },
      { email: "never-reached@t.test", status: "pending" },
      { email: "had-failed@t.test", status: "failed" },
    ],
    { updated_at: stale },
  );
  const intRetry = await retryCampaign(intId, config);
  check("retry of an interrupted run is accepted", intRetry.ok, true);
  doc = await waitDone(intId);
  check("rows", rowsOf(doc), ["was-sent:sent:1", "never-reached:sent:1", "had-failed:sent:1"]);
  check("counters", [doc.status, doc.sent_count, doc.failed_count], ["completed", 3, 0]);
  check("sent row untouched", sendAttempts.get("was-sent@t.test") ?? 0, 0);

  console.log("\n== 4. live run is refused ==");
  const liveId = await insertCampaign([{ email: "x@t.test", status: "failed" }, { email: "y@t.test" }]);
  const liveRetry = await retryCampaign(liveId, config);
  check("retry while still sending is refused", liveRetry.ok ? "ok" : liveRetry.error, "This campaign is still sending");

  console.log("\n== 5. a run superseded by a retry stops ==");
  const oldRun = newRunId();
  const slow = ["s1@t.test", "s2@t.test", "s3@t.test"];
  const supId = await insertCampaign(slow.map((email) => ({ email })), { run_id: oldRun });
  startCampaign({
    campaignId: supId,
    message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
    targets: slow.map((email, index) => ({ index, email, name: email.split("@")[0]! })),
    config: { ...config, delayMs: 1500 },
    initialSent: 0,
    initialFailed: 0,
    runId: oldRun,
  });
  // Wait for the first send, then take the campaign over the way a retry claim does.
  for (let i = 0; i < 40 && !delivered.get("s1@t.test"); i += 1) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await collection().updateOne({ _id: toObjectId(supId) }, { $set: { run_id: newRunId() } });
  await new Promise((r) => setTimeout(r, 4000));
  doc = (await collection().findOne({ _id: toObjectId(supId) }))!;
  check(
    "old run sent nothing after losing the campaign",
    slow.map((e) => delivered.get(e) ?? 0),
    [1, 0, 0],
  );
  check("old run did not close the campaign out", doc.status, "sending");

  // Paced slowly enough that a pause or stop always lands with recipients still to go.
  const paced = { ...config, delayMs: 700 };
  const statuses = (doc: Record<string, unknown>) =>
    (doc.recipients as { status: string }[]).map((r) => r.status);
  const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (id: string, status: string) => {
    for (let i = 0; i < 200; i += 1) {
      const current = await collection().findOne({ _id: toObjectId(id) });
      if (current?.status === status) return current;
      await sleepMs(100);
    }
    throw new Error(`campaign ${id} never reached ${status}`);
  };
  const startFresh = async (emails: string[]) => {
    const run = newRunId();
    const campaignId = await insertCampaign(emails.map((email) => ({ email })), { run_id: run });
    startCampaign({
      campaignId,
      message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
      targets: emails.map((email, index) => ({ index, email, name: email.split("@")[0]! })),
      config: paced,
      initialSent: 0,
      initialFailed: 0,
      runId: run,
    });
    // Let the first recipient go out before anyone touches the controls.
    for (let i = 0; i < 60 && !delivered.get(emails[0]!); i += 1) await sleepMs(50);
    return campaignId;
  };

  console.log("\n== 6. pause, then resume ==");
  const pauseEmails = ["p1@t.test", "p2@t.test", "p3@t.test", "p4@t.test"];
  const pauseId = await startFresh(pauseEmails);
  const pauseReq = await pauseCampaign(pauseId, paced);
  check("pause is accepted as a request", pauseReq.ok ? [pauseReq.data.status, pauseReq.data.control] : pauseReq.error, ["sending", "pause"]);
  const pauseAgain = await pauseCampaign(pauseId, paced);
  check("a second pause is refused", pauseAgain.ok ? "ok" : pauseAgain.error, "This campaign is already pausing");
  doc = await waitFor(pauseId, "paused");
  const sentAtPause = pauseEmails.filter((e) => delivered.get(e)).length;
  check("loop acknowledged: paused, request cleared", [doc.status, doc.control ?? null], ["paused", null]);
  check("stopped short of the end", sentAtPause > 0 && sentAtPause < pauseEmails.length, true);
  check("rows match deliveries", statuses(doc).filter((x) => x === "sent").length, sentAtPause);
  await sleepMs(1500);
  check("nothing sent while paused", pauseEmails.filter((e) => delivered.get(e)).length, sentAtPause);
  const retryWhilePaused = await retryCampaign(pauseId, paced);
  check("retry is refused while paused", retryWhilePaused.ok ? "ok" : retryWhilePaused.error, "This campaign is paused. Resume it instead.");
  const resumed = await resumeCampaign(pauseId, paced);
  check("resume starts a run", resumed.ok ? resumed.data.status : resumed.error, "sending");
  doc = await waitDone(pauseId);
  check("resume finished the campaign", [doc.status, doc.sent_count, doc.failed_count], ["completed", 4, 0]);
  check("each recipient got exactly one email", pauseEmails.map((e) => delivered.get(e) ?? 0), [1, 1, 1, 1]);

  console.log("\n== 7. stop a live run, then retry the rest ==");
  const stopEmails = ["x1@t.test", "x2@t.test", "x3@t.test", "x4@t.test"];
  const stopId = await startFresh(stopEmails);
  const stopReq = await stopCampaign(stopId, paced);
  check("stop is accepted as a request", stopReq.ok ? stopReq.data.control : stopReq.error, "stop");
  const pauseAfterStop = await pauseCampaign(stopId, paced);
  check("a pause cannot overwrite a stop", pauseAfterStop.ok ? "ok" : pauseAfterStop.error, "This campaign is already stopping");
  doc = await waitFor(stopId, "stopped");
  const sentAtStop = stopEmails.filter((e) => delivered.get(e)).length;
  check("loop acknowledged: stopped with a finish time", [doc.status, doc.control ?? null, typeof doc.finished_at], ["stopped", null, "number"]);
  check("stopped short of the end", sentAtStop > 0 && sentAtStop < stopEmails.length, true);
  await sleepMs(1500);
  check("nothing sent after stopping", stopEmails.filter((e) => delivered.get(e)).length, sentAtStop);
  const resumeStopped = await resumeCampaign(stopId, paced);
  check("a stopped campaign cannot be resumed", resumeStopped.ok ? "ok" : resumeStopped.error, "Only a paused campaign can be resumed");
  const retryStopped = await retryCampaign(stopId, paced);
  check("retry of a stopped campaign is accepted", retryStopped.ok, true);
  doc = await waitDone(stopId);
  check("retry sent the rest", [doc.status, doc.sent_count], ["completed", 4]);
  check("each recipient got exactly one email", stopEmails.map((e) => delivered.get(e) ?? 0), [1, 1, 1, 1]);

  console.log("\n== 8. stop a paused campaign ==");
  const pausedStopEmails = ["ps1@t.test", "ps2@t.test", "ps3@t.test"];
  const pausedStopId = await startFresh(pausedStopEmails);
  await pauseCampaign(pausedStopId, paced);
  await waitFor(pausedStopId, "paused");
  const stopPaused = await stopCampaign(pausedStopId, paced);
  check("stopping a paused campaign closes it at once", stopPaused.ok ? stopPaused.data.status : stopPaused.error, "stopped");

  console.log("\n== 9. stop an interrupted campaign ==");
  const deadId = await insertCampaign([{ email: "d1@t.test", status: "sent" }, { email: "d2@t.test" }], {
    updated_at: currentTimestampMs() - 10 * 60_000,
    run_id: newRunId(),
  });
  const pauseDead = await pauseCampaign(deadId, paced);
  check("an interrupted run cannot be paused", pauseDead.ok ? "ok" : pauseDead.error, "This run is no longer running. Stop it or retry it instead.");
  const stopDead = await stopCampaign(deadId, paced);
  check("stopping an interrupted run closes it out", stopDead.ok ? [stopDead.data.status, stopDead.data.interrupted] : stopDead.error, ["stopped", false]);

  console.log("\n== 10. a stalled send times out and is retried ==");
  script.set("stall@t.test", [0, 200]);
  script.set("lost-answer@t.test", [-1, 200]);
  sendAttempts.clear();
  const stallRun = newRunId();
  const stallEmails = ["stall@t.test", "lost-answer@t.test", "after-stall@t.test"];
  const stallId = await insertCampaign(stallEmails.map((email) => ({ email })), { run_id: stallRun });
  startCampaign({
    campaignId: stallId,
    message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
    targets: stallEmails.map((email, index) => ({ index, email, name: email.split("@")[0]! })),
    config,
    initialSent: 0,
    initialFailed: 0,
    runId: stallRun,
    attemptTimeoutMs: 1000,
  });
  doc = await waitDone(stallId);
  check("rows", rowsOf(doc), ["stall:sent:2", "lost-answer:sent:2", "after-stall:sent:1"]);
  check("a retry after a lost answer is replayed, not sent twice", stallEmails.map((e) => delivered.get(e) ?? 0), [1, 1, 1]);
  const stallLog = async () => (await waitForLogRows(stallId, 3)).slice().sort();
  check(
    "a lost answer replayed within the run still gets its one log row",
    await stallLog(),
    ["after-stall:sent:campaign", "lost-answer:sent:campaign", "stall:sent:campaign"],
  );
  // The same rows sent again by a later run, as when a run is superseded after its sends went
  // out: Resend replays every one, and the log already has them, so no row is added.
  const againRun = newRunId();
  await collection().updateOne(
    { _id: toObjectId(stallId) },
    {
      $set: {
        status: "sending",
        run_id: againRun,
        ...Object.fromEntries(stallEmails.map((_, index) => [`recipients.${index}.status`, "pending"])),
      },
    },
  );
  startCampaign({
    campaignId: stallId,
    message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
    targets: stallEmails.map((email, index) => ({ index, email, name: email.split("@")[0]! })),
    config,
    initialSent: 0,
    initialFailed: 0,
    runId: againRun,
    attemptTimeoutMs: 1000,
  });
  await waitDone(stallId);
  await new Promise((resolve) => setTimeout(resolve, 500));
  check("a later run's replays deliver nothing", stallEmails.map((e) => delivered.get(e) ?? 0), [1, 1, 1]);
  check("and add no second log row", (await logRows(stallId)).length, 3);

  // An earlier run's send went out as another sender, its answer was lost and it was logged
  // failed; the envelope changed before the Retry, so Resend answers the changed-body 409. The
  // recipient got the earlier email, and the log row says so rather than naming today's sender.
  const replayRun = newRunId();
  const replayId = await insertCampaign([{ email: "earlier@t.test" }], { run_id: replayRun });
  succeededKeys.set(`campaign/${replayId}/0`, JSON.stringify({ earlier: true }));
  await getDb().collection("email_logs").insertOne({
    from_email: "earlier-sender@example.test",
    from_name: "Earlier",
    to_email: "earlier@t.test",
    to_name: "earlier",
    subject: "Selftest",
    email_type: "info",
    content: "<p>earlier</p>",
    content_length: 14,
    content_truncated: false,
    status: "failed",
    error: "Resend did not answer in time",
    source: "campaign",
    campaign_id: toObjectId(replayId),
    created_at: currentTimestampMs() - 60_000,
    updated_at: currentTimestampMs() - 60_000,
  });
  startCampaign({
    campaignId: replayId,
    message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
    targets: [{ index: 0, email: "earlier@t.test", name: "earlier" }],
    config,
    initialSent: 0,
    initialFailed: 0,
    runId: replayRun,
    attemptTimeoutMs: 1000,
  });
  check("a changed-body replay counts as sent", rowsOf(await waitDone(replayId)), ["earlier:sent:1"]);
  const replayRows = (await waitForLogRows(replayId, 2).then(() =>
    getDb().collection("email_logs").find({ campaign_id: toObjectId(replayId) }).sort({ created_at: 1 }).toArray()
  )).map((row) => [row.status, row.from_email, row.content]);
  check("and its log row names the sender and content that went out", replayRows, [
    ["failed", "earlier-sender@example.test", "<p>earlier</p>"],
    ["sent", "earlier-sender@example.test", "<p>earlier</p>"],
  ]);

  // The latest earlier row is a refusal: Resend answered it, so it is not the accepted attempt and
  // is not copied; the replay is logged with this run's envelope.
  const refusedRun = newRunId();
  const refusedId = await insertCampaign([{ email: "refused-before@t.test" }], { run_id: refusedRun });
  succeededKeys.set(`campaign/${refusedId}/0`, JSON.stringify({ earlier: true }));
  await getDb().collection("email_logs").insertOne({
    from_email: "refused-sender@example.test",
    from_name: "Refused",
    to_email: "refused-before@t.test",
    to_name: "refused-before",
    subject: "Selftest",
    email_type: "info",
    content: "<p>refused</p>",
    content_length: 14,
    content_truncated: false,
    status: "failed",
    error: "Resend refused the email (403 validation_error): domain not verified",
    source: "campaign",
    campaign_id: toObjectId(refusedId),
    created_at: currentTimestampMs() - 60_000,
    updated_at: currentTimestampMs() - 60_000,
  });
  startCampaign({
    campaignId: refusedId,
    message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
    targets: [{ index: 0, email: "refused-before@t.test", name: "refused-before" }],
    config,
    initialSent: 0,
    initialFailed: 0,
    runId: refusedRun,
    attemptTimeoutMs: 1000,
  });
  await waitDone(refusedId);
  const refusedRows = (await waitForLogRows(refusedId, 2).then(() =>
    getDb().collection("email_logs").find({ campaign_id: toObjectId(refusedId) }).sort({ created_at: 1 }).toArray()
  )).map((row) => [row.status, row.from_email]);
  check("a refused earlier row is not copied as the delivered one", refusedRows, [
    ["failed", "refused-sender@example.test"],
    ["sent", config.fromAddress],
  ]);

  // A row whose last attempt was a rate limit: an earlier attempt in that run may have been the one
  // accepted (a timeout before the 429), so it is copied.
  const limitedRun = newRunId();
  const limitedId = await insertCampaign([{ email: "limited@t.test" }], { run_id: limitedRun });
  succeededKeys.set(`campaign/${limitedId}/0`, JSON.stringify({ earlier: true }));
  await getDb().collection("email_logs").insertOne({
    from_email: "limited-sender@example.test",
    from_name: "Limited",
    to_email: "limited@t.test",
    to_name: "limited",
    subject: "Selftest",
    email_type: "info",
    content: "<p>limited</p>",
    content_length: 14,
    content_truncated: false,
    status: "failed",
    error: "Resend refused the email (429 rate_limit_exceeded): Too many requests",
    source: "campaign",
    campaign_id: toObjectId(limitedId),
    created_at: currentTimestampMs() - 60_000,
    updated_at: currentTimestampMs() - 60_000,
  });
  startCampaign({
    campaignId: limitedId,
    message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
    targets: [{ index: 0, email: "limited@t.test", name: "limited" }],
    config,
    initialSent: 0,
    initialFailed: 0,
    runId: limitedRun,
    attemptTimeoutMs: 1000,
  });
  await waitDone(limitedId);
  const limitedRows = (await waitForLogRows(limitedId, 2).then(() =>
    getDb().collection("email_logs").find({ campaign_id: toObjectId(limitedId) }).sort({ created_at: 1 }).toArray()
  )).map((row) => [row.status, row.from_email]);
  check("a row ending in a retryable answer is copied", limitedRows, [
    ["failed", "limited-sender@example.test"],
    ["sent", "limited-sender@example.test"],
  ]);

  console.log("\n== 11. error classification and key checks ==");
  check(
    "transient: no answer, rate limit, 5xx, idempotent request in progress",
    [
      new EmailSendError("t", null, "timeout"),
      new EmailSendError("n", null, "network"),
      new EmailSendError("r", 429, "rate_limit_exceeded"),
      new EmailSendError("s", 502, "http_502"),
      new EmailSendError("c", 409, "concurrent_idempotent_requests"),
    ].map(isTransientSendError),
    [true, true, true, true, true],
  );
  check(
    "permanent: validation, bad key, used-up quota, changed body under a key",
    [
      new EmailSendError("v", 422, "validation_error"),
      new EmailSendError("k", 403, "invalid_api_key"),
      new EmailSendError("q", 429, "daily_quota_exceeded"),
      new EmailSendError("i", 409, "invalid_idempotent_request"),
      new Error("anything else"),
    ].map(isTransientSendError),
    [false, false, false, false, false],
  );
  const keyCheck = async (apiKey: string) =>
    verifyTransport({ ...config, apiKey }).then(
      () => "ok",
      (error: unknown) => describeSendError(error),
    );
  check("a full-access key passes", await keyCheck(API_KEY), "ok");
  check("a sending-only key passes", await keyCheck(RESTRICTED_KEY), "ok");
  check(
    "a key that is no longer active is refused, though Resend calls it restricted_api_key too",
    await keyCheck(INACTIVE_KEY),
    "Resend rejected the API key (403 restricted_api_key). Check RESEND_API_KEY in .env.local.",
  );
  const changedBodyAddr = "changed-body@example.test";
  const changedBodySend = (html: string) =>
    sendEmail({ config, toEmail: changedBodyAddr, subject: "s", html, idempotencyKey: "selftest/changed-body" });
  await changedBodySend("<p>first</p>");
  check(
    "a key that already went out with another body counts as delivered, not sent twice",
    await changedBodySend("<p>second</p>").then(
      () => delivered.get(changedBodyAddr) ?? 0,
      (error: unknown) => describeSendError(error),
    ),
    1,
  );
  check(
    "a bad key is named",
    await keyCheck("wrong"),
    "Resend rejected the API key (403 invalid_api_key). Check RESEND_API_KEY in .env.local.",
  );
  check(
    "an unreachable API is a network error",
    await verifyTransport({ ...config, apiUrl: "http://127.0.0.1:1" }).then(
      () => "ok",
      (error: unknown) => (error instanceof EmailSendError ? error.code : String(error)),
    ),
    "network",
  );

  check("every send carried the configured Reply-To", [...replyTos], [JSON.stringify(["support@example.test"])]);

  console.log("\n== 12. malformed addresses are never sent ==");
  check(
    "the blacklist names each malformed shape",
    [
      "me@x.com,victim@y.com",
      "Name <me@x.com>",
      "a b@x.com",
      "me@localhost",
      "a..b@x.com",
      "me@x..com",
      "me@-x.com",
      "two@@x.com",
      "",
    ].filter((address) => !isMalformedEmail(address)),
    [],
  );
  check(
    "and passes real and merely unusual addresses",
    [
      "Me@Gmail.com",
      " a.b+tag@proton.me ",
      "bücher@bücher.de",
      "x@gmail\u3002com",
      "x@mailinator\uff0ecom",
      "me:x@x.com",
      "me@x_y.com",
    ].filter((address) => isMalformedEmail(address)),
    [],
  );
  check("a missing address is malformed", [null, undefined, 7].map(isMalformedEmail), [true, true, true]);

  // A campaign written before recipients were filtered, then retried: its malformed rows fail at
  // once without a request, and the real one still goes out.
  const malformedEmails = ["fine@t.test", "me@t.test,victim@t.test", "nobody@localhost"];
  const malformedRun = newRunId();
  const malformedId = await insertCampaign(malformedEmails.map((email) => ({ email })), { run_id: malformedRun });
  startCampaign({
    campaignId: malformedId,
    message: { subject: "Selftest", body: "<p>hi</p>", template: "info" },
    targets: malformedEmails.map((email, index) => ({ index, email, name: "x" })),
    config,
    initialSent: 0,
    initialFailed: 0,
    runId: malformedRun,
  });
  doc = await waitDone(malformedId);
  check("rows", rowsOf(doc), ["fine:sent:1", "me:failed:0", "nobody:failed:0"]);
  check(
    "the malformed rows say why",
    (doc.recipients as { error: string | null }[]).map((r) => r.error),
    [null, MALFORMED_RECIPIENT_ERROR, MALFORMED_RECIPIENT_ERROR],
  );
  check("counters", [doc.status, doc.sent_count, doc.failed_count, doc.malformed_count], ["completed", 1, 2, 2]);
  const settled = {
    status: "completed" as const,
    interrupted: false,
    total: Number(doc.total),
    sent_count: Number(doc.sent_count),
    malformed_count: Number(doc.malformed_count),
  };
  check("nothing is left to retry, so Retry is not offered", [campaignUnsentCount(settled), canRetryCampaign(settled)], [0, false]);
  check("Resend saw only the real address", malformedEmails.map((e) => sendAttempts.get(e) ?? 0), [1, 0, 0]);
  check("each still has a log row", (await waitForLogRows(malformedId, 3)).length, 3);
  const requestsBeforeRetry = apiRequests;
  const malformedRetry = await retryCampaign(malformedId, config);
  check(
    "a retry with only malformed rows left is refused before any request",
    [malformedRetry.ok ? "ok" : malformedRetry.error, apiRequests - requestsBeforeRetry],
    ["The recipients not yet reached have no valid email address", 0],
  );

  // An older campaign, from before `malformed_count`, whose malformed row Resend already refused:
  // Retry is offered once, refuses without a request, and records the row so it is not offered again.
  const legacyId = await insertCampaign(
    [{ email: "got@t.test", status: "sent" }, { email: "legacy@localhost", status: "failed" }],
    { run_id: newRunId(), status: "completed" },
  );
  const requestsBeforeLegacy = apiRequests;
  const legacyRetry = await retryCampaign(legacyId, config);
  const legacy = await collection().findOne({ _id: toObjectId(legacyId) });
  check(
    "a legacy malformed failure is recounted, not retried",
    [legacyRetry.ok ? "ok" : legacyRetry.error, legacy?.malformed_count, apiRequests - requestsBeforeLegacy],
    [NO_VALID_ADDRESS_LEFT_TEXT, 1, 0],
  );

  // An interrupted older campaign whose only unsent rows are malformed and still pending: the retry
  // settles them as failed without a single request, the key check included.
  const pendingOnlyId = await insertCampaign(
    [{ email: "done@t.test", status: "sent" }, { email: "x@localhost" }, { email: "y@t.test,z@t.test" }],
    { run_id: newRunId(), updated_at: 1 },
  );
  const requestsBeforePending = apiRequests;
  const pendingRetry = await retryCampaign(pendingOnlyId, config);
  doc = await waitDone(pendingOnlyId);
  check(
    "pending malformed rows are settled with no request",
    [pendingRetry.ok, rowsOf(doc), doc.malformed_count, apiRequests - requestsBeforePending],
    [true, ["done:sent:1", "x:failed:0", "y:failed:0"], 2, 0],
  );

  // The recipient queries leave malformed addresses out, so the count an admin confirms is the
  // number sent.
  const users = getCollection(COLLECTIONS.users);
  await users.deleteMany({});
  const inserted = await users.insertMany(
    [
      ["ann", "ann@t.test"],
      ["ann-again", " ANN@t.test "],
      ["bob", "bob@t.test"],
      ["listed", "me@t.test,victim@t.test"],
      ["nodomain", "nodomain@localhost"],
      ["dots", "a..b@t.test"],
    ].map(([username, email]) => ({ username, email, status: "active", created_at: currentTimestampMs() })),
  );
  const ids = Object.values(inserted.insertedIds).map(String);
  check("count of mailable addresses", await countMailableUsers(), 2);
  check(
    "all active users",
    dedupeByEmail(await getAllMailableUsers()).map((r) => r.username),
    ["ann", "bob"],
  );
  check("picker search", (await searchMailableUsers("")).map((r) => r.username).sort(), ["ann", "ann-again", "bob"]);
  check("picker search for a malformed address finds nothing", await searchMailableUsers("victim"), []);
  // More malformed matches than the cap, sorted ahead of the real one: the cap counts what is shown.
  await users.insertMany(
    Array.from({ length: 30 }, (_, i) => ({
      username: `aaa-bad-${String(i).padStart(2, "0")}`,
      email: `bad${i}@localhost`,
      status: "active",
      created_at: currentTimestampMs(),
    })),
  );
  check("the picker cap is not spent on malformed rows", (await searchMailableUsers("")).length, 3);
  // A group whose spellings are one malformed and one not still counts, as the send keeps one.
  await users.insertOne({ username: "case", email: "Case@t.test", status: "active", created_at: currentTimestampMs() });
  await users.insertOne({ username: "case-bad", email: "case@t.test\u0000", status: "active", created_at: currentTimestampMs() });
  // Spellings Mongo's `$trim` / `$toLower` would have kept apart from their twins.
  await users.insertOne({ username: "wide", email: "\u3000case@t.test", status: "active", created_at: currentTimestampMs() });
  await users.insertOne({ username: "acc", email: "É@t.test", status: "active", created_at: currentTimestampMs() });
  await users.insertOne({ username: "acc2", email: "é@t.test", status: "active", created_at: currentTimestampMs() });
  check("count matches the deduplicated send list", await countMailableUsers(), dedupeByEmail(await getAllMailableUsers()).length);
  check("and is the number of distinct inboxes", await countMailableUsers(), 4);
  check(
    "picked ids",
    (await getMailableUsersByIds(ids)).map((r) => r.username).sort(),
    ["ann", "ann-again", "bob"],
  );

  console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`}`);
}

main()
  .catch((error) => {
    console.error(error);
    failures += 1;
  })
  .finally(async () => {
    await getDb().dropDatabase().catch(() => undefined);
    process.exit(failures === 0 ? 0 : 1);
  });
