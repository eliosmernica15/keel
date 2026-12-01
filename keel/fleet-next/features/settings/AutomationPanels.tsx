"use client";

// Automation panels: schedules/routines, run history, pause/resume, next run, timezone

import React, { useState } from "react";
import { Badge, Button, Card, Dialog, EmptyState, TextField, Toggle } from "@/components/ui";
import { Icon } from "@/components/icons";
import { bridge, errMessage } from "@/lib/api";
import { useApp } from "@/lib/state";
import s from "./settings.module.css";
import { asArray, PanelState, readRecord, useBridgeData } from "./settingsShared";

type Row = Record<string, unknown>;

function label(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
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

export function SchedulesPanel() {
  const schedulesQ = useBridgeData(() => bridge.schedules());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState({
    name: "",
    prompt: "",
    cron: "",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    enabled: true,
  });

  async function addSchedule() {
    if (!form.name.trim() || !form.prompt.trim()) { setError("Name and prompt are required."); return; }
    setBusy("__add");
    setError(null);
    try {
      const body = readRecord(await bridge.addSchedule({
        name: form.name.trim(),
        prompt: form.prompt.trim(),
        cron: form.cron.trim() || undefined,
        timezone: form.timezone || undefined,
        enabled: form.enabled,
      }));
      if (typeof body.error === "string") { setError(body.error); return; }
      setAddOpen(false);
      setForm({ name: "", prompt: "", cron: "", timezone: form.timezone, enabled: true });
      schedulesQ.reload();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function toggleSchedule(id: string, enabled: boolean) {
    setBusy(id);
    try {
      const body = readRecord(await bridge.updateSchedule({ id, enabled }));
      if (typeof body.error === "string") { setError(body.error); return; }
      schedulesQ.reload();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function removeSchedule(id: string) {
    setBusy(id);
    try {
      const body = readRecord(await bridge.removeSchedule({ id }));
      if (typeof body.error === "string") { setError(body.error); return; }
      schedulesQ.reload();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function runNow(id: string) {
    setBusy(id);
    try {
      const body = readRecord(await bridge.runSchedule({ id }));
      if (typeof body.error === "string") { setError(body.error); return; }
      // Success - run started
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
          <h2>Schedules & routines</h2>
          <p className={s.muted}>Recurring tasks, cron schedules and one-shot reminders. All times in your local timezone.</p>
        </div>
        <Button onClick={schedulesQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}

      <PanelState query={schedulesQ}>
        {(data) => {
          const schedules = asArray<Row>(data, "schedules");

          if (schedules.length === 0) {
            return (
              <EmptyState
                icon={<Icon name="calendar" />}
                title="No schedules configured"
                description="Create a recurring task or one-shot reminder."
                action={<Button size="sm" onClick={() => setAddOpen(true)}>Add schedule</Button>}
              />
            );
          }

          return (
            <>
              <ul className={s.list}>
                {schedules.map((schedule, i) => {
                  const id = String(schedule.id ?? i);
                  const enabled = schedule.enabled !== false;
                  const nextRun = schedule.next_run ? formatRelativeTime(String(schedule.next_run)) : "—";
                  const cronExpr = schedule.cron ? `cron: ${schedule.cron}` : "one-shot";
                  return (
                    <li className={s.row} key={id}>
                      <div className={s.rowMain}>
                        <div className={s.rowTitleLine}>
                          <h3 className={s.rowTitle}>{label(schedule.name, "Unnamed schedule")}</h3>
                          <Badge tone={enabled ? "success" : "neutral"} dot>{enabled ? "Active" : "Paused"}</Badge>
                        </div>
                        <dl className={s.facts}>
                          <div><dt>Type</dt><dd>{cronExpr}</dd></div>
                          <div><dt>Timezone</dt><dd>{schedule.timezone ?? "local"}</dd></div>
                          <div><dt>Next run</dt><dd>{nextRun}</dd></div>
                        </dl>
                        {schedule.prompt && <p className={s.rowMeta}>{String(schedule.prompt).slice(0, 120)}{String(schedule.prompt).length > 120 ? "…" : ""}</p>}
                      </div>
                      <div className={s.rowActions}>
                        <Button size="sm" variant="ghost" loading={busy === id} onClick={() => runNow(id)}>Run now</Button>
                        <Toggle checked={enabled} disabled={busy !== null} onChange={(v) => toggleSchedule(id, v)} label={enabled ? "Pause" : "Resume"} />
                        <Button size="sm" variant="ghost" loading={busy === id} onClick={() => removeSchedule(id)}>Remove</Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className={s.controls}>
                <Button size="sm" onClick={() => setAddOpen(true)}>Add schedule</Button>
              </div>
            </>
          );
        }}
      </PanelState>

      <Dialog open={addOpen} onClose={() => setAddOpen(false)} title="Add schedule"
        footer={<>
          <Button variant="ghost" onClick={() => setAddOpen(false)}>Cancel</Button>
          <Button variant="primary" loading={busy === "__add"} onClick={addSchedule}>Create schedule</Button>
        </>}>
        <p className={s.muted}>Enter a prompt for the task. Use cron expression for recurring, or leave empty for one-shot with fireAt.</p>
        <label className={s.selectLabel}>Name
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Daily summary" />
        </label>
        <label className={s.selectLabel}>Prompt
          <textarea value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} placeholder="What should this task do?" rows={4} />
        </label>
        <label className={s.selectLabel}>Cron expression (optional)
          <input value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} placeholder="e.g. 0 9 * * 1-5 for weekdays 9am" />
        </label>
        <label className={s.selectLabel}>Timezone
          <input value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} />
        </label>
        <label className={s.selectLabel}>
          <Toggle checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label="Enabled" />
        </label>
        {error && <p className={s.error}>{error}</p>}
      </Dialog>
    </div>
  );
}

export function RunHistoryPanel() {
  const historyQ = useBridgeData(() => bridge.scheduleHistory());
  const [filter, setFilter] = useState<string>("");

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Run history</h2>
          <p className={s.muted}>Past executions with status, duration and output.</p>
        </div>
        <Button onClick={historyQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <div className={s.controls}>
        <input
          type="search"
          className={s.searchInput}
          placeholder="Filter by schedule name, status..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>

      <PanelState query={historyQ}>
        {(data) => {
          const root = readRecord(data);
          const runs = asArray<Row>(root.runs ?? root.history, "runs");
          const filtered = runs.filter((run) => {
            const q = filter.trim().toLowerCase();
            if (!q) return true;
            const text = JSON.stringify(run).toLowerCase();
            return text.includes(q);
          });

          if (filtered.length === 0) {
            return <EmptyState icon={<Icon name="list" />} title="No runs found" description={filter ? "No runs match the filter." : "No scheduled tasks have run yet."} />;
          }

          return (
            <ul className={s.list}>
              {filtered.map((run, i) => {
                const status = String(run.status ?? "unknown");
                const tone = status === "succeeded" ? "success" : status === "failed" ? "danger" : status === "running" ? "info" : "neutral";
                return (
                  <li className={s.row} key={String(run.id ?? i)}>
                    <div className={s.rowMain}>
                      <div className={s.rowTitleLine}>
                        <h3 className={s.rowTitle}>{label(run.schedule_name, "Unknown schedule")}</h3>
                        <Badge tone={tone} dot>{status}</Badge>
                      </div>
                      <dl className={s.facts}>
                        <div><dt>Started</dt><dd>{run.started_at ? formatRelativeTime(String(run.started_at)) : "—"}</dd></div>
                        <div><dt>Duration</dt><dd>{run.duration_ms ? `${Math.round(Number(run.duration_ms) / 1000)}s` : "—"}</dd></div>
                        {run.finished_at && <div><dt>Finished</dt><dd>{formatRelativeTime(String(run.finished_at))}</dd></div>}
                      </dl>
                      {run.error && <p className={s.error}>{run.error}</p>}
                      {run.output && <p className={s.mono}>{String(run.output).slice(0, 200)}{String(run.output).length > 200 ? "…" : ""}</p>}
                    </div>
                    <div className={s.rowActions}>
                      {run.id && <Button size="sm" variant="ghost" onClick={() => { window.location.href = `#settings-run-${run.id}`; }}>Details</Button>}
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

export function AutomationSettingsPanel() {
  const settingsQ = useBridgeData(() => bridge.automationSettings());
  const [timezone, setTimezone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [paused, setPaused] = useState(false);
  const [defaultProject, setDefaultProject] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function saveSettings() {
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await bridge.setAutomationSettings({
        timezone,
        paused,
        default_project: defaultProject || undefined,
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
          <h2>Automation settings</h2>
          <p className={s.muted}>Global automation controls: pause/resume, timezone, default project.</p>
        </div>
        <Button onClick={settingsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Global pause</h3>
        </div>
        <p className={s.cardDesc}>Pause all scheduled runs without removing them. Useful during maintenance.</p>
        <label className={s.selectLabel}>
          <Toggle checked={paused} onChange={setPaused} label="Pause all schedules" />
        </label>
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Timezone</h3>
        </div>
        <p className={s.cardDesc}>All cron schedules are evaluated in this timezone. One-shot tasks fire at the specified local time.</p>
        <label className={s.selectLabel}>Timezone
          <input value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} />
        </label>
        <p className={s.muted}>Current system timezone: {Intl.DateTimeFormat().resolvedOptions().timeZone}</p>
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Default project for runs</h3>
        </div>
        <p className={s.cardDesc}>When a scheduled task doesn't specify a project, this one is used.</p>
        <label className={s.selectLabel}>Project ID
          <input value={defaultProject} onChange={(e) => setDefaultProject(e.target.value)} placeholder="Leave empty for no default" />
        </label>
      </Card>

      <div className={s.controls}>
        <Button size="sm" variant="primary" loading={busy} onClick={saveSettings}>Save settings</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}
    </div>
  );
}