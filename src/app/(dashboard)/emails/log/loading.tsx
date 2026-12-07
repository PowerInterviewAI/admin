import { TablePageSkeleton } from "@/components/table-skeleton";

export default function Loading() {
  return <TablePageSkeleton columns={5} rows={10} filters={3} tabs={4} />;
}
