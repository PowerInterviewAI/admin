import { parseDevice } from "@/lib/device";

/**
 * A request's device as the OS, architecture and app version ("Windows x64 · v1.10.8"), with the
 * raw user agent on hover for when one device is being chased.
 */
export function DeviceLabel({
  userAgent,
}: {
  userAgent: string | null | undefined;
}) {
  if (!userAgent) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="whitespace-nowrap text-sm" title={userAgent}>
      {parseDevice(userAgent).label}
    </span>
  );
}
