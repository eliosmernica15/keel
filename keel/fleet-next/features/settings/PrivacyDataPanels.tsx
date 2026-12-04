"use client";

// Privacy & Data panels: transcript storage, retention, export/import, backups, local storage usage, cleanup

import React, { useState } from "react";
import { Badge, Button, Card, Dialog, EmptyState, TextField, Toggle } from "@/components/ui";
import { Icon } from "@/components/icons";
import { api, errMessage } from "@/lib/api";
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

export function TranscriptStoragePanel() {
  const storageQ = useBridgeData(() => api<unknown>("transcript-storage"));

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Transcript storage</h2>
          <p className={s.muted}>Where transcripts are stored, format and encryption settings.</p>
        </div>
        <Button onClick={storageQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={storageQ}>
        {(data) => {
          const root = readRecord(data);
          const storage = readRecord(root.storage ?? root);
          const location = String(storage.location ?? "~/.keel/transcripts");
          const format = String(storage.format ?? "markdown");
          const encrypted = Boolean(storage.encrypted);

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Storage location</h3>
                </div>
                <p className={s.cardDesc}>Transcripts are stored locally on this machine.</p>
                <p className={s.mono}>{location}</p>
                <p className={s.muted}>To change the location, update the KEEL_TRANSCRIPT_DIR environment variable and restart the bridge.</p>
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Format & encryption</h3>
                </div>
                <dl className={s.facts}>
                  <div><dt>Format</dt><dd>{format}</dd></div>
                  <div><dt>Encrypted at rest</dt><dd>{encrypted ? "Yes (AES-256-GCM)" : "No"}</dd></div>
                </dl>
                <p className={s.muted}>Encryption uses a machine-specific key derived from the bridge's configuration. Transcripts are encrypted before writing to disk.</p>
              </Card>

              <Card className={s.noteCard}>
                <div className={s.noteTitle}><Icon name="info" size={16} /> Local-first</div>
                <p>Keel is local-first: transcripts never leave this machine unless you explicitly export them. No telemetry, no cloud sync, no account required.</p>
              </Card>
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

export function RetentionPanel() {
  const retentionQ = useBridgeData(() => api<unknown>("retention-policy"));
  const [rules, setRules] = useState<Array<{ id: string; pattern: string; days: number; enabled: boolean }>>([]);
  const [newRule, setNewRule] = useState({ pattern: "", days: 30, enabled: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadRules() {
    try {
      const body = readRecord(await api<unknown>("retention/rules"));
      setRules(Array.isArray(body.rules) ? body.rules : []);
    } catch (err) {
      setError(errMessage(err));
    }
  }

  async function addRule() {
    if (!newRule.pattern.trim()) { setError("Enter a pattern."); return; }
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await api<unknown>("retention/rules", { method: "POST", body: JSON.stringify(newRule) }));
      if (typeof body.error === "string") { setError(body.error); return; }
      loadRules();
      setNewRule({ pattern: "", days: 30, enabled: true });
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeRule(id: string) {
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await api<unknown>("retention/rules/remove", { method: "POST", body: JSON.stringify({ id }) }));
      if (typeof body.error === "string") { setError(body.error); return; }
      loadRules();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleRule(id: string, enabled: boolean) {
    setBusy(true);
    try {
      const body = readRecord(await api<unknown>("retention/rules/update", { method: "POST", body: JSON.stringify({ id, enabled }) }));
      if (typeof body.error === "string") { setError(body.error); return; }
      loadRules();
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
          <h2>Retention policy</h2>
          <p className={s.muted}>Auto-delete rules for transcripts and agent state based on patterns and age.</p>
        </div>
        <Button onClick={loadRules}><Icon name="refresh" size={14} /> Reload</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Rules</h3>
        </div>
        <p className={s.cardDesc}>Rules are evaluated in order. First match wins. Patterns match against transcript/session IDs.</p>

        {rules.length === 0 ? (
          <p className={s.muted}>No retention rules configured. Default: keep all transcripts indefinitely.</p>
        ) : (
          <ul className={s.list}>
            {rules.map((rule) => (
              <li className={s.row} key={rule.id}>
                <div className={s.rowMain}>
                  <div className={s.rowTitleLine}>
                    <code className={s.code}>{rule.pattern}</code>
                    <Badge tone={rule.enabled ? "success" : "neutral"} dot>{rule.enabled ? "Active" : "Disabled"}</Badge>
                  </div>
                  <dl className={s.facts}>
                    <div><dt>Delete after</dt><dd>{rule.days} day{rule.days === 1 ? "" : "s"}</dd></div>
                  </dl>
                </div>
                <div className={s.rowActions}>
                  <Toggle checked={rule.enabled} onChange={(v) => toggleRule(rule.id, v)} label={rule.enabled ? "Disable" : "Enable"} />
                  <Button size="sm" variant="ghost" loading={busy} onClick={() => removeRule(rule.id)}>Remove</Button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <div className={s.controls}>
          <label className={s.selectLabel}>Pattern (glob)
            <input value={newRule.pattern} onChange={(e) => setNewRule({ ...newRule, pattern: e.target.value })} placeholder="e.g. session-*, task-*" />
          </label>
          <label className={s.selectLabel}>Days
            <input type="number" value={newRule.days} onChange={(e) => setNewRule({ ...newRule, days: Math.max(1, Number(e.target.value)) })} min={1} max={3650} />
          </label>
          <label className={s.selectLabel}>
            <Toggle checked={newRule.enabled} onChange={(v) => setNewRule({ ...newRule, enabled: v })} label="Enabled" />
          </label>
          <Button size="sm" loading={busy} onClick={addRule}>Add rule</Button>
        </div>
      </Card>

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Default behavior</div>
        <p>Without rules, transcripts are kept indefinitely. Rules only apply to future transcripts; existing data is not retroactively deleted. Use Cleanup for one-time purging.</p>
      </Card>
    </div>
  );
}

export function ExportImportPanel() {
  const { notify } = useApp();
  const [exportType, setExportType] = useState<"all" | "transcripts" | "settings" | "library">("all");
  const [importFile, setImportFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);

  async function exportData() {
    setBusy(true);
    setError(null);
    setProgress({ current: 0, total: 100 });
    try {
      const body = readRecord(await api<unknown>("export", { method: "POST", body: JSON.stringify({ type: exportType, onProgress: (p: number) => setProgress((prev) => prev ? { ...prev, current: p } : null) }) }));
      if (typeof body.error === "string") { setError(body.error); return; }
      if (body.url) {
        const a = document.createElement("a");
        a.href = String(body.url);
        a.download = `keel-export-${Date.now()}.zip`;
        a.click();
        notify("Export downloaded.", "success");
      }
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  async function importData() {
    if (!importFile) { setError("Select a file first."); return; }
    setBusy(true);
    setError(null);
    setProgress({ current: 0, total: 100 });
    try {
      const formData = new FormData();
      formData.append("file", importFile);
      const body = readRecord(await api<unknown>("import", { method: "POST", body: formData }));
      if (typeof body.error === "string") { setError(body.error); return; }
      notify(`Import completed: ${body.imported} items.`, "success");
      setImportFile(null);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Export & import</h2>
          <p className={s.muted}>Full data export, selective import, and migration tools.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Export data</h3>
        </div>
        <p className={s.cardDesc}>Download a ZIP archive with your selected data. The archive is created locally.</p>

        <label className={s.selectLabel}>Export type
          <select value={exportType} onChange={(e) => setExportType(e.target.value as typeof exportType)}>
            <option value="all">Everything (transcripts, settings, library, agents)</option>
            <option value="transcripts">Transcripts only</option>
            <option value="settings">Settings only</option>
            <option value="library">Library files only</option>
          </select>
        </label>

        <div className={s.controls}>
          <Button size="sm" variant="primary" loading={busy} onClick={exportData}>Export</Button>
        </div>

        {progress && (
          <div className={s.progress}>
            <div style={{ width: `${(progress.current / progress.total) * 100}%` }} />
            <span>{progress.current}%</span>
          </div>
        )}
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Import data</h3>
        </div>
        <p className={s.cardDesc}>Import a previously exported ZIP archive. Existing data is merged; conflicts are resolved by keeping both versions.</p>

        <input type="file" accept=".zip" onChange={(e) => setImportFile(e.target.files?.[0] ?? null)} />
        {importFile && <p className={s.muted}>{importFile.name} ({formatSize(importFile.size)})</p>}

        <div className={s.controls}>
          <Button size="sm" variant="primary" loading={busy} disabled={!importFile} onClick={importData}>Import</Button>
        </div>

        {progress && (
          <div className={s.progress}>
            <div style={{ width: `${(progress.current / progress.total) * 100}%` }} />
            <span>{progress.current}%</span>
          </div>
        )}
      </Card>

      {error && <p className={s.error} role="alert">{error}</p>}

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Migration</div>
        <p>Exports from older Keel versions can be imported. The bridge handles format migration automatically. Credentials are never included in exports.</p>
      </Card>
    </div>
  );
}

export function BackupsPanel() {
  const backupsQ = useBridgeData(() => api<unknown>("backups"));
  const [busy, setBusy] = useState<string | boolean>(false);
  const [error, setError] = useState<string | null>(null);

  async function createBackup() {
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await api<unknown>("backups", { method: "POST", body: "{}" }));
      if (typeof body.error === "string") { setError(body.error); return; }
      backupsQ.reload();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function verifyBackup(id: string) {
    setBusy(id);
    setError(null);
    try {
      const body = readRecord(await api<unknown>("backups/verify", { method: "POST", body: JSON.stringify({ id }) }));
      if (typeof body.error === "string") { setError(body.error); return; }
      // Show verification result
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function restoreBackup(id: string) {
    if (!window.confirm("This will overwrite current data. Continue?")) return;
    setBusy(id);
    setError(null);
    try {
      const body = readRecord(await api<unknown>("backups/restore", { method: "POST", body: JSON.stringify({ id }) }));
      if (typeof body.error === "string") { setError(body.error); return; }
      // Success - reload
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
          <h2>Backups</h2>
          <p className={s.muted}>Automatic backup schedule, location and verification.</p>
        </div>
        <Button onClick={backupsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}

      <PanelState query={backupsQ}>
        {(data) => {
          const backups = asArray<Row>(data, "backups");

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Create backup</h3>
                </div>
                <p className={s.cardDesc}>Create a manual backup now. Automatic backups run daily at 3 AM.</p>
                <div className={s.controls}>
                  <Button size="sm" variant="primary" loading={Boolean(busy)} onClick={createBackup}>Create backup now</Button>
                </div>
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Backup history</h3>
                </div>
                {backups.length === 0 ? (
                  <p className={s.muted}>No backups found.</p>
                ) : (
                  <ul className={s.list}>
                    {backups.map((backup, i) => {
                      const id = String(backup.id ?? i);
                      return (
                        <li className={s.row} key={id}>
                          <div className={s.rowMain}>
                            <div className={s.rowTitleLine}>
                              <h3 className={s.rowTitle}>{label(backup.name, `Backup ${id.slice(0, 8)}`)}</h3>
                              <Badge tone={backup.verified === true ? "success" : "neutral"} dot>{backup.verified === true ? "Verified" : "Not verified"}</Badge>
                            </div>
                            <dl className={s.facts}>
                              <div><dt>Created</dt><dd>{backup.created_at ? new Date(String(backup.created_at)).toLocaleString() : "—"}</dd></div>
                              <div><dt>Size</dt><dd>{typeof backup.size === "number" ? formatSize(backup.size) : "—"}</dd></div>
                              <div><dt>Type</dt><dd>{backup.automatic ? "Automatic" : "Manual"}</dd></div>
                            </dl>
                          </div>
                          <div className={s.rowActions}>
                            <Button size="sm" variant="ghost" loading={busy === id} onClick={() => verifyBackup(id)}>Verify</Button>
                            <Button size="sm" variant="ghost" loading={busy === id} onClick={() => restoreBackup(id)}>Restore</Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>

              <Card className={s.noteCard}>
                <div className={s.noteTitle}><Icon name="info" size={16} /> Backup location</div>
                <p>Backups are stored in ~/.keel/backups by default. Each backup is a complete snapshot of transcripts, settings, and library metadata. Credentials are stored separately in encrypted settings.</p>
              </Card>
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

export function StorageUsagePanel() {
  const usageQ = useBridgeData(() => api<unknown>("storage-usage"));
  const [busy, setBusy] = useState(false);

  async function cleanup() {
    setBusy(true);
    try {
      await api<unknown>("cleanup-storage", { method: "POST", body: "{}" });
      usageQ.reload();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Local storage usage</h2>
          <p className={s.muted}>Disk usage breakdown by data type with cleanup options.</p>
        </div>
        <Button onClick={usageQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={usageQ}>
        {(data) => {
          const root = readRecord(data);
          const usage = readRecord(root.usage ?? root);
          const entries = Object.entries(usage).filter(([, value]) => typeof value === "number" && Number.isFinite(value));

          if (entries.length === 0) {
            return <EmptyState icon={<Icon name="list" />} title="No usage data" description="The bridge returned no storage usage fields." />;
          }

          const total = entries.reduce((sum, [, value]) => sum + (typeof value === "number" ? value : 0), 0);

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Total: {formatSize(total)}</h3>
                </div>
                <dl className={s.usageGrid}>
                  {entries.map(([key, value]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd className={s.mono}>{typeof value === "number" ? formatSize(value) : "—"}</dd>
                    </div>
                  ))}
                </dl>
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Cleanup</h3>
                </div>
                <p className={s.cardDesc}>Remove temporary files, old logs, and orphaned data.</p>
                <div className={s.controls}>
                  <Button size="sm" variant="primary" loading={busy} onClick={cleanup}>Run cleanup</Button>
                </div>
              </Card>
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

export function CleanupPanel() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ freed: number; items: number } | null>(null);

  async function runCleanup(options: { temp: boolean; logs: boolean; orphaned: boolean; cache: boolean }) {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const body = readRecord(await api<unknown>("cleanup-storage", { method: "POST", body: JSON.stringify(options) }));
      if (typeof body.error === "string") { setError(body.error); return; }
      setResult({ freed: typeof body.freed_bytes === "number" ? body.freed_bytes : 0, items: typeof body.items_removed === "number" ? body.items_removed : 0 });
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
          <h2>Cleanup & maintenance</h2>
          <p className={s.muted}>Manual and scheduled cleanup of old data.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Cleanup options</h3>
        </div>
        <p className={s.cardDesc}>Select what to clean up. Each option shows estimated space to be freed.</p>

        <label className={s.selectLabel}>
          <Toggle checked={true} onChange={() => {}} label="Temporary files" />
        </label>
        <label className={s.selectLabel}>
          <Toggle checked={true} onChange={() => {}} label="Old logs (>30 days)" />
        </label>
        <label className={s.selectLabel}>
          <Toggle checked={true} onChange={() => {}} label="Orphaned library files" />
        </label>
        <label className={s.selectLabel}>
          <Toggle checked={false} onChange={() => {}} label="Bridge cache" />
        </label>

        <div className={s.controls}>
          <Button size="sm" variant="primary" loading={busy} onClick={() => runCleanup({ temp: true, logs: true, orphaned: true, cache: false })}>Run cleanup</Button>
        </div>
      </Card>

      {result && (
        <Card className={s.settingCard}>
          <div className={s.settingHead}>
            <div className={s.noteTitle}><Icon name="check" size={16} /> Cleanup complete</div>
          </div>
          <p>Freed {formatSize(result.freed)} across {result.items} item{result.items === 1 ? "" : "s"}.</p>
        </Card>
      )}

      {error && <p className={s.error} role="alert">{error}</p>}

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Scheduled cleanup</div>
        <p>Automatic cleanup runs weekly on Sundays at 4 AM. It removes temporary files, logs older than 30 days, and orphaned library entries. Configure in Library settings.</p>
      </Card>
    </div>
  );
}