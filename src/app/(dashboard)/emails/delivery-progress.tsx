import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * Delivered and failed as two segments of one bar, so "how far did this get, and did any of it go
 * wrong" reads at a glance instead of from two numbers side by side.
 */
export function DeliveryProgress({
  sent,
  failed,
  total,
  size = "sm",
  muted = false,
}: {
  sent: number;
  failed: number;
  total: number;
  size?: "sm" | "lg";
  /** Greys the delivered segment, for a paused run. */
  muted?: boolean;
}) {
  const sentPct = total === 0 ? 0 : (sent / total) * 100;
  const failedPct = total === 0 ? 0 : (failed / total) * 100;

  return (
    <div className={cn("flex min-w-36 flex-col", size === "lg" ? "gap-2" : "gap-1")}>
      <div
        className={cn(
          "flex w-full overflow-hidden rounded-full bg-muted",
          size === "lg" ? "h-2.5" : "h-1.5",
        )}
        role="progressbar"
        aria-valuenow={Math.round(sentPct + failedPct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${formatNumber(sent)} of ${formatNumber(total)} delivered, ${formatNumber(failed)} failed`}
      >
        <div
          className={cn(
            "h-full transition-[width] duration-500",
            muted ? "bg-muted-foreground/50" : "bg-emerald-500",
          )}
          style={{ width: `${sentPct}%` }}
        />
        <div className="h-full bg-destructive transition-[width] duration-500" style={{ width: `${failedPct}%` }} />
      </div>
      <span className={cn("text-muted-foreground tabular-nums", size === "lg" ? "text-sm" : "text-xs")}>
        <span className="font-medium text-foreground">{formatNumber(sent)}</span> of{" "}
        {formatNumber(total)} delivered
        {failed > 0 && <span className="text-destructive"> · {formatNumber(failed)} failed</span>}
      </span>
    </div>
  );
}
