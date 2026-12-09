"use server";

import { MongoServerError } from "mongodb";
import { refresh } from "next/cache";
import { z } from "zod";

import { type ActionResult, failed, ok } from "@/lib/action-result";
import { canonicalEmail, isCertain, normalizeEmail } from "@/lib/canonical-email";
import { usernameProblem } from "@/lib/username-rules";
import {
  type User,
  usernameChanged,
  userPasswordSchema,
  userPatchSchema,
  userSchema,
} from "@/lib/schemas/user";
import { denyUnless } from "@/server/auth/guard";
import { COLLECTIONS, getCollection, toObjectId } from "@/server/db";
import { AppError, notFound } from "@/server/errors";
import {
  deleteById,
  deleteMany,
  findMany,
  findOne,
  insertDocument,
  updateById,
  updateByIdIf,
} from "@/server/repository";
import { hashPassword } from "@/server/password";

/**
 * Reads only the balance and the subscription, deliberately not `userSchema`. `updateUser` needs
 * both before its write so it can audit the change, but the full schema throws on any document
 * that has drifted out of it (a role or interview_config shape the model has moved past) - and
 * editing is plausibly how an admin fixes such a row. A read that requires whole-document validity
 * would make exactly that row uneditable. Failing (or finding nothing) here degrades to "write
 * without an audit row", never to a failed save - see `readPrevious`.
 */
const auditedFieldsSchema = z.object({
  credits: z.number().int(),
  subscription_expires_at: z.number().int().nullish().default(null),
  // Unknown: this read must survive a drifted email (null, a number, an object) without costing the
  // audit; it is narrowed where it is used.
  email: z.unknown(),
  username: z.unknown(),
});

type AuditedFields = z.infer<typeof auditedFieldsSchema>;

async function readPrevious(userId: string): Promise<AuditedFields | null> {
  try {
    return await findOne({
      collection: COLLECTIONS.users,
      schema: auditedFieldsSchema,
      filter: { _id: toObjectId(userId) },
    });
  } catch {
    return null;
  }
}

const expectedExpirySchema = z.number().int().nullable().optional();

/**
 * Runs `write`, and when it is refused on a mailbox that a stale claim still holds, releases the
 * claim and runs it once more. The backend's partial unique index reads the stored
 * `email_canonical`, which an account keeps after its email moves until the backend re-derives
 * it (every ten minutes or so); without this an admin putting a freed address on another user is
 * told it is taken and loses the save. Lighter than the backend's `UserCRUD.update`: a holder whose
 * corrected value collides with another claim is only suspended here, not chased down the chain and
 * restored, and the backend's canonical pass (every ten minutes or so) restores it.
 */
async function withStaleClaimRetry<T>(patch: Record<string, unknown>, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const canonical = patch.email_canonical;
    // Only a refusal by the mailbox index: a taken email is a real conflict, and releasing claims
    // for it would rewrite unrelated accounts for nothing.
    const onMailbox = error instanceof AppError && error.code === "conflict" && error.field === "email_canonical";
    if (!onMailbox || typeof canonical !== "string") throw error;
    if (!(await releaseStaleClaims(canonical))) throw error;
    return await write();
  }
}

