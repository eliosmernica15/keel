"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { Badge, Button, IconButton, Menu, TextField } from "@/components/ui";
import { Icon, type IconName } from "@/components/icons";
import { fileLanguage, CodeView } from "../workspace";
import s from "./Editor.module.css";

interface OpenTab {
  path: string;
  dirty: boolean;
  content?: string;
  language?: string;
}

interface EditorProps {
  projectId: string | null;
  tabs: OpenTab[];
  activePath: string | null;
  trusted: boolean;
  onOpenTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onSetDirty: (path: string, dirty: boolean) => void;
  onSave: (path: string, content: string) => Promise<void>;
  onQuickOpen: () => void;
  narrow: boolean;
}

const MAX_LINES = 5000;

const FILE_ICONS: Record<string, IconName> = {
  ts: "file",
  tsx: "file",
  js: "file",
  jsx: "file",
  json: "file",
  css: "file",
  scss: "file",
  html: "file",
  py: "file",
  md: "file",
  sh: "file",
  yml: "file",
  yaml: "file",
  toml: "file",
  rs: "file",
  go: "file",
};

function getFileIcon(path: string): IconName {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return FILE_ICONS[ext] ?? "file";
}

function getLanguage(path: string): string {
  return fileLanguage(path);
}

export default function Editor({
  projectId,
  tabs,
  activePath,
  trusted,
  onOpenTab,
  onCloseTab,
  onSetDirty,
  onSave,
  onQuickOpen,
  narrow,
}: EditorProps) {
  const [editStates, setEditStates] = useState<Map<string, { buffer: string; editing: boolean; saveError: string | null }>>(new Map());
  const [searchState, setSearchState] = useState<{ query: string; matches: number; currentMatch: number }>({ query: "", matches: 0, currentMatch: 0 });
  const [showSearch, setShowSearch] = useState(false);
  const [diffView, setDiffView] = useState<{ path: string; original: string; modified: string } | null>(null);
  const editorRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const searchInputRef = useRef<HTMLInputElement>(null);

  const activeTab = tabs.find((t) => t.path === activePath) ?? null;
  const dirtyCount = tabs.filter((t) => t.dirty).length;

  // Load file content when tab becomes active
  useEffect(() => {
    if (!activeTab || !projectId || !trusted) return;
    if (editStates.has(activePath!)) return;

    let alive = true;
    bridge.readFile(projectId, activePath!)
      .then((res) => {
        if (!alive) return;
        const content = typeof res?.content === "string" ? res.content : "";
        setEditStates((prev) => {
          const next = new Map(prev);
          next.set(activePath!, { buffer: content, editing: false, saveError: null });
          return next;
        });
      })
      .catch((err) => {
        if (!alive) return;
        console.error("Failed to read file:", err);
      });
    return () => { alive = false; };
  }, [activePath, projectId, trusted, activeTab]);

  // Handle search in file
  const handleSearch = useCallback((query: string) => {
    if (!activeTab) return;
    const state = editStates.get(activePath!);
    const content = state?.editing ? state.buffer : (tabs.find((t) => t.path === activePath)?.content ?? "");
    if (!content) {
      setSearchState({ query, matches: 0, currentMatch: 0 });
      return;
    }
    const lines = content.split("\n");
    const matches: number[] = [];
    const lowerQuery = query.toLowerCase();
    if (lowerQuery) {
      lines.forEach((line, i) => {
        if (line.toLowerCase().includes(lowerQuery)) matches.push(i);
      });
    }
    setSearchState({ query, matches: matches.length, currentMatch: matches[0] ?? 0 });
    // Scroll to first match
    if (matches.length > 0) {
      const editor = editorRefs.current.get(activePath!);
      if (editor) {
        const lineHeight = 22; // approximate
        editor.scrollTop = matches[0] * lineHeight;
      }
    }
  }, [activePath, activeTab, editStates, tabs]);

  const handleSearchInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    handleSearch(e.target.value);
  }, [handleSearch]);

  const nextMatch = useCallback(() => {
    if (!activeTab) return;
    const state = editStates.get(activePath!);
    const content = state?.editing ? state.buffer : (tabs.find((t) => t.path === activePath)?.content ?? "");
    if (!content) return;
    const lines = content.split("\n");
    const lowerQuery = searchState.query.toLowerCase();
    if (!lowerQuery) return;
    const matches: number[] = [];
    lines.forEach((line, i) => {
      if (line.toLowerCase().includes(lowerQuery)) matches.push(i);
    });
    if (matches.length === 0) return;
    const nextIndex = (searchState.currentMatch + 1) % matches.length;
    setSearchState((prev) => ({ ...prev, currentMatch: matches[nextIndex] }));
    const editor = editorRefs.current.get(activePath!);
    if (editor) {
      const lineHeight = 22;
      editor.scrollTop = matches[nextIndex] * lineHeight;
    }
  }, [activePath, activeTab, editStates, tabs, searchState.query, searchState.currentMatch]);

  const prevMatch = useCallback(() => {
    if (!activeTab) return;
    const state = editStates.get(activePath!);
    const content = state?.editing ? state.buffer : (tabs.find((t) => t.path === activePath)?.content ?? "");
    if (!content) return;
    const lines = content.split("\n");
    const lowerQuery = searchState.query.toLowerCase();
    if (!lowerQuery) return;
    const matches: number[] = [];
    lines.forEach((line, i) => {
      if (line.toLowerCase().includes(lowerQuery)) matches.push(i);
    });
    if (matches.length === 0) return;
    const prevIndex = (searchState.currentMatch - 1 + matches.length) % matches.length;
    setSearchState((prev) => ({ ...prev, currentMatch: matches[prevIndex] }));
    const editor = editorRefs.current.get(activePath!);
    if (editor) {
      const lineHeight = 22;
      editor.scrollTop = matches[prevIndex] * lineHeight;
    }
  }, [activePath, activeTab, editStates, tabs, searchState.query, searchState.currentMatch]);

  const handleEdit = useCallback((path: string, value: string) => {
    setEditStates((prev) => {
      const next = new Map(prev);
      const existing = next.get(path) ?? { buffer: "", editing: true, saveError: null };
      next.set(path, { ...existing, buffer: value, editing: true, saveError: null });
      return next;
    });
    onSetDirty(path, true);
  }, [onSetDirty]);

  const handleSave = useCallback(async (path: string) => {
    const state = editStates.get(path);
    if (!state || !state.editing || !state.buffer) return;
    try {
      setEditStates((prev) => {
        const next = new Map(prev);
        const existing = next.get(path);
        if (existing) next.set(path, { ...existing, saveError: null });
        return next;
      });
      await onSave(path, state.buffer);
      setEditStates((prev) => {
        const next = new Map(prev);
        const existing = next.get(path);
        if (existing) next.set(path, { ...existing, editing: false, buffer: state.buffer });
        return next;
      });
      onSetDirty(path, false);
    } catch (err) {
      setEditStates((prev) => {
        const next = new Map(prev);
        const existing = next.get(path);
        if (existing) next.set(path, { ...existing, saveError: errMessage(err) });
        return next;
      });
    }
  }, [editStates, onSave, onSetDirty]);

  const handleRevert = useCallback((path: string) => {
    const tab = tabs.find((t) => t.path === path);
    if (!tab) return;
    setEditStates((prev) => {
      const next = new Map(prev);
      const existing = next.get(path);
      if (existing) next.set(path, { ...existing, buffer: tab.content ?? "", editing: false, saveError: null });
      return next;
    });
    onSetDirty(path, false);
  }, [tabs, onSetDirty]);

  const handleCloseTab = useCallback((path: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const state = editStates.get(path);
    if (state?.editing && !window.confirm("This file has unsaved edits. Close it and discard them?")) return;
    onCloseTab(path);
    setEditStates((prev) => {
      const next = new Map(prev);
      next.delete(path);
      return next;
    });
  }, [editStates, onCloseTab]);

  const handleDoubleClickTab = useCallback((path: string) => {
    setEditStates((prev) => {
      const next = new Map(prev);
      const existing = next.get(path);
      if (existing) next.set(path, { ...existing, editing: true });
      return next;
    });
  }, []);

  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (activePath) handleSave(activePath);
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      setShowSearch(true);
      setTimeout(() => searchInputRef.current?.focus(), 0);
    }
    if (e.key === "Escape") {
      setShowSearch(false);
      setSearchState({ query: "", matches: 0, currentMatch: 0 });
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "w") {
      e.preventDefault();
      if (activePath) handleCloseTab(activePath, e as any);
    }
  }, [activePath, handleSave, handleCloseTab]);

  const handleReactKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    handleKeyDown(e.nativeEvent);
  }, [handleKeyDown]);

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  // Render tab bar
  const renderTabs = () => (
    <div className={s.tabbar} role="tablist" aria-label="Open files" onKeyDown={handleReactKeyDown}>
      {tabs.map((tab) => (
        <div key={tab.path} className={`${s.tab} ${activePath === tab.path ? s.tabActive : ""}`}>
          <button
            type="button"
            role="tab"
            aria-selected={activePath === tab.path}
            className={s.tabLabel}
            onClick={() => onOpenTab(tab.path)}
            onDoubleClick={() => handleDoubleClickTab(tab.path)}
            title={tab.path}
          >
            <Icon name={getFileIcon(tab.path)} size={13} />
            <span>{tab.path.split("/").pop() ?? tab.path}</span>
            {tab.dirty && <span className={s.dirtyDot} title="Unsaved changes" aria-label="Unsaved changes" />}
          </button>
          <IconButton
            label={`Close ${tab.path}`}
            className={s.tabClose}
            onClick={(e) => handleCloseTab(tab.path, e)}
          >
            <Icon name="close" size={12} />
          </IconButton>
        </div>
      ))}
      {dirtyCount > 0 && <Badge tone="warning" className={s.dirtyBadge}>{dirtyCount} unsaved</Badge>}
      <div className={s.tabSpacer} />
      <Button size="sm" variant="ghost" onClick={onQuickOpen}>
        <Icon name="search" size={13} /> Quick open
      </Button>
    </div>
  );

  // Render editor content
  const renderEditor = () => {
    if (!activeTab) {
      return (
        <div className={s.emptyState}>
          <Icon name="file" size={48} />
          <h2>No file open</h2>
          <p>Select a file from the project explorer or press <kbd>Ctrl+P</kbd> to quick open.</p>
        </div>
      );
    }

    const state = editStates.get(activePath!);
    const isEditing = state?.editing ?? false;
    const buffer = state?.buffer ?? activeTab.content ?? "";
    const saveError = state?.saveError ?? null;
    const language = getLanguage(activePath!);
    const lines = buffer.split("\n");
    const shownLines = lines.slice(0, MAX_LINES);

    if (diffView && diffView.path === activePath) {
      // Diff view
      return (
        <div className={s.diffView}>
          <div className={s.diffHeader}>
            <h3>Diff: {activePath!}</h3>
            <Button size="sm" variant="ghost" onClick={() => setDiffView(null)}>
              <Icon name="close" size={14} /> Exit diff
            </Button>
          </div>
          <div className={s.diffContent}>
            <div className={s.diffPane}>
              <div className={s.diffPaneHeader}>Original</div>
              <pre className={s.diffPre}>
                <code>{diffView.original}</code>
              </pre>
            </div>
            <div className={s.diffPane}>
              <div className={s.diffPaneHeader}>Modified</div>
              <pre className={s.diffPre}>
                <code>{diffView.modified}</code>
              </pre>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className={s.editor} onKeyDown={handleReactKeyDown}>
        {showSearch && (
          <div className={s.searchBar}>
            <Icon name="search" size={14} />
            <input
              ref={searchInputRef}
              type="text"
              value={searchState.query}
              onChange={handleSearchInput}
              placeholder="Find in file…"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (e.shiftKey) prevMatch();
                  else nextMatch();
                } else if (e.key === "Escape") {
                  setShowSearch(false);
                  setSearchState({ query: "", matches: 0, currentMatch: 0 });
                }
              }}
            />
            {searchState.query && (
              <>
                <span className={s.searchCount}>
                  {searchState.matches} match{searchState.matches !== 1 ? "es" : ""}
                </span>
                <IconButton label="Previous match" onClick={prevMatch} disabled={searchState.matches === 0}>
                  <Icon name="chevron" size={14} style={{ transform: "rotate(-90deg)" }} />
                </IconButton>
                <IconButton label="Next match" onClick={nextMatch} disabled={searchState.matches === 0}>
                  <Icon name="chevron" size={14} style={{ transform: "rotate(90deg)" }} />
                </IconButton>
              </>
            )}
            <IconButton label="Close search" onClick={() => { setShowSearch(false); setSearchState({ query: "", matches: 0, currentMatch: 0 }); }}>
              <Icon name="close" size={14} />
            </IconButton>
          </div>
        )}

        {saveError && (
          <div className={s.saveError} role="alert">
            <Icon name="error" size={14} />
            <span>Save failed: {saveError}</span>
            <Button size="sm" variant="ghost" onClick={() => handleSave(activePath!)}>Retry</Button>
          </div>
        )}

        {isEditing ? (
          <textarea
            ref={(el) => { if (el) editorRefs.current.set(activePath!, el); }}
            className={s.editorArea}
            value={buffer}
            onChange={(e) => handleEdit(activePath!, e.target.value)}
            aria-label={`Editing ${activePath!}`}
            spellCheck={false}
          />
        ) : (
          <CodeView content={activeTab.content ?? buffer} language={language} />
        )}

        {lines.length > MAX_LINES && (
          <p className={s.note}>Showing first {MAX_LINES.toLocaleString()} of {lines.length.toLocaleString()} lines.</p>
        )}
      </div>
    );
  };

  return (
    <div className={s.editorWrapper} data-narrow={narrow ? "true" : "false"}>
      {renderTabs()}
      <div className={s.workArea}>{renderEditor()}</div>
    </div>
  );
}