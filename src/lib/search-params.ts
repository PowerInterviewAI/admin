import { z } from "zod";

import {
  auditEventGroupSchema,
  auditEventTypeSchema,
  auditStatusSchema,
} from "@/lib/schemas/audit-log";
import { objectIdSchema, sortDirSchema } from "@/lib/schemas/common";
import { emailCampaignStatusSchema } from "@/lib/schemas/email";
import { emailLogFilterStatusSchema, emailLogSourceSchema } from "@/lib/schemas/email-log";
import { INTERVIEW_KINDS, INTERVIEW_STATES } from "@/lib/schemas/interview";
import { paymentBucketSchema, paymentPlanSchema, paymentStatusSchema } from "@/lib/schemas/payment";
import { userRoleSchema, userStatusSchema } from "@/lib/schemas/user";
import { SESSION_ACTIVITIES } from "@/lib/session-activity";

/** Shape Next hands a page in its `searchParams` promise. */
export type RawSearchParams = Record<string, string | string[] | undefined>;

/**
 * Every list view keeps its filters, sort, and page in the URL rather than in component state, so
 * a view is linkable and the browser's back button steps through it. The schemas below `.catch()`
 * every field: a hand-edited or stale URL degrades to the default instead of throwing.
 */
function flatten(raw: RawSearchParams): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined && first !== "") {
      flat[key] = first;
    }
  }
  return flat;
}

export const PAGE_SIZE = 20;
export const AUDIT_LOG_PAGE_SIZE = 25;
export const EMAIL_LOG_PAGE_SIZE = 25;
export const PAGE_SIZE_OPTIONS = [20, 25, 50, 100, 200] as const;

const pageSchema = z.coerce.number().int().min(1).catch(1);

/**
 * Rows per page is an allowlist rather than a free integer: it goes straight into a Mongo `limit`,
 * and `?per_page=100000` on a collection this app reads whole would be a denial of service against
 * the admin's own browser.
 */
function perPageSchema(fallback: number) {
  return z.coerce
    .number()
    .int()
    .refine((value) => (PAGE_SIZE_OPTIONS as readonly number[]).includes(value))
    .catch(fallback);
}

/** A calendar date in the URL. The server turns it into a unix-ms bound in the reporting zone. */
const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .catch(undefined);

/**
 * `.optional()` wraps the coercion rather than following it, so an absent key stays `undefined`
 * instead of coercing to `NaN`. A garbage value still lands on `.catch(undefined)`.
 */
const countSchema = z.coerce.number().int().min(0).optional().catch(undefined);
const amountSchema = z.coerce.number().min(0).optional().catch(undefined);

/**
 * A `user_id` reaches these views only from a link, and `toObjectId` throws on anything that is not
 * 24 hex characters - so without this a truncated or hand-edited link renders the error boundary
 * instead of degrading to the default, which is what every other field here does.
 */
const userIdSchema = objectIdSchema.optional().catch(undefined);

/** Tri-state boolean filters travel as yes/no so "unset" stays distinguishable from "false". */
const yesNoSchema = z.enum(["yes", "no"]).optional().catch(undefined);
export type YesNo = z.infer<typeof yesNoSchema>;
export const YES_NO_OPTIONS = ["yes", "no"] as const;

export const usersSearchParamsSchema = z.object({
  q: z.string().optional().catch(undefined),
  role: userRoleSchema.optional().catch(undefined),
  status: userStatusSchema.optional().catch(undefined),
  from: dateSchema,
  to: dateSchema,
  min_credits: countSchema,
  max_credits: countSchema,
  /** Whether the account has a non-empty interview setup - the product's actual activation signal. */
  configured: yesNoSchema,
  /** Whether the account has a client app signed in right now. */
  online: yesNoSchema,
  /** Whether the account's subscription is active right now. */
  subscribed: yesNoSchema,
  // An allowlist, not a raw Mongo field name: sorting on a field the collection does not index
  // just produces a confusingly ordered result set.
  sort_by: z
    .enum(["created_at", "updated_at", "credits", "subscription_expires_at", "username", "email"])
    .catch("created_at"),
  sort_dir: sortDirSchema.catch("desc"),
  page: pageSchema,
  per_page: perPageSchema(PAGE_SIZE),
});