async function releaseStaleClaims(canonical: string): Promise<boolean> {
  const users = getCollection(COLLECTIONS.users);
  let released = false;
  let holders: { _id: string; email?: unknown }[];
  try {
    holders = await findMany({
      collection: COLLECTIONS.users,
      schema: staleHolderSchema,
      filter: { email_canonical: canonical, mailbox_claim: true },
      projection: { email: 1 },
      sort: { _id: 1 },
      limit: 50,
    });
  } catch (error) {
    console.warn("Could not read stale mailbox claims:", error);
    return false;
  }
  for (const { _id, email } of holders) {
    const holder = { _id: toObjectId(_id) };
    try {
      if (typeof email !== "string") {
        // No usable address: the value goes and the claim is suspended, not dropped, as the backend
        // does, so its canonical pass restores the claim once an address is back. Matched on the
        // claim rather than on `email`, which the read converted (a Date arrives as a number).
        // Still without one at write time: a holder given its address back meanwhile keeps its claim.
        const result = await users.updateOne(
          {
            _id: holder._id,
            email: { $not: { $type: "string" } },
            email_canonical: canonical,
            mailbox_claim: true,
          },
          { $set: { mailbox_claim: false }, $unset: { email_canonical: "" } },
        );
        released ||= result.modifiedCount > 0;
        continue;
      }
      // An address this mirror may fold differently from the backend is never judged stale here:
      // rewriting a live claim would put a second account on its inbox. The backend's pass decides.
      if (!isCertain(email)) continue;
      const current = canonicalEmail(email);
      if (current === canonical) continue;
      // Matched on the claim it was read with as well, so a holder the backend's pass suspended or
      // re-derived in between is left alone.
      const unchanged = { _id: holder._id, email, email_canonical: canonical, mailbox_claim: true };
      try {
        const result = await users.updateOne(unchanged, { $set: { email_canonical: current } });
        released ||= result.modifiedCount > 0;
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== DUPLICATE_KEY) throw error;
        // Its own mailbox is claimed by another account: suspend this claim (false, outside the
        // index) as the backend does; the backend's pass restores it once the mailbox frees.
        const result = await users.updateOne(unchanged, {
          $set: { email_canonical: current, mailbox_claim: false },
        });
        released ||= result.modifiedCount > 0;
      }
    } catch (error) {
      console.warn(`Could not release the stale mailbox claim of user ${String(holder._id)}:`, error);
    }
  }
  return released;
}

const DUPLICATE_KEY = 11000;

// Narrow, so a drifted document still reads: only what the claim release and the email checks use.
const holderSchema = z.object({ _id: z.string(), email: z.string().nullish() });
// The claim release must read a holder whatever its email has drifted to: that holder is exactly the
// stale one to release, and a parse failure would leave the save refused.
const staleHolderSchema = z.object({ _id: z.string(), email: z.unknown() });

/**
 * Another account on the same inbox (`a.b+x@gmail.com` and `ab@gmail.com`), claimed or not. The
 * mailbox index only refuses a write when both sides carry a claim, so an admin edit would
 * otherwise put a second account on an inbox whenever either one is unclaimed (admin-created, or
 * registered before the check). Only an account whose stored email still reduces to that inbox
 * counts: a stale value is not an owner.
 *
 * A read before the write, like `caseVariantOwner`: two admins saving at the same moment can still
 * both pass it. Best effort by design; the backend's pass and sign-in tolerate the rare twin.
 */
async function inboxOwner(userId: string, email: string): Promise<boolean> {
  const canonical = canonicalEmail(email);
  // Candidates by stored value, then accounts with an address the backend's pass has not given a
  // value yet (it fills one within minutes). Two reads, so email-less accounts, which never get a
  // value, cannot crowd the real owner out of a shared limit. Each is judged on its current email.
  const notMe = { _id: { $ne: toObjectId(userId) } };
  const [byValue, unvalued] = await Promise.all(
    [
      { ...notMe, email_canonical: canonical },
      { ...notMe, email_canonical: null, email: { $type: "string" } },
    ].map((filter) =>
      findMany({
        collection: COLLECTIONS.users,
        schema: staleHolderSchema,
        filter,
        projection: { email: 1 },
        sort: { _id: 1 },
        limit: 200,
      }),
    ),
  );
  // A holder the backend gave this value whose address this mirror cannot judge counts as an owner.
  const owns = (h: { email?: unknown }, byStoredValue: boolean) =>
    typeof h.email === "string" &&
    (canonicalEmail(h.email) === canonical || (byStoredValue && !isCertain(h.email)));
  return byValue.some((h) => owns(h, true)) || unvalued.some((h) => owns(h, false));
}

const SAME_INBOX = "That address reaches the same inbox as another user's account";
const storedEmailSchema = z.object({ email: z.unknown(), username: z.unknown() });

// The backend's `EMAIL_CASE_INSENSITIVE`, so this check finds exactly the accounts its case-blind
// sign-in would, through the same index.
const EMAIL_CASE_INSENSITIVE = { locale: "en", strength: 2 } as const;
// Collation-equal spellings read per check: strength 2 ignores more than case.
const CASE_VARIANT_LIMIT = 10;

/**
 * Another account stored as this address in another case. The unique email index is
 * case-sensitive and an unclaimed account is outside the mailbox index, so neither refuses it, but
 * the backend signs in case-blind and would then find the wrong account for one of the two.
 */
