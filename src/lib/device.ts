export type DeviceOs = "Windows" | "macOS" | "Linux";

export interface ParsedDevice {
  os: DeviceOs | null;
  arch: string | null;
  version: string | null;
  osRelease: string | null;
  label: string;
}

const PLATFORMS: Record<string, DeviceOs> = {
  win32: "Windows",
  darwin: "macOS",
  linux: "Linux",
};

const APP_UA = /^PowerInterviewAI\/(\S+) \(([^;]+); ([^;]+); ([^)]+)\)/;

function label(
  os: DeviceOs | null,
  arch: string | null,
  version: string | null,
  kind: "app" | "old-app" | "browser" | null = "app",
): string {
  const head = [os, arch].filter(Boolean).join(" ");
  if (kind === "browser") return head ? `${head} · browser` : "Browser";
  if (kind === "old-app")
    return head ? `${head} · app, version unknown` : "App, version unknown";
  if (!head) return "Unknown device";
  return version ? `${head} · v${version}` : head;
}

/**
 * The client sends `PowerInterviewAI/<version> (<platform>; <arch>; <os release>)`. The renderer's
 * ASR socket sends Chromium's own UA, which backend writes over the session's until the next ping,
 * so that shape still yields the OS. Its Electron version is not the app version and is dropped.
 */
export function parseDevice(userAgent: string): ParsedDevice {
  const app = APP_UA.exec(userAgent);
  if (app) {
    const [, version, platform, arch, osRelease] = app;
    const os = PLATFORMS[platform.trim()] ?? null;
    const archName = arch.trim() || null;
    return {
      os,
      arch: archName,
      version,
      osRelease: osRelease.trim(),
      label: label(os, archName, version),
    };
  }

  let os: DeviceOs | null = null;
  if (/Windows NT/.test(userAgent)) os = "Windows";
  else if (/Macintosh|Mac OS X/.test(userAgent)) os = "macOS";
  else if (/Linux/.test(userAgent)) os = "Linux";

  let arch: string | null = null;
  if (/\b(Win64|x64|x86_64)\b/.test(userAgent)) arch = "x64";
  else if (/\b(arm64|aarch64)\b/i.test(userAgent)) arch = "arm64";

  // A browser string names no app version, so it is labelled as what it is rather than passed
  // off as an app session. `Electron/` is the app itself from before it sent its own user agent
  // on every socket; anything else is the website.
  const kind = /Electron\//.test(userAgent)
    ? "old-app"
    : /Mozilla\//.test(userAgent)
      ? "browser"
      : null;
  return {
    os,
    arch,
    version: null,
    osRelease: null,
    label: label(os, arch, null, kind),
  };
}