export const paymentsSearchParamsSchema = z.object({
  q: z.string().optional().catch(undefined),
  status: paymentStatusSchema.optional().catch(undefined),
  /**
   * The quick-filter tabs' dimension. Kept separate from `status` rather than overloading it: three
   * of the five buckets are several statuses, and two of them are not statuses at all.
   */
  bucket: paymentBucketSchema.optional().catch(undefined),
  plan: paymentPlanSchema.optional().catch(undefined),
  user_id: userIdSchema,
  from: dateSchema,
  to: dateSchema,
  min_amount: amountSchema,
  max_amount: amountSchema,
  applied: yesNoSchema,
  sort_by: z
    .enum(["created_at", "updated_at", "price_amount", "status"])
    .catch("created_at"),
  sort_dir: sortDirSchema.catch("desc"),
  page: pageSchema,
  per_page: perPageSchema(PAGE_SIZE),
});

export const sessionsSearchParamsSchema = z.object({
  q: z.string().optional().catch(undefined),
  user_id: userIdSchema,
  from: dateSchema,
  to: dateSchema,
  activity: z.enum(SESSION_ACTIVITIES).optional().catch(undefined),
  sort_by: z.enum(["created_at", "updated_at"]).catch("created_at"),
  sort_dir: sortDirSchema.catch("desc"),
  page: pageSchema,
  per_page: perPageSchema(PAGE_SIZE),
});

export const interviewsSearchParamsSchema = z.object({
  q: z.string().optional().catch(undefined),
  user_id: userIdSchema,
  kind: z.enum(INTERVIEW_KINDS).optional().catch(undefined),
  state: z.enum(INTERVIEW_STATES).optional().catch(undefined),
  /** Bounds when an interview started, the same day its dashboard count files it under. */
  from: dateSchema,
  to: dateSchema,
  sort_by: z.enum(["started_at", "duration_ms"]).catch("started_at"),
  sort_dir: sortDirSchema.catch("desc"),
  page: pageSchema,
  per_page: perPageSchema(PAGE_SIZE),
});

export const emailCampaignsSearchParamsSchema = z.object({
  /** Matched against the subject. */
  q: z.string().optional().catch(undefined),
  status: emailCampaignStatusSchema.optional().catch(undefined),
  /**
   * Links made before a campaign had its own page (`/emails/history/[id]`) named it here; the list
   * page redirects them there, so a bookmarked link still lands on the campaign.
   */
  campaign: objectIdSchema.optional().catch(undefined),
  sort_by: z.enum(["created_at", "total"]).catch("created_at"),
  sort_dir: sortDirSchema.catch("desc"),
  page: pageSchema,
});

export const emailLogSearchParamsSchema = z.object({
  /** Matched against the recipient's address and name, and the subject. */
  q: z.string().optional().catch(undefined),
  /** `unknown` finds rows with a status this build does not know, which the summary counts. */
  status: emailLogFilterStatusSchema.optional().catch(undefined),
  source: emailLogSourceSchema.optional().catch(undefined),
  from: dateSchema,
  to: dateSchema,
  sort_dir: sortDirSchema.catch("desc"),
  page: pageSchema,
  per_page: perPageSchema(EMAIL_LOG_PAGE_SIZE),
});

export const auditLogsSearchParamsSchema = z.object({
  q: z.string().optional().catch(undefined),
  // `auditEventTypeSchema` now includes the `unknown` sentinel (see its docstring), so
  // `?event_type=unknown` parses as that literal instead of falling through `.catch()` - it
  // matches only rows whose real type this app does not recognize, which is a legitimate filter
  // to have typed by hand even though nothing links to it.
  event_type: auditEventTypeSchema.optional().catch(undefined),
  /** A whole family of event types, for the tabs. Composes with `event_type`, which narrows to one. */
  group: auditEventGroupSchema.optional().catch(undefined),
  status: auditStatusSchema.optional().catch(undefined),
  user_id: userIdSchema,
  ip: z.string().optional().catch(undefined),
  from: dateSchema,
  to: dateSchema,
  sort_dir: sortDirSchema.catch("desc"),
  page: pageSchema,
  per_page: perPageSchema(AUDIT_LOG_PAGE_SIZE),
});

