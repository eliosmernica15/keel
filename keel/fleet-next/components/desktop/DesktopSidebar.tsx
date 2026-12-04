"use client";

// Desktop-style sidebar. The layout and interaction map follow the reference
// desktop clone; every row comes from the bridge or from explicit local
// preferences. Nothing is presented as a session, project or routine unless
// the bridge actually reported it.

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { useApp } from "@/lib/state";
import type { DesktopPage, Surface } from "@/lib/types";
import { Icon, KeelMark, type IconName } from "@/components/icons";
import { Button, Dialog } from "@/components/ui";
import { formatShortcut } from "@/lib/utils";
import s from "./desktop.module.css";

export type DesktopMode = "chat" | "code";
export type ShellDestination = Surface | "capabilities" | "settings";

export interface DesktopSidebarProps {
  mode: DesktopMode;
  onModeChange: (mode: DesktopMode) => void;
  destination: ShellDestination;
  page: DesktopPage;
  onPage: (page: DesktopPage) => void;
  onSurface: (surface: Surface) => void;
  onDestination: (destination: "capabilities" | "settings") => void;
  onNewTask: () => void;
  onOpenFolder: () => void;
  onNewProject: () => void;
  onEditSidebar: () => void;
  onCommandPalette: () => void;
  onToggleSidebar: () => void;
  onToggleTerminal: () => void;
  onToggleContext: () => void;
  onTheme: () => void;
  onZoom: (delta: number | "reset") => void;
  onReload: () => void;
  onCheckUpdates: () => void;
  onAbout: () => void;
  onEditCommand: (command: "undo" | "redo" | "cut" | "copy" | "paste" | "delete" | "selectAll") => void;
  onBack: () => void;
  onForward: () => void;
  canBack: boolean;
  canForward: boolean;
  onOpenSession: (id: string) => void;
  onOpenProject: (id: string) => void;
}

type MenuGroup = "File" | "Edit" | "View" | "Go" | "Help";

interface BotItem { id: string; name?: string; last_activity?: string | number; notes?: string; project_id?: string; }
interface ProjectItem { id: string; name?: string; path?: string; }

