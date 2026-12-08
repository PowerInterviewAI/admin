export type DeviceOs = "Windows" | "macOS" | "Linux" | "ChromeOS" | "iOS" | "Android";

/** What sent the request: the app naming its version, the app from before it did, or a browser. */
export type DeviceSource = "app" | "older-app" | "browser" | "unknown";

export interface ParsedDevice {
  os: DeviceOs | null;
  arch: string | null;
  version: string | null;
  osRelease: string | null;
  source: DeviceSource;
  /** The one way the admin names a device, on every page and in every export. */
  label: string;
}

const PLATFORMS: Record<string, DeviceOs> = {
  win32: "Windows",
  darwin: "macOS",
  linux: "Linux",
};

/**
 * The client's token, `PowerInterviewAI/<version> (<platform>; <arch>; <os release>)`. Its main
 * process sends it alone; its renderer appends it to Chromium's user agent, because the ASR
 * sockets it opens cannot set a header. So it is looked for anywhere in the string.
 */
const APP_TOKEN = /PowerInterviewAI\/(\S+) \(([^;]+); ([^;]+); ([^)]+)\)/;

const SOURCE_NOTES: Record<Exclude<DeviceSource, "app">, string> = {
  // An app from before it sent its token on every socket: Chromium's user agent with Electron's
  // version in it, which is not the app's.
  "older-app": "older app",
  browser: "browser",
  // Not the app and not a browser (a script, another Electron program): said, so a bare
  // "Linux x64" is never read as an app session.
  unknown: "other",
};

/**
 * `macOS arm64 v1.10.7` for the app; a request that names no app version says what it was
 * instead (`Windows x64 (browser)`), so it is never passed off as an app session.
 */
function labelOf(
  os: DeviceOs | null,
  arch: string | null,
  version: string | null,
  source: DeviceSource,
): string {
  const head = [os, arch].filter(Boolean).join(" ");
  if (source === "app") {
    const parts = [head, version ? `v${version}` : null].filter(Boolean);
    return parts.length > 0 ? parts.join(" ") : "Unknown device";
  }
  const note = SOURCE_NOTES[source];
  const named = [head, version ? `v${version}` : null].filter(Boolean).join(" ");
  if (!named)
    return note ? note[0].toUpperCase() + note.slice(1) : "Unknown device";
  return note ? `${named} (${note})` : named;
}

export function parseDevice(
  userAgent: string | null | undefined,
): ParsedDevice {
  const ua = userAgent ?? "";
  const app = APP_TOKEN.exec(ua);
  if (app) {
    const [, version, platform, arch, osRelease] = app;
    const os = PLATFORMS[platform.trim()] ?? null;
    const archName = arch.trim() || null;
    return {
      os,
      arch: archName,
      version,
      osRelease: osRelease.trim(),
      source: "app",
      label: labelOf(os, archName, version, "app"),
    };
  }

  let os: DeviceOs | null = null;
  // Phones first: an iPhone's user agent says "like Mac OS X" and Android's says "Linux". An iPad
  // on iPadOS 13 or later asks for desktop sites and sends a Mac's user agent with no iPad token,
  // so it reads as macOS; nothing in the string tells the two apart reliably.
  if (/iPhone|iPad|iPod/.test(ua)) os = "iOS";
  else if (/Android/.test(ua)) os = "Android";
  else if (/Windows NT/.test(ua)) os = "Windows";
  else if (/Macintosh|Mac OS X/.test(ua)) os = "macOS";
  else if (/CrOS/.test(ua)) os = "ChromeOS";
  else if (/Linux/.test(ua)) os = "Linux";

  let arch: string | null = null;
  if (/\b(Win64|x64|x86_64)\b/.test(ua)) arch = "x64";
  else if (/\b(arm64|aarch64)\b/i.test(ua)) arch = "arm64";

  // Electron's default user agent names the program and its own version (`power-interview-ai/1.9.2`, or the product name with its spaces, `Power Interview AI/1.9.2`).
  const olderVersion = /power[ -]?interview[^/]*?\/(\d\S*)/i.exec(ua)?.[1] ?? null;
  // Only with this app's name: any other Electron program (an API client, another desktop app) is
  // not this app.
  const electron = /Electron\//.test(ua);
  const source: DeviceSource =
    electron && /power[ -]?interview/i.test(ua)
    ? "older-app"
    : !electron && /Mozilla\//.test(ua)
      ? "browser"
      : "unknown";
  return {
    os,
    arch,
    version: source === "older-app" ? olderVersion : null,
    osRelease: null,
    source,
    label: labelOf(os, arch, source === "older-app" ? olderVersion : null, source),
  };
}

/** The label alone, for a cell or an export column; empty input reads as an empty string. */
export function deviceLabel(userAgent: string | null | undefined): string {
  return userAgent ? parseDevice(userAgent).label : "";
}
