"use client";

// Workspace & Projects panels: recent workspaces, trusted paths, project instructions, excluded folders, project-specific settings

import React, { useState } from "react";
import { Badge, Button, Card, Dialog, EmptyState, TextField, Toggle } from "@/components/ui";
import { Icon } from "@/components/icons";
import { bridge, errMessage } from "@/lib/api";
import { useApp } from "@/lib/state";
import s from "./settings.module.css";
import { asArray, PanelState, readRecord, useBridgeData } from "./settingsShared";

// Project-settings routes used by these panels are part of the bridge contract
// but are not yet declared on the shared client type. Keep the narrowing local.
type SettingsBridge = typeof bridge & {
  getProjectInstructions: (payload: unknown) => Promise<unknown>;
  setProjectInstructions: (payload: unknown) => Promise<unknown>;
  getProjectExcludes: (payload: unknown) => Promise<unknown>;
  addProjectExclude: (payload: unknown) => Promise<unknown>;
  removeProjectExclude: (payload: unknown) => Promise<unknown>;
  getProjectSettings: (payload: unknown) => Promise<unknown>;
  setProjectSettings: (payload: unknown) => Promise<unknown>;
};
const settingsBridge = bridge as SettingsBridge;

interface ProjectRow {
  id?: string;
  name?: string;
  path?: string;
  trusted?: boolean | number;
  last_opened_at?: string;
  scope?: string;
  [key: string]: unknown;
}

function isTrusted(value: unknown): boolean {
  return value === true || Number(value) === 1;
}

