import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { LinkPending } from "@/components/navigation-progress";
import { PageHeader } from "@/components/page-header";
import { objectIdSchema } from "@/lib/schemas/common";
import { EMAIL_AUDIENCE_LABELS, isCampaignLive } from "@/lib/schemas/email";
import { formatDate, titleCase } from "@/lib/format";
import { campaignsListHref } from "@/lib/search-params";
import { describeEmailSetup } from "@/server/email/transport";
import { getEmailCampaignDetail } from "@/server/queries/email-campaigns";

import { CampaignDetailView } from "./campaign-detail-view";

export const metadata: Metadata = { title: "Campaign" };

export default async function CampaignPage({
  params,
  searchParams,
}: PageProps<"/emails/history/[id]">) {
  const { id } = await params;
  const { back } = await searchParams;
  // `toObjectId` throws on a malformed id, which would render the error boundary for what is just a
  // bad link.
  if (!objectIdSchema.safeParse(id).success) notFound();

  const campaign = await getEmailCampaignDetail(id);
  if (!campaign) notFound();

  // The stored body is the fragment the admin wrote, not the document that was sent, so the preview
  // re-renders it through the same layout - which needs the app name its header and footer carry.
  const { appName, fromName, fromAddress, replyTo } = describeEmailSetup();

  return (
    <div className="flex flex-col">
      <Link
        href={campaignsListHref(typeof back === "string" ? back : undefined)}
        className="mb-3 flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        All campaigns
        <LinkPending />
      </Link>

      <PageHeader
        title={campaign.subject || "(No subject)"}
        description={`${formatDate(campaign.created_at)} · ${EMAIL_AUDIENCE_LABELS[campaign.audience]} · ${titleCase(campaign.template)} style`}
        // The delivery log is the one thing the counters poll does not carry, so a running campaign
        // re-reads the page; a finished one has nothing left to change.
        autoRefresh={isCampaignLive(campaign)}
      />

      <CampaignDetailView
        campaign={campaign}
        appName={appName}
        current={{ fromName, fromAddress, replyTo }}
        year={new Date().getFullYear()}
      />
    </div>
  );
}
