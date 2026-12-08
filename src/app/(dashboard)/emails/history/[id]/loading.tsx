import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <div className="flex flex-col">
      <Skeleton className="mb-3 h-4 w-28" />
      <div className="flex flex-col gap-2 pb-6">
        <Skeleton className="h-8 w-80" />
        <Skeleton className="h-4 w-64" />
      </div>
      <Skeleton className="h-52 rounded-xl" />
      <Skeleton className="mt-4 h-9 w-72" />
      <Skeleton className="mt-3 h-96 rounded-xl" />
    </div>
  );
}
