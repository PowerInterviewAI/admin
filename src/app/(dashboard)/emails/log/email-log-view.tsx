"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useMemo, useState, useTransition } from "react";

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
  EMAIL_LOG_SOURCES,
  EMAIL_LOG_STATUS_LABELS,
  EMAIL_LOG_STATUSES,
  type EmailLog,
  type EmailLogRow,
} from "@/lib/schemas/email-log";
import { type EmailLogSearchParams, emailLogSearchParamsSchema } from "@/lib/search-params";
import { loadEmailLog } from "@/server/actions/email-logs";
import { exportEmailLogsCsv } from "@/server/actions/exports";

import { EmailLogDialog, EmailLogStatusBadge } from "./email-log-dialog";

const columns: ColumnDef<EmailLogRow, unknown>[] = [
  {
    accessorKey: "to_email",
    header: "Recipient",
    cell: ({ row }) => (
      <div className="flex max-w-64 flex-col">
        <span className="truncate font-medium">{row.original.to_email}</span>
        {row.original.to_name && (
          <span className="truncate text-xs text-muted-foreground">{row.original.to_name}</span>
        )}
      </div>
    ),
  },
  {
    accessorKey: "subject",
    header: "Subject",
    cell: ({ row }) => <span className="block max-w-md truncate">{row.original.subject}</span>,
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
      <span className="block max-w-xs truncate text-xs text-destructive">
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

  // The dialog opens on the row the table already has and fills in the body when it arrives.
  const [selected, setSelected] = useState<EmailLogRow | null>(null);
  const [detail, setDetail] = useState<EmailLog | null>(null);
  // Shown in the dialog in place of the body, with a retry: a toast alone would leave the dialog
  // on a skeleton that never resolves.
  const [loadError, setLoadError] = useState<{ id: string; message: string } | null>(null);
  const [isLoadingDetail, startLoadingDetail] = useTransition();

  const openLog = (row: EmailLogRow) => {
    setSelected(row);
    setDetail(null);
    setLoadError(null);
    startLoadingDetail(async () => {
      const result = await loadEmailLog(row._id);
      if (!result.ok) {
        setLoadError({ id: row._id, message: result.error });
        return;
      }
      setDetail(result.data);
    });
  };

  const closeLog = () => {
    setSelected(null);
    setDetail(null);
    setLoadError(null);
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
          label="Filter by source"
          allLabel="All sources"
          value={params.source}
          options={EMAIL_LOG_SOURCES}
          onChange={(source) => setParams({ source })}
          formatOption={(source) => EMAIL_LOG_SOURCE_LABELS[source]}
          className="w-44"
        />
        <FilterSelect
          label="Filter by status"
          allLabel="All statuses"
          value={params.status}
          options={EMAIL_LOG_STATUSES}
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
        onRowClick={openLog}
        emptyTitle="No emails"
        emptyMessage="No emails match these filters."
        isPending={isPending}
        pagination={pagination}
        sorting={sorting}
        defaultHiddenColumns={HIDDEN_BY_DEFAULT}
        toolbar={<ExportButton run={() => exportEmailLogsCsv(params)} />}
      />

      <EmailLogDialog
        log={selected}
        // A slow response for a row clicked earlier must not fill in the one open now.
        detail={detail && selected && detail._id === selected._id ? detail : null}
        isLoading={isLoadingDetail}
        error={loadError && selected && loadError.id === selected._id ? loadError.message : null}
        onRetry={() => selected && openLog(selected)}
        onClose={closeLog}
      />
    </>
  );
}
