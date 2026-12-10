"use client";

import { Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useLiveCampaigns } from "@/hooks/use-live-campaigns";
import { PREVIEW_RECIPIENT_NAME, renderEmailHtml } from "@/lib/email/template";
import { formatDate, formatNumber } from "@/lib/format";
import {
  type EmailCampaignRow,
  type EmailDelivery,
  campaignRetryableFailedCount,
  campaignUnsentCount,
  canRetryCampaign,
} from "@/lib/schemas/email";
import { cn } from "@/lib/utils";
import { retryEmailCampaign } from "@/server/actions/email-campaigns";

import { CampaignRunControls } from "../../campaign-run-controls";
import { CampaignStatusBadge } from "../../campaign-status-badge";
import { DeliveryProgress } from "../../delivery-progress";
import { PreviewFrame } from "../../email-preview";
import { RetryCampaignButton } from "../../retry-campaign-button";

type DeliveryFilter = "all" | EmailDelivery["status"];

// "Sent", like the Sent emails page: the mail server accepted it, and a bounce later is not seen.
const FILTER_LABELS: Record<DeliveryFilter, string> = {
  all: "All",
  sent: "Sent",
  failed: "Failed",
  pending: "Not sent",
};

const DELIVERY_STATUS: Record<EmailDelivery["status"], { label: string; className: string }> = {
  sent: { label: "Sent", className: "text-emerald-600 dark:text-emerald-400" },
  failed: { label: "Failed", className: "text-destructive" },
  pending: { label: "Not sent", className: "text-muted-foreground" },
};

/** The sender and Reply-To this install sends with now, for a campaign that kept none of its own. */
export interface CurrentEnvelope {
  fromName: string;
  fromAddress: string;
  replyTo: string;
}

export function CampaignDetailView({
  campaign: rendered,
  appName,
  current,
  year,
}: {
  /** The campaign with its delivery log, as of the last server render. */
  campaign: EmailCampaignRow;
  appName: string;
  current: CurrentEnvelope;
  /** Footer year for a campaign with no recorded send date. Read on the server, never here. */
  year: number;
}) {
  const router = useRouter();
  // The counters move faster than the page re-renders; the delivery log comes with each render.
  const tracked = useMemo(() => [rendered], [rendered]);
  const [campaign] = useLiveCampaigns(tracked);

  const retry = async (): Promise<boolean> => {
    const result = await retryEmailCampaign(campaign._id);
    if (!result.ok) {
      toast.error(result.error);
      // A refusal can still have changed the campaign (malformed rows recounted, so Retry is no
      // longer offered for them), and nothing polls a campaign that is not live.
      router.refresh();
      return false;
    }
    const count = campaignUnsentCount(result.data);
    toast.success(`Retrying ${formatNumber(count)} ${count === 1 ? "recipient" : "recipients"}`);
    router.refresh();
    return true;
  };

  const notSent = campaignUnsentCount(campaign) - campaignRetryableFailedCount(campaign);

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <CampaignStatusBadge campaign={campaign} />
              {campaign.retry_count > 0 && (
                <span className="text-xs text-muted-foreground">
                  Retried {formatNumber(campaign.retry_count)}{" "}
                  {campaign.retry_count === 1 ? "time" : "times"}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <CampaignRunControls
                campaign={{ ...campaign, id: campaign._id }}
                // The delivery log only arrives with a server render.
                onChange={() => router.refresh()}
              />
              {canRetryCampaign(campaign) && (
                <RetryCampaignButton campaign={campaign} onConfirm={retry} />
              )}
            </div>
          </div>

          <DeliveryProgress
            size="lg"
            sent={campaign.sent_count}
            failed={campaign.failed_count}
            total={campaign.total}
            muted={campaign.status === "paused"}
          />

          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <Figure label="Recipients" value={campaign.total} />
            <Figure label="Sent" value={campaign.sent_count} />
            <Figure label="Failed" value={campaign.failed_count} alert={campaign.failed_count > 0} />
            <Figure
              label={campaign.status === "sending" || campaign.status === "paused" ? "Not sent yet" : "Not sent"}
              value={notSent}
            />
          </dl>

          <Envelope campaign={campaign} current={current} />

          {campaign.interrupted && (
            <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
              This run stopped before it finished, most likely because the dashboard restarted
              mid-send. Recipients marked Not sent were never contacted. Retry sends to them and to
              any that failed; Stop closes the campaign without sending to anyone else.
            </p>
          )}
          {campaign.status === "paused" && (
            <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
              Paused. Nothing is sent until you resume, which continues with the recipients marked
              Not sent.
            </p>
          )}
          {campaign.error && (
            <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{campaign.error}</p>
          )}
        </CardContent>
      </Card>

      <CampaignTabs campaign={rendered} appName={appName} replyTo={current.replyTo} year={year} />
    </div>
  );
}

function Figure({ label, value, alert }: { label: string; value: number; alert?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("text-lg font-semibold tabular-nums", alert && "text-destructive")}>
        {formatNumber(value)}
      </dd>
    </div>
  );
}

