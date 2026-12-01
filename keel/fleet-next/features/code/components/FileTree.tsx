"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { Icon, type IconName } from "@/components/icons";
import { Badge, Button, IconButton, Menu, TextField } from "@/components/ui";
import { useTree, TreeNode, buildTree } from "../workspace";
import s from "./FileTree.module.css";

interface FileTreeProps {
  projectId: string | null;
  enabled: boolean;
  activePath: string | null;
  onOpen: (path: string) => void;
  onCreateFile: (parentPath: string, name: string) => Promise<void>;
  onCreateFolder: (parentPath: string, name: string) => Promise<void>;
  onRename: (oldPath: string, newName: string) => Promise<void>;
  onDelete: (path: string) => Promise<void>;
  filter?: string;
}

const FILE_ICONS: Record<string, IconName> = {
  ts: "file",
  tsx: "file",
  js: "file",
  jsx: "file",
  mjs: "file",
  cjs: "file",
  json: "file",
  css: "file",
  scss: "file",
  less: "file",
  html: "file",
  htm: "file",
  xml: "file",
  svg: "file",
  py: "file",
  md: "file",
  markdown: "file",
  sh: "file",
  bash: "file",
  ps1: "file",
  bat: "file",
  yml: "file",
  yaml: "file",
  toml: "file",
  ini: "file",
  sql: "file",
  rs: "file",
  go: "file",
  rb: "file",
  php: "file",
  java: "file",
  kt: "file",
  swift: "file",
  cs: "file",
  cpp: "file",
  c: "file",
  h: "file",
  hpp: "file",
  dockerfile: "file",
  txt: "file",
  log: "file",
  gitignore: "file",
  gitattributes: "file",
  env: "file",
  config: "file",
  lock: "file",
};

