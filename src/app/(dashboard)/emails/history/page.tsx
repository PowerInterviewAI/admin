import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { ListSummary, shareOf } from "@/components/list-summary";
import { PageHeader } from "@/components/page-header";
import { formatDate, formatNumber } from "@/lib/format";
import {
  countActiveFilters,
  emailCampaignsSearchParamsSchema,
  parseSearchParams,
} from "@/lib/search-params";
import {
  countCampaignsTabs,
  getCampaignsSummary,
  listEmailCampaigns,
} from "@/server/queries/email-campaigns";

import { CampaignsView } from "./campaigns-view";

export const metadata: Metadata = { title: "Campaigns" };

export default async function EmailHistoryPage({ searchParams }: PageProps<"/emails/history">) {
  const params = parseSearchParams(emailCampaignsSearchParamsSchema, await searchParams);

  if (params.campaign) redirect(`/emails/history/${params.campaign}`);

  const [page, summary, tabCounts] = await Promise.all([
    listEmailCampaigns(params),
    getCampaignsSummary(params),
    countCampaignsTabs(params),
  ]);

  const filtered = countActiveFilters(params) > 0;

  return (
    <div className="flex flex-col">
      <PageHeader
        title="Campaigns"
        description="Every campaign sent from Compose. Open one to see who received it and why any failed."
      />

      <ListSummary
        stats={[
          {
            label: filtered ? "Matching campaigns" : "Campaigns sent",
            value: formatNumber(summary.total),
          },
          {
            label: "Recipients",
            value: formatNumber(summary.recipients),
            hint: "Addresses on these send lists",
          },
          {
            label: "Delivered",
            value: formatNumber(summary.delivered),
            hint: shareOf(summary.delivered, summary.recipients, "recipients"),
          },
          {
            label: "Failed",
            value: formatNumber(summary.failed),
            hint: shareOf(summary.failed, summary.recipients, "recipients"),
            alert: summary.failed > 0,
          },
          {
            label: "Last send",
            value: summary.latest ? formatDate(summary.latest) : "—",
            hint: "Most recent campaign",
            text: true,
          },
        ]}
      />

      <CampaignsView params={params} page={page} tabCounts={tabCounts} />
    </div>
  );
}