async function caseVariantOwner(userId: string, email: string): Promise<boolean> {
  const lowered = normalizeEmail(email);
  const candidates = await findMany({
    collection: COLLECTIONS.users,
    schema: holderSchema,
    filter: { _id: { $ne: toObjectId(userId) }, email: lowered },
    projection: { email: 1 },
    sort: { _id: 1 },
    limit: CASE_VARIANT_LIMIT,
    collation: EMAIL_CASE_INSENSITIVE,
  });
  // Strength 2 also equates `ss` with the German sharp s; only a case-only match is a twin.
  // Compared as the backend's `case_variant` does, through `normalize_email`; a candidate this mirror
  // cannot normalize with certainty counts, since the collation already called it the same address.
  return candidates.some(
    (c) => typeof c.email === "string" && (normalizeEmail(c.email) === lowered || !isCertain(c.email)),
  );
}

/**
 * `expectedExpiresAt` is the end date the sheet opened with. A new end date is written only if
 * that is still the stored one, or a pass that landed meanwhile would be erased.
 */
export async function updateUser(
  userId: string,
  input: unknown,
  expectedExpiresAt?: unknown,
): Promise<ActionResult & { warning?: string }> {
  const denied = await denyUnless("users:write");
  if (denied) return denied;

  const parsed = userPatchSchema.safeParse(input);
  if (!parsed.success) {
    return failed(parsed.error.issues[0]?.message ?? "The submitted values are not valid");
  }
  const expected = expectedExpirySchema.safeParse(expectedExpiresAt);
  if (!expected.success) return failed("The submitted values are not valid");

  try {
    const previous = await readPrevious(userId);

    // `$set` replaces `interview_config` wholesale rather than merging into it, which is why the
    // edit sheet always submits all three inner fields.
    //
    // `role`, `credits` and `subscription_expires_at` are written only when the sheet sent them,
    // which it does only when the admin changed them. Backend moves all three itself, so a save
    // that changed a name must not put back the values the sheet happened to open with. Dropped
    // rather than left `undefined`, which the driver would store as null.
    const {
      role: nextRole,
      credits: nextCredits,
      subscription_expires_at: nextExpiresAt,
      ...fields
    } = parsed.data;
    const patch: Record<string, unknown> = { ...fields };
    // The sheet always submits the email, trimmed and lowercased by the schema. It goes in the main
    // write only when the admin changed it. A case or whitespace difference is normalised in a
    // separate best-effort write (a lowercase twin would make the unique index refuse it, and that
    // must not lose the rest of the save); when the stored email could not be read, the change is
    // written separately too and reported if it fails. `email_canonical` moves with it: the
    // backend's signup duplicate check reads it.
    // When the audited read failed (a drifted document), the email alone is read: deciding whether
    // the admin changed it must not depend on unrelated fields.
    let storedEmail: unknown = previous?.email;
    let storedUsername: unknown = previous?.username;
    let emailUnreadable = false;
    if (!previous) {
      try {
        const fallback = await findOne({
          collection: COLLECTIONS.users,
          schema: storedEmailSchema,
          filter: { _id: toObjectId(userId) },
          projection: { email: 1, username: 1 },
        });
        storedEmail = fallback?.email;
        storedUsername = fallback?.username;
      } catch (error) {
        // Unreadable: whether the admin changed it cannot be told, so the email is left as it is
        // rather than rewritten and checked against an address nobody asked to change.
        console.warn(`Could not read the email of user ${userId}:`, error);
        emailUnreadable = true;
      }
    }
    // The backend's username rule binds only a rename, so a legacy name over the cap stays
    // editable; an unchanged one is left out of the write rather than rewritten trimmed.
    if (usernameChanged(fields.username, storedUsername)) {
      const problem = usernameProblem(fields.username);
      if (problem) return failed(problem);
    } else {
      delete patch.username;
    }
    const stored = typeof storedEmail === "string" ? storedEmail : null;
    let emailWrite: "none" | "main" | "normalise" | "unknown" = "main";
    if (emailUnreadable) {
      emailWrite = "none";
    } else if (stored === null) {
      emailWrite = "unknown";
    } else if (stored.trim().toLowerCase() === fields.email) {
      emailWrite = stored === fields.email ? "none" : "normalise";
    }
    if (emailWrite === "main") {
      if (await caseVariantOwner(userId, fields.email)) return failed("Another user already uses that email");
      // Only a move to another inbox can add an account to one: a respelling of the inbox this
      // account is already on (a typo fixed) adds nobody, even where a legacy alias shares it.
      const movesInbox = canonicalEmail(stored ?? "") !== canonicalEmail(fields.email);
      if (movesInbox && (await inboxOwner(userId, fields.email))) return failed(SAME_INBOX);
      patch.email_canonical = canonicalEmail(fields.email);
    } else {
      delete patch.email;
    }
    if (nextRole !== undefined) patch.role = nextRole;
    if (nextCredits !== undefined) patch.credits = nextCredits;
    if (nextExpiresAt !== undefined) patch.subscription_expires_at = nextExpiresAt;
    // The plan names the pass being held, so a later hand-set date must not bring it back.
    if (nextExpiresAt === null) patch.subscription_plan = null;
    if (nextExpiresAt !== undefined && expected.data !== undefined) {
      const written = await withStaleClaimRetry(patch, () =>
        updateByIdIf(COLLECTIONS.users, userId, { subscription_expires_at: expected.data }, patch, "user"),
      );
      if (!written) {
        if (!previous) throw notFound("user");
        return failed(
          "This subscription changed while the sheet was open. Nothing was saved: reopen the user and try again.",
        );
      }
    } else {
      await withStaleClaimRetry(patch, () => updateById(COLLECTIONS.users, userId, patch, "user"));
    }

    // What the account is stored as after this save, for the audit rows: never an address that was
    // not written.
    let emailNow: string | null = emailWrite === "main" ? fields.email : stored;
    // An email the save left alone because the stored one could not be read is said, not dropped
    // under a plain "User updated".
    let emailError: string | null = emailUnreadable
      ? "Saved, but the email was not changed: the current one could not be read. Try again."
      : null;
    if (emailWrite === "normalise" || emailWrite === "unknown") {
      const emailPatch = { email: fields.email, email_canonical: canonicalEmail(fields.email) };
      try {
        if (emailWrite === "unknown" && (await caseVariantOwner(userId, fields.email))) {
          throw new AppError("conflict", "Another user already uses that email");
        }
        if (emailWrite === "unknown" && (await inboxOwner(userId, fields.email))) {
          throw new AppError("conflict", SAME_INBOX);
        }
        const write = () => updateById(COLLECTIONS.users, userId, emailPatch, "user");
        // Normalising is cosmetic, so it never rewrites another account's claim to get through.
        await (emailWrite === "unknown" ? withStaleClaimRetry(emailPatch, write) : write());
        emailNow = fields.email;
      } catch (error) {
        // Normalising is cosmetic since sign-in finds an address case-blind; a real change is not.
        // Reported after the audit rows and the refresh below: the rest of the save did land.
        if (emailWrite === "unknown") {
          emailError = `Saved, but the email was not changed: ${error instanceof AppError ? error.message : "it could not be written"}`;
        } else {
          console.warn(`Could not normalise the email of user ${userId}:`, error);
        }
      }
    }

    if (previous && nextCredits !== undefined && previous.credits !== nextCredits) {
      await recordCreditsAdjusted(userId, emailNow, previous.credits, nextCredits);
    }
    if (previous && nextExpiresAt !== undefined && previous.subscription_expires_at !== nextExpiresAt) {
      await recordSubscriptionAdjusted(userId, emailNow, previous.subscription_expires_at, nextExpiresAt);
    }
    if (emailError) {
      // A success with a warning, not a failure: the rest of the save landed, and a failure would
      // keep the sheet open on the expiry it opened with, so the next save would be refused.
      refresh();
      return { ok: true, warning: emailError };
    }
  } catch (error) {
    return failed(error instanceof AppError ? error.message : "Could not update this user");
  }

  refresh();
  return ok;
}