/**
 * Who the latest run went out as. A Retry or Resume sends with today's settings and records them
 * (see `claimAndStart`), so the page says so when those differ from what is recorded.
 */
function Envelope({ campaign, current }: { campaign: EmailCampaignRow; current: CurrentEnvelope }) {
  const kept = Boolean(campaign.reply_to);
  const changed =
    campaign.from_email !== current.fromAddress ||
    campaign.from_name !== current.fromName ||
    campaign.reply_to !== current.replyTo;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
      <dt className="text-muted-foreground">From</dt>
      <dd className="truncate">
        {campaign.from_name || "-"}{" "}
        <span className="text-muted-foreground">&lt;{campaign.from_email || "-"}&gt;</span>
      </dd>
      <dt className="text-muted-foreground">Reply-To</dt>
      <dd className="truncate">{kept ? campaign.reply_to : "None"}</dd>
      {changed && (
        <dd className="col-span-2 text-muted-foreground">
          A Retry or Resume sends with the current settings: {current.fromName}{" "}
          &lt;{current.fromAddress}&gt;, Reply-To {current.replyTo}.
        </dd>
      )}
    </dl>
  );
}

function CampaignTabs({
  campaign,
  appName,
  replyTo,
  year,
}: {
  campaign: EmailCampaignRow;
  appName: string;
  /** Today's Reply-To, for the footer of a campaign that stored none. */
  replyTo: string;
  year: number;
}) {
  // What was handed to Resend, rebuilt from the stored fragment through the same renderer the send
  // used. The greeting is the composer's stand-in rather than a real recipient's: every recipient
  // got their own name, and picking whoever happens to sit first in the delivery log would show one
  // arbitrary person's copy as if it were the campaign. The footer year comes from when the
  // campaign was sent rather than from today, so an old campaign is not stamped with this year.
  const html = useMemo(
    () =>
      renderEmailHtml({
        appName,
        name: PREVIEW_RECIPIENT_NAME,
        subject: campaign.subject,
        body: campaign.body,
        template: campaign.template,
        year: campaign.created_at ? new Date(campaign.created_at).getFullYear() : year,
        // The latest run's Reply-To. A campaign from before it was stored is shown with today's, what
        // a re-run would send: like the rest of this preview it is re-rendered through the current
        // layout, not a copy of the bytes that went out.
        supportEmail: campaign.reply_to || replyTo,
      }),
    [
      appName,
      campaign.subject,
      campaign.body,
      campaign.template,
      campaign.created_at,
      campaign.reply_to,
      replyTo,
      year,
    ],
  );

  return (
    <Tabs defaultValue="recipients" className="min-w-0">
      <TabsList>
        <TabsTrigger value="recipients">
          Recipients
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatNumber(campaign.recipients.length)}
          </span>
        </TabsTrigger>
        <TabsTrigger value="preview">Email preview</TabsTrigger>
        <TabsTrigger value="content">HTML</TabsTrigger>
      </TabsList>

      <TabsContent value="recipients" className="pt-3">
        <RecipientList recipients={campaign.recipients} />
      </TabsContent>

      <TabsContent value="preview" className="flex flex-col gap-2 pt-3">
        <p className="text-xs text-muted-foreground">
          Each recipient was addressed by their own name, shown as {PREVIEW_RECIPIENT_NAME} here.
        </p>
        <div className="flex justify-center overflow-x-auto rounded-lg border bg-muted/40 p-3">
          <PreviewFrame html={html} width={640} className="h-[36rem]" />
        </div>
      </TabsContent>

      <TabsContent value="content" className="pt-3">
        <pre className="max-h-[36rem] overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap break-words">
          {campaign.body}
        </pre>
      </TabsContent>
    </Tabs>
  );
}

function RecipientList({ recipients }: { recipients: EmailDelivery[] }) {
  const [filter, setFilter] = useState<DeliveryFilter>(() =>
    recipients.some((entry) => entry.status === "failed") ? "failed" : "all",
  );
  const [query, setQuery] = useState("");

  const counts = useMemo(() => {
    const result: Record<DeliveryFilter, number> = { all: recipients.length, sent: 0, failed: 0, pending: 0 };
    for (const entry of recipients) result[entry.status] += 1;
    return result;
  }, [recipients]);

  // A chip with nothing behind it is hidden, so a filter whose rows all moved on (a retry cleared the
  // failures, a run sent the last pending row) falls back to All rather than to an empty list with
  // no chip lit to explain it.
  const active: DeliveryFilter = filter !== "all" && counts[filter] === 0 ? "all" : filter;

  const shown = useMemo(() => {
    const term = query.trim().toLowerCase();
    return recipients.filter(
      (entry) =>
        (active === "all" || entry.status === active) &&
        (!term ||
          entry.email.toLowerCase().includes(term) ||
          entry.name.toLowerCase().includes(term)),
    );
  }, [recipients, active, query]);

  return (
    <Card className="gap-0 py-0">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b p-3">
        <div className="flex flex-wrap items-center gap-1.5 text-xs" role="group" aria-label="Filter by delivery">
          {(Object.keys(FILTER_LABELS) as DeliveryFilter[])
            .filter((value) => value === "all" || counts[value] > 0)
            .map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={active === value}
                onClick={() => setFilter(value)}
                className={cn(
                  "rounded-full px-2.5 py-1 tabular-nums transition-colors",
                  active === value
                    ? "bg-primary text-primary-foreground"
                    : "border text-muted-foreground hover:bg-muted",
                )}
              >
                {FILTER_LABELS[value]} {formatNumber(counts[value])}
              </button>
            ))}
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search recipients"
            placeholder="Search name or email..."
            className="pl-8"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {shown.length === 0 ? (
        <p className="p-6 text-center text-sm text-muted-foreground">
          {recipients.length === 0 ? "No recipients were recorded." : "No recipients match."}
        </p>
      ) : (
        <ul className="max-h-[36rem] divide-y overflow-y-auto">
          {shown.map((entry, index) => (
            <DeliveryRow key={`${entry.email}-${index}`} entry={entry} />
          ))}
        </ul>
      )}
    </Card>
  );
}

function DeliveryRow({ entry }: { entry: EmailDelivery }) {
  const status = DELIVERY_STATUS[entry.status];

  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1 px-4 py-2.5 sm:grid-cols-[minmax(0,1fr)_8rem_10rem]">
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-sm font-medium" title={entry.email}>
          {entry.name || entry.email}
        </span>
        {entry.name && (
          <span className="truncate text-xs text-muted-foreground" title={entry.email}>
            {entry.email}
          </span>
        )}
        {entry.error && (
          <span className="pt-0.5 text-xs break-words text-destructive">
            {entry.error}
            {entry.attempts > 1 && ` (after ${entry.attempts} attempts)`}
          </span>
        )}
      </div>
      <span className={cn("text-sm", status.className)}>{status.label}</span>
      <span className="hidden text-right text-xs text-muted-foreground sm:block">
        {entry.sent_at ? formatDate(entry.sent_at) : ""}
      </span>
    </li>
  );
}