function arrayOf<T>(input: unknown, key: string): T[] {
  if (Array.isArray(input)) return input as T[];
  if (input && typeof input === "object") {
    const value = (input as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function timeOf(value?: string | number): number {
  if (value == null) return 0;
  const n = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
  return Number.isFinite(n) ? n : 0;
}

function labelOf(item: BotItem): string {
  return item.name || item.id;
}

/** Only group a session under a project when the bridge actually linked them. */
function projectKeyOf(item: BotItem, project: ProjectItem): string {
  const explicit = text(item.project_id);
  if (explicit) return explicit;
  const name = project.name ?? project.path ?? "";
  return name && `${String(item.name ?? "")} ${text(item.notes)}`.toLowerCase().includes(name.toLowerCase()) ? project.id : "";
}

function readPinned(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem("keel-desktop-pinned") ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch { return []; }
}

const CHAT_NAV: Array<{ page: DesktopPage; label: string; icon: IconName; action?: true }> = [
  { page: "surface", label: "New", icon: "plus", action: true },
  { page: "projects", label: "Projects", icon: "folder" },
  { page: "artifacts", label: "Artifacts", icon: "library" },
  { page: "scheduled", label: "Scheduled", icon: "clock" },
  { page: "customize", label: "Customize", icon: "capabilities" },
];

const CODE_NAV: Array<{ page: DesktopPage; label: string; icon: IconName; action?: true }> = [
  { page: "surface", label: "New", icon: "plus", action: true },
  { page: "customize", label: "Customize", icon: "capabilities" },
];

const MENU_GROUPS: MenuGroup[] = ["File", "Edit", "View", "Go", "Help"];

export default function DesktopSidebar(props: DesktopSidebarProps) {
  const { desktopNav, notify } = useApp();
  const [menu, setMenu] = useState<MenuGroup | null>(null);
  const [userOpen, setUserOpen] = useState(false);
  const [notice, setNotice] = useState<"language" | "changelog" | "learn" | "signout" | null>(null);
  const [bots, setBots] = useState<BotItem[]>([]);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [dataError, setDataError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [sortByName, setSortByName] = useState(false);
  const [pinned, setPinned] = useState<string[]>(readPinned);
  const popoverRef = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [botsResult, projectsResult] = await Promise.allSettled([
        bridge.listBots(), bridge.projects(),
      ]);
      if (!alive) return;
      if (botsResult.status === "fulfilled") {
        setBots(arrayOf<BotItem>(botsResult.value, "bots").filter((b) => !!b && typeof b.id === "string"));
      } else setDataError(isBridgeUnavailable(botsResult.reason) ? "Bridge unavailable" : errMessage(botsResult.reason));
      if (projectsResult.status === "fulfilled") {
        setProjects(arrayOf<ProjectItem>(projectsResult.value, "projects").filter((p) => !!p && typeof p.id === "string"));
      }
    })();
    return () => { alive = false; };
  }, []);

  const closeAll = useCallback(() => { setMenu(null); setUserOpen(false); }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current && !popoverRef.current.contains(target)) setMenu(null);
      if (userRef.current && !userRef.current.contains(target)) setUserOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeAll(); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [closeAll]);

  const togglePin = useCallback((id: string) => {
    setPinned((prev) => {
      const next = prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id];
      try { localStorage.setItem("keel-desktop-pinned", JSON.stringify(next)); } catch { /* ignore */ }
      notify(prev.includes(id) ? "Session unpinned from this sidebar." : "Session pinned in this sidebar.", "info");
      return next;
    });
  }, [notify]);

  const sessions = useMemo(() => {
    const all = bots.map((b) => ({ id: b.id, label: labelOf(b), ts: timeOf(b.last_activity) }));
    const needle = query.trim().toLowerCase();
    const filtered = needle ? all.filter((item) => item.label.toLowerCase().includes(needle)) : all;
    return [...filtered].sort((a, b) => sortByName
      ? a.label.localeCompare(b.label)
      : b.ts - a.ts || a.label.localeCompare(b.label));
  }, [bots, query, sortByName]);

  const pinnedSessions = sessions.filter((item) => pinned.includes(item.id));
  const grouped = projects.map((project) => ({
    project,
    sessions: bots
      .filter((bot) => !pinned.includes(bot.id) && projectKeyOf(bot, project))
      .map((bot) => ({ id: bot.id, label: labelOf(bot), ts: timeOf(bot.last_activity) })),
  }));
  const assigned = new Set([...pinnedSessions, ...grouped.flatMap((g) => g.sessions)].map((item) => item.id));
  const otherSessions = sessions.filter((item) => !assigned.has(item.id));

  const navItems = props.mode === "chat" ? CHAT_NAV : CODE_NAV;
  const modeIsChat = props.mode === "chat";

  const menuItems = (group: MenuGroup): Array<{ label: string; icon?: IconName; hint?: string; run: () => void; disabled?: boolean }> => {
    switch (group) {
      case "File": return [
        { label: "New task", icon: "plus", hint: formatShortcut("cmd+n"), run: props.onNewTask },
        { label: "New project", icon: "folder", run: props.onNewProject },
        { label: "Open folder…", icon: "folder", hint: formatShortcut("cmd+shift+o"), run: props.onOpenFolder },
        { label: "Command palette…", icon: "command", hint: formatShortcut("cmd+k"), run: props.onCommandPalette },
      ];
      case "Edit": return [
        { label: "Undo", hint: formatShortcut("cmd+z"), run: () => props.onEditCommand("undo") },
        { label: "Redo", hint: formatShortcut("cmd+y"), run: () => props.onEditCommand("redo") },
        { label: "Cut", hint: formatShortcut("cmd+x"), run: () => props.onEditCommand("cut") },
        { label: "Copy", hint: formatShortcut("cmd+c"), run: () => props.onEditCommand("copy") },
        { label: "Paste", hint: formatShortcut("cmd+v"), run: () => props.onEditCommand("paste") },
        { label: "Delete", run: () => props.onEditCommand("delete") },
        { label: "Select all", hint: formatShortcut("cmd+a"), run: () => props.onEditCommand("selectAll") },
        { label: "Find…", hint: formatShortcut("cmd+f"), run: props.onCommandPalette },
      ];
      case "View": return [
        { label: "Command palette…", hint: formatShortcut("cmd+k"), run: props.onCommandPalette },
        { label: "Toggle sidebar", icon: "panel", hint: "[", run: props.onToggleSidebar },
        { label: "Toggle context panel", icon: "panel", hint: "\\", run: props.onToggleContext },
        { label: "Toggle terminal", icon: "terminal", run: props.onToggleTerminal },
        { label: "Toggle theme", icon: "moon", run: props.onTheme },
        { label: "Actual size", hint: "100%", run: () => props.onZoom("reset") },
        { label: "Zoom in", hint: "+", run: () => props.onZoom(0.1) },
        { label: "Zoom out", hint: "−", run: () => props.onZoom(-0.1) },
        { label: "Reload", hint: "F5", run: props.onReload },
      ];
      case "Go": return [
        { label: "Back", icon: "chevron", hint: "Alt+←", run: props.onBack, disabled: !props.canBack },
        { label: "Forward", icon: "chevron", hint: "Alt+→", run: props.onForward, disabled: !props.canForward },
        { label: "Home", icon: "cowork", run: () => { props.onSurface("cowork"); props.onPage("surface"); } },
        { label: "Code", icon: "code", run: () => { props.onSurface("code"); props.onPage("surface"); } },
        { label: "Projects", icon: "folder", run: () => props.onPage("projects") },
        { label: "Scheduled tasks", icon: "clock", run: () => props.onPage("scheduled") },
        { label: "Routines", icon: "routine", run: () => props.onPage("routines"), disabled: !desktopNav.routines },
      ];
      case "Help": return [
        { label: "Keyboard shortcuts", icon: "command", run: props.onCommandPalette },
        { label: "View changelog", icon: "clock", run: () => setNotice("changelog") },
        { label: "Check for updates…", icon: "refresh", run: props.onCheckUpdates },
        { label: "About Keel", icon: "info", run: props.onAbout },
      ];
    }
  };

  const renderSession = (item: { id: string; label: string; ts?: number }) => (
    <div key={item.id} className={s.row} style={{ display: "flex" }}>
      <button
        type="button"
        className={s.row}
        style={{ flex: 1, minWidth: 0 }}
        onClick={() => props.onOpenSession(item.id)}
        title={`Open ${item.label}`}
      >
        <Icon name="code" size={13} />
        <span>{item.label}</span>
      </button>
      <button
        type="button"
        className={s.labelBtn}
        aria-label={`${pinned.includes(item.id) ? "Unpin" : "Pin"} ${item.label} locally`}
        aria-pressed={pinned.includes(item.id)}
        onClick={() => togglePin(item.id)}
      >
        <Icon name="pin" size={13} />
      </button>
    </div>
  );

  return (
    <div className={s.sidebar} data-desktop-mode={props.mode}>
      <div className={s.toolbar}>
        <button
          type="button"
          className={s.toolBtn}
          aria-label="Open application menu"
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          onClick={() => setMenu((m) => (m === null ? "File" : null))}
        >
          <Icon name="menu" size={16} />
        </button>
        <button type="button" className={s.toolBtn} aria-label="Hide sidebar" onClick={props.onToggleSidebar} title="Hide sidebar">
          <Icon name="panel" size={16} />
        </button>
        <button type="button" className={s.toolBtn} aria-label="Navigate back" disabled={!props.canBack} onClick={props.onBack} title="Back">
          <Icon name="chevron" size={16} style={{ transform: "rotate(180deg)" }} />
        </button>
        <button type="button" className={s.toolBtn} aria-label="Navigate forward" disabled={!props.canForward} onClick={props.onForward} title="Forward">
          <Icon name="chevron" size={16} />
        </button>
        <div className={s.segment} role="group" aria-label="Desktop surface">
          <button type="button" aria-label="Chat mode" title="Chat — Cowork" aria-pressed={modeIsChat} onClick={() => props.onModeChange("chat")}>
            <Icon name="cowork" size={14} />
          </button>
          <button type="button" aria-label="Code mode" title="Code" aria-pressed={!modeIsChat} onClick={() => props.onModeChange("code")}>
            <Icon name="code" size={14} />
          </button>
        </div>
      </div>

      {menu !== null && (
        <div className={`${s.popover} ${s.menuPopover}`} role="menu" aria-label="Application menu" ref={popoverRef}>
          {MENU_GROUPS.map((group) => (
            <div key={group} style={{ position: "relative" }}>
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={menu === group}
                className={s.menuHead}
                onClick={() => setMenu(group)}
                onMouseEnter={() => setMenu(group)}
              >
                <span>{group}</span><Icon name="chevron" size={13} />
              </button>
              {menu === group && (
                <div className={s.submenu} role="menu" aria-label={`${group} menu`} style={{ top: -6 }}>
                  {menuItems(group).map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      role="menuitem"
                      className={s.menuItem}
                      disabled={item.disabled}
                      onClick={() => { closeAll(); item.run(); }}
                    >
                      {item.icon && <Icon name={item.icon} size={14} />}
                      <span>{item.label}</span>
                      {item.hint && <span className={s.kbd}>{item.hint}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <nav className={s.nav} aria-label={`${props.mode === "chat" ? "Chat" : "Code"} navigation`}>
        {navItems.map((item) => {
          if (item.page === "customize" && !desktopNav.customize) return null;
          const active = item.page === "surface"
            ? props.page === "surface" && (modeIsChat ? props.destination === "cowork" : props.destination === "code")
            : props.page === item.page;
          return (
            <button
              key={`${item.label}-${item.page}`}
              type="button"
              className={s.navItem}
              aria-current={active ? "page" : undefined}
              onClick={() => {
                if (item.action) props.onNewTask();
                else props.onPage(item.page);
              }}
            >
              <Icon name={item.icon} size={15} /><span className={s.navLabel}>{item.label}</span>
            </button>
          );
        })}
        {props.mode === "chat" && desktopNav.routines && (
          <button type="button" className={s.navItem} aria-current={props.page === "routines" ? "page" : undefined} onClick={() => props.onPage("routines")}>
            <Icon name="routine" size={15} /><span className={s.navLabel}>Routines</span>
          </button>
        )}
        {props.mode === "code" && (
          <button type="button" className={s.navItem} aria-current={props.page === "routines" ? "page" : undefined} onClick={() => props.onPage("routines")}>
            <Icon name="more" size={15} /><span className={s.navLabel}>More</span>
          </button>
        )}
      </nav>

      <nav className={s.nav} aria-label="Keel management">
        {(["capabilities", "settings"] as const).map((dest) => (
          <button
            key={dest}
            type="button"
            className={`keel-nav-item ${s.navItem} ${props.destination === dest ? "is-active" : ""}`}
            aria-current={props.destination === dest ? "page" : undefined}
            onClick={() => props.onDestination(dest)}
          >
            <Icon name={dest === "settings" ? "settings" : "capabilities"} size={15} />
            <span className={s.navLabel}>{dest === "settings" ? "Settings" : "Capabilities"}</span>
          </button>
        ))}
      </nav>

      <div className={s.scroll}>
        {modeIsChat ? (
          <>
            <div className={s.label}>
              <b>Recents</b>
              <span className={s.labelTools}>
                <button type="button" className={s.labelBtn} aria-label="Search recents" aria-pressed={searchOpen} onClick={() => { setSearchOpen((v) => !v); if (searchOpen) setQuery(""); }}>
                  <Icon name="search" size={13} />
                </button>
                <button type="button" className={s.labelBtn} aria-label="Sort recents" aria-pressed={sortByName} onClick={() => setSortByName((v) => !v)} title="Toggle alphabetical order">
                  <Icon name="filter" size={13} />
                </button>
              </span>
            </div>
            {searchOpen && (
              <input className={s.filterInput} aria-label="Filter recent sessions" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter sessions…" />
            )}
            {dataError && <p className={s.hint} role="status">{dataError}</p>}
            {!dataError && sessions.length === 0 && <p className={s.hint}>{query ? "No sessions match this filter." : "No sessions reported by the bridge yet."}</p>}
            {sessions.map((item) => (
              <button key={item.id} type="button" className={s.row} onClick={() => props.onOpenSession(item.id)} title={`Open ${item.label}`}>
                <Icon name="cowork" size={13} /><span>{item.label}</span>
              </button>
            ))}
          </>
        ) : (
          <>
            <div className={s.label}><b>Projects</b></div>
            {dataError && <p className={s.hint} role="status">{dataError}</p>}
            {!dataError && projects.length === 0 && <p className={s.hint}>No projects reported by the bridge. Add one to group local sessions.</p>}
            {grouped.map(({ project, sessions: groupSessions }) => (
              <React.Fragment key={project.id}>
                <button type="button" className={s.groupHead} onClick={() => props.onOpenProject(project.id)} title={`Open ${project.name ?? project.id} in Code`}>
                  <span>{project.name ?? project.path ?? project.id}</span>
                  <Icon name="plus" size={13} />
                </button>
                {groupSessions.length ? groupSessions.map(renderSession) : <p className={s.hint}>No sessions reported for this project.</p>}
              </React.Fragment>
            ))}
            {pinnedSessions.length > 0 && (
              <>
                <div className={s.label}><b>Pinned locally</b></div>
                {pinnedSessions.map(renderSession)}
              </>
            )}
            {otherSessions.length > 0 && (
              <>
                <div className={s.label}><b>Other sessions</b></div>
                {otherSessions.map(renderSession)}
              </>
            )}
            {searchOpen && <p className={s.hint} role="status">Showing {sessions.length} sessions matching “{query}”.</p>}
          </>
        )}
      </div>

      <div className={s.footArea}>
        <div className={s.userWrap} ref={userRef}>
          {userOpen && (
            <div className={`${s.popover} ${s.userPopover}`} role="menu" aria-label="User menu">
              <div className={s.popTitle}><b>Local workspace</b><br /><small>Keel runs on this machine</small></div>
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => { setUserOpen(false); props.onDestination("settings"); }}>
                <Icon name="settings" size={15} />Open settings<span className={s.kbd}>Ctrl,</span>
              </button>
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => { setUserOpen(false); props.onEditSidebar(); }}><Icon name="panel" size={15} />Edit sidebar</button>
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => setNotice("language")}><Icon name="link" size={15} />Language</button>
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => { setUserOpen(false); props.onDestination("settings"); }}><Icon name="spark" size={15} />Inference configuration</button>
              <div className={s.separator} />
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => setNotice("changelog")}><Icon name="clock" size={15} />View changelog</button>
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => setNotice("learn")}><Icon name="external" size={15} />Learn more<span className={s.kbd}>›</span></button>
              <div className={s.separator} />
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => setNotice("signout")}><Icon name="user" size={15} />Sign out</button>
            </div>
          )}
          <button
            type="button"
            className={s.user}
            aria-label="User menu"
            aria-haspopup="menu"
            aria-expanded={userOpen}
            onClick={() => { setUserOpen((v) => !v); setMenu(null); }}
          >
            <KeelMark size={19} />
            <span>Local workspace <small>· desktop</small></span>
            <Icon name="chevron" size={14} className={s.userChevron} style={{ transform: "rotate(90deg)" }} />
          </button>
        </div>
      </div>

      <Dialog open={notice !== null} onClose={() => setNotice(null)} title={
        notice === "language" ? "Language" : notice === "changelog" ? "Changelog"
          : notice === "learn" ? "Learn more" : "Sign out"
      }>
        {notice === "language" && (
          <>
            <p className={s.dialogText}>This build uses your browser locale ({typeof navigator !== "undefined" ? navigator.language : "unknown"}). Keel does not ship a separate language switch.</p>
            <p className={s.dialogText}>Change your browser or operating system language to change the interface language.</p>
          </>
        )}
        {notice === "changelog" && (
          <>
            <p className={s.dialogText}>Release notes arrive with the signed update check inside the installed desktop app. Use “Check for updates…” to see what is new.</p>
            <Button variant="secondary" size="sm" onClick={() => { setNotice(null); props.onCheckUpdates(); }}>Check for updates</Button>
          </>
        )}
        {notice === "learn" && (
          <>
            <p className={s.dialogText}>Keel is a local-first workspace: your files, transcripts and provider keys stay on this machine.</p>
            <a href="https://keel-desktop.vercel.app/download" target="_blank" rel="noopener noreferrer"><Button variant="secondary" size="sm">Open Keel Desktop site <Icon name="external" size={13} /></Button></a>
          </>
        )}
        {notice === "signout" && (
          <>
            <p className={s.dialogText}>Keel has no hosted account session, so there is nothing to sign out of. Local data stays in your workspace.</p>
            <Button variant="secondary" size="sm" onClick={() => { setNotice(null); props.onDestination("settings"); }}>Open settings</Button>
          </>
        )}
      </Dialog>
    </div>
  );
}