/**
 * Backend keeps a two-sided credit ledger - `credits_applied` for purchases, and the spend on each
 * `asr_stop` row (`credits_amount`, with `live_minutes` or `mock_minutes`; older rows are
 * `credits_consumed`) - so an admin balance edit is a third mutation source, and one that wrote no
 * trail at all until this existed. Mirrors `recordPasswordChange` below: `source` marks which side
 * wrote it, and a failure here must never fail the action, since the balance is already changed by
 * the time this runs.
 */
async function recordCreditsAdjusted(
  userId: string,
  email: string | null,
  previousBalance: number,
  newBalance: number,
): Promise<void> {
  try {
    await insertDocument(
      COLLECTIONS.auditLogs,
      {
        event_type: "credits_adjusted",
        user_id: toObjectId(userId),
        email,
        status: "success",
        ip_address: null,
        user_agent: null,
        metadata: {
          source: "admin_dashboard",
          previous_balance: previousBalance,
          new_balance: newBalance,
          credits_amount: newBalance - previousBalance,
        },
      },
      "audit log",
    );
  } catch (error) {
    console.error("Credits were adjusted, but the audit log entry could not be written", error);
  }
}

/**
 * The same trail for a hand-set subscription. Still `credits_adjusted` rather than an event type of
 * its own: backend declares the event types, and a value it does not know is the strict-enum break
 * this app guards against when reading. `credits_amount` is 0 so a sum of credit adjustments is
 * not thrown off by it.
 */
