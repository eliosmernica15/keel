"use client";

// Global UI state: theme, active surface, panel geometry, notices, command
// palette and onboarding. Persisted preferences live in localStorage; agent
// data never does (it always comes from the bridge).

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { CommandAction, DesktopNavVisibility, DesktopPage, Notice, NoticeAction, Surface, Theme } from "./types";

interface AppState {
  surface: Surface;
  setSurface: (s: Surface) => void;
  desktopPage: DesktopPage;
  setDesktopPage: (p: DesktopPage) => void;
  desktopNav: DesktopNavVisibility;
  setDesktopNavItem: (key: keyof DesktopNavVisibility, visible: boolean) => void;
  zoom: number;
  setZoom: (value: number) => void;
  theme: Theme;
  setTheme: (t: Theme) => void;
  resolvedTheme: "dark" | "light";
  sidebarOpen: boolean;
  setSidebarOpen: (v: boolean) => void;
  rightPanelOpen: boolean;
  setRightPanelOpen: (v: boolean) => void;
  sidebarWidth: number;
  setSidebarWidth: (n: number) => void;
  rightWidth: number;
  setRightWidth: (n: number) => void;
  commandOpen: boolean;
  setCommandOpen: (v: boolean) => void;
  notices: Notice[];
  notify: (message: string, kind?: Notice["kind"], options?: { title?: string; persistent?: boolean; actions?: NoticeAction[]; osNotify?: { title: string; body?: string; tag?: string } }) => void;
  dismissNotice: (id: string) => void;
  windowFocused: boolean;
  showOSNotification: (title: string, body: string, options?: { tag?: string; onClick?: () => void }) => void;
  commands: CommandAction[];
  registerCommands: (commands: CommandAction[]) => void;
  onboardingDone: boolean;
  completeOnboarding: () => void;
  restartOnboarding: () => void;
  reduceMotion: boolean;
}

const Ctx = createContext<AppState | null>(null);

const SURFACES: Surface[] = ["cowork", "code", "duet", "fleet"];
const THEMES: Theme[] = ["dark", "light", "system"];
const PAGES: DesktopPage[] = ["surface", "projects", "artifacts", "scheduled", "customize", "routines", "routine-form"];
const DEFAULT_NAV: DesktopNavVisibility = { routines: false, customize: true };
const clampZoom = (n: number) => Math.min(1.5, Math.max(0.8, Math.round(n * 100) / 100));

function readStored<T>(key: string, fallback: T, valid: (v: unknown) => v is T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return valid(parsed) ? parsed : fallback;
  } catch { return fallback; }
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [surface, setSurfaceState] = useState<Surface>("cowork");
  // Desktop-style pages reset on reload; only preferences persist.
  const [desktopPage, setDesktopPageState] = useState<DesktopPage>("surface");
  const [desktopNav, setDesktopNav] = useState<DesktopNavVisibility>(DEFAULT_NAV);
  const [zoom, setZoomState] = useState(1);
  // Match the pre-paint script: with no stored preference, follow the OS.
  const [theme, setThemeState] = useState<Theme>("system");
  const [systemDark, setSystemDark] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(215);
  const [rightWidth, setRightWidth] = useState(340);
  const [commandOpen, setCommandOpen] = useState(false);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [commands, setCommands] = useState<CommandAction[]>([]);
  const [onboardingDone, setOnboardingDone] = useState(true);
  const [reduceMotion, setReduceMotion] = useState(false);
  // Do not overwrite the pre-paint values set by layout.tsx until preferences
  // have actually been hydrated, otherwise a saved light theme flashes dark.
  const [hydrated, setHydrated] = useState(false);
  const [windowFocused, setWindowFocused] = useState(true);
  const noticeSeq = useRef(0);
  const notificationPermissionRequested = useRef(false);

  // hydrate persisted preferences after mount
  useEffect(() => {
    setSurfaceState(readStored("keel-surface", "cowork", (v): v is Surface => SURFACES.includes(v as Surface)));
    setDesktopNav(readStored("keel-desktop-nav", DEFAULT_NAV, (v): v is DesktopNavVisibility => {
      if (!v || typeof v !== "object") return false;
      const o = v as Record<string, unknown>;
      return typeof o.routines === "boolean" && typeof o.customize === "boolean";
    }));
    setZoomState(readStored("keel-desktop-zoom", 1, (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0.8 && v <= 1.5));
    setThemeState(readStored<Theme>("keel-theme-v2", "system", (v): v is Theme => THEMES.includes(v as Theme)));
    const narrow = window.innerWidth <= 1100;
    // On compact desktops the shell context panel plus Code/Duet's own right
    // panel collapse the editor to ~42px. Keep the shell panel closed by
    // default until there is enough width; users can still open it manually.
    const compact = window.innerWidth <= 1440;
    setSidebarOpen(narrow ? false : readStored("keel-sidebar-open", true, (v): v is boolean => typeof v === "boolean"));
    setRightPanelOpen(compact ? false : readStored("keel-right-open", true, (v): v is boolean => typeof v === "boolean"));
    setSidebarWidth(readStored("keel-sidebar-width", 272, (v): v is number => typeof v === "number" && v >= 200 && v <= 460));
    setRightWidth(readStored("keel-right-width", 340, (v): v is number => typeof v === "number" && v >= 260 && v <= 620));
    setOnboardingDone(readStored("keel-onboarding-done", false, (v): v is boolean => typeof v === "boolean"));

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemDark(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    const mqr = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduceMotion(mqr.matches);
    const onMotion = (e: MediaQueryListEvent) => setReduceMotion(e.matches);

    // addEventListener is missing on older Safari MediaQueryList objects.
    if (mq.addEventListener) mq.addEventListener("change", onChange); else mq.addListener(onChange);
    if (mqr.addEventListener) mqr.addEventListener("change", onMotion); else mqr.addListener(onMotion);

    // Batched with the state updates above, so the first committed render after
    // hydration already has the stored theme and the live media-query values.
    setHydrated(true);

    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", onChange); else mq.removeListener(onChange);
      if (mqr.removeEventListener) mqr.removeEventListener("change", onMotion); else mqr.removeListener(onMotion);
    };
  }, []);

  const resolvedTheme = theme === "system" ? (systemDark ? "dark" : "light") : theme;

  useEffect(() => {
    if (!hydrated) return;
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.style.colorScheme = resolvedTheme;
    document.documentElement.dataset.reducedMotion = reduceMotion ? "true" : "false";
  }, [hydrated, resolvedTheme, reduceMotion]);

  // Track window focus state for OS notifications
  useEffect(() => {
    const onFocus = () => setWindowFocused(true);
    const onBlur = () => setWindowFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // Request notification permission on first user interaction
  useEffect(() => {
    const requestPermission = () => {
      if (notificationPermissionRequested.current) return;
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        notificationPermissionRequested.current = true;
        Notification.requestPermission().catch(() => { /* ignore */ });
      }
      window.removeEventListener("click", requestPermission);
      window.removeEventListener("keydown", requestPermission);
    };
    window.addEventListener("click", requestPermission);
    window.addEventListener("keydown", requestPermission);
    return () => {
      window.removeEventListener("click", requestPermission);
      window.removeEventListener("keydown", requestPermission);
    };
  }, []);

  // Show OS notification when window is not focused
  const showOSNotification = useCallback((
    title: string,
    body: string,
    options?: { tag?: string; onClick?: () => void }
  ) => {
    if (windowFocused) return;
    if (typeof Notification === "undefined") return;
    if (Notification.permission !== "granted") return;

    const notification = new Notification(title, {
      body,
      tag: options?.tag,
      icon: "/icon-192.png",
      silent: false,
    });

    if (options?.onClick) {
      notification.onclick = () => {
        options.onClick?.();
        notification.close();
      };
    }
  }, [windowFocused]);

  const setSurface = useCallback((s: Surface) => {
    setSurfaceState(s);
    try { localStorage.setItem("keel-surface", JSON.stringify(s)); } catch { /* ignore */ }
  }, []);

  // Pages never persist: a reload always returns to the active surface rather
  // than stranding the user in a sub-view with stale bridge data.
  const setDesktopPage = useCallback((p: DesktopPage) => {
    setDesktopPageState(PAGES.includes(p) ? p : "surface");
  }, []);

  const setDesktopNavItem = useCallback((key: keyof DesktopNavVisibility, visible: boolean) => {
    setDesktopNav((prev) => {
      const next = { ...prev, [key]: visible };
      try { localStorage.setItem("keel-desktop-nav", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const setZoom = useCallback((value: number) => {
    const next = clampZoom(value);
    setZoomState(next);
    try { localStorage.setItem("keel-desktop-zoom", JSON.stringify(next)); } catch { /* ignore */ }
  }, []);

  // CSS zoom is a real, persisted view preference. Chromium, Firefox and
  // Safari all apply it to the document element; at 1 we clear the property.
  useEffect(() => {
    if (!hydrated) return;
    document.documentElement.style.setProperty("zoom", zoom === 1 ? "" : String(zoom));
  }, [hydrated, zoom]);

  const setTheme = useCallback((t: Theme) => {
    setThemeState(t);
    try { localStorage.setItem("keel-theme-v2", JSON.stringify(t)); } catch { /* ignore */ }
  }, []);

  // Drawer state on narrow screens is session-only; only persist desktop
  // panel preferences so a mobile visit cannot close panels on desktop.
  useEffect(() => { if (window.innerWidth <= 1100) return; try { localStorage.setItem("keel-sidebar-open", JSON.stringify(sidebarOpen)); } catch {} }, [sidebarOpen]);
  useEffect(() => { if (window.innerWidth <= 1440) return; try { localStorage.setItem("keel-right-open", JSON.stringify(rightPanelOpen)); } catch {} }, [rightPanelOpen]);
  useEffect(() => { try { localStorage.setItem("keel-sidebar-width", JSON.stringify(sidebarWidth)); } catch {} }, [sidebarWidth]);
  useEffect(() => { try { localStorage.setItem("keel-right-width", JSON.stringify(rightWidth)); } catch {} }, [rightWidth]);

  const dismissNotice = useCallback((id: string) => setNotices((n) => n.filter((x) => x.id !== id)), []);

  const notify = useCallback((
    message: string,
    kind: Notice["kind"] = "info",
    options?: { title?: string; persistent?: boolean; actions?: NoticeAction[]; osNotify?: { title: string; body?: string; tag?: string } }
  ) => {
    const id = `n${Date.now()}-${noticeSeq.current++}`;
    const notice: Notice = {
      id,
      message,
      kind,
      ts: Date.now(),
      ...(options?.title && { title: options.title }),
      ...(options?.persistent && { persistent: options.persistent }),
      ...(options?.actions && { actions: options.actions }),
    };
    setNotices((prev) => [...prev, notice].slice(-4));
    // Auto-dismiss only if not persistent and not error (errors have longer timeout but still dismiss)
    // Persistent notices (including errors with persistent: true) never auto-dismiss
    if (!options?.persistent) {
      window.setTimeout(() => setNotices((prev) => prev.filter((x) => x.id !== id)), kind === "error" ? 8000 : 4500);
    }
    // Show OS notification if requested and window is not focused
    if (options?.osNotify && !windowFocused) {
      showOSNotification(options.osNotify.title, options.osNotify.body ?? message, { tag: options.osNotify.tag });
    }
  }, [windowFocused, showOSNotification]);

  const registerCommands = useCallback((next: CommandAction[]) => {
    setCommands((prev) => {
      // Bail out when the catalogue is unchanged. Without this guard a caller
      // whose effect depends on app state re-registers on every render and
      // triggers an infinite "Maximum update depth exceeded" loop.
      if (prev.length === next.length && prev.every((c, i) =>
        c.id === next[i].id && c.label === next[i].label &&
        c.group === next[i].group && c.hint === next[i].hint)) return prev;
      const ids = new Set(next.map((c) => c.id));
      return [...next, ...prev.filter((c) => !ids.has(c.id))];
    });
  }, []);

  const completeOnboarding = useCallback(() => {
    setOnboardingDone(true);
    try { localStorage.setItem("keel-onboarding-done", "true"); } catch { /* ignore */ }
  }, []);
  const restartOnboarding = useCallback(() => {
    setOnboardingDone(false);
    try { localStorage.setItem("keel-onboarding-done", "false"); } catch { /* ignore */ }
  }, []);

  const value = useMemo<AppState>(() => ({
    surface, setSurface, desktopPage, setDesktopPage, desktopNav, setDesktopNavItem,
    zoom, setZoom, theme, setTheme, resolvedTheme,
    sidebarOpen, setSidebarOpen, rightPanelOpen, setRightPanelOpen,
    sidebarWidth, setSidebarWidth, rightWidth, setRightWidth,
    commandOpen, setCommandOpen, notices, notify, dismissNotice,
    commands, registerCommands, onboardingDone, completeOnboarding, restartOnboarding,
    reduceMotion,
    windowFocused,
    showOSNotification,
  }), [surface, setSurface, desktopPage, setDesktopPage, desktopNav, setDesktopNavItem,
    zoom, setZoom, theme, setTheme, resolvedTheme, sidebarOpen, rightPanelOpen,
    sidebarWidth, rightWidth, commandOpen, notices, notify, dismissNotice, commands,
    registerCommands, onboardingDone, completeOnboarding, restartOnboarding, reduceMotion,
    windowFocused, showOSNotification]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppState {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useApp must be used within AppProvider");
  return ctx;
}
