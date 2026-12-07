import "server-only";

import type { Filter } from "mongodb";

import { EMAIL_LOG_TABS } from "@/lib/list-tabs";
import type { EmailLogSummary } from "@/lib/schemas/analytics";
import type { Page } from "@/lib/schemas/common";
import {
  type EmailLog,
  type EmailLogRow,
  emailLogRowSchema,
  emailLogSchema,
} from "@/lib/schemas/email-log";
import { escapeRegExp } from "@/lib/regex";
import type { EmailLogSearchParams } from "@/lib/search-params";
import { type Document, COLLECTIONS, getCollection, toObjectId } from "@/server/db";
import { countDistinctSet, countListTabs, countWhere, summarize } from "@/server/queries/list-stats";
import { dayRangeMs } from "@/server/queries/time";
import { findOne, findPage } from "@/server/repository";

/** The body is up to 10k characters a row and only the detail dialog shows it. */
const WITHOUT_CONTENT: Document = { content: 0 };

function buildEmailLogFilter(params: EmailLogSearchParams): Filter<Document> {
  const and: Document[] = [];

  if (params.status) and.push({ status: params.status });
  // The same rule as `emailLogRowSchema`'s `.catch("backend")`: anything that is not one of this
  // app's own sources reads as transactional, so the tab has to count it as transactional too.
  if (params.source === "backend") {
    and.push({ source: { $nin: ["campaign", "test"] } });
  } else if (params.source) {
    and.push({ source: params.source });
  }
  if (params.q) {
    const term = new RegExp(escapeRegExp(params.q), "i");
    and.push({ $or: [{ to_email: term }, { to_name: term }, { subject: term }] });
  }

  const created = dayRangeMs(params.from, params.to);
  if (created) and.push({ created_at: created });

  return and.length > 0 ? { $and: and } : {};
}

export async function listEmailLogs(params: EmailLogSearchParams): Promise<Page<EmailLogRow>> {
  return findPage({
    collection: COLLECTIONS.emailLogs,
    schema: emailLogRowSchema,
    filter: buildEmailLogFilter(params),
    // `_id` breaks ties: two writers can stamp the same millisecond, and an unstable order would
    // show a row on two pages and drop another.
    sort: { created_at: params.sort_dir === "asc" ? 1 : -1, _id: params.sort_dir === "asc" ? 1 : -1 },
    offset: (params.page - 1) * params.per_page,
    limit: params.per_page,
    projection: WITHOUT_CONTENT,
  });
}

export async function getEmailLogSummary(params: EmailLogSearchParams): Promise<EmailLogSummary> {
  return summarize<EmailLogSummary>({
    collection: COLLECTIONS.emailLogs,
    filter: buildEmailLogFilter(params),
    group: {
      total: { $sum: 1 },
      sent: countWhere({ $eq: ["$status", "sent"] }),
      failed: countWhere({ $eq: ["$status", "failed"] }),
      unconfirmed: countWhere({ $eq: ["$status", "unconfirmed"] }),
      latest: { $max: "$created_at" },
      addresses: { $addToSet: "$to_email" },
    },
    project: {
      total: 1,
      sent: 1,
      failed: 1,
      unconfirmed: 1,
      latest: 1,
      recipients: countDistinctSet("addresses"),
    },
    empty: { total: 0, sent: 0, failed: 0, unconfirmed: 0, recipients: 0, latest: null },
  });
}

export function countEmailLogTabs(params: EmailLogSearchParams) {
  return countListTabs(EMAIL_LOG_TABS, params, (tab) =>
    getCollection(COLLECTIONS.emailLogs).countDocuments(buildEmailLogFilter(tab)),
  );
}

/** One row with its body. Read only when the detail dialog opens. */
export async function getEmailLog(id: string): Promise<EmailLog | null> {
  return findOne({
    collection: COLLECTIONS.emailLogs,
    schema: emailLogSchema,
    filter: { _id: toObjectId(id) },
  });
}
