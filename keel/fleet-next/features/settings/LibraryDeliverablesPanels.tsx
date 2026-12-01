"use client";

// Library & Deliverables panels: agent-created files, previews, source task/session, download/reveal, recoverable deletion

import React, { useState } from "react";
import { Badge, Button, Card, Dialog, EmptyState, TextField } from "@/components/ui";
import { Icon } from "@/components/icons";
import { bridge, errMessage } from "@/lib/api";
import { useApp } from "@/lib/state";
import s from "./settings.module.css";
import { asArray, PanelState, readRecord, useBridgeData } from "./settingsShared";

type Row = Record<string, unknown>;

function label(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function formatRelativeTime(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

export function AgentFilesPanel() {
  const filesQ = useBridgeData(() => bridge.library());
  const [filter, setFilter] = useState<string>("");

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Agent-created files</h2>
          <p className={s.muted}>Files created by agents with source task/session tracking.</p>
        </div>
        <Button onClick={filesQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <div className={s.controls}>
        <input
          type="search"
          className={s.searchInput}
          placeholder="Filter by name, task, session..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>

      <PanelState query={filesQ}>
        {(data) => {
          const files = asArray<Row>(data, "files");
          const filtered = files.filter((file) => {
            const q = filter.trim().toLowerCase();
            if (!q) return true;
            const text = JSON.stringify(file).toLowerCase();
            return text.includes(q);
          });

          if (filtered.length === 0) {
            return <EmptyState icon={<Icon name="file" />} title="No agent files" description={filter ? "No files match the filter." : "Agents haven't created any files yet."} />;
          }

          return (
            <ul className={s.list}>
              {filtered.map((file, i) => {
                const id = String(file.id ?? i);
                return (
                  <li className={s.row} key={id}>
                    <div className={s.rowMain}>
                      <div className={s.rowTitleLine}>
                        <h3 className={s.rowTitle}>{label(file.name, "Unnamed file")}</h3>
                        <Badge tone="neutral">{label(file.type, "file")}</Badge>
                      </div>
                      <dl className={s.facts}>
                        <div><dt>Created by</dt><dd>{label(file.task_name, file.session_id ?? "unknown")}</dd></div>
                        <div><dt>Task ID</dt><dd className={s.mono}>{file.task_id ?? "—"}</dd></div>
                        <div><dt>Session ID</dt><dd className={s.mono}>{file.session_id ?? "—"}</dd></div>
                        <div><dt>Size</dt><dd>{typeof file.size === "number" ? formatSize(file.size) : "—"}</dd></div>
                        <div><dt>Created</dt><dd>{file.created_at ? formatRelativeTime(String(file.created_at)) : "—"}</dd></div>
                      </dl>
                      {file.mime && <p className={s.rowMeta}>MIME: {file.mime}</p>}
                    </div>
                    <div className={s.rowActions}>
                      {file.id && (
                        <>
                          <a className={s.exportLink} href={bridge.downloadUrl(String(file.id))} download>
                            <Icon name="download" size={14} /> Download
                          </a>
                          <Button size="sm" variant="ghost" onClick={() => { window.location.href = `#settings-file-${file.id}`; }}>Preview</Button>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          );
        }}
      </PanelState>
    </div>
  );
}

export function PreviewsPanel() {
  const previewsQ = useBridgeData(() => bridge.previews());
  const [selectedPreview, setSelectedPreview] = useState<Row | null>(null);

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Previews & artifacts</h2>
          <p className={s.muted}>Live previews, rendered output and interactive artifacts from agent runs.</p>
        </div>
        <Button onClick={previewsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={previewsQ}>
        {(data) => {
          const previews = asArray<Row>(data, "previews");

          if (previews.length === 0) {
            return <EmptyState icon={<Icon name="eye" />} title="No previews" description="Run an agent that generates previews to see them here." />;
          }

          return (
            <ul className={s.list}>
              {previews.map((preview, i) => {
                const id = String(preview.id ?? i);
                return (
                  <li className={s.row} key={id}>
                    <div className={s.rowMain}>
                      <div className={s.rowTitleLine}>
                        <h3 className={s.rowTitle}>{label(preview.title, "Untitled preview")}</h3>
                        <Badge tone="neutral">{label(preview.type, "html")}</Badge>
                      </div>
                      <dl className={s.facts}>
                        <div><dt>Source task</dt><dd>{label(preview.task_name, preview.task_id ?? "—")}</dd></div>
                        <div><dt>Session</dt><dd className={s.mono}>{preview.session_id ?? "—"}</dd></div>
                        <div><dt>Created</dt><dd>{preview.created_at ? formatRelativeTime(String(preview.created_at)) : "—"}</dd></div>
                      </dl>
                      {preview.description && <p className={s.rowMeta}>{preview.description}</p>}
                    </div>
                    <div className={s.rowActions}>
                      <Button size="sm" onClick={() => setSelectedPreview(preview)}>Open preview</Button>
                      {preview.url && (
                        <a className={s.exportLink} href={preview.url} target="_blank" rel="noopener noreferrer">
                          <Icon name="external-link" size={14} /> New tab
                        </a>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          );
        }}
      </PanelState>

      <Dialog open={selectedPreview !== null} onClose={() => setSelectedPreview(null)} title={selectedPreview?.title ?? "Preview"}
        style={{ maxWidth: "90vw", maxHeight: "90vh" }}>
        <div style={{ width: "100%", height: "60vh" }}>
          {selectedPreview?.url && (
            <iframe
              src={selectedPreview.url}
              style={{ width: "100%", height: "100%", border: "none", borderRadius: "8px" }}
              sandbox="allow-scripts allow-same-origin allow-forms"
            />
          )}
          {!selectedPreview?.url && selectedPreview?.content && (
            <div
              dangerouslySetInnerHTML={{ __html: String(selectedPreview.content) }}
              style={{ width: "100%", height: "100%", overflow: "auto" }}
            />
          )}
        </div>
      </Dialog>
    </div>
  );
}

export function DownloadRecoverPanel() {
  const trashQ = useBridgeData(() => bridge.trash());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function restore(id: string) {
    setBusy(id);
    setError(null);
    try {
      const body = readRecord(await bridge.restoreFromTrash({ id }));
      if (typeof body.error === "string") { setError(body.error); return; }
      trashQ.reload();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function permanentDelete(id: string) {
    setBusy(id);
    setError(null);
    try {
      const body = readRecord(await bridge.purgeFromTrash({ id }));
      if (typeof body.error === "string") { setError(body.error); return; }
      trashQ.reload();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function revealInFinder(id: string) {
    setBusy(id);
    try {
      const body = readRecord(await bridge.revealInFinder({ id }));
      if (typeof body.error === "string") { setError(body.error); }
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Download, reveal & recover</h2>
          <p className={s.muted}>Manage deleted items in the trash, download files, reveal in system finder.</p>
        </div>
        <Button onClick={trashQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={trashQ}>
        {(data) => {
          const items = asArray<Row>(data, "items");

          if (items.length === 0) {
            return <EmptyState icon={<Icon name="trash" />} title="Trash is empty" description="Deleted files and previews appear here and can be recovered." />;
          }

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Trash ({items.length} items)</h3>
                </div>
                <p className={s.cardDesc}>Items are kept for 30 days before permanent deletion. Restore or permanently delete from here.</p>
                <ul className={s.list}>
                  {items.map((item, i) => {
                    const id = String(item.id ?? i);
                    return (
                      <li className={s.row} key={id}>
                        <div className={s.rowMain}>
                          <div className={s.rowTitleLine}>
                            <h3 className={s.rowTitle}>{label(item.name, "Unnamed item")}</h3>
                            <Badge tone="neutral">{label(item.type, "file")}</Badge>
                          </div>
                          <dl className={s.facts}>
                            <div><dt>Original path</dt><dd className={s.mono}>{item.original_path ?? "—"}</dd></div>
                            <div><dt>Deleted</dt><dd>{item.deleted_at ? formatRelativeTime(String(item.deleted_at)) : "—"}</dd></div>
                            <div><dt>Size</dt><dd>{typeof item.size === "number" ? formatSize(item.size) : "—"}</dd></div>
                          </dl>
                        </div>
                        <div className={s.rowActions}>
                          <Button size="sm" variant="primary" loading={busy === id} onClick={() => restore(id)}>Restore</Button>
                          <Button size="sm" variant="ghost" loading={busy === id} onClick={() => revealInFinder(id)}>Reveal in Finder</Button>
                          <Button size="sm" variant="danger" loading={busy === id} onClick={() => permanentDelete(id)}>Delete forever</Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </Card>
            </>
          );
        }}
      </PanelState>

      {error && <p className={s.error} role="alert">{error}</p>}
    </div>
  );
}

export function LibrarySettingsPanel() {
  const settingsQ = useBridgeData(() => bridge.librarySettings());
  const [location, setLocation] = useState<string>("");
  const [retentionDays, setRetentionDays] = useState<number>(30);
  const [autoCleanup, setAutoCleanup] = useState(true);
  const [maxSizeGB, setMaxSizeGB] = useState<number>(10);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function saveSettings() {
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await bridge.setLibrarySettings({
        location: location || undefined,
        retention_days: retentionDays,
        auto_cleanup: autoCleanup,
        max_size_gb: maxSizeGB,
      }));
      if (typeof body.error === "string") { setError(body.error); return; }
      // Success
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Library settings</h2>
          <p className={s.muted}>Storage location, retention and auto-cleanup rules for agent-created files.</p>
        </div>
        <Button onClick={settingsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Storage location</h3>
        </div>
        <p className={s.cardDesc}>Where agent-created files are stored. Leave empty for default (~/.keel/library).</p>
        <label className={s.selectLabel}>Path
          <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="e.g. /custom/path/to/library" />
        </label>
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Retention & cleanup</h3>
        </div>
        <p className={s.cardDesc}>Automatically clean up old files based on age and total size.</p>

        <label className={s.selectLabel}>Retention (days)
          <input type="number" value={retentionDays} onChange={(e) => setRetentionDays(Math.max(1, Number(e.target.value)))} min={1} max={365} />
        </label>

        <label className={s.selectLabel}>Max library size (GB)
          <input type="number" value={maxSizeGB} onChange={(e) => setMaxSizeGB(Math.max(1, Number(e.target.value)))} min={1} max={1000} />
        </label>

        <label className={s.selectLabel}>
          <Toggle checked={autoCleanup} onChange={setAutoCleanup} label="Enable automatic cleanup" />
        </label>
        <p className={s.muted}>When enabled, files older than the retention period are deleted when the library exceeds the max size.</p>
      </Card>

      <div className={s.controls}>
        <Button size="sm" variant="primary" loading={busy} onClick={saveSettings}>Save settings</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}
    </div>
  );
}