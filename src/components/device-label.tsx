import { deviceInfo, deviceLabel } from "@/lib/device";

/**
 * A request's device as the OS, architecture and app version ("Windows x64 v1.10.8"), with the
 * compact device info on hover (`PowerInterviewAI/1.10.8 (win32; x64; 10.0.19045)`) for when one
 * device is being chased.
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
    <span className="whitespace-nowrap text-sm" title={deviceInfo(userAgent)}>
      {deviceLabel(userAgent)}
    </span>
  );
}
