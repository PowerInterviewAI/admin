import { deviceLabel } from "@/lib/device";

/**
 * A request's device as the OS, architecture and app version ("Windows x64 v1.10.8"), with the
 * raw user agent on hover for when one device is being chased.
 */
export function DeviceLabel({
  userAgent,
  fallback = "Unknown device",
}: {
  userAgent: string | null | undefined;
  /** For a row with no device to name: the other views' words by default. */
  fallback?: string;
}) {
  if (!userAgent) return <span className="text-muted-foreground">{fallback}</span>;
  return (
    <span className="whitespace-nowrap text-sm" title={userAgent}>
      {deviceLabel(userAgent)}
    </span>
  );
}