async function recordSubscriptionAdjusted(
  userId: string,
  email: string | null,
  previousExpiresAt: number | null,
  newExpiresAt: number | null,
): Promise<void> {
  try {
    await insertDocument(
      COLLECTIONS.auditLogs,
      {
        event_type: "credits_adjusted",
        user_id: toObjectId(userId),
        email,
        status: "success",
        ip_address: null,
        user_agent: null,
        metadata: {
          source: "admin_dashboard",
          credits_amount: 0,
          previous_subscription_expires_at: previousExpiresAt,
          subscription_expires_at: newExpiresAt,
        },
      },
      "audit log",
    );
  } catch (error) {
    console.error("The subscription was adjusted, but the audit log entry could not be written", error);
  }
}

/**
 * Overwrites a user's password without knowing the old one.
 *
 * `password_hash` has no field in `userSchema` on purpose (it is stripped on read so it cannot
 * reach a client), and this is the one place that writes it. The value stored is a bcrypt hash in
 * backend's own format, so the user signs in through the normal login endpoint afterwards with no
 * migration or rehash step anywhere.
 */
export async function setUserPassword(userId: string, input: unknown): Promise<ActionResult> {
  const denied = await denyUnless("users:write");
  if (denied) return denied;

  const parsed = userPasswordSchema.safeParse(input);
  if (!parsed.success) {
    return failed(parsed.error.issues[0]?.message ?? "The submitted values are not valid");
  }

  try {
    const user = await findOne({
      collection: COLLECTIONS.users,
      schema: userSchema,
      filter: { _id: toObjectId(userId) },
    });
    if (!user) throw notFound("user");

    // Hashing costs a few hundred milliseconds of CPU, so it happens after the lookup rather than
    // before it: no reason to spend that on a user another tab already deleted.
    const password_hash = await hashPassword(parsed.data.password);
    await updateById(COLLECTIONS.users, userId, { password_hash }, "user");

    // Session tokens outlive the password they were issued against, so leaving them alive would
    // make the overwrite cosmetic on every device already signed in - including whoever the
    // password is being taken away from.
    const revoked = await deleteMany(
      COLLECTIONS.sessions,
      { user_id: toObjectId(userId) },
      "session",
    );

    await recordPasswordChange(user, revoked);
  } catch (error) {
    return failed(error instanceof AppError ? error.message : "Could not set this password");
  }

  refresh();
  return ok;
}

/**
 * Backend writes a `password_change` entry whenever a user changes their own password, so an
 * overwrite done here has to leave the same trail or the audit log reads as if the password never
 * moved. `source` marks which of the two wrote it; backend's own entries carry a `device_info`
 * instead, since they have a request to read one from and this has no client to attribute.
 *
 * Never allowed to fail the action: the password is already changed by the time this runs, and
 * reporting a failure would tell the admin the opposite of what happened.
 */
async function recordPasswordChange(user: User, revokedSessions: number): Promise<void> {
  try {
    await insertDocument(
      COLLECTIONS.auditLogs,
      {
        event_type: "password_change",
        user_id: toObjectId(user._id),
        email: user.email,
        status: "success",
        ip_address: null,
        user_agent: null,
        metadata: { source: "admin_dashboard", revoked_sessions: revokedSessions },
      },
      "audit log",
    );
  } catch (error) {
    console.error("Password was set, but its audit log entry could not be written", error);
  }
}

export async function deleteUser(userId: string): Promise<ActionResult> {
  const denied = await denyUnless("users:write");
  if (denied) return denied;

  try {
    await deleteById(COLLECTIONS.users, userId, "user");
  } catch (error) {
    return failed(error instanceof AppError ? error.message : "Could not delete this user");
  }

  refresh();
  return ok;
}
