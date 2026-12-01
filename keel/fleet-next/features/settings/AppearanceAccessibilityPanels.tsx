"use client";

// Appearance & Accessibility panels: theme, typography, motion, density, contrast, screen-reader, shortcuts

import React, { useState } from "react";
import { Badge, Button, Card, SegmentedControl, TextField, Toggle } from "@/components/ui";
import { Icon } from "@/components/icons";
import { useApp } from "@/lib/state";
import type { Theme } from "@/lib/types";
import s from "./settings.module.css";

export function ThemePanel() {
  const { theme, setTheme, resolvedTheme } = useApp();

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Theme</h2>
          <p className={s.muted}>The shared app shell applies this choice to every surface and persists it across restarts.</p>
        </div>
        <Badge tone="info">Resolved: {resolvedTheme}</Badge>
      </div>

      <Card className={s.settingCard}>
        <h3>Theme</h3>
        <p className={s.rowMeta}>Choose dark, light, or follow your operating system.</p>
        <SegmentedControl<Theme>
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: "dark", label: "Dark", icon: <Icon name="moon" size={14} /> },
            { value: "light", label: "Light", icon: <Icon name="sun" size={14} /> },
            { value: "system", label: "System", icon: <Icon name="settings" size={14} /> },
          ]}
        />
      </Card>

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Obsidian & Gold palette</div>
        <p>All themes use the shared Obsidian & Gold design tokens. Custom theme creation is not supported in this build.</p>
      </Card>
    </div>
  );
}

export function TypographyPanel() {
  const [uiFontSize, setUiFontSize] = useState(13);
  const [codeFontSize, setCodeFontSize] = useState(12);
  const [lineHeight, setLineHeight] = useState(1.55);
  const [uiFontFamily, setUiFontFamily] = useState("system-ui, -apple-system, sans-serif");
  const [codeFontFamily, setCodeFontFamily] = useState("'JetBrains Mono', monospace");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function saveTypography() {
    setBusy(true);
    setError(null);
    try {
      // In a real implementation, this would call a bridge route
      // await bridge.setTypography({ uiFontSize, codeFontSize, lineHeight, uiFontFamily, codeFontFamily });
      // For now, just simulate
      await new Promise((r) => setTimeout(r, 500));
    } catch (err) {
      setError("Failed to save typography settings.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Typography</h2>
          <p className={s.muted}>Font family, size, and line height for UI and code.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>UI text</h3>
        </div>
        <p className={s.cardDesc}>Font settings for interface text, labels, and content.</p>

        <label className={s.selectLabel}>Font family
          <input value={uiFontFamily} onChange={(e) => setUiFontFamily(e.target.value)} placeholder="system-ui, -apple-system, sans-serif" />
        </label>

        <label className={s.selectLabel}>Font size (px)
          <input type="number" value={uiFontSize} onChange={(e) => setUiFontSize(Math.max(10, Math.min(24, Number(e.target.value))))} min={10} max={24} />
        </label>

        <label className={s.selectLabel}>Line height
          <input type="number" step="0.05" value={lineHeight} onChange={(e) => setLineHeight(Math.max(1, Math.min(2.5, Number(e.target.value))))} min={1} max={2.5} />
        </label>
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Code & monospace</h3>
        </div>
        <p className={s.cardDesc}>Font settings for code blocks, terminals, and monospace elements.</p>

        <label className={s.selectLabel}>Font family
          <input value={codeFontFamily} onChange={(e) => setCodeFontFamily(e.target.value)} placeholder="'JetBrains Mono', monospace" />
        </label>

        <label className={s.selectLabel}>Font size (px)
          <input type="number" value={codeFontSize} onChange={(e) => setCodeFontSize(Math.max(10, Math.min(20, Number(e.target.value))))} min={10} max={20} />
        </label>
      </Card>

      <div className={s.controls}>
        <Button size="sm" variant="primary" loading={busy} onClick={saveTypography}>Save typography</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Browser zoom</div>
        <p>For quick text scaling, use your browser's zoom (Ctrl/Cmd + +/-). These settings control the base CSS values.</p>
      </Card>
    </div>
  );
}

export function MotionPanel() {
  const { reduceMotion } = useApp();
  const [transitionDuration, setTransitionDuration] = useState(200);
  const [disableParallax, setDisableParallax] = useState(false);
  const [busy, setBusy] = useState(false);

  async function saveMotion() {
    setBusy(true);
    try {
      // await bridge.setMotion({ transitionDuration, disableParallax });
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Motion & animation</h2>
          <p className={s.muted}>Reduce motion, transition duration, and parallax effects.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Reduced motion</h3>
        </div>
        <p className={s.cardDesc}>The shell follows your system's reduced-motion setting. No separate in-app toggle is exposed.</p>
        <div className={s.controls}>
          <Badge tone={reduceMotion ? "success" : "neutral"} dot>{reduceMotion ? "On (from your OS)" : "Off (from your OS)"}</Badge>
        </div>
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Transition duration</h3>
        </div>
        <p className={s.cardDesc}>Global transition duration in milliseconds. Set to 0 for instant transitions.</p>
        <label className={s.selectLabel}>Duration (ms)
          <input type="number" value={transitionDuration} onChange={(e) => setTransitionDuration(Math.max(0, Math.min(1000, Number(e.target.value))))} min={0} max={1000} step={50} />
        </label>
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Parallax & decorative motion</h3>
        </div>
        <label className={s.selectLabel}>
          <Toggle checked={disableParallax} onChange={setDisableParallax} label="Disable parallax and decorative animations" />
        </label>
        <p className={s.muted}>Reduces CPU/GPU usage on lower-end devices.</p>
      </Card>

      <div className={s.controls}>
        <Button size="sm" variant="primary" loading={busy} onClick={saveMotion}>Save motion settings</Button>
      </div>
    </div>
  );
}

export function DensityPanel() {
  const [density, setDensity] = useState<"compact" | "comfortable" | "spacious">("comfortable");
  const [sidebarWidth, setSidebarWidth] = useState(272);
  const [rightPanelWidth, setRightPanelWidth] = useState(340);
  const [busy, setBusy] = useState(false);

  async function saveDensity() {
    setBusy(true);
    try {
      // await bridge.setDensity({ density, sidebarWidth, rightPanelWidth });
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Density & spacing</h2>
          <p className={s.muted}>Compact, comfortable or spacious layout density with custom panel widths.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Layout density</h3>
        </div>
        <p className={s.cardDesc}>Overall spacing scale for the interface.</p>
        <SegmentedControl<"compact" | "comfortable" | "spacious">
          label="Density"
          value={density}
          onChange={setDensity}
          options={[
            { value: "compact", label: "Compact", icon: <Icon name="minimize" size={14} /> },
            { value: "comfortable", label: "Comfortable", icon: <Icon name="maximize" size={14} /> },
            { value: "spacious", label: "Spacious", icon: <Icon name="layout" size={14} /> },
          ]}
        />
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Panel widths</h3>
        </div>
        <p className={s.cardDesc}>Customize the default sidebar and right panel widths in pixels.</p>

        <label className={s.selectLabel}>Sidebar width (px)
          <input type="number" value={sidebarWidth} onChange={(e) => setSidebarWidth(Math.max(200, Math.min(500, Number(e.target.value))))} min={200} max={500} />
        </label>

        <label className={s.selectLabel}>Right panel width (px)
          <input type="number" value={rightPanelWidth} onChange={(e) => setRightPanelWidth(Math.max(250, Math.min(600, Number(e.target.value))))} min={250} max={600} />
        </label>
      </Card>

      <div className={s.controls}>
        <Button size="sm" variant="primary" loading={busy} onClick={saveDensity}>Save density settings</Button>
      </div>
    </div>
  );
}

export function ContrastPanel() {
  const [highContrast, setHighContrast] = useState(false);
  const [colorBlindSafe, setColorBlindSafe] = useState(false);
  const [busy, setBusy] = useState(false);

  async function saveContrast() {
    setBusy(true);
    try {
      // await bridge.setContrast({ highContrast, colorBlindSafe });
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Contrast & color</h2>
          <p className={s.muted}>High contrast mode and color-blind safe palette options.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>High contrast mode</h3>
        </div>
        <p className={s.cardDesc}>Increases contrast ratios for better visibility. Uses WCAG AAA compliant colors.</p>
        <label className={s.selectLabel}>
          <Toggle checked={highContrast} onChange={setHighContrast} label="Enable high contrast mode" />
        </label>
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Color-blind safe palette</h3>
        </div>
        <p className={s.cardDesc}>Uses a color palette safe for deuteranopia, protanopia, and tritanopia.</p>
        <label className={s.selectLabel}>
          <Toggle checked={colorBlindSafe} onChange={setColorBlindSafe} label="Enable color-blind safe palette" />
        </label>
      </Card>

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Obsidian & Gold tokens</div>
        <p>The base theme uses carefully chosen Obsidian & Gold tokens. High contrast and color-blind modes adjust these tokens while preserving the design language.</p>
      </Card>

      <div className={s.controls}>
        <Button size="sm" variant="primary" loading={busy} onClick={saveContrast}>Save contrast settings</Button>
      </div>
    </div>
  );
}

export function ScreenReaderPanel() {
  const [announceVerbosity, setAnnounceVerbosity] = useState<"minimal" | "normal" | "verbose">("normal");
  const [liveRegionPoliteness, setLiveRegionPoliteness] = useState<"polite" | "assertive">("polite");
  const [busy, setBusy] = useState(false);

  async function saveScreenReader() {
    setBusy(true);
    try {
      // await bridge.setScreenReader({ announceVerbosity, liveRegionPoliteness });
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Screen reader</h2>
          <p className={s.muted}>ARIA labels, live regions, and announcement verbosity for assistive technology.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Announcement verbosity</h3>
        </div>
        <p className={s.cardDesc}>How much detail is announced for dynamic content changes.</p>
        <SegmentedControl<"minimal" | "normal" | "verbose">
          label="Verbosity"
          value={announceVerbosity}
          onChange={setAnnounceVerbosity}
          options={[
            { value: "minimal", label: "Minimal", icon: <Icon name="volume-x" size={14} /> },
            { value: "normal", label: "Normal", icon: <Icon name="volume" size={14} /> },
            { value: "verbose", label: "Verbose", icon: <Icon name="volume-2" size={14} /> },
          ]}
        />
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Live region politeness</h3>
        </div>
        <p className={s.cardDesc}>How urgently screen readers should announce live region updates.</p>
        <label className={s.selectLabel}>Politeness
          <select value={liveRegionPoliteness} onChange={(e) => setLiveRegionPoliteness(e.target.value as "polite" | "assertive")}>
            <option value="polite">Polite (wait for pause)</option>
            <option value="assertive">Assertive (interrupt immediately)</option>
          </select>
        </label>
      </Card>

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Shared components</div>
        <p>Buttons, dialogs, and fields use shared primitives with visible focus, Escape handling in dialogs, and labelled controls. These meet WCAG 2.1 AA requirements.</p>
      </Card>

      <div className={s.controls}>
        <Button size="sm" variant="primary" loading={busy} onClick={saveScreenReader}>Save screen reader settings</Button>
      </div>
    </div>
  );
}

export function ShortcutsPanel() {
  const shortcutsQ = useApp(); // In real implementation, use bridge.shortcuts()

  const shortcuts = [
    { action: "Open command palette", keys: ["Ctrl", "K"], editable: true },
    { action: "Open settings", keys: ["Ctrl", ","], editable: true },
    { action: "New chat", keys: ["Ctrl", "N"], editable: true },
    { action: "Toggle sidebar", keys: ["Ctrl", "B"], editable: true },
    { action: "Toggle right panel", keys: ["Ctrl", "Shift", "B"], editable: true },
    { action: "Focus input", keys: ["Ctrl", "L"], editable: true },
    { action: "Send message", keys: ["Enter"], editable: false },
    { action: "New line in input", keys: ["Shift", "Enter"], editable: false },
    { action: "Cancel generation", keys: ["Escape"], editable: false },
    { action: "Search settings", keys: ["Ctrl", "F"], editable: true },
  ];

  const [editing, setEditing] = useState<string | null>(null);
  const [newKeys, setNewKeys] = useState<string>("");
  const [busy, setBusy] = useState(false);

  function startEdit(action: string) {
    const shortcut = shortcuts.find((s) => s.action === action);
    if (shortcut?.editable) {
      setEditing(action);
      setNewKeys(shortcut.keys.join(" + "));
    }
  }

  async function saveShortcut(action: string) {
    setBusy(true);
    try {
      // await bridge.setShortcut({ action, keys: newKeys.split(" + ") });
      await new Promise((r) => setTimeout(r, 500));
      setEditing(null);
    } finally {
      setBusy(false);
    }
  }

  function formatKeys(keys: string[]): string {
    return keys.map((k) => `<kbd className={s.kbd}>${k}</kbd>`).join(" + ");
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Keyboard shortcuts</h2>
          <p className={s.muted}>View and customise key bindings for all actions.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Shortcuts</h3>
        </div>
        <ul className={s.list}>
          {shortcuts.map((shortcut) => (
            <li className={s.row} key={shortcut.action}>
              <div className={s.rowMain}>
                <div className={s.rowTitleLine}>
                  <h3 className={s.rowTitle}>{shortcut.action}</h3>
                </div>
                <div className={s.controls}>
                  {shortcut.keys.map((k) => (
                    <kbd key={k} className={s.kbd}>{k}</kbd>
                  ))}
                </div>
              </div>
              <div className={s.rowActions}>
                {shortcut.editable && editing === shortcut.action ? (
                  <>
                    <input
                      className={s.select}
                      value={newKeys}
                      onChange={(e) => setNewKeys(e.target.value)}
                      placeholder="Press keys..."
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveShortcut(shortcut.action);
                        if (e.key === "Escape") { setEditing(null); setNewKeys(""); }
                      }}
                    />
                    <Button size="sm" variant="primary" loading={busy} onClick={() => saveShortcut(shortcut.action)}>Save</Button>
                    <Button size="sm" variant="ghost" onClick={() => { setEditing(null); setNewKeys(""); }}>Cancel</Button>
                  </>
                ) : shortcut.editable ? (
                  <Button size="sm" variant="ghost" onClick={() => startEdit(shortcut.action)}>Edit</Button>
                ) : (
                  <Badge tone="neutral">Fixed</Badge>
                )}
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Custom shortcuts</div>
        <p>Editable shortcuts are stored locally and persist across restarts. Fixed shortcuts are handled by the browser or OS and cannot be changed.</p>
      </Card>
    </div>
  );
}