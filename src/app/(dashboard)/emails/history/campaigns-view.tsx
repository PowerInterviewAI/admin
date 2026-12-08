"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { useMemo, useTransition } from "react";

import { DataTable } from "@/components/data-table";
import { FilterTabs } from "@/components/filter-tabs";
import { FilterBar, SearchInput } from "@/components/filters";
import { usePendingNavigation } from "@/components/navigation-progress";
import { useLiveCampaigns } from "@/hooks/use-live-campaigns";
import { useListParams } from "@/hooks/use-list-params";
import { formatDate, formatNumber } from "@/lib/format";
import { CAMPAIGNS_TABS, type ListTabCounts } from "@/lib/list-tabs";
import type { Page } from "@/lib/schemas/common";
import { EMAIL_AUDIENCE_LABELS, type EmailCampaignRow } from "@/lib/schemas/email";
import {
  type EmailCampaignsSearchParams,
  PAGE_SIZE,
  buildQueryString,
  emailCampaignsSearchParamsSchema,
} from "@/lib/search-params";

import { CampaignStatusBadge } from "../campaign-status-badge";
import { DeliveryProgress } from "../delivery-progress";

const columns: ColumnDef<EmailCampaignRow, unknown>[] = [
  {
    accessorKey: "subject",
    header: "Campaign",
    cell: ({ row }) => (
      <div className="flex max-w-md flex-col">
        <span className="truncate font-medium" title={row.original.subject}>
          {row.original.subject}
        </span>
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
    // Not sortable: the query has no delivery rate to order by, and sorting this column by list
    // size would answer a different question than the one the bar asks.
    id: "delivery",
    header: "Delivery",
    cell: ({ row }) => (
      <DeliveryProgress
        sent={row.original.sent_count}
        failed={row.original.failed_count}
        total={row.original.total}
        muted={row.original.status === "paused"}
      />
    ),
  },
  {
    accessorKey: "created_at",
    header: "Date",
    enableSorting: true,
    cell: ({ row }) => formatDate(row.original.created_at),
  },
];

export function CampaignsView({
  params,
  page,
  tabCounts,
}: {
  params: EmailCampaignsSearchParams;
  page: Page<EmailCampaignRow>;
  tabCounts: ListTabCounts;
}) {
  const router = useRouter();
  const [isOpening, startOpening] = useTransition();
  usePendingNavigation(isOpening);

  const { setParams, resetFilters, activeFilterCount, isPending } = useListParams(
    emailCampaignsSearchParamsSchema,
    params,
  );

  // Sending outlives the request that started it, so the rows this page was rendered with go stale
  // on their own. Anything still running keeps its counters current here.
  const rows = useLiveCampaigns(page.items);

  const pagination = useMemo(
    () => ({
      page: params.page,
      pageSize: PAGE_SIZE,
      total: page.total,
      onPageChange: (next: number) => setParams({ page: next }),
    }),
    [page.total, params.page, setParams],
  );

  const sorting = useMemo(
    () => ({
      sortBy: params.sort_by,
      sortDir: params.sort_dir,
      onSortChange: (sortBy: string, sortDir: "asc" | "desc") =>
        setParams({
          sort_by: sortBy as EmailCampaignsSearchParams["sort_by"],
          sort_dir: sortDir,
        }),
    }),
    [params.sort_by, params.sort_dir, setParams],
  );

  return (
    <>
      <FilterTabs
        tabs={CAMPAIGNS_TABS}
        params={params}
        counts={tabCounts}
        onSelect={(patch) => setParams(patch)}
      />

      {/* The tabs already cover every status, so the row below only searches. */}
      <FilterBar activeCount={activeFilterCount} onReset={resetFilters}>
        <SearchInput
          label="Search campaigns by subject"
          placeholder="Search by subject..."
          value={params.q}
          onChange={(q) => setParams({ q }, { replace: true })}
          className="max-w-xs"
        />
      </FilterBar>

      <DataTable
        columns={columns}
        data={rows}
        getRowId={(row) => row._id}
        onRowClick={(row) => {
          // The list's own query rides along so "All campaigns" returns to this search, tab and page.
          const back = buildQueryString(emailCampaignsSearchParamsSchema, params).slice(1);
          const href = `/emails/history/${row._id}${back ? `?back=${encodeURIComponent(back)}` : ""}`;
          startOpening(() => router.push(href));
        }}
        emptyTitle={activeFilterCount > 0 ? "No matching campaigns" : "No campaigns yet"}
        emptyMessage={
          activeFilterCount > 0
            ? "Nothing matches these filters. Clear them to see every campaign."
            : "Campaigns you send from Compose show up here."
        }
        isPending={isPending || isOpening}
        pagination={pagination}
        sorting={sorting}
      />
    </>
  );
}
