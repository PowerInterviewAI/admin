import { z } from "zod";

import { usernameProblem } from "@/lib/username-rules";
import { objectIdSchema, timestampsSchema } from "@/lib/schemas/common";
import { INTERVIEW_KINDS } from "@/lib/schemas/interview";

export const userRoleSchema = z.enum(["user", "trial_user", "admin"]);
export const userStatusSchema = z.enum(["active", "inactive"]);

export type UserRole = z.infer<typeof userRoleSchema>;
export type UserStatus = z.infer<typeof userStatusSchema>;

export const USER_ROLES = userRoleSchema.options;
export const USER_STATUSES = userStatusSchema.options;

/**
 * A user's interview setup (full name, profile/CV, context).
 *
 * Two variants with the same output type: the form schema demands all three fields, because the
 * sheet always submits all three, while the stored variant fills gaps left by documents written
 * before a field existed. Keeping the defaults out of the form schema matters to
 * `zodResolver`, which requires a schema whose input and output types are identical.
 */
const interviewConfigFields = {
  full_name: z.string(),
  profile_data: z.string(),
  context: z.string(),
};

export const interviewConfigSchema = z.object(interviewConfigFields);

const storedInterviewConfigSchema = z.object({
  full_name: interviewConfigFields.full_name.default(""),
  profile_data: interviewConfigFields.profile_data.default(""),
  context: interviewConfigFields.context.default(""),
});

export type InterviewConfig = z.infer<typeof interviewConfigSchema>;

export const EMPTY_INTERVIEW_CONFIG: InterviewConfig = {
  full_name: "",
  profile_data: "",
  context: "",
};

/**
 * `password_hash` is absent rather than masked. The old API serialized it as `null`; leaving the
 * field out of the schema strips it at parse time, so the hash cannot reach a client even by
 * accident, and the type stops advertising a field that is never populated.
 */
export const userSchema = timestampsSchema.extend({
  _id: objectIdSchema,
  username: z.string().default(""),
  email: z.string().default(""),
  role: userRoleSchema.catch("user"),
  status: userStatusSchema.catch("inactive"),
  /** Free-tier interview time left, in credits (10 a minute). Only spent while unsubscribed. */
  credits: z.number().int().default(0),
  /** When the subscription ends (unix ms); null for anyone who never had one. */
  subscription_expires_at: z.number().int().nullish().default(null),
  /** The last pass applied, for display only: whether it is active is `subscription_expires_at`. */
  subscription_plan: z.string().nullish().default(null),
  interview_config: storedInterviewConfigSchema.nullish().default(null),
});

export type User = z.infer<typeof userSchema>;

/**
 * Set when the account has a client app signed in right now, with the interview running in it if
 * any. Decided on the server against one clock per page, like a session's activity badge.
 */
export const userPresenceSchema = z.object({
  last_seen_at: z.number(),
  interview: z.object({ kind: z.enum(INTERVIEW_KINDS), started_at: z.number() }).nullable(),
  /** One per online app, newest ping first; the raw UA, labelled for display by `deviceLabel`. */
  devices: z
    .array(z.object({ user_agent: z.string(), last_seen_at: z.number() }))
    .default([]),
});

export type UserPresence = z.infer<typeof userPresenceSchema>;

/**
 * A user row carries its payment and session counts. The old API served them from a separate
 * `GET /users/{id}`; resolving them for the whole page in one aggregation removes a per-row
 * round trip and lets the edit sheet open from row data alone.
 */
export const userRowSchema = userSchema.extend({
  payment_count: z.number().int().default(0),
  session_count: z.number().int().default(0),
  presence: userPresenceSchema.nullable().default(null),
  /** Decided on the server against the same clock as the `subscribed` filter, not in the browser. */
  subscribed: z.boolean().default(false),
});

export type UserRow = z.infer<typeof userRowSchema>;

/**
 * What the edit sheet submits. The id travels as a separate argument to the server action, so
 * unlike the old PATCH body there is no id field here to omit or mismatch.
 */
export const userPatchSchema = z.object({
  // Trimmed like the backend's `Username`. Its length and character rule is applied only to a
  // changed name (`userPatchSchemaFor`, and `updateUser` on the server): accounts created before the
  // backend capped names keep whatever they have until renamed, and must stay editable.
  username: z.string().trim().min(1, "Username is required"),
  // Trimmed and lowercased, the part of the backend's `normalize_email` that the unique email index
  // depends on (lookalike folding is left to the server action's checks): a mixed-case twin of another account would slip past that index.
  email: z
    .string()
    .trim()
    .toLowerCase()
    // zod's default email pattern refuses `,;<>"`, whitespace and a second `@`, which is what keeps
    // a stored address from naming two recipients; 254 is the SMTP limit the backend also applies.
    .pipe(z.email("Enter a valid email").max(254, "Enter a valid email")),
  status: userStatusSchema,
  // These three are optional, and left out unless the admin changed them: backend moves each on
  // its own (a payment or the free time running out promotes a trial user; the meter spends free
  // credits during an interview; a payment extends the subscription), so writing
  // back the value the sheet opened with would undo whatever landed in between. `null` removes the
  // subscription.
  role: userRoleSchema.optional(),
  credits: z.number().int().min(0, "Credits cannot be negative").optional(),
  subscription_expires_at: z.number().int().nullable().optional(),
  interview_config: interviewConfigSchema,
});

export type UserPatch = z.infer<typeof userPatchSchema>;

/** Whether `next` (already trimmed) renames the account stored as `stored`. */
export function usernameChanged(next: string, stored: unknown): boolean {
  return typeof stored !== "string" || stored.trim() !== next;
}

/** The edit sheet's schema for one user: the username rule applies only once the name is changed. */
export function userPatchSchemaFor(storedUsername: string) {
  return userPatchSchema.superRefine((values, ctx) => {
    if (!usernameChanged(values.username, storedUsername)) return;
    const problem = usernameProblem(values.username);
    if (problem) ctx.addIssue({ code: "custom", path: ["username"], message: problem });
  });
}

/**
 * bcrypt hashes at most the first 72 bytes of a password and silently ignores the rest, on both
 * sides of this stack. A longer password would still authenticate, on its truncated prefix, and
 * nothing anywhere would say so - rejecting it here is the only place that can.
 */
const BCRYPT_MAX_PASSWORD_BYTES = 72;

/**
 * What the set-password dialog submits. There is no current-password field: backend's
 * `POST /api/users/me/change-password` demands one because the user is proving it is their own
 * account, and an admin overwriting someone else's password has no such thing to supply.
 *
 * The eight-character floor is this app's own: no schema in backend or the desktop client sets a
 * minimum, so nothing here is being duplicated, and a tool whose whole job is writing someone's
 * credential should not be the easiest way to give an account a one-character password.
 */
export const userPasswordSchema = z
  .object({
    password: z
      .string()
      .min(8, "Use at least 8 characters")
      .refine(
        (value) => new TextEncoder().encode(value).length <= BCRYPT_MAX_PASSWORD_BYTES,
        `Passwords longer than ${BCRYPT_MAX_PASSWORD_BYTES} bytes are truncated by bcrypt`,
      ),
    confirm_password: z.string(),
  })
  .refine((values) => values.password === values.confirm_password, {
    message: "The two passwords do not match",
    path: ["confirm_password"],
  });

export type UserPassword = z.infer<typeof userPasswordSchema>;
