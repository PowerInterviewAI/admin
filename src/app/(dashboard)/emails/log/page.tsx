import type { Metadata } from "next";
import { ListSummary, shareOf } from "@/components/list-summary";
import { PageHeader } from "@/components/page-header";
import { formatDate, formatNumber } from "@/lib/format";
import {
  countActiveFilters,
  emailLogSearchParamsSchema,
  parseSearchParams,
} from "@/lib/search-params";
import {
  countEmailLogTabs,
  getEmailLogSummary,
  listEmailLogs,
} from "@/server/queries/email-logs";

import { EmailLogView } from "./email-log-view";

export const metadata: Metadata = { title: "Sent emails" };

export default async function EmailLogPage({ searchParams }: PageProps<"/emails/log">) {
  const params = parseSearchParams(emailLogSearchParamsSchema, await searchParams);

  const [page, summary, tabCounts] = await Promise.all([
    listEmailLogs(params),
    getEmailLogSummary(params),
    countEmailLogTabs(params),
  ]);

  const filtered = countActiveFilters(params) > 0;

  const unknownCount = summary.total - summary.sent - summary.failed - summary.unconfirmed;

  return (
    <div className="flex flex-col">
      <PageHeader
        title="Sent emails"
        // Every refresh scans a year of mail for the summary and the tab counts; sent mail does
        // not need watching the way a running campaign does. Refresh by hand.
        autoRefresh={false}
        description="Every email that went to a user: notifications like sign-up codes and payment receipts, campaign emails, and test sends. Click one to read it."
      />

      <ListSummary
        stats={[
          {
            label: filtered ? "Matching emails" : "Emails",
            value: formatNumber(summary.total),
            // A status a newer backend added, shown as Unknown in the table.
            hint:
              unknownCount > 0 ? `${formatNumber(unknownCount)} with an unknown status` : undefined,
          },
          {
            label: "Sent",
            value: formatNumber(summary.sent),
            hint: shareOf(summary.sent, summary.total),
          },
          {
            label: "Failed",
            value: formatNumber(summary.failed),
            // Unconfirmed sends are not failures, but they are the other thing worth a look.
            hint:
              summary.unconfirmed > 0
                ? `plus ${formatNumber(summary.unconfirmed)} unconfirmed`
                : shareOf(summary.failed, summary.total),
            alert: summary.failed > 0,
          },
          {
            label: "Recipients",
            value: formatNumber(summary.recipients),
            hint: "Distinct addresses",
          },
          {
            label: "Most recent",
            value: summary.latest ? formatDate(summary.latest) : "None yet",
            hint: "Newest matching email",
            text: true,
          },
        ]}
      />

      <EmailLogView params={params} page={page} tabCounts={tabCounts} />
    </div>
  );
}
