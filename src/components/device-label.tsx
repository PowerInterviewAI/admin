import { deviceLabel } from "@/lib/device";

/**
 * A request's device as the OS, architecture and app version ("Windows x64 v1.10.8"), with the
 * raw user agent on hover for when one device is being chased.
 */
export function DeviceLabel({
  userAgent,
}: {
  userAgent: string | null | undefined;
}) {
  // The same words the other views use for a request that named no device.
  if (!userAgent) return <span className="text-muted-foreground">Unknown device</span>;
  return (
    <span className="whitespace-nowrap text-sm" title={userAgent}>
      {deviceLabel(userAgent)}
    </span>
  );
}