function label(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

export function RecentWorkspacesPanel() {
  const projectsQ = useBridgeData(() => bridge.projects());

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Recent workspaces</h2>
          <p className={s.muted}>Recently opened projects with quick actions.</p>
        </div>
        <Button onClick={projectsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={projectsQ}>
        {(data) => {
          const projects = asArray<ProjectRow>(data, "projects")
            .filter((p) => p.last_opened_at)
            .sort((a, b) => new Date(String(b.last_opened_at ?? "")).getTime() - new Date(String(a.last_opened_at ?? "")).getTime())
            .slice(0, 20);

          if (projects.length === 0) {
            return <EmptyState icon={<Icon name="clock" />} title="No recent workspaces" description="Open a project from the Code surface to see it here." />;
          }

          return (
            <ul className={s.list}>
              {projects.map((project, i) => (
                <li className={s.row} key={String(project.id ?? i)}>
                  <div className={s.rowMain}>
                    <div className={s.rowTitleLine}>
                      <h3 className={s.rowTitle}>{project.name ?? project.path ?? "Unnamed project"}</h3>
                      <Badge tone={isTrusted(project.trusted) ? "success" : "warning"} dot>{isTrusted(project.trusted) ? "Trusted" : "Not trusted"}</Badge>
                    </div>
                    <p className={s.mono}>{project.path ?? "Path not reported"}</p>
                    <p className={s.rowMeta}>Last opened: {project.last_opened_at}</p>
                  </div>
                  <div className={s.rowActions}>
                    <Button size="sm" onClick={() => { window.location.href = `#settings-project-${project.id}`; }}>Open settings</Button>
                  </div>
                </li>
              ))}
            </ul>
          );
        }}
      </PanelState>
    </div>
  );
}

export function TrustedPathsPanel() {
  const projectsQ = useBridgeData(() => bridge.projects());

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Trusted paths</h2>
          <p className={s.muted}>All folders marked as trusted with their scope and trust status.</p>
        </div>
        <Button onClick={projectsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={projectsQ}>
        {(data) => {
          const projects = asArray<ProjectRow>(data, "projects").filter((p) => isTrusted(p.trusted));

          if (projects.length === 0) {
            return <EmptyState icon={<Icon name="shield" />} title="No trusted paths" description="Trust a folder from the Folder trust page to see it here." />;
          }

          return (
            <ul className={s.list}>
              {projects.map((project, i) => (
                <li className={s.row} key={String(project.id ?? i)}>
                  <div className={s.rowMain}>
                    <div className={s.rowTitleLine}>
                      <h3 className={s.rowTitle}>{project.name ?? project.path ?? "Unnamed project"}</h3>
                      <Badge tone="success" dot>Trusted</Badge>
                      <Badge tone="neutral">{project.scope ?? "project"}</Badge>
                    </div>
                    <p className={s.mono}>{project.path ?? "Path not reported"}</p>
                    {project.last_opened_at && <p className={s.rowMeta}>Last opened: {project.last_opened_at}</p>}
                  </div>
                </li>
              ))}
            </ul>
          );
        }}
      </PanelState>
    </div>
  );
}

export function ProjectInstructionsPanel() {
  const projectsQ = useBridgeData(() => bridge.projects());
  const [selectedProject, setSelectedProject] = useState<ProjectRow | null>(null);
  const [instructions, setInstructions] = useState<{ claude?: string; agents?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadInstructions(project: ProjectRow) {
    setSelectedProject(project);
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await settingsBridge.getProjectInstructions({ project_id: String(project.id) }));
      setInstructions({
        claude: String(body.claude_md ?? ""),
        agents: String(body.agents_md ?? ""),
      });
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveInstructions() {
    if (!selectedProject) return;
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await settingsBridge.setProjectInstructions({
        project_id: String(selectedProject.id),
        claude_md: instructions.claude,
        agents_md: instructions.agents,
      }));
      if (typeof body.error === "string") { setError(body.error); return; }
      // Success - could add notify here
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
          <h2>Project instructions</h2>
          <p className={s.muted}>Project-specific CLAUDE.md and AGENTS.md files. Select a project to view and edit.</p>
        </div>
        <Button onClick={projectsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={projectsQ}>
        {(data) => {
          const projects = asArray<ProjectRow>(data, "projects");

          if (projects.length === 0) {
            return <EmptyState icon={<Icon name="folder" />} title="No projects" description="Add a workspace from the Code surface first." />;
          }

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Select project</h3>
                </div>
                <label className={s.selectLabel}>Project
                  <select value={selectedProject?.id ?? ""} onChange={(e) => {
                    const project = projects.find((p) => String(p.id) === e.target.value);
                    if (project) loadInstructions(project);
                    else setSelectedProject(null);
                  }}>
                    <option value="">Choose a project…</option>
                    {projects.map((p) => (
                      <option key={p.id} value={String(p.id ?? "")}>{label(p.name, p.path ?? "Unnamed")}</option>
                    ))}
                  </select>
                </label>
              </Card>

              {selectedProject && (
                <>
                  <Card className={s.settingCard}>
                    <div className={s.settingHead}>
                      <h3 className={s.cardTitle}>CLAUDE.md for {label(selectedProject.name, selectedProject.path ?? "")}</h3>
                    </div>
                    <textarea
                      className={s.textarea}
                      value={instructions.claude ?? ""}
                      onChange={(e) => setInstructions((prev) => ({ ...prev, claude: e.target.value }))}
                      placeholder="# Project instructions for Keel\n\nThis file is read by agents when working in this project."
                      rows={15}
                      spellCheck={false}
                    />
                  </Card>

                  <Card className={s.settingCard}>
                    <div className={s.settingHead}>
                      <h3 className={s.cardTitle}>AGENTS.md for {label(selectedProject.name, selectedProject.path ?? "")}</h3>
                    </div>
                    <textarea
                      className={s.textarea}
                      value={instructions.agents ?? ""}
                      onChange={(e) => setInstructions((prev) => ({ ...prev, agents: e.target.value }))}
                      placeholder="# Agent definitions\n\nDefine custom agents for this project."
                      rows={15}
                      spellCheck={false}
                    />
                  </Card>

                  <div className={s.controls}>
                    <Button size="sm" variant="primary" loading={busy} onClick={saveInstructions}>Save instructions</Button>
                  </div>
                  {error && <p className={s.error} role="alert">{error}</p>}
                </>
              )}
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

export function ExcludedFoldersPanel() {
  const projectsQ = useBridgeData(() => bridge.projects());
  const [selectedProject, setSelectedProject] = useState<ProjectRow | null>(null);
  const [excludes, setExcludes] = useState<string[]>([]);
  const [newExclude, setNewExclude] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadExcludes(project: ProjectRow) {
    setSelectedProject(project);
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await settingsBridge.getProjectExcludes({ project_id: String(project.id) }));
      setExcludes(Array.isArray(body.excludes) ? body.excludes.map(String) : []);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function addExclude() {
    const pattern = newExclude.trim();
    if (!pattern || !selectedProject) return;
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await settingsBridge.addProjectExclude({ project_id: String(selectedProject.id), pattern }));
      if (typeof body.error === "string") { setError(body.error); return; }
      setExcludes((prev) => [...prev, pattern]);
      setNewExclude("");
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeExclude(pattern: string) {
    if (!selectedProject) return;
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await settingsBridge.removeProjectExclude({ project_id: String(selectedProject.id), pattern }));
      if (typeof body.error === "string") { setError(body.error); return; }
      setExcludes((prev) => prev.filter((p) => p !== pattern));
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
          <h2>Excluded folders</h2>
          <p className={s.muted}>Folders ignored by Keel in each project. Patterns are matched against relative paths.</p>
        </div>
        <Button onClick={projectsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={projectsQ}>
        {(data) => {
          const projects = asArray<ProjectRow>(data, "projects");

          if (projects.length === 0) {
            return <EmptyState icon={<Icon name="folder" />} title="No projects" description="Add a workspace from the Code surface first." />;
          }

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Select project</h3>
                </div>
                <label className={s.selectLabel}>Project
                  <select value={selectedProject?.id ?? ""} onChange={(e) => {
                    const project = projects.find((p) => String(p.id) === e.target.value);
                    if (project) loadExcludes(project);
                    else setSelectedProject(null);
                  }}>
                    <option value="">Choose a project…</option>
                    {projects.map((p) => (
                      <option key={p.id} value={String(p.id ?? "")}>{label(p.name, p.path ?? "Unnamed")}</option>
                    ))}
                  </select>
                </label>
              </Card>

              {selectedProject && (
                <>
                  <Card className={s.settingCard}>
                    <div className={s.settingHead}>
                      <h3 className={s.cardTitle}>Exclude patterns for {label(selectedProject.name, selectedProject.path ?? "")}</h3>
                    </div>
                    <p className={s.cardDesc}>Use glob patterns relative to the project root. Examples: <code className={s.code}>node_modules/**</code>, <code className={s.code}>.git/**</code>, <code className={s.code}>dist/**</code>.</p>

                    <div className={s.controls}>
                      <label className={s.selectLabel}>Add pattern
                        <input value={newExclude} onChange={(e) => setNewExclude(e.target.value)} placeholder="e.g. node_modules/**" />
                      </label>
                      <Button size="sm" loading={busy} onClick={addExclude}>Add</Button>
                    </div>

                    {excludes.length === 0 ? (
                      <p className={s.muted}>No exclude patterns configured.</p>
                    ) : (
                      <ul className={s.list}>
                        {excludes.map((pattern, i) => (
                          <li className={s.row} key={i}>
                            <div className={s.rowMain}>
                              <code className={s.code}>{pattern}</code>
                            </div>
                            <div className={s.rowActions}>
                              <Button size="sm" variant="ghost" loading={busy} onClick={() => removeExclude(pattern)}>Remove</Button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Card>
                  {error && <p className={s.error} role="alert">{error}</p>}
                </>
              )}
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

export function ProjectSettingsPanel() {
  const projectsQ = useBridgeData(() => bridge.projects());
  const [selectedProject, setSelectedProject] = useState<ProjectRow | null>(null);
  const [settings, setSettings] = useState<{ model?: string; permission_mode?: string; features?: string[] }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadSettings(project: ProjectRow) {
    setSelectedProject(project);
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await settingsBridge.getProjectSettings({ project_id: String(project.id) }));
      setSettings({
        model: String(body.model ?? ""),
        permission_mode: String(body.permission_mode ?? ""),
        features: Array.isArray(body.enabled_features) ? body.enabled_features.map(String) : [],
      });
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveSettings() {
    if (!selectedProject) return;
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await settingsBridge.setProjectSettings({
        project_id: String(selectedProject.id),
        model: settings.model || undefined,
        permission_mode: settings.permission_mode || undefined,
        enabled_features: settings.features,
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
          <h2>Project-specific settings</h2>
          <p className={s.muted}>Per-project model, permissions and feature overrides.</p>
        </div>
        <Button onClick={projectsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={projectsQ}>
        {(data) => {
          const projects = asArray<ProjectRow>(data, "projects");

          if (projects.length === 0) {
            return <EmptyState icon={<Icon name="folder" />} title="No projects" description="Add a workspace from the Code surface first." />;
          }

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Select project</h3>
                </div>
                <label className={s.selectLabel}>Project
                  <select value={selectedProject?.id ?? ""} onChange={(e) => {
                    const project = projects.find((p) => String(p.id) === e.target.value);
                    if (project) loadSettings(project);
                    else setSelectedProject(null);
                  }}>
                    <option value="">Choose a project…</option>
                    {projects.map((p) => (
                      <option key={p.id} value={String(p.id ?? "")}>{label(p.name, p.path ?? "Unnamed")}</option>
                    ))}
                  </select>
                </label>
              </Card>

              {selectedProject && (
                <>
                  <Card className={s.settingCard}>
                    <div className={s.settingHead}>
                      <h3 className={s.cardTitle}>Settings for {label(selectedProject.name, selectedProject.path ?? "")}</h3>
                    </div>

                    <div>
                      <label className={s.selectLabel}>Default model (override)
                        <input value={settings.model ?? ""} onChange={(e) => setSettings((prev) => ({ ...prev, model: e.target.value }))} placeholder="Leave empty to use global default" />
                      </label>
                      <p className={s.muted}>Model id to use for agents in this project when no per-agent model is set.</p>
                    </div>

                    <div>
                      <label className={s.selectLabel}>Permission mode (override)
                        <select value={settings.permission_mode ?? ""} onChange={(e) => setSettings((prev) => ({ ...prev, permission_mode: e.target.value }))}>
                          <option value="">Use global default</option>
                          <option value="build">Build</option>
                          <option value="acceptEdits">Accept edits</option>
                          <option value="plan">Plan</option>
                          <option value="autopilot">Autopilot</option>
                        </select>
                      </label>
                      <p className={s.muted}>Permission mode for agents in this project.</p>
                    </div>

                    <div>
                      <label className={s.selectLabel}>Enabled features
                        <input value={settings.features?.join(", ") ?? ""} onChange={(e) => setSettings((prev) => ({ ...prev, features: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) }))} placeholder="feature1, feature2" />
                      </label>
                      <p className={s.muted}>Comma-separated list of features to enable for this project.</p>
                    </div>

                    <div className={s.controls}>
                      <Button size="sm" variant="primary" loading={busy} onClick={saveSettings}>Save settings</Button>
                    </div>
                    {error && <p className={s.error} role="alert">{error}</p>}
                  </Card>
                </>
              )}
            </>
          );
        }}
      </PanelState>
    </div>
  );
}