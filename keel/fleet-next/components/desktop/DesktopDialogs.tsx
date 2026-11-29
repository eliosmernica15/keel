"use client";

// Modals shared by the desktop-style sidebar and pages. Every mutation goes
// through the bridge; unsupported capabilities explain themselves instead of
// pretending to succeed.

import React, { useEffect, useState } from "react";
import { bridge, errMessage } from "@/lib/api";
import { useApp } from "@/lib/state";
import { Icon } from "@/components/icons";
import { Button, Dialog, Toggle } from "@/components/ui";
import s from "./desktop.module.css";

export interface DesktopDialogsProps {
  newProjectOpen: boolean;
  /** File → Open folder opens straight into the existing-folder form. */
  folderIntent: boolean;
  onNewProjectOpen: (open: boolean) => void;
  editSidebarOpen: boolean;
  onEditSidebarOpen: (open: boolean) => void;
  aboutOpen: boolean;
  onAboutOpen: (open: boolean) => void;
  updatesOpen: boolean;
  onUpdatesOpen: (open: boolean) => void;
  onProjectAdded: () => void;
}

type PickerHandle = { name?: string };
type PickerWindow = Window & { showDirectoryPicker?: () => Promise<PickerHandle> };

export default function DesktopDialogs(props: DesktopDialogsProps) {
  const { desktopNav, setDesktopNavItem, notify } = useApp();
  const [mode, setMode] = useState<"choose" | "folder" | "scratch">("choose");
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickNote, setPickNote] = useState("");

  useEffect(() => {
    if (!props.newProjectOpen) return;
    setMode(props.folderIntent ? "folder" : "choose");
    setPath(""); setName(""); setError(null); setPickNote("");
  }, [props.newProjectOpen, props.folderIntent]);

  const reset = (open: boolean) => {
    if (open) { setMode(props.folderIntent ? "folder" : "choose"); setPath(""); setName(""); setError(null); setPickNote(""); }
    props.onNewProjectOpen(open);
  };

  const pickFolder = async () => {
    const picker = (window as PickerWindow).showDirectoryPicker;
    if (typeof picker !== "function") {
      setPickNote("This browser has no folder picker. Paste the absolute folder path below so the local bridge can open it.");
      return;
    }
    try {
      const handle = await picker();
      setPickNote(handle.name
        ? `Selected “${handle.name}”. Paste its absolute path below — browsers do not expose the full path to web pages.`
        : "Folder selected. Paste its absolute path below so the bridge can open it.");
    } catch {
      setPickNote("Folder selection was cancelled.");
    }
  };

  const add = async () => {
    if (!path.trim()) { setError("Enter an absolute path to a folder on this machine."); return; }
    setBusy(true); setError(null);
    try {
      await bridge.addProject({ path: path.trim(), ...(name.trim() ? { name: name.trim() } : {}) });
      notify("Project added. Keel will ask for trust before reading any file.", "success");
      props.onProjectAdded();
      reset(false);
    } catch (err) { setError(errMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <Dialog open={props.newProjectOpen} onClose={() => reset(false)} title="Create a new project"
        footer={mode === "folder" ? <>
          <Button variant="ghost" onClick={() => setMode("choose")}>Back</Button>
          <Button variant="primary" loading={busy} onClick={() => void add()}>Add folder</Button>
        </> : undefined}>
        {mode === "choose" && (
          <>
            <p className={s.dialogText}>A dedicated place for ongoing work. Files and instructions stay in a folder on your computer.</p>
            <button type="button" className={s.card} style={{ width: "100%", marginTop: 12, textAlign: "left", display: "flex", alignItems: "center", gap: 13 }} onClick={() => setMode("scratch")}>
              <span className={s.listIcon}><Icon name="plus" size={17} /></span>
              <span><b>Start from scratch</b><br /><small className={s.dialogText}>See what the bridge supports before creating files.</small></span>
            </button>
            <button type="button" className={s.card} style={{ width: "100%", marginTop: 10, textAlign: "left", display: "flex", alignItems: "center", gap: 13 }} onClick={() => setMode("folder")}>
              <span className={s.listIcon}><Icon name="folder" size={17} /></span>
              <span><b>Use an existing folder</b><br /><small className={s.dialogText}>Give Keel a folder you already work from.</small></span>
            </button>
          </>
        )}
        {mode === "scratch" && (
          <>
            <p className={s.dialogText}>This bridge build can add an existing folder as a project, but it has no endpoint that creates a new folder with starter files.</p>
            <p className={s.dialogText}>Use an existing folder, or create the folder in your file manager and then add it here.</p>
            <div className={s.formActions}><Button variant="primary" onClick={() => setMode("folder")}>Use an existing folder</Button></div>
          </>
        )}
        {mode === "folder" && (
          <>
            <p className={s.dialogText}>The bridge runs on this machine. Give it an absolute path it can see; Keel will ask for trust before touching any file.</p>
            <div className={s.field}><label htmlFor="project-path">Absolute folder path</label>
              <input id="project-path" className={s.input} value={path} onChange={(e) => setPath(e.target.value)} placeholder="C:\\work\\my-project" spellCheck={false} autoComplete="off" />
            </div>
            <Button variant="ghost" size="sm" onClick={() => void pickFolder()}><Icon name="folder" size={14} /> Browse for a folder</Button>
            {pickNote && <p className={s.dialogText} role="status" style={{ marginTop: 8 }}>{pickNote}</p>}
            <div className={s.field}><label htmlFor="project-name">Display name (optional)</label>
              <input id="project-name" className={s.input} value={name} onChange={(e) => setName(e.target.value)} placeholder="my-project" />
            </div>
            {error && <p className={s.errorBox} role="alert">{error}</p>}
          </>
        )}
      </Dialog>

      <Dialog open={props.editSidebarOpen} onClose={() => props.onEditSidebarOpen(false)} title="Edit sidebar"
        footer={<Button variant="primary" onClick={() => props.onEditSidebarOpen(false)}>Done</Button>}>
        <p className={s.dialogText}>Choose which items appear in your sidebar.</p>
        <div className={s.toggleRow}>
          <Toggle checked={desktopNav.routines} onChange={(v) => setDesktopNavItem("routines", v)} label="Routines" />
        </div>
        <div className={s.toggleRow}>
          <Toggle checked={desktopNav.customize} onChange={(v) => setDesktopNavItem("customize", v)} label="Customize" />
        </div>
      </Dialog>

      <Dialog open={props.aboutOpen} onClose={() => props.onAboutOpen(false)} title="About Keel">
        <p className={s.dialogText}>Keel is a local-first desktop workspace. Files, transcripts and provider credentials stay on this machine; the Python bridge is authoritative for execution, permissions and trust.</p>
        <ul className={s.dialogList}>
          <li>Origin: {typeof window !== "undefined" ? window.location.origin : "not available"}</li>
          <li>Surface tabs: Cowork · Code · Duet · Fleet</li>
          <li>This build has no hosted account session.</li>
        </ul>
      </Dialog>

      <Dialog open={props.updatesOpen} onClose={() => props.onUpdatesOpen(false)} title="Check for updates">
        <p className={s.dialogText}>This local build has no in-app updater, so Keel cannot check a release feed from the browser.</p>
        <p className={s.dialogText}>Published installers are listed on the Keel Desktop download page.</p>
        <div className={s.formActions}>
          <a href="https://keel-desktop.vercel.app/download" target="_blank" rel="noopener noreferrer">
            <Button variant="primary" size="sm">Open downloads <Icon name="external" size={13} /></Button>
          </a>
        </div>
      </Dialog>
    </>
  );
}
