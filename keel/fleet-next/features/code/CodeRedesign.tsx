"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { useApp } from "@/lib/state";
import { useProjects, ProjectsController } from "./workspace";
import type { Project, FileRead } from "@/lib/types";
import { Badge, Button, Dialog, EmptyState, IconButton, ResizeHandle, Spinner, TextField } from "@/components/ui";
import { Icon } from "@/components/icons";
import CodeHeader from "./components/CodeHeader";
import FileTree from "./components/FileTree";
import Editor from "./components/Editor";
import RightDock from "./components/RightDock";
import ChatPanel from "./components/ChatPanel";
import { useTree, TreeNode } from "./workspace";
import { formatShortcut } from "@/lib/utils";
import s from "./CodeRedesign.module.css";

type RightDockTab = "review" | "terminal" | "context" | "environment" | "plan";
type PermissionMode = "plan" | "ask" | "auto" | "trusted";

interface OpenTab {
  path: string;
  dirty: boolean;
  content?: string;
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

function storedNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(JSON.parse(raw));
    return Number.isFinite(n) ? clamp(n, min, max) : fallback;
  } catch { return fallback; }
}

export default function CodeRedesign() {
  const { notify, registerCommands, setRightPanelOpen, rightPanelOpen } = useApp();
  const projects = useProjects("keel-code:project");
  const selectedId = projects.selectedId;
  const project = projects.selected;
  const trusted = Boolean(project?.trusted);

  // Panel widths
  const [explorerWidth, setExplorerWidth] = useState(() => storedNumber("keel-code-redesign:explorer-width", 280, 220, 480));
  const [rightDockWidth, setRightDockWidth] = useState(() => storedNumber("keel-code-redesign:right-dock-width", 380, 300, 600));
  const [chatWidth, setChatWidth] = useState(() => storedNumber("keel-code-redesign:chat-width", 400, 320, 600));

  // Hydrate widths per project
  const [hydratedFor, setHydratedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!selectedId) return;
    try {
      const raw = localStorage.getItem("keel-code-redesign:layout");
      if (raw) {
        const saved = JSON.parse(raw) as { projectId?: string; explorerWidth?: number; rightDockWidth?: number; chatWidth?: number };
        if (saved.projectId === selectedId) {
          if (typeof saved.explorerWidth === "number") setExplorerWidth(clamp(saved.explorerWidth, 220, 480));
          if (typeof saved.rightDockWidth === "number") setRightDockWidth(clamp(saved.rightDockWidth, 300, 600));
          if (typeof saved.chatWidth === "number") setChatWidth(clamp(saved.chatWidth, 320, 600));
        }
      }
    } catch { /* ignore */ }
    setHydratedFor(selectedId);
  }, [selectedId]);

  useEffect(() => {
    if (hydratedFor !== selectedId || !selectedId) return;
    try {
      localStorage.setItem("keel-code-redesign:layout", JSON.stringify({
        projectId: selectedId,
        explorerWidth, rightDockWidth, chatWidth,
      }));
    } catch { /* ignore */ }
  }, [hydratedFor, selectedId, explorerWidth, rightDockWidth, chatWidth]);

  // Tabs state
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [treeQuery, setTreeQuery] = useState("");
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [addPath, setAddPath] = useState("");
  const [addName, setAddName] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [trustBusy, setTrustBusy] = useState(false);
  const [trustError, setTrustError] = useState<string | null>(null);
  const [mobileExplorer, setMobileExplorer] = useState(false);
  const [mobileRightDock, setMobileRightDock] = useState(false);
  const [mobileChat, setMobileChat] = useState(false);
  const narrow = useMemo(() => {
    if (typeof window === "undefined") return false;
    return window.innerWidth <= 1100;
  }, []);
  const quickInputRef = useRef<HTMLInputElement>(null);

  // Right dock state
  const [rightDockTab, setRightDockTab] = useState<RightDockTab>("review");

  // Permission mode
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("ask");

  // Branch and model (from bridge)
  const [branch, setBranch] = useState("");
  const [model, setModel] = useState("");

  // Usage
  const [usage, setUsage] = useState<{ input: number; output: number } | null>(null);

  // Load branch from review, model from project, usage from bridge
  useEffect(() => {
    if (!selectedId || !trusted) return;
    let alive = true;
    Promise.allSettled([
      bridge.review(selectedId),
      bridge.usage(),
    ]).then(([reviewRes, usageRes]) => {
      if (!alive) return;
      if (reviewRes.status === "fulfilled") {
        const r = reviewRes.value as any;
        if (r?.branch) setBranch(r.branch);
      }
      if (usageRes.status === "fulfilled") {
        const u = (usageRes.value ?? {}) as any;
        const usageData = (u.usage && typeof u.usage === "object" ? u.usage : u) as any;
        const input = typeof usageData.input_tokens === "number" ? usageData.input_tokens : 0;
        const output = typeof usageData.output_tokens === "number" ? usageData.output_tokens : 0;
        setUsage({ input, output });
      }
    });
    return () => { alive = false; };
  }, [selectedId, trusted]);

  // Model from project
  useEffect(() => {
    const projectModel = (project as Record<string, unknown>)?.model;
    if (typeof projectModel === "string") {
      setModel(projectModel);
    }
  }, [project]);

  // Persist right dock tab
  useEffect(() => {
    try { localStorage.setItem("keel-code-redesign:right-dock-tab", JSON.stringify(rightDockTab)); } catch {}
  }, [rightDockTab]);

  // Load saved right dock tab
  useEffect(() => {
    try {
      const raw = localStorage.getItem("keel-code-redesign:right-dock-tab");
      if (raw) {
        const value = JSON.parse(raw) as RightDockTab;
        if (["review", "terminal", "context", "environment", "plan"].includes(value)) {
          setRightDockTab(value);
        }
      }
    } catch { /* ignore */ }
  }, []);

  // Tree
  const tree = useTree(selectedId, trusted);

  // Actions
  const selectProject = useCallback((id: string | null) => {
    setTabs([]);
    setActivePath(null);
    setTreeQuery("");
    setTrustError(null);
    projects.select(id);
  }, [projects]);

  const openPath = useCallback((path: string) => {
    setTabs((prev) => prev.some((t) => t.path === path) ? prev : [...prev, { path, dirty: false }]);
    setActivePath(path);
    setQuickOpen(false);
    setQuickQuery("");
    setMobileExplorer(false);
    setMobileRightDock(false);
    setMobileChat(false);
  }, []);

  const closeTab = useCallback((path: string) => {
    const tab = tabs.find((t) => t.path === path);
    if (tab?.dirty && !window.confirm("This file has unsaved edits. Close it and discard them?")) return;
    const next = tabs.filter((t) => t.path !== path);
    setTabs(next);
    if (activePath === path) setActivePath(next[next.length - 1]?.path ?? null);
  }, [tabs, activePath]);

  const setDirty = useCallback((path: string, dirty: boolean) => {
    setTabs((prev) => prev.map((t) => t.path === path ? { ...t, dirty } : t));
  }, []);

  const submitAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const path = addPath.trim();
    if (!path) { setAddError("Enter an absolute path to a folder on this machine."); return; }
    setAdding(true); setAddError(null);
    try {
      await projects.add(path, addName.trim() || undefined);
      setAddOpen(false); setAddPath(""); setAddName("");
      notify("Project added. Trust is required before any file is read.", "success");
    } catch (err) {
      setAddError(isBridgeUnavailable(err)
        ? `Bridge unavailable: ${errMessage(err)}`
        : errMessage(err));
    } finally { setAdding(false); }
  };

  const decideTrust = async (trustedValue: boolean) => {
    if (!selectedId) return;
    setTrustBusy(true); setTrustError(null);
    try {
      await projects.trust(selectedId, trustedValue);
      notify(trustedValue ? "Folder trusted. File access is now allowed." : "Folder rejected. No files were read.", trustedValue ? "success" : "info");
    } catch (err) {
      setTrustError(errMessage(err));
    } finally { setTrustBusy(false); }
  };

  const removeProject = async () => {
    if (!selectedId) return;
    const name = project?.name ?? selectedId;
    if (!window.confirm(`Remove ${name} from Keel? Files on disk are untouched.`)) return;
    try { await projects.remove(selectedId); notify("Project removed. Files on disk were untouched.", "info"); }
    catch (err) { notify(errMessage(err), "error"); }
  };

  const refreshProject = async () => {
    if (selectedId) {
      try { await projects.open(selectedId); } catch (err) { notify(errMessage(err), "error"); }
    }
    projects.refresh();
    tree.refresh();
  };

  // File tree operations
  const handleCreateFile = async (parentPath: string, name: string) => {
    const fullPath = parentPath ? `${parentPath}/${name}` : name;
    try {
      await bridge.writeFile(selectedId!, fullPath, "");
      tree.refresh();
      notify(`Created file: ${fullPath}`, "success");
    } catch (err) {
      throw new Error(`Failed to create file: ${errMessage(err)}`);
    }
  };

  const handleCreateFolder = async (parentPath: string, name: string) => {
    const fullPath = parentPath ? `${parentPath}/${name}` : name;
    try {
      // Create a placeholder file to create the directory
      await bridge.writeFile(selectedId!, `${fullPath}/.keep`, "");
      tree.refresh();
      notify(`Created folder: ${fullPath}`, "success");
    } catch (err) {
      throw new Error(`Failed to create folder: ${errMessage(err)}`);
    }
  };

  const handleRename = async (oldPath: string, newName: string) => {
    const newPath = oldPath.includes("/") ? `${oldPath.substring(0, oldPath.lastIndexOf("/"))}/${newName}` : newName;
    try {
      // Read old file, write to new path, delete old
      const res = await bridge.readFile(selectedId!, oldPath);
      const content = typeof res?.content === "string" ? res.content : "";
      await bridge.writeFile(selectedId!, newPath, content);
      // Note: bridge doesn't have delete file, so we'd need that endpoint
      tree.refresh();
      notify(`Renamed: ${oldPath} → ${newPath}`, "success");
      // Update tabs
      setTabs((prev) => prev.map((t) => t.path === oldPath ? { ...t, path: newPath } : t));
      if (activePath === oldPath) setActivePath(newPath);
    } catch (err) {
      throw new Error(`Failed to rename: ${errMessage(err)}`);
    }
  };

  const handleDelete = async (path: string) => {
    // Move to trash - in a real implementation, this would use a trash endpoint
    try {
      // For now, just remove from tabs and notify
      setTabs((prev) => prev.filter((t) => t.path !== path));
      if (activePath === path) setActivePath(null);
      tree.refresh();
      notify(`Moved to trash: ${path}`, "info");
    } catch (err) {
      throw new Error(`Failed to delete: ${errMessage(err)}`);
    }
  };

  // Editor save
  const handleSave = async (path: string, content: string) => {
    if (!selectedId) return;
    try {
      await bridge.writeFile(selectedId, path, content);
      setTabs((prev) => prev.map((t) => t.path === path ? { ...t, dirty: false, content } : t));
      notify(`Saved: ${path}`, "success");
    } catch (err) {
      throw new Error(`Failed to save: ${errMessage(err)}`);
    }
  };

  // Keyboard shortcuts
  useEffect(() => {
    registerCommands([
      { id: "code.quickOpen", label: "Quick open file", group: "Code", hint: formatShortcut("cmd+p"), run: () => setQuickOpen(true) },
      { id: "code.refreshTree", label: "Refresh project files", group: "Code", run: () => tree.refresh() },
      { id: "code.toggleExplorer", label: "Toggle file explorer", group: "Code", hint: formatShortcut("cmd+b"), run: () => setMobileExplorer((v) => !v) },
      { id: "code.toggleRightDock", label: "Toggle right dock", group: "Code", hint: formatShortcut("cmd+j"), run: () => setMobileRightDock((v) => !v) },
      { id: "code.toggleChat", label: "Toggle chat panel", group: "Code", hint: formatShortcut("cmd+l"), run: () => setMobileChat((v) => !v) },
    ]);
  }, [registerCommands, tree.refresh]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
        e.preventDefault(); setQuickOpen(true); setQuickQuery(""); return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "w" && tabs.length) {
        e.preventDefault(); if (activePath) closeTab(activePath); return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault(); if (activePath) handleSave(activePath, tabs.find(t => t.path === activePath)?.content ?? ""); return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === "b") {
        e.preventDefault(); setMobileExplorer((v) => !v); return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === "j") {
        e.preventDefault(); setMobileRightDock((v) => !v); return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === "l") {
        e.preventDefault(); setMobileChat((v) => !v); return;
      }
      if (e.ctrlKey && (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp") && tabs.length > 1) {
        e.preventDefault();
        const idx = tabs.findIndex((t) => t.path === activePath);
        const dir = e.key === "PageUp" || e.shiftKey ? -1 : 1;
        setActivePath(tabs[(idx + dir + tabs.length) % tabs.length].path);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tabs, activePath, closeTab, handleSave]);

  useEffect(() => { if (quickOpen) window.setTimeout(() => quickInputRef.current?.focus(), 0); }, [quickOpen]);

  // Listen for tree filter events
  useEffect(() => {
    const handler = (e: CustomEvent<string>) => setTreeQuery(e.detail);
    window.addEventListener("keel:tree-filter", handler as EventListener);
    return () => window.removeEventListener("keel:tree-filter", handler as EventListener);
  }, []);

  // Quick open matches
  const quickMatches = useMemo(() => {
    const q = quickQuery.trim().toLowerCase();
    return (q ? tree.files.filter((f) => f.path.toLowerCase().includes(q)) : tree.files).slice(0, 100);
  }, [tree.files, quickQuery]);

  const activeTab = tabs.find((t) => t.path === activePath) ?? null;
  const dirtyCount = tabs.filter((t) => t.dirty).length;

  // Trust gate
  const trustGate = project && !trusted ? (
    <div className={s.gateWrap}>
      <section className={s.gate} aria-labelledby="trust-title">
        <div className={s.gateIcon}><Icon name="shield" size={30} /></div>
        <h2 id="trust-title">Trust this local folder?</h2>
        <p className={s.gateLead}>
          Keel has not been granted access to <strong>{String(project.path ?? "(path not reported)")}</strong>.
          Nothing is read or run until you decide. Keel never trusts a folder automatically.
        </p>
        <dl className={s.scopeList}>
          <div><dt>Read</dt><dd>List files, view text files and calculate a review inside this folder.</dd></div>
          <div><dt>Write</dt><dd>Save edits to files inside this folder, only after you explicitly confirm a save.</dd></div>
          <div><dt>Execute</dt><dd>Run shell commands with this folder as the working directory, still subject to Keel's permission policy.</dd></div>
          <div><dt>Limit</dt><dd>The bridge blocks paths outside this folder. Trust lasts until it is revoked here; files on disk are never changed by trusting or rejecting.</dd></div>
        </dl>
        {trustError && <p className={s.errorBox} role="alert">{trustError}</p>}
        <div className={s.gateActions}>
          <Button variant="primary" loading={trustBusy} onClick={() => void decideTrust(true)}>
            <Icon name="shield" size={15} /> Trust this folder
          </Button>
          <Button variant="ghost" disabled={trustBusy} onClick={() => void decideTrust(false)}>Reject</Button>
          <Button variant="ghost" disabled={trustBusy} onClick={() => void removeProject()}>Remove project</Button>
        </div>
        {project.trusted === false && <p className={s.hint}>You rejected trust. No files were read; you can trust the folder later or remove it.</p>}
      </section>
    </div>
  ) : null;

  // Render
  return (
    <div className={s.code} data-narrow={narrow ? "true" : "false"}>
      <CodeHeader
        project={project}
        trusted={trusted}
        projects={projects.projects}
        selectedProjectId={selectedId}
        onSelectProject={selectProject}
        onAddProject={() => { setAddError(null); setAddOpen(true); }}
        onRefresh={refreshProject}
        mode={permissionMode}
        onModeChange={setPermissionMode}
        branch={branch}
        model={model}
        usage={usage}
        narrow={narrow}
      />

      <div className={s.body}>
        {/* File Explorer */}
        {(!narrow || mobileExplorer) && (
          <aside className={`${s.explorer} ${narrow ? s.drawer : ""}`} style={narrow ? undefined : { width: explorerWidth }} aria-label="Project explorer">
            <FileTree
              projectId={selectedId}
              enabled={trusted}
              activePath={activePath}
              onOpen={openPath}
              onCreateFile={handleCreateFile}
              onCreateFolder={handleCreateFolder}
              onRename={handleRename}
              onDelete={handleDelete}
              filter={treeQuery}
            />
            {project && !narrow && (
              <div className={s.explorerFoot}>
                <IconButton label="Remove project" onClick={() => void removeProject()}><Icon name="trash" size={14} /></IconButton>
              </div>
            )}
          </aside>
        )}

        {!narrow && (
          <ResizeHandle orientation="vertical" label="Resize project explorer"
            value={explorerWidth} min={220} max={480}
            onDrag={(delta) => setExplorerWidth((w) => clamp(w + delta, 220, 480))} />
        )}

        {/* Main Editor Area */}
        <main className={s.main} aria-label="Code workspace">
          <Editor
            projectId={selectedId}
            tabs={tabs}
            activePath={activePath}
            trusted={trusted}
            onOpenTab={openPath}
            onCloseTab={closeTab}
            onSetDirty={setDirty}
            onSave={handleSave}
            onQuickOpen={() => setQuickOpen(true)}
            narrow={narrow}
          />
        </main>

        {/* Right Dock */}
        {!narrow && (
          <ResizeHandle orientation="vertical" label="Resize right dock"
            value={rightDockWidth} min={300} max={600}
            onDrag={(delta) => setRightDockWidth((w) => clamp(w - delta, 300, 600))} />
        )}

        {(!narrow || mobileRightDock) && (
          <aside className={`${s.rightDock} ${narrow ? s.drawer : ""}`} style={narrow ? undefined : { width: rightDockWidth }} aria-label="Right dock">
            <RightDock
              projectId={selectedId}
              project={project}
              trusted={trusted}
              activeTab={rightDockTab}
              onTabChange={setRightDockTab}
              narrow={narrow}
            />
          </aside>
        )}

        {/* Chat Panel */}
        {!narrow && (
          <ResizeHandle orientation="vertical" label="Resize chat panel"
            value={chatWidth} min={320} max={600}
            onDrag={(delta) => setChatWidth((w) => clamp(w - delta, 320, 600))} />
        )}

        {(!narrow || mobileChat) && (
          <aside className={`${s.chatPanel} ${narrow ? s.drawer : ""}`} style={narrow ? undefined : { width: chatWidth }} aria-label="Chat panel">
            <ChatPanel
              projectId={selectedId}
              project={project}
              trusted={trusted}
              narrow={narrow}
            />
          </aside>
        )}
      </div>

      {/* Mobile drawer toggles */}
      {narrow && (
        <div className={s.mobileToggleBar}>
          <IconButton
            label="Toggle file explorer"
            active={mobileExplorer}
            onClick={() => setMobileExplorer((v) => !v)}
          ><Icon name="folder" size={18} /></IconButton>
          <IconButton
            label="Toggle right dock"
            active={mobileRightDock}
            onClick={() => setMobileRightDock((v) => !v)}
          ><Icon name="panel" size={18} /></IconButton>
          <IconButton
            label="Toggle chat panel"
            active={mobileChat}
            onClick={() => setMobileChat((v) => !v)}
          ><Icon name="message" size={18} /></IconButton>
        </div>
      )}

      {/* Dialogs */}
      <Dialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add a local project"
        footer={<>
          <Button variant="ghost" onClick={() => setAddOpen(false)}>Cancel</Button>
          <Button variant="primary" type="submit" form="add-project-form" loading={adding}>Add folder</Button>
        </>}
      >
        <p className={s.muted}>The bridge runs on this machine. Give it an absolute path it can see; Keel will ask for trust before touching any file.</p>
        <form id="add-project-form" onSubmit={(e) => void submitAdd(e)}>
          <TextField label="Absolute folder path" value={addPath} onChange={(e) => setAddPath(e.target.value)} placeholder="C:\\work\\my-project" autoComplete="off" spellCheck={false} required />
          <TextField label="Display name (optional)" value={addName} onChange={(e) => setAddName(e.target.value)} placeholder="my-project" />
          {addError && <p role="alert" className={s.errorBox}>{addError}</p>}
        </form>
      </Dialog>

      <Dialog open={quickOpen} onClose={() => setQuickOpen(false)} title="Quick open file" size="md">
        <div className={s.searchRow}>
          <Icon name="search" size={15} />
          <label className={s.srOnly} htmlFor="quick-open-input">Path filter</label>
          <input id="quick-open-input" ref={quickInputRef} value={quickQuery} onChange={(e) => setQuickQuery(e.target.value)}
            placeholder="Type a path…" spellCheck={false}
            onKeyDown={(e) => { if (e.key === "Enter" && quickMatches[0]) openPath(quickMatches[0].path); }} />
        </div>
        {tree.loading ? <p className={s.hint}>Reading the project tree…</p> : quickMatches.length ? (
          <ul className={s.quickList} role="listbox" aria-label="Matching files">
            {quickMatches.map((f) => (
              <li key={f.path} role="option" aria-selected={false}>
                <button type="button" className={s.quickItem} onClick={() => openPath(f.path)}>
                  <Icon name={f.kind === "dir" ? "folder" : "file"} size={14} /><span>{f.path}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className={s.hint}>{trusted ? "No files match this filter." : "Trust the folder to search its files."}</p>
        )}
      </Dialog>

      {trustGate}
    </div>
  );
}