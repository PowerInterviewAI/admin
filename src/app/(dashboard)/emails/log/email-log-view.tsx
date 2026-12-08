"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useMemo, useRef, useState } from "react";

import { DataTable } from "@/components/data-table";
import { ExportButton } from "@/components/export-button";
import { FilterTabs } from "@/components/filter-tabs";
import { DateRangeFilter, FilterBar, FilterSelect, SearchInput } from "@/components/filters";
import { useListParams } from "@/hooks/use-list-params";
import { formatDate } from "@/lib/format";
import { EMAIL_LOG_TABS, type ListTabCounts } from "@/lib/list-tabs";
import type { Page } from "@/lib/schemas/common";
import {
  EMAIL_LOG_SOURCE_LABELS,
  EMAIL_LOG_STATUS_LABELS,
  EMAIL_LOG_FILTER_STATUSES,
  type EmailLog,
  type EmailLogRow,
} from "@/lib/schemas/email-log";
import { type EmailLogSearchParams, emailLogSearchParamsSchema } from "@/lib/search-params";
import { cn } from "@/lib/utils";
import { loadEmailLog } from "@/server/actions/email-logs";
import { exportEmailLogsCsv } from "@/server/actions/exports";

import { EmailLogDialog, EmailLogStatusBadge } from "./email-log-dialog";

const columns: ColumnDef<EmailLogRow, unknown>[] = [
  {
    accessorKey: "to_email",
    header: "Recipient",
    cell: ({ row }) => (
      <div className="flex max-w-60 flex-col">
        <span className="truncate font-medium" title={row.original.to_email}>
          {row.original.to_email}
        </span>
        {row.original.to_name && (
          <span className="truncate text-xs text-muted-foreground" title={row.original.to_name}>
            {row.original.to_name}
          </span>
        )}
      </div>
    ),
  },
  {
    accessorKey: "subject",
    header: "Subject",
    cell: ({ row }) => (
      <span
        // Narrower below 2xl so the default columns fit a 1280px screen without scrolling.
        className={cn(
          "block max-w-xs truncate 2xl:max-w-md",
          !row.original.subject && "text-muted-foreground",
        )}
        title={row.original.subject || undefined}
      >
        {row.original.subject || "(No subject)"}
      </span>
    ),
  },
  {
    accessorKey: "source",
    header: "Source",
    cell: ({ row }) => (
      <span className="text-muted-foreground">{EMAIL_LOG_SOURCE_LABELS[row.original.source]}</span>
    ),
  },
  {
    accessorKey: "status",
    header: "Status",
    cell: ({ row }) => <EmailLogStatusBadge status={row.original.status} />,
  },
  {
    accessorKey: "error",
    header: "Error",
    cell: ({ row }) => (
      <span
        className={cn(
          "block max-w-xs truncate text-xs",
          row.original.status === "failed" ? "text-destructive" : "text-muted-foreground",
        )}
        title={row.original.error ?? undefined}
      >
        {row.original.error ?? ""}
      </span>
    ),
  },
  {
    accessorKey: "created_at",
    header: "When",
    enableSorting: true,
    cell: ({ row }) => formatDate(row.original.created_at),
  },
];

/** The reason is in the dialog; as a column it is mostly empty and only wanted when triaging. */
const HIDDEN_BY_DEFAULT = ["error"];

export function EmailLogView({
  params,
  page,
  tabCounts,
}: {
  params: EmailLogSearchParams;
  page: Page<EmailLogRow>;
  tabCounts: ListTabCounts;
}) {
  const { setParams, resetFilters, activeFilterCount, isPending } = useListParams(
    emailLogSearchParamsSchema,
    params,
  );

  // The dialog opens on the row the table already has and fills in the body when it arrives. Only
  // the reply for the row opened last is applied: rows can be opened faster than bodies load, and
  // an earlier, slower reply must neither replace the open row's body nor end its loading state.
  const [selected, setSelected] = useState<EmailLogRow | null>(null);
  const [detail, setDetail] = useState<EmailLog | null>(null);
  // Shown in the dialog in place of the body, with a retry: a toast alone would leave the dialog
  // on a skeleton that never resolves.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  // A token per request rather than the row id, so opening the same row twice cannot let the first
  // reply land after the second.
  const latestRequest = useRef(0);

  const openLog = async (row: EmailLogRow) => {
    const request = ++latestRequest.current;
    setSelected(row);
    setDetail(null);
    setLoadError(null);
    setIsLoadingDetail(true);

    let next: { detail: EmailLog } | { error: string };
    try {
      const result = await loadEmailLog(row._id);
      next = result.ok ? { detail: result.data } : { error: result.error };
    } catch {
      // A server action call rejects outright when the request never completes (offline, or a
      // deploy changed the action's id).
      next = { error: "Could not reach the server to load this email" };
    }
    if (latestRequest.current !== request) return;

    if ("detail" in next) setDetail(next.detail);
    else setLoadError(next.error);
    setIsLoadingDetail(false);
  };

  const closeLog = () => {
    latestRequest.current += 1;
    setSelected(null);
    setDetail(null);
    setLoadError(null);
    setIsLoadingDetail(false);
  };

  const pagination = useMemo(
    () => ({
      page: params.page,
      pageSize: params.per_page,
      total: page.total,
      onPageChange: (next: number) => setParams({ page: next }),
      onPageSizeChange: (next: number) => setParams({ per_page: next }),
    }),
    [page.total, params.page, params.per_page, setParams],
  );

  const sorting = useMemo(
    () => ({
      sortBy: "created_at",
      sortDir: params.sort_dir,
      onSortChange: (_sortBy: string, sortDir: "asc" | "desc") => setParams({ sort_dir: sortDir }),
    }),
    [params.sort_dir, setParams],
  );

  return (
    <>
      <FilterTabs
        tabs={EMAIL_LOG_TABS}
        params={params}
        counts={tabCounts}
        onSelect={(patch) => setParams(patch)}
      />

      <FilterBar activeCount={activeFilterCount} onReset={resetFilters}>
        <SearchInput
          label="Search by recipient or subject"
          placeholder="Search recipient or subject..."
          value={params.q}
          onChange={(q) => setParams({ q }, { replace: true })}
          className="max-w-xs"
        />
        <FilterSelect
          label="Filter by status"
          allLabel="All statuses"
          value={params.status}
          options={EMAIL_LOG_FILTER_STATUSES}
          onChange={(status) => setParams({ status })}
          formatOption={(status) => EMAIL_LOG_STATUS_LABELS[status]}
          className="w-40"
        />
        <DateRangeFilter
          from={params.from}
          to={params.to}
          onChange={({ from, to }) => setParams({ from, to })}
        />
      </FilterBar>

      <DataTable
        columns={columns}
        data={page.items}
        getRowId={(row) => row._id}
        onRowClick={(row) => void openLog(row)}
        emptyTitle={activeFilterCount > 0 ? "No matching emails" : "No emails recorded yet"}
        emptyMessage={
          activeFilterCount > 0
            ? "Nothing matches these filters. Clear them to see every email."
            : "Emails show up here as they are sent, from the backend and from this dashboard."
        }
        isPending={isPending}
        pagination={pagination}
        sorting={sorting}
        defaultHiddenColumns={HIDDEN_BY_DEFAULT}
        toolbar={<ExportButton run={() => exportEmailLogsCsv(params)} />}
      />

      <EmailLogDialog
        log={selected}
        detail={detail}
        isLoading={isLoadingDetail}
        error={loadError}
        onRetry={() => selected && void openLog(selected)}
        onClose={closeLog}
      />
    </>
  );
}