function getFileIcon(path: string): IconName {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (FILE_ICONS[ext]) return FILE_ICONS[ext];
  if (ext === "json" || ext.endsWith("json")) return "file";
  return "file";
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export default function FileTree({
  projectId,
  enabled,
  activePath,
  onOpen,
  onCreateFile,
  onCreateFolder,
  onRename,
  onDelete,
  filter = "",
}: FileTreeProps) {
  const { nodes, files, loading, error, bridgeDown, refresh } = useTree(projectId, enabled);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    path: string;
    kind: "file" | "dir";
    x: number;
    y: number;
  } | null>(null);
  const [renameState, setRenameState] = useState<{ path: string; name: string } | null>(null);
  const [newItemState, setNewItemState] = useState<{ parentPath: string; type: "file" | "folder" } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const newItemInputRef = useRef<HTMLInputElement>(null);
  const allNodes = useMemo(() => {
    const flatten = (nodes: TreeNode[]): TreeNode[] => {
      const result: TreeNode[] = [];
      for (const node of nodes) {
        result.push(node);
        if (node.children.length) result.push(...flatten(node.children));
      }
      return result;
    };
    return flatten(nodes);
  }, [nodes]);

  const query = filter.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!query) return [];
    return allNodes
      .filter((n) => n.kind === "file" && (n.path.toLowerCase().includes(query) || n.name.toLowerCase().includes(query)))
      .slice(0, 200);
  }, [allNodes, query]);

  const toggle = useCallback((path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const onRowKey = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, path: string, kind: "file" | "dir") => {
      const rows = Array.from(containerRef.current?.querySelectorAll<HTMLElement>("[data-tree-row]") ?? []);
      const idx = rows.findIndex((r) => r.dataset.treeRow === path);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = rows[Math.min(idx + 1, rows.length - 1)];
        if (next) {
          setFocusPath(next.dataset.treeRow ?? null);
          next.focus();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prev = rows[Math.max(idx - 1, 0)];
        if (prev) {
          setFocusPath(prev.dataset.treeRow ?? null);
          prev.focus();
        }
      } else if (kind === "dir" && e.key === "ArrowRight") {
        e.preventDefault();
        setCollapsed((v) => {
          const n = new Set(v);
          n.delete(path);
          return n;
        });
      } else if (kind === "dir" && e.key === "ArrowLeft") {
        e.preventDefault();
        setCollapsed((v) => new Set(v).add(path));
      } else if (e.key === "Enter" && kind === "file") {
        e.preventDefault();
        onOpen(path);
      } else if (e.key === " " || e.key === "Shift+F10" || e.key === "ContextMenu") {
        e.preventDefault();
        const rect = e.currentTarget.getBoundingClientRect();
        setContextMenu({ path, kind, x: rect.left, y: rect.bottom });
      } else if (e.key === "F2") {
        e.preventDefault();
        setRenameState({ path, name: path.split("/").pop() ?? "" });
      } else if (e.key === "Delete") {
        e.preventDefault();
        if (window.confirm(`Move "${path}" to trash?`)) {
          onDelete(path);
        }
      }
    },
    [onOpen, onDelete]
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>, path: string, kind: "file" | "dir") => {
      e.preventDefault();
      setContextMenu({ path, kind, x: e.clientX, y: e.clientY });
    },
    []
  );

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeContextMenu();
        setRenameState(null);
        setNewItemState(null);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [closeContextMenu]);

  const handleCreateFile = useCallback(async () => {
    if (!contextMenu || !newItemState) return;
    const name = newItemInputRef.current?.value?.trim();
    if (!name) return;
    try {
      await onCreateFile(contextMenu.path, name);
      setNewItemState(null);
      refresh();
    } catch (err) {
      alert(`Failed to create file: ${errMessage(err)}`);
    }
  }, [contextMenu, newItemState, onCreateFile, refresh]);

  const handleCreateFolder = useCallback(async () => {
    if (!contextMenu || !newItemState) return;
    const name = newItemInputRef.current?.value?.trim();
    if (!name) return;
    try {
      await onCreateFolder(contextMenu.path, name);
      setNewItemState(null);
      refresh();
    } catch (err) {
      alert(`Failed to create folder: ${errMessage(err)}`);
    }
  }, [contextMenu, newItemState, onCreateFolder, refresh]);

  const handleRename = useCallback(async () => {
    if (!renameState) return;
    const newName = renameInputRef.current?.value?.trim();
    if (!newName || newName === renameState.name) {
      setRenameState(null);
      return;
    }
    try {
      await onRename(renameState.path, newName);
      setRenameState(null);
      refresh();
    } catch (err) {
      alert(`Failed to rename: ${errMessage(err)}`);
    }
  }, [renameState, onRename, refresh]);

  const handleDelete = useCallback(async () => {
    if (!contextMenu) return;
    if (!window.confirm(`Move "${contextMenu.path}" to trash?`)) return;
    try {
      await onDelete(contextMenu.path);
      closeContextMenu();
      refresh();
    } catch (err) {
      alert(`Failed to delete: ${errMessage(err)}`);
    }
  }, [contextMenu, onDelete, closeContextMenu, refresh]);

  const firstPath = focusPath ?? allNodes[0]?.path ?? null;

  const Row = React.useCallback(
    ({ node, depth }: { node: TreeNode; depth: number }) => {
      const isDir = node.kind === "dir";
      const isCollapsed = collapsed.has(node.path);
      const isActive = !isDir && activePath === node.path;
      const isRenaming = renameState?.path === node.path;
      const isNewItem = newItemState?.parentPath === node.path;

      const onDoubleClick = () => {
        if (!isDir) onOpen(node.path);
      };

      if (isRenaming) {
        return (
          <div key={node.path} style={{ paddingLeft: 6 + depth * 14 }}>
            <input
              ref={renameInputRef}
              type="text"
              defaultValue={renameState.name}
              className={s.renameInput}
              onBlur={handleRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleRename();
                else if (e.key === "Escape") setRenameState(null);
              }}
              autoFocus
            />
          </div>
        );
      }

      if (isNewItem) {
        return (
          <div key={node.path} style={{ paddingLeft: 6 + depth * 14 }}>
            <input
              ref={newItemInputRef}
              type="text"
              placeholder={newItemState.type === "file" ? "New file name…" : "New folder name…"}
              className={s.renameInput}
              onBlur={() => setNewItemState(null)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (newItemState.type === "file") handleCreateFile();
                  else handleCreateFolder();
                } else if (e.key === "Escape") setNewItemState(null);
              }}
              autoFocus
            />
          </div>
        );
      }

      return (
        <React.Fragment key={node.path}>
          <button
            type="button"
            role="treeitem"
            aria-expanded={isDir ? !isCollapsed : undefined}
            aria-selected={isActive}
            data-tree-row={node.path}
            tabIndex={node.path === firstPath ? 0 : -1}
            className={`${s.treeRow} ${isActive ? s.treeRowActive : ""}`}
            style={{ paddingLeft: 6 + depth * 14 }}
            title={node.path}
            onClick={() => {
              if (isDir) toggle(node.path);
              else onOpen(node.path);
            }}
            onDoubleClick={onDoubleClick}
            onKeyDown={(e) => onRowKey(e, node.path, node.kind)}
            onContextMenu={(e) => handleContextMenu(e, node.path, node.kind)}
          >
            <span className={s.treeLeading} aria-hidden="true">
              {isDir ? (
                <Icon name="chevron" size={13} className={isCollapsed ? "" : s.chevronOpen} />
              ) : (
                <Icon name={getFileIcon(node.name)} size={14} />
              )}
            </span>
            <span className={s.treeName}>{node.name}</span>
            {!isDir && typeof node.size === "number" && <span className={s.treeSize}>{formatBytes(node.size)}</span>}
          </button>
          {isDir && !isCollapsed && node.children.map((child) => <Row key={child.path} node={child} depth={depth + 1} />)}
        </React.Fragment>
      );
    },
    [
      collapsed,
      activePath,
      renameState,
      newItemState,
      firstPath,
      onOpen,
      toggle,
      onRowKey,
      handleContextMenu,
      handleRename,
      handleCreateFile,
      handleCreateFolder,
    ]
  );

  if (!projectId || !enabled) {
    return (
      <div className={s.tree}>
        <p className={s.hint}>Select a trusted project to view files.</p>
      </div>
    );
  }

  return (
    <div className={s.tree} ref={containerRef}>
      <div className={s.toolbar}>
        <div className={s.searchRow}>
          <Icon name="search" size={14} />
          <label htmlFor="tree-filter" className={s.srOnly}>Filter files</label>
          <input
            id="tree-filter"
            type="text"
            value={filter}
            onChange={(e) => window.dispatchEvent(new CustomEvent("keel:tree-filter", { detail: e.target.value }))}
            placeholder="Filter files…"
            spellCheck={false}
          />
        </div>
        <div className={s.toolbarActions}>
          <IconButton label="Refresh" disabled={loading} onClick={refresh}>
            <Icon name="refresh" size={14} />
          </IconButton>
          <IconButton label="New file" onClick={() => {
            const rootPath = projectId ? "" : "";
            setNewItemState({ parentPath: "", type: "file" });
          }}>
            <Icon name="file" size={14} />
          </IconButton>
          <IconButton label="New folder" onClick={() => {
            setNewItemState({ parentPath: "", type: "folder" });
          }}>
            <Icon name="folder" size={14} />
          </IconButton>
        </div>
      </div>

      {loading && <div className={s.inlineLoad}><span className="keel-spinner" aria-hidden="true" /> Reading folder…</div>}
      {error && <div className={s.error} role="alert">{error}</div>}
      {bridgeDown && <div className={s.error} role="alert">Bridge unavailable</div>}

      {query ? (
        matches.length ? (
          <div role="list" aria-label={`Files matching "${filter}"`}>
            {matches.map((n) => (
              <button
                key={n.path}
                type="button"
                role="listitem"
                className={`${s.treeRow} ${activePath === n.path ? s.treeRowActive : ""}`}
                onClick={() => onOpen(n.path)}
                title={n.path}
              >
                <span className={s.treeLeading}><Icon name={getFileIcon(n.name)} size={14} /></span>
                <span className={s.treeName}>{n.path}</span>
              </button>
            ))}
          </div>
        ) : (
          <p className={s.hint}>No files match this filter.</p>
        )
      ) : nodes.length ? (
        <div role="tree" aria-label="Project files">{nodes.map((n) => <Row key={n.path} node={n} depth={0} />)}</div>
      ) : (
        <p className={s.hint}>No files were found in this project.</p>
      )}

      {contextMenu && (
        <Menu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={closeContextMenu}
          items={[
            {
              label: contextMenu.kind === "file" ? "Open" : "Open folder",
              icon: contextMenu.kind === "file" ? <Icon name="file" size={14} /> : <Icon name="folder" size={14} />,
              onClick: () => {
                onOpen(contextMenu.path);
                closeContextMenu();
              },
            },
            { type: "separator" },
            {
              label: "New file",
              icon: <Icon name="file" size={14} />,
              onClick: () => {
                setNewItemState({ parentPath: contextMenu.path, type: "file" });
                closeContextMenu();
              },
            },
            {
              label: "New folder",
              icon: <Icon name="folder" size={14} />,
              onClick: () => {
                setNewItemState({ parentPath: contextMenu.path, type: "folder" });
                closeContextMenu();
              },
            },
            { type: "separator" },
            {
              label: "Rename",
              icon: <Icon name="edit" size={14} />,
              onClick: () => {
                setRenameState({ path: contextMenu.path, name: contextMenu.path.split("/").pop() ?? "" });
                closeContextMenu();
              },
            },
            {
              label: "Delete",
              icon: <Icon name="trash" size={14} />,
              variant: "danger",
              onClick: () => {
                handleDelete();
              },
            },
            { type: "separator" },
            {
              label: "Copy path",
              icon: <Icon name="copy" size={14} />,
              onClick: () => {
                navigator.clipboard.writeText(contextMenu.path);
                closeContextMenu();
              },
            },
          ]}
        />
      )}
    </div>
  );
}