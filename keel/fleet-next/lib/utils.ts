// Shared UI utilities for platform-aware shortcuts, locale-aware dates, and other helpers.

/**
 * Returns the platform-aware command key display string.
 * On macOS/iOS: "⌘K", on Windows/Linux: "Ctrl+K"
 */
export function cmdKey(): string {
  if (typeof navigator === "undefined") return "Ctrl+K";
  return /Mac|iPhone|iPad/i.test(navigator.platform) ? "⌘K" : "Ctrl+K";
}

/**
 * Returns the platform-aware control/command key symbol.
 * On macOS/iOS: "⌘", on Windows/Linux: "Ctrl"
 */
export function cmdSymbol(): string {
  if (typeof navigator === "undefined") return "Ctrl";
  return /Mac|iPhone|iPad/i.test(navigator.platform) ? "⌘" : "Ctrl";
}

/**
 * Returns the platform-aware shift key symbol.
 * On macOS/iOS: "⇧", on Windows/Linux: "Shift"
 */
export function shiftSymbol(): string {
  if (typeof navigator === "undefined") return "Shift";
  return /Mac|iPhone|iPad/i.test(navigator.platform) ? "⇧" : "Shift";
}

/**
 * Returns the platform-aware alt/option key symbol.
 * On macOS/iOS: "⌥", on Windows/Linux: "Alt"
 */
export function altSymbol(): string {
  if (typeof navigator === "undefined") return "Alt";
  return /Mac|iPhone|iPad/i.test(navigator.platform) ? "⌥" : "Alt";
}

/**
 * Formats a keyboard shortcut in a platform-aware way.
 * Example: formatShortcut("k") → "⌘K" (macOS) or "Ctrl+K" (Windows/Linux)
 * Example: formatShortcut("shift+k") → "⌘⇧K" (macOS) or "Ctrl+Shift+K" (Windows/Linux)
 */
export function formatShortcut(keys: string): string {
  if (typeof navigator === "undefined") {
    // Default to Windows/Linux format for SSR
    return keys
      .split("+")
      .map((k) => (k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1)))
      .join("+");
  }

  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform);
  const parts = keys.split("+").map((k) => k.toLowerCase().trim());

  return parts
    .map((part) => {
      switch (part) {
        case "ctrl":
        case "control":
        case "cmd":
        case "command":
        case "meta":
          return isMac ? "⌘" : "Ctrl";
        case "shift":
          return isMac ? "⇧" : "Shift";
        case "alt":
        case "option":
          return isMac ? "⌥" : "Alt";
        default:
          return part.length === 1 ? part.toUpperCase() : part;
      }
    })
    .join(isMac ? "" : "+");
}

/**
 * Returns a locale-aware date string.
 * Uses the user's browser locale for formatting.
 */
export function formatLocaleDate(date: Date | string | number, options?: Intl.DateTimeFormatOptions): string {
  const d = date instanceof Date ? date : new Date(date);
  const locale = typeof navigator !== "undefined" ? navigator.language : "en-US";
  const defaultOptions: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
    ...options,
  };
  return d.toLocaleDateString(locale, defaultOptions);
}

/**
 * Returns a locale-aware relative time string (e.g., "2 hours ago", "yesterday").
 */
export function formatRelativeTime(date: Date | string | number): string {
  const d = date instanceof Date ? date : new Date(date);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffSecs / 60);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  const locale = typeof navigator !== "undefined" ? navigator.language : "en-US";
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });

  if (diffSecs < 60) return rtf.format(-diffSecs, "second");
  if (diffMins < 60) return rtf.format(-diffMins, "minute");
  if (diffHours < 24) return rtf.format(-diffHours, "hour");
  if (diffDays < 7) return rtf.format(-diffDays, "day");
  if (diffDays < 30) return rtf.format(-Math.floor(diffDays / 7), "week");
  if (diffDays < 365) return rtf.format(-Math.floor(diffDays / 30), "month");
  return rtf.format(-Math.floor(diffDays / 365), "year");
}

/**
 * Checks if the app is running in Electron.
 */
export function isElectron(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Electron/i.test(navigator.userAgent);
}

/**
 * Checks if the app is running in Tauri.
 */
export function isTauri(): boolean {
  if (typeof window === "undefined") return false;
  return "__TAURI__" in window;
}

/**
 * Returns a human-readable connection status string.
 */
export function connectionStatus(connected: boolean): string {
  return connected ? "Connected" : "Disconnected";
}