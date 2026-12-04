"use client";

// Shared settings helpers: a single bridge loader with honest error states and
// the canonical section registry used by both navigation and search.
//
// The registry is grouped into 9 categories for the redesigned Settings UI:
// MODELS & PROVIDERS · CAPABILITIES · PERMISSIONS & SECURITY
// WORKSPACE & PROJECTS · AUTOMATION · LIBRARY & DELIVERABLES
// APPEARANCE & ACCESSIBILITY · PRIVACY & DATA · SYSTEM & DIAGNOSTICS

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button, Skeleton } from "@/components/ui";
import { errMessage, isBridgeUnavailable } from "@/lib/api";
import type { IconName } from "@/components/icons";
import s from "./settings.module.css";

export interface BridgeData<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  unavailable: boolean;
  reload: () => void;
  setData: (value: T | null) => void;
}

export function useBridgeData<T>(loader: () => Promise<T>): BridgeData<T> {
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const [data, setDataState] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const result = await loaderRef.current();
      setDataState(result);
      setError(null);
      setUnavailable(false);
    } catch (err) {
      setError(errMessage(err));
      setUnavailable(isBridgeUnavailable(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const setData = useCallback((value: T | null) => setDataState(value), []);
  return { data, loading, error, unavailable, reload, setData };
}

export function PanelState<T>({ query, children }: { query: BridgeData<T>; children: (data: T) => React.ReactNode }) {
  if (query.loading && query.data === null) {
    return (
      <div className={s.skeletonList} role="status" aria-label="Loading settings data">
        <Skeleton height={64} className={s.skeletonRow} />
        <Skeleton height={64} className={s.skeletonRow} />
        <Skeleton height={64} className={s.skeletonRow} />
      </div>
    );
  }
  if (query.data === null) {
    return (
      <div className={s.errorBox} role="alert">
        <strong>{query.unavailable ? "The local bridge is unavailable" : "Could not load this setting"}</strong>
        <p>{query.error ?? "No response from the bridge."}</p>
        <p className={s.muted}>Start `keel fleet` and confirm this app's bridge token matches the bridge process.</p>
        <Button onClick={query.reload}>Retry</Button>
      </div>
    );
  }
  return (
    <>
      {query.error && <p className={s.staleError} role="status">Last refresh failed: {query.error}. Showing the last loaded data.</p>}
      {children(query.data)}
    </>
  );
}

export function asArray<T>(value: unknown, key: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object") {
    const candidate = (value as Record<string, unknown>)[key];
    if (Array.isArray(candidate)) return candidate as T[];
  }
  return [];
}

export function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export type SectionId =
  // Models & Providers
  | "providers" | "credentials" | "models" | "default-model"
  // Capabilities
  | "skills" | "mcp-servers" | "tools" | "commands" | "workflows" | "plugins"
  // Permissions & Security
  | "permission-mode" | "allow-deny-rules" | "folder-trust" | "network-egress" | "screen-share" | "audit-history"
  // Workspace & Projects
  | "recent-workspaces" | "trusted-paths" | "project-instructions" | "excluded-folders" | "project-settings"
  // Automation
  | "schedules" | "run-history" | "automation-settings"
  // Library & Deliverables
  | "agent-files" | "previews" | "download-recover" | "library-settings"
  // Appearance & Accessibility
  | "theme" | "typography" | "motion" | "density" | "contrast" | "screen-reader" | "shortcuts"
  // Privacy & Data
  | "transcript-storage" | "retention" | "export-import" | "backups" | "storage-usage" | "cleanup"
  // System & Diagnostics
  | "bridge" | "version" | "health" | "resource-budgets" | "logs" | "startup-state" | "diagnostic-export"
  // Legacy sections kept for hash links / backward compatibility (Settings.tsx)
  | "general" | "usage" | "appearance" | "accessibility" | "reset" | "privacy"
  | "import-export" | "keel-code" | "keel-desktop" | "policies" | "admin"
  | "system" | "developer";

// The redesigned registry names a few glyphs that the current icon set does
// not define yet. Keep those names as data (the Icon component simply renders
// no path for an unknown name) and narrow to IconName at the single render
// site instead of dropping the intended icon choice.
export type SettingsIconName =
  | IconName
  | "target" | "monitor" | "eye-off" | "eye" | "archive" | "type" | "move"
  | "circle" | "keyboard" | "database" | "pie" | "broom" | "cpu" | "heart"
  | "gauge" | "file-text";

export interface SectionDef {
  id: SectionId;
  title: string;
  category: string;
  description: string;
  keywords: string;
  icon: SettingsIconName;
}

// Canonical registry, grouped into the new sidebar categories:
export const SETTINGS_SECTIONS: SectionDef[] = [
  // MODELS & PROVIDERS
  { id: "providers", title: "Providers", category: "MODELS & PROVIDERS", description: "Configured AI providers and their connection status.", keywords: "provider api key connection status", icon: "spark" },
  { id: "credentials", title: "Credentials", category: "MODELS & PROVIDERS", description: "API keys and session credentials for each provider.", keywords: "credentials api key session verify test", icon: "shield" },
  { id: "models", title: "Model catalog", category: "MODELS & PROVIDERS", description: "Discover and browse available models from each provider.", keywords: "model catalogue browse discover context length", icon: "list" },
  { id: "default-model", title: "Default model", category: "MODELS & PROVIDERS", description: "Set the default model for new agents and projects.", keywords: "default model agent project fallback", icon: "target" },

  // CAPABILITIES
  { id: "skills", title: "Skills", category: "CAPABILITIES", description: "Built-in and user skills with enable/disable and scope.", keywords: "skill capability enable disable scope", icon: "spark" },
  { id: "mcp-servers", title: "MCP servers", category: "CAPABILITIES", description: "Model Context Protocol server connections and health.", keywords: "mcp server connector health transport", icon: "link" },
  { id: "tools", title: "Tools", category: "CAPABILITIES", description: "Available tools, their sources and installation status.", keywords: "tool installed enabled requires-setup blocked", icon: "wrench" },
  { id: "commands", title: "Commands", category: "CAPABILITIES", description: "Slash commands catalogue with run/test capability.", keywords: "command slash run execute", icon: "command" },
  { id: "workflows", title: "Workflows", category: "CAPABILITIES", description: "Multi-step workflows discovered and executable.", keywords: "workflow routine steps execute", icon: "routine" },
  { id: "plugins", title: "Plugins", category: "CAPABILITIES", description: "Plugin extensions with status: installed/enabled/blocked.", keywords: "plugin extension installed enabled blocked", icon: "more" },

  // PERMISSIONS & SECURITY
  { id: "permission-mode", title: "Permission mode", category: "PERMISSIONS & SECURITY", description: "Choose how much the agent may do before asking.", keywords: "permission mode build accept-edits plan autopilot", icon: "shield" },
  { id: "allow-deny-rules", title: "Allow / Ask / Deny rules", category: "PERMISSIONS & SECURITY", description: "Tier-1 and Tier-2 tool permission rules with audit trail.", keywords: "allow ask deny tier rule policy", icon: "list" },
  { id: "folder-trust", title: "Folder trust", category: "PERMISSIONS & SECURITY", description: "Manage trusted workspaces and paths with risk warnings.", keywords: "trust folder workspace path revoke", icon: "folder" },
  { id: "network-egress", title: "Network egress", category: "PERMISSIONS & SECURITY", description: "Network access rules and command safety enforcement.", keywords: "network egress domain allowlist deny", icon: "link" },
  { id: "screen-share", title: "Screen-share safe mode", category: "PERMISSIONS & SECURITY", description: "Redact sensitive data when sharing your screen.", keywords: "screen share safe mode redact privacy", icon: "monitor" },
  { id: "audit-history", title: "Audit & decision history", category: "PERMISSIONS & SECURITY", description: "Review all permission decisions and policy changes.", keywords: "audit history decision permission log", icon: "clock" },

  // WORKSPACE & PROJECTS
  { id: "recent-workspaces", title: "Recent workspaces", category: "WORKSPACE & PROJECTS", description: "Quick access to recently opened projects.", keywords: "recent workspace project open history", icon: "clock" },
  { id: "trusted-paths", title: "Trusted paths", category: "WORKSPACE & PROJECTS", description: "All trusted folders with trust status and scope.", keywords: "trusted path scope verify", icon: "shield" },
  { id: "project-instructions", title: "Project instructions", category: "WORKSPACE & PROJECTS", description: "Project-specific CLAUDE.md and AGENTS.md files.", keywords: "instruction claude agents markdown", icon: "file" },
  { id: "excluded-folders", title: "Excluded folders", category: "WORKSPACE & PROJECTS", description: "Folders ignored by Keel in each project.", keywords: "exclude ignore folder pattern", icon: "eye-off" },
  { id: "project-settings", title: "Project-specific settings", category: "WORKSPACE & PROJECTS", description: "Per-project model, permissions and feature overrides.", keywords: "project model permission override", icon: "settings" },

  // AUTOMATION
  { id: "schedules", title: "Schedules & routines", category: "AUTOMATION", description: "Recurring tasks, cron schedules and one-shot reminders.", keywords: "schedule routine cron recurring reminder", icon: "calendar" },
  { id: "run-history", title: "Run history", category: "AUTOMATION", description: "Past executions with status, duration and output.", keywords: "run history execution status log", icon: "list" },
  { id: "automation-settings", title: "Automation settings", category: "AUTOMATION", description: "Pause/resume, timezone, default project for runs.", keywords: "pause resume timezone default", icon: "settings" },

  // LIBRARY & DELIVERABLES
  { id: "agent-files", title: "Agent-created files", category: "LIBRARY & DELIVERABLES", description: "Files created by agents with source task/session tracking.", keywords: "file agent create task session preview", icon: "file" },
  { id: "previews", title: "Previews & artifacts", category: "LIBRARY & DELIVERABLES", description: "Live previews, rendered output and interactive artifacts.", keywords: "preview artifact render interactive", icon: "eye" },
  { id: "download-recover", title: "Download, reveal & recover", category: "LIBRARY & DELIVERABLES", description: "Download files, reveal in finder, recover deleted items.", keywords: "download reveal recover trash finder", icon: "download" },
  { id: "library-settings", title: "Library settings", category: "LIBRARY & DELIVERABLES", description: "Storage location, retention and auto-cleanup rules.", keywords: "library storage retention cleanup", icon: "archive" },

  // APPEARANCE & ACCESSIBILITY
  { id: "theme", title: "Theme", category: "APPEARANCE & ACCESSIBILITY", description: "Dark, light or system theme with resolved preview.", keywords: "theme dark light system", icon: "sun" },
  { id: "typography", title: "Typography", category: "APPEARANCE & ACCESSIBILITY", description: "Font family, size, line height for UI and code.", keywords: "font size line-height typography", icon: "type" },
  { id: "motion", title: "Motion & animation", category: "APPEARANCE & ACCESSIBILITY", description: "Reduce motion, transition duration, parallax.", keywords: "motion animation reduce transition", icon: "move" },
  { id: "density", title: "Density & spacing", category: "APPEARANCE & ACCESSIBILITY", description: "Compact, comfortable or spacious layout density.", keywords: "density spacing compact comfortable", icon: "layout" },
  { id: "contrast", title: "Contrast & color", category: "APPEARANCE & ACCESSIBILITY", description: "High contrast mode, color-blind safe palette.", keywords: "contrast color blind palette", icon: "circle" },
  { id: "screen-reader", title: "Screen reader", category: "APPEARANCE & ACCESSIBILITY", description: "ARIA labels, live regions, announcement verbosity.", keywords: "screen reader aria live announce", icon: "volume" },
  { id: "shortcuts", title: "Keyboard shortcuts", category: "APPEARANCE & ACCESSIBILITY", description: "View and customise key bindings for all actions.", keywords: "shortcut key binding keyboard", icon: "keyboard" },

  // PRIVACY & DATA
  { id: "transcript-storage", title: "Transcript storage", category: "PRIVACY & DATA", description: "Where transcripts are stored, format and encryption.", keywords: "transcript storage format encryption", icon: "database" },
  { id: "retention", title: "Retention policy", category: "PRIVACY & DATA", description: "Auto-delete rules for transcripts and agent state.", keywords: "retention auto-delete ttl expire", icon: "trash" },
  { id: "export-import", title: "Export & import", category: "PRIVACY & DATA", description: "Full data export, selective import, migration tools.", keywords: "export import backup restore migrate", icon: "download" },
  { id: "backups", title: "Backups", category: "PRIVACY & DATA", description: "Automatic backup schedule, location and verification.", keywords: "backup schedule verify restore", icon: "archive" },
  { id: "storage-usage", title: "Local storage usage", category: "PRIVACY & DATA", description: "Disk usage breakdown by data type with cleanup.", keywords: "storage disk usage breakdown", icon: "pie" },
  { id: "cleanup", title: "Cleanup & maintenance", category: "PRIVACY & DATA", description: "Manual and scheduled cleanup of old data.", keywords: "cleanup maintenance purge optimize", icon: "broom" },

  // SYSTEM & DIAGNOSTICS
  { id: "bridge", title: "Bridge & runtime", category: "SYSTEM & DIAGNOSTICS", description: "Bridge process status, connection and configuration.", keywords: "bridge runtime process connection", icon: "cpu" },
  { id: "version", title: "Version & build", category: "SYSTEM & DIAGNOSTICS", description: "Keel version, commit, build date and channel.", keywords: "version build commit channel", icon: "info" },
  { id: "health", title: "Health checks", category: "SYSTEM & DIAGNOSTICS", description: "MCP servers, provider connectivity, system resources.", keywords: "health check mcp provider resource", icon: "heart" },
  { id: "resource-budgets", title: "Resource budgets", category: "SYSTEM & DIAGNOSTICS", description: "CPU, memory, token and API rate limits.", keywords: "budget cpu memory token rate limit", icon: "gauge" },
  { id: "logs", title: "Logs", category: "SYSTEM & DIAGNOSTICS", description: "Structured logs with filtering, search and export.", keywords: "log filter search export level", icon: "file-text" },
  { id: "startup-state", title: "Startup state", category: "SYSTEM & DIAGNOSTICS", description: "Boot sequence, loaded modules, feature flags.", keywords: "startup boot module feature flag", icon: "play" },
  { id: "diagnostic-export", title: "Diagnostic export", category: "SYSTEM & DIAGNOSTICS", description: "Redacted diagnostics bundle for support.", keywords: "diagnostic export support bundle redact", icon: "download" },
];

export const CATEGORY_ORDER = [
  "MODELS & PROVIDERS",
  "CAPABILITIES",
  "PERMISSIONS & SECURITY",
  "WORKSPACE & PROJECTS",
  "AUTOMATION",
  "LIBRARY & DELIVERABLES",
  "APPEARANCE & ACCESSIBILITY",
  "PRIVACY & DATA",
  "SYSTEM & DIAGNOSTICS",
] as const;