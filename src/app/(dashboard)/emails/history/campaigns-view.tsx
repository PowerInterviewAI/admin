"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { DataTable } from "@/components/data-table";
import { FilterTabs } from "@/components/filter-tabs";
import { FilterBar, FilterSelect } from "@/components/filters";
import { CAMPAIGN_POLL_INTERVAL_MS, useLiveCampaigns } from "@/hooks/use-live-campaigns";
import { useListParams } from "@/hooks/use-list-params";
import { usePoll } from "@/hooks/use-poll";
import { formatDate, formatNumber } from "@/lib/format";
import { CAMPAIGNS_TABS, type ListTabCounts } from "@/lib/list-tabs";
import type { Page } from "@/lib/schemas/common";
import {
  EMAIL_AUDIENCE_LABELS,
  type EmailCampaign,
  type EmailCampaignRow,
  emailCampaignStatusSchema,
  isCampaignLive,
} from "@/lib/schemas/email";
import {
  type EmailCampaignsSearchParams,
  PAGE_SIZE,
  emailCampaignsSearchParamsSchema,
} from "@/lib/search-params";
import { loadEmailCampaign, retryEmailCampaign } from "@/server/actions/email-campaigns";

import { CampaignStatusBadge } from "../campaign-status-badge";
import { CampaignDetailDialog } from "./campaign-detail-dialog";

const CAMPAIGN_STATUSES = emailCampaignStatusSchema.options;

const columns: ColumnDef<EmailCampaignRow, unknown>[] = [
  {
    accessorKey: "subject",
    header: "Campaign",
    cell: ({ row }) => (
      <div className="flex max-w-md flex-col">
        <span className="truncate font-medium">{row.original.subject}</span>
        <span className="text-xs text-muted-foreground">
          {EMAIL_AUDIENCE_LABELS[row.original.audience]}
        </span>
      </div>
    ),
  },
  {
    accessorKey: "status",
    header: "Status",
    cell: ({ row }) => <CampaignStatusBadge campaign={row.original} />,
  },
  {
    accessorKey: "total",
    header: "Recipients",
    enableSorting: true,
    cell: ({ row }) => formatNumber(row.original.total),
  },
  {
    accessorKey: "sent_count",
    header: "Delivered",
    cell: ({ row }) => (
      <span className="flex items-center gap-2">
        {formatNumber(row.original.sent_count)}
        {row.original.failed_count > 0 && (
          <span className="text-destructive">
            {formatNumber(row.original.failed_count)} failed
          </span>
        )}
      </span>
    ),
  },
  {
    accessorKey: "created_at",
    header: "Sent",
    enableSorting: true,
    cell: ({ row }) => formatDate(row.original.created_at),
  },
];

export function CampaignsView({
  params,
  page,
  tabCounts,
  appName,
  year,
  linkedCampaign,
  linkedCampaignFailed,
}: {
  params: EmailCampaignsSearchParams;
  page: Page<EmailCampaignRow>;
  tabCounts: ListTabCounts;
  appName: string;
  /** Read on the server so the preview's footer year is not a clock call during render. */
  year: number;
  /** Opened with the page when a link named it (`?campaign=`): the row only, its delivery log loads after mount. */
  linkedCampaign: EmailCampaignRow | null;
  /** The linked campaign could not be read (as opposed to not existing). */
  linkedCampaignFailed: boolean;
}) {
  const { setParams, resetFilters, activeFilterCount, isPending } = useListParams(
    emailCampaignsSearchParamsSchema,
    params,
  );
  // Every list change also drops `?campaign=`: `params` still carries it until the replace that
  // closing its dialog starts has landed, and copying it back would reopen the dialog on refresh.
  const setListParams = useCallback(
    (patch: Partial<EmailCampaignsSearchParams>) => setParams({ ...patch, campaign: undefined }),
    [setParams],
  );

  // The dialog opens from the row the table already has and fills in the delivery log when it
  // arrives, rather than making the admin wait on a round trip before anything appears.
  const [selected, setSelected] = useState<EmailCampaignRow | null>(linkedCampaign);
  const [detail, setDetail] = useState<EmailCampaign | null>(null);

  // The last copy of the linked campaign the server managed to read: a refresh whose read fails
  // passes null, and falling back to the arrival snapshot would freeze a running campaign's dialog.
  const [lastLinked, setLastLinked] = useState(linkedCampaign);
  if (linkedCampaign !== null && linkedCampaign !== lastLinked) setLastLinked(linkedCampaign);

  // Sending outlives the request that started it, so the rows this page was rendered with go stale
  // on their own. Anything still running keeps its counters current here.
  //
  // A campaign opened by a link that is not on this page is tracked the same way while its dialog
  // is open, beside the table rather than in it, so the dialog follows the run as an on-page row's
  // does.
  //
  // Only while the open dialog is the one the link opened: a later click on the same campaign
  // starts from the clicked row, which is newer than the arrival copy.
  const [openedFromLink, setOpenedFromLink] = useState(linkedCampaign !== null);
  const linkedOffPage =
    openedFromLink &&
    lastLinked !== null &&
    selected?._id === lastLinked._id &&
    !page.items.some((row) => row._id === lastLinked._id)
      ? lastLinked
      : null;
  const tracked = useMemo(
    () => (linkedOffPage ? [...page.items, linkedOffPage] : page.items),
    [page.items, linkedOffPage],
  );
  const liveTracked = useLiveCampaigns(tracked);
  const rows = useMemo(
    () => (linkedOffPage ? liveTracked.slice(0, -1) : liveTracked),
    [liveTracked, linkedOffPage],
  );
  const liveLinked = linkedOffPage ? (liveTracked.at(-1) ?? null) : null;

  // A token per load rather than a shared pending flag: only the latest load may clear the skeleton
  // or report an error, so neither a slow load for a campaign the admin left nor an earlier load of
  // the same one can speak for the load in flight.
  const loadToken = useRef(0);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);

  // The click captures a snapshot, but the dialog renders the live row where there still is one,
  // so its badges move with the table's. The snapshot is the fallback for a row that left the page
  // underneath an open dialog.
  const selectedRow = useMemo(() => {
    if (!selected) return null;
    const live =
      rows.find((row) => row._id === selected._id) ??
      (liveLinked?._id === selected._id ? liveLinked : null);
    return live ?? selected;
  }, [rows, liveLinked, selected]);

  // The campaign whose dialog is open, so a delivery log that arrives late (a slow load, a poll)
  // is dropped if the admin has moved on to another one or closed it.
  const openId = useRef<string | null>(linkedCampaign?._id ?? null);
  const applyDetail = useCallback((campaign: EmailCampaign) => {
    if (openId.current === campaign._id) setDetail(campaign);
  }, []);

  // A link that opened nothing; say why, and drop the param either way. Decided once, on arrival:
  // a later refresh whose linked read fails (under an open dialog, or just as it closes) is not a
  // missed link, and closing a dialog drops the param itself.
  const missedLink = useRef(
    params.campaign !== undefined && linkedCampaign === null
      ? { failed: linkedCampaignFailed, page: params.page }
      : null,
  );
  useEffect(() => {
    const missed = missedLink.current;
    if (!missed) return;
    missedLink.current = null;
    toast.error(missed.failed ? "Could not load that campaign" : "That campaign no longer exists", {
      id: "linked-campaign-missing",
    });
    setParams({ campaign: undefined, page: missed.page }, { replace: true });
  }, [setParams]);

  // A failed load shows in the dialog with Try again, rather than leaving its skeleton up.
  const [detailError, setDetailError] = useState<string | null>(null);
  const loadDetail = useCallback(
    (id: string) => {
      const token = ++loadToken.current;
      setDetailError(null);
      setIsLoadingDetail(true);
      void (async () => {
        let error: string | null = null;
        try {
          const result = await loadEmailCampaign(id);
          if (result.ok) applyDetail(result.data);
          else error = result.error;
        } catch {
          // The action call itself rejects when the request never completes (offline, or a
          // deploy changed the action's id).
          error = "Could not reach the server to load the delivery log";
        }
        if (loadToken.current !== token) return;
        if (error && openId.current === id) setDetailError(error);
        setIsLoadingDetail(false);
      })();
    },
    [applyDetail],
  );

  const openCampaign = (row: EmailCampaignRow) => {
    setOpenedFromLink(false);
    openId.current = row._id;
    setSelected(row);
    setDetail(null);
    loadDetail(row._id);
  };

  // A dialog opened by a link starts from the row alone; its delivery log loads the way a clicked
  // row's does. Once, at mount: the link is read only on arrival.
  const linkedAtMount = useRef(linkedCampaign);
  useEffect(() => {
    const linked = linkedAtMount.current;
    if (linked) loadDetail(linked._id);
  }, [loadDetail]);

  const closeCampaign = () => {
    setOpenedFromLink(false);
    openId.current = null;
    loadToken.current += 1;
    setIsLoadingDetail(false);
    setSelected(null);
    setDetail(null);
    setDetailError(null);
    // Otherwise a refresh, or Back after leaving, opens it again.
    if (params.campaign) setParams({ campaign: undefined, page: params.page }, { replace: true });
  };

  // The counters come from the table's poll, but the per-recipient list does not: it lives in the
  // campaign document, which is the one read here. Reloaded without `loadDetail` so a
  // refresh swaps the rows in place instead of replacing the open list with a skeleton, and only
  // while the run is live - this is the app's one read that pulls a whole delivery log.
  const reloadDetail = useCallback(async () => {
    if (!selectedRow) return;
    // A poll that cannot reach the server tries again on its next tick.
    const result = await loadEmailCampaign(selectedRow._id).catch(() => null);
    if (result?.ok) applyDetail(result.data);
  }, [selectedRow, applyDetail]);

  // The action's own `refresh()` brings the row back as live, which is what restarts both the
  // table's poll and the delivery-log poll below.
  const retryCampaign = async (): Promise<boolean> => {
    if (!selectedRow) return false;
    const id = selectedRow._id;
    const result = await retryEmailCampaign(id);
    if (!result.ok) {
      toast.error(result.error);
      return false;
    }
    const count = result.data.total - result.data.sent_count;
    toast.success(`Retrying ${formatNumber(count)} ${count === 1 ? "recipient" : "recipients"}`);
    // The poll the retry restarts reloads it if this cannot.
    const reloaded = await loadEmailCampaign(id).catch(() => null);
    if (reloaded?.ok) applyDetail(reloaded.data);
    return true;
  };

  usePoll(
    selectedRow !== null && isCampaignLive(selectedRow),
    CAMPAIGN_POLL_INTERVAL_MS,
    reloadDetail,
  );

  const pagination = useMemo(
    () => ({
      page: params.page,
      pageSize: PAGE_SIZE,
      total: page.total,
      onPageChange: (next: number) => setListParams({ page: next }),
    }),
    [page.total, params.page, setListParams],
  );

  const sorting = useMemo(
    () => ({
      sortBy: params.sort_by,
      sortDir: params.sort_dir,
      onSortChange: (sortBy: string, sortDir: "asc" | "desc") =>
        setListParams({
          sort_by: sortBy as EmailCampaignsSearchParams["sort_by"],
          sort_dir: sortDir,
        }),
    }),
    [params.sort_by, params.sort_dir, setListParams],
  );

  return (
    <>
      <FilterTabs
        tabs={CAMPAIGNS_TABS}
        params={params}
        counts={tabCounts}
        onSelect={(patch) => setListParams(patch)}
      />

      <FilterBar activeCount={activeFilterCount} onReset={resetFilters}>
        <FilterSelect
          label="Filter by status"
          allLabel="All statuses"
          value={params.status}
          options={CAMPAIGN_STATUSES}
          onChange={(status) => setListParams({ status })}
          className="w-44"
        />
      </FilterBar>

      <DataTable
        columns={columns}
        data={rows}
        getRowId={(row) => row._id}
        onRowClick={openCampaign}
        emptyTitle="No campaigns yet"
        emptyMessage="Campaigns sent from the compose page show up here."
        isPending={isPending}
        pagination={pagination}
        sorting={sorting}
      />

      <CampaignDetailDialog
        campaign={selectedRow}
        detail={detail}
        isLoading={isLoadingDetail}
        loadError={detailError}
        onRetryLoad={() => selectedRow && loadDetail(selectedRow._id)}
        appName={appName}
        year={year}
        onRetry={retryCampaign}
        onClose={closeCampaign}
      />
    </>
  );
}