/** How many days of history the dashboard aggregates. An allowlist for the same reason as above. */
export const ANALYTICS_RANGES = [7, 30, 90, 180] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];
export const DEFAULT_ANALYTICS_RANGE: AnalyticsRange = 30;

export const dashboardSearchParamsSchema = z.object({
  // The `transform` is what narrows `number` back to the literal union, so the aggregations - which
  // take an `AnalyticsRange` - cannot be handed an arbitrary window by a hand-edited URL.
  days: z.coerce
    .number()
    .int()
    .refine((value) => (ANALYTICS_RANGES as readonly number[]).includes(value))
    .transform((value) => value as AnalyticsRange)
    .catch(DEFAULT_ANALYTICS_RANGE),
});

export type EmailCampaignsSearchParams = z.infer<typeof emailCampaignsSearchParamsSchema>;
export type UsersSearchParams = z.infer<typeof usersSearchParamsSchema>;
export type PaymentsSearchParams = z.infer<typeof paymentsSearchParamsSchema>;
export type SessionsSearchParams = z.infer<typeof sessionsSearchParamsSchema>;
export type InterviewsSearchParams = z.infer<typeof interviewsSearchParamsSchema>;
export type AuditLogsSearchParams = z.infer<typeof auditLogsSearchParamsSchema>;
export type EmailLogSearchParams = z.infer<typeof emailLogSearchParamsSchema>;
export type DashboardSearchParams = z.infer<typeof dashboardSearchParamsSchema>;

export function parseSearchParams<T>(schema: z.ZodType<T>, raw: RawSearchParams): T {
  return schema.parse(flatten(raw));
}

/**
 * Serializes a params object back to a query string, omitting anything that equals the schema
 * default so the common view stays at a bare `/users` rather than `/users?page=1&sort_dir=desc`.
 */
export function buildQueryString<T extends z.ZodObject>(
  schema: T,
  params: Partial<z.infer<T>>,
): string {
  const defaults = schema.parse({}) as Record<string, unknown>;
  const search = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (value === defaults[key]) continue;
    search.set(key, String(value));
  }

  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

/**
 * Keys that describe *how* a list is paged and ordered rather than which rows it holds. Neither
 * counts as a filter, and neither is cleared by "Reset filters": an admin who chose 100 rows per
 * page wants that choice to survive clearing a search box.
 */
const LAYOUT_KEYS = new Set(["page", "per_page", "sort_by", "sort_dir", "days", "view"]);

/**
 * Keys that point away from the list rather than narrowing it (`campaign`: a pre-campaign-page link,
 * redirected to that page). Not a filter, so never counted as one, and not layout either, so
 * clearing the filters drops it.
 */
const DIALOG_KEYS = new Set(["campaign"]);

/** How many filters are currently narrowing a list, for the reset button's badge. */
export function countActiveFilters(params: Record<string, unknown>): number {
  return Object.entries(params).filter(
    ([key, value]) =>
      !LAYOUT_KEYS.has(key) &&
      !DIALOG_KEYS.has(key) &&
      value !== undefined &&
      value !== null &&
      value !== "",
  ).length;
}

/**
 * The same params with every filter cleared, keeping sort order and page size.
 *
 * `page` is dropped along with the filters even though it is a layout key, for the same reason
 * `setParams` resets it on any other change: page 5 of the filtered list is not page 5 of the
 * unfiltered one, and landing past the end shows an empty table with rows plainly available.
 */
export function withoutFilters<T extends Record<string, unknown>>(params: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(params).filter(([key]) => key !== "page" && LAYOUT_KEYS.has(key)),
  ) as Partial<T>;
}

/**
 * The campaigns list as the admin left it, for a campaign page's way back. The query string arrives
 * from the URL, so it is parsed through the list's schema and re-serialized rather than echoed: an
 * unknown or malformed key is dropped instead of being carried into a link.
 */
export function campaignsListHref(back: string | undefined): string {
  if (!back) return "/emails/history";
  const params = parseSearchParams(
    emailCampaignsSearchParamsSchema,
    Object.fromEntries(new URLSearchParams(back)),
  );
  return `/emails/history${buildQueryString(emailCampaignsSearchParamsSchema, { ...params, campaign: undefined })}`;
}
