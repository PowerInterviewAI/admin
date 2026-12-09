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

const PLATFORM_TOKENS: Record<DeviceOs, string> = {
  Windows: "win32",
  macOS: "darwin",
  Linux: "linux",
  ChromeOS: "cros",
  iOS: "ios",
  Android: "android",
};

/** The OS release a browser-style user agent states: `Windows NT 10.0` -> `10.0`, `Mac OS X 10_15_7` -> `10.15.7`. */
function osReleaseOf(ua: string): string | null {
  const windows = /Windows NT ([\d.]+)/.exec(ua);
  if (windows) return windows[1];
  const mac = /Mac OS X ([\d_.]+)/.exec(ua);
  if (mac) return mac[1].replace(/_/g, ".");
  const android = /Android ([\d.]+)/.exec(ua);
  if (android) return android[1];
  const ios = /OS ([\d_]+) like Mac OS X/.exec(ua);
  if (ios) return ios[1].replace(/_/g, ".");
  return null;
}

/**
 * The device in the client's own token shape, `PowerInterviewAI/1.10.8 (win32; x64; 10.0.19045)`,
 * which is what the admin shows wherever a request's device is spelled out (the audit-log detail,
 * the hover on a device cell, the exports) instead of the whole user agent. Chromium's string runs
 * to 200 characters, and nothing in it but the app version, the platform, the architecture and the
 * OS release says anything about the device.
 *
 * The app's token is returned as sent. A request without one is put in the same shape from what
 * its user agent does say: an older app build as `power-interview-ai/1.9.2 (win32; x64; 10.0)` (the
 * name and version Electron's default string carried, `PowerInterview` when no name is found), a browser as `Chrome/144 (win32; x64;
 * 10.0)`. Anything else (a script, another program) keeps its first product token, never the
 * whole string.
 */
export function deviceInfo(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "";
  const token = APP_TOKEN.exec(ua);
  if (token) return token[0];

  const parsed = parseDevice(ua);
  const details = [
    parsed.os ? PLATFORM_TOKENS[parsed.os] : null,
    parsed.arch,
    osReleaseOf(ua),
  ].filter(Boolean);
  const tail = details.length > 0 ? ` (${details.join("; ")})` : "";

  if (parsed.source === "older-app") {
    const name = /(power[ -]?interview[^/]*?)\/\d/i.exec(ua)?.[1]?.trim() ?? "PowerInterview";
    return `${name}${parsed.version ? `/${parsed.version}` : ""}${tail}`;
  }
  if (parsed.source === "browser") {
    // Tried most specific first: Edge and Opera also say Chrome, Chrome also says Safari, and a
    // single alternation would match whichever name comes first in the string.
    const BROWSERS: [RegExp, string][] = [
      [/Edg(?:e|A|iOS)?\/(\d+)/, "Edge"],
      [/OPR\/(\d+)/, "Opera"],
      [/(?:Firefox|FxiOS)\/(\d+)/, "Firefox"],
      [/(?:Chrome|CriOS)\/(\d+)/, "Chrome"],
      [/Version\/(\d+).*Safari/, "Safari"],
    ];
    for (const [pattern, name] of BROWSERS) {
      const match = pattern.exec(ua);
      if (match) return `${name}/${match[1]}${tail}`;
    }
    return `Browser${tail}`;
  }
  const first = ua.split(/\s+/)[0].slice(0, 60);
  return `${first}${tail}`;
}
