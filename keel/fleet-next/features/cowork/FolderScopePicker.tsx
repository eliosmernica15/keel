"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Icon, IconButton } from "@/components/icons";
import { Button } from "@/components/ui";
import { bridge, errMessage } from "@/lib/api";
import type { ProjectView } from "./shared";
import s from "./cowork.module.css";

export interface FolderScopePickerProps {
  /** Currently selected project ID (null = no scope) */
  value: string | null;
  /** Callback when selection changes */
  onChange: (projectId: string | null) => void;
  /** Optional label for the picker */
  label?: string;
  /** Whether to show in compact mode (for header) */
  compact?: boolean;
  /** Placeholder when no project is selected */
  placeholder?: string;
}

export default function FolderScopePicker({
  value,
  onChange,
  label = "Folder scope",
  compact = false,
  placeholder = "No folder selected — agent sees all workspace files",
}: FolderScopePickerProps) {
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const activeIndex = useRef(-1);

  // Load projects on mount
  useEffect(() => {
    const loadProjects = async () => {
      try {
        const result = await bridge.projects();
        const list = Array.isArray(result) ? result : (result && typeof result === "object" ? (result as Record<string, unknown>).projects : null);
        setProjects(Array.isArray(list) ? list as ProjectView[] : []);
      } catch (err) {
        setError(errMessage(err));
      } finally {
        setLoading(false);
      }
    };
    loadProjects();
  }, []);

  // Close on outside click
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (buttonRef.current?.contains(e.target as Node)) return;
      if (listRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  // Keyboard navigation
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const items = listRef.current?.querySelectorAll<HTMLButtonElement>("[data-project-id]");
      if (!items?.length) return;
      const count = items.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        activeIndex.current = (activeIndex.current + 1) % count;
        items[activeIndex.current]?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        activeIndex.current = (activeIndex.current - 1 + count) % count;
        items[activeIndex.current]?.focus();
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        items[activeIndex.current]?.click();
      } else if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        activeIndex.current = 0;
        items[0]?.focus();
      } else if (e.key === "End") {
        e.preventDefault();
        activeIndex.current = count - 1;
        items[count - 1]?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const filteredProjects = projects.filter((p) =>
    (p.name ?? p.id ?? "").toLowerCase().includes(filter.toLowerCase())
  );

  const selectedProject = projects.find((p) => p.id === value);

  const handleSelect = (projectId: string | null) => {
    onChange(projectId);
    setOpen(false);
    setFilter("");
    activeIndex.current = -1;
  };

  const handleClear = (e: React.MouseEvent) => {
    e.stopPropagation();
    handleSelect(null);
  };

  if (compact) {
    return (
      <div className={s.scopePickerCompact}>
        <button
          ref={buttonRef}
          type="button"
          className={`${s.scopeTrigger} ${value ? s.hasValue : ""}`}
          onClick={() => { setOpen(!open); activeIndex.current = -1; }}
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-label={label}
        >
          <Icon name="folder" size={14} />
          <span className={s.scopeLabel}>
            {selectedProject?.name ?? placeholder}
          </span>
          <Icon name="chevron" size={12} className={`${s.chev} ${open ? s.chevOpen : ""}`} />
          {value && (
            <IconButton
              label="Clear folder scope"
              className={s.scopeClear}
              onClick={handleClear}
            >
              <Icon name="close" size={12} />
            </IconButton>
          )}
        </button>
        {open && (
          <div
            ref={listRef}
            className={s.scopeList}
            role="listbox"
            aria-label="Select folder scope"
          >
            <div className={s.scopeSearch}>
              <Icon name="search" size={14} />
              <input
                type="text"
                placeholder="Filter projects…"
                value={filter}
                onChange={(e) => { setFilter(e.target.value); activeIndex.current = -1; }}
                aria-label="Filter projects"
                autoFocus
              />
            </div>
            {loading ? (
              <div className={s.scopeLoading}>Loading projects…</div>
            ) : error ? (
              <div className={s.scopeError}>{error}</div>
            ) : filteredProjects.length === 0 ? (
              <div className={s.scopeEmpty}>
                {projects.length === 0 ? "No projects configured" : "No matching projects"}
              </div>
            ) : (
              <div className={s.scopeOptions} role="listbox">
                <button
                  type="button"
                  role="option"
                  aria-selected={value === null}
                  className={`${s.scopeOption} ${value === null ? s.selected : ""}`}
                  data-project-id=""
                  onClick={() => handleSelect(null)}
                  onFocus={() => { activeIndex.current = -1; }}
                >
                  <span className={s.optionIcon}><Icon name="folder" size={14} /></span>
                  <span className={s.optionName}>All workspace files</span>
                  <span className={s.optionDesc}>Agent can access all trusted folders</span>
                </button>
                {filteredProjects.map((p, i) => (
                  <button
                    key={p.id}
                    type="button"
                    role="option"
                    aria-selected={value === p.id}
                    className={`${s.scopeOption} ${value === p.id ? s.selected : ""}`}
                    data-project-id={p.id}
                    onClick={() => handleSelect(p.id)}
                    onFocus={() => { activeIndex.current = i; }}
                  >
                    <span className={s.optionIcon}><Icon name={p.trusted ? "folder" : "warning"} size={14} /></span>
                    <span className={s.optionName}>{p.name ?? p.id}</span>
                    <span className={s.optionDesc}>{p.path ? `📁 ${p.path}` : (p.trusted ? "Trusted" : "Not trusted")}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // Full-size version for home page
  return (
    <div className={s.scopePickerFull}>
      {label && <label className={s.scopeLabelFull}>{label}</label>}
      <div className={s.scopeTriggerFull}>
        <Icon name="folder" size={16} />
        <div className={s.scopeValue}>
          <span className={s.scopeName}>{selectedProject?.name ?? placeholder}</span>
          {selectedProject?.path && <span className={s.scopePath}>{selectedProject.path}</span>}
        </div>
        {value && (
          <IconButton
            label="Clear folder scope"
            className={s.scopeClearFull}
            onClick={handleClear}
          >
            <Icon name="close" size={14} />
          </IconButton>
        )}
      </div>
      {open && (
        <div className={s.scopeListFull} role="listbox" aria-label="Select folder scope">
          <div className={s.scopeSearch}>
            <Icon name="search" size={14} />
            <input
              type="text"
              placeholder="Filter projects…"
              value={filter}
              onChange={(e) => { setFilter(e.target.value); activeIndex.current = -1; }}
              aria-label="Filter projects"
              autoFocus
            />
          </div>
          {loading ? (
            <div className={s.scopeLoading}>Loading projects…</div>
          ) : error ? (
            <div className={s.scopeError}>{error}</div>
          ) : filteredProjects.length === 0 ? (
            <div className={s.scopeEmpty}>
              {projects.length === 0 ? "No projects configured" : "No matching projects"}
            </div>
          ) : (
            <div className={s.scopeOptions} role="listbox">
              <button
                type="button"
                role="option"
                aria-selected={value === null}
                className={`${s.scopeOption} ${value === null ? s.selected : ""}`}
                data-project-id=""
                onClick={() => handleSelect(null)}
                onFocus={() => { activeIndex.current = -1; }}
              >
                <span className={s.optionIcon}><Icon name="folder" size={14} /></span>
                <span className={s.optionName}>All workspace files</span>
                <span className={s.optionDesc}>Agent can access all trusted folders</span>
              </button>
              {filteredProjects.map((p, i) => (
                <button
                  key={p.id}
                  type="button"
                  role="option"
                  aria-selected={value === p.id}
                  className={`${s.scopeOption} ${value === p.id ? s.selected : ""}`}
                  data-project-id={p.id}
                  onClick={() => handleSelect(p.id)}
                  onFocus={() => { activeIndex.current = i; }}
                >
                  <span className={s.optionIcon}><Icon name={p.trusted ? "folder" : "warning"} size={14} /></span>
                  <span className={s.optionName}>{p.name ?? p.id}</span>
                  <span className={s.optionDesc}>{p.path ? `📁 ${p.path}` : (p.trusted ? "Trusted" : "Not trusted")}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}