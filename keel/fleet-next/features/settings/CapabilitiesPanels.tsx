"use client";

// Capabilities panels: Skills, MCP, tools, commands, workflows, plugins
// Distinguishes installed/enabled/requires-setup/blocked/not-supported

import React, { useMemo, useState } from "react";
import { Badge, Button, Card, Dialog, EmptyState, Toggle } from "@/components/ui";
import { Icon } from "@/components/icons";
import { api, bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { useApp } from "@/lib/state";
import { useBridgeResource, wrapped } from "@/features/fleet/support";
import s from "./settings.module.css";
import { PanelState, readRecord, type BridgeData } from "./settingsShared";

type Row = Record<string, unknown>;

function rows<T extends Row = Row>(value: unknown, key: string): T[] {
  return wrapped<T>(value as Record<string, unknown> | T[] | null | undefined, key);
}

function useResource<T>(load: () => Promise<T>): BridgeData<T> {
  const resource = useBridgeResource(load, []);
  const message = resource.error ? errMessage(resource.error) : null;
  return {
    data: resource.data,
    loading: resource.loading,
    error: message,
    unavailable: resource.error ? isBridgeUnavailable(resource.error) : false,
    reload: resource.reload,
    setData: resource.setData,
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function label(value: unknown, fallback: string): string {
  return stringValue(value) ?? fallback;
}

function renderValue(value: unknown, limit = 1200): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
  return raw.length > limit ? `${raw.slice(0, limit)}\n…` : raw;
}

function getStatus(row: Row): "installed" | "enabled" | "requires-setup" | "blocked" | "not-supported" {
  if (row.enabled === false) return "blocked";
  if (row.status === "requires_setup") return "requires-setup";
  if (row.status === "not_supported") return "not-supported";
  if (row.enabled === true || row.status === "active") return "enabled";
  return "installed";
}

function StatusBadge({ status }: { status: string }) {
  const tones: Record<string, "success" | "warning" | "neutral" | "danger" | "info"> = {
    enabled: "success",
    installed: "neutral",
    "requires-setup": "warning",
    blocked: "danger",
    "not-supported": "neutral",
  };
  const labels: Record<string, string> = {
    enabled: "Enabled",
    installed: "Installed",
    "requires-setup": "Requires setup",
    blocked: "Disabled",
    "not-supported": "Not supported",
  };
  return <Badge tone={tones[status] ?? "neutral"} dot>{labels[status] ?? status}</Badge>;
}

function PanelCard({ title, description, action, children }: {
  title: string;
  description: string;
  action?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <Card className={s.settingCard}>
      <div className={s.settingHead}>
        <h3 className={s.cardTitle}>{title}</h3>
        {action}
      </div>
      <p className={s.cardDesc}>{description}</p>
      {children}
    </Card>
  );
}

function ErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className={s.errorBox} role="alert">
      <strong>That request did not complete</strong>
      <p>{message}</p>
      {onRetry && <Button size="sm" onClick={onRetry}>Retry</Button>}
    </div>
  );
}

/* ---------------------------------------------------------------- Skills */

export function SkillsPanel() {
  const { notify } = useApp();
  const skillsQ = useResource(() => bridge.skills());
  const managedQ = useResource(() => bridge.skillsManage());
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ name: string; message: string } | null>(null);

  const managed = new Map(rows(managedQ.data, "skills").map((row) => [String(row.name ?? ""), row]));
  const skillsRows = rows(skillsQ.data, "skills").map((row) => {
    const state = managed.get(String(row.name ?? ""));
    return state ? { ...row, ...state } : row;
  });
  const canToggle = managedQ.data !== null;

  function reloadAll() { skillsQ.reload(); managedQ.reload(); }

  async function toggle(row: Row) {
    const name = stringValue(row.name);
    if (!name || busy) return;
    setBusy(name);
    setFailed(null);
    try {
      const body = readRecord(await bridge.enableSkill({ name, enabled: row.enabled === false }));
      if (body.ok !== true && body.enabled === undefined) {
        setFailed({ name, message: stringValue(body.error) ?? "The skill could not be updated." });
        return;
      }
      notify(`${name} ${row.enabled === false ? "enabled" : "disabled"}.`, "success");
      reloadAll();
    } catch (err) {
      setFailed({ name, message: errMessage(err) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <PanelCard
      title="Skills"
      description="Skills discovered by the bridge. Enable state is read from the skill manager and changed through its real route."
      action={<Button size="sm" variant="secondary" onClick={reloadAll}>Refresh</Button>}
    >
      {!canToggle && managedQ.error && (
        <ErrorNotice message={managedQ.error} onRetry={managedQ.reload} />
      )}
      {failed && (
        <ErrorNotice message={failed.message} onRetry={() => {
          const row = skillsRows.find((item) => item.name === failed.name);
          if (row) void toggle(row);
        }} />
      )}
      <PanelState query={skillsQ}>
        {() => skillsRows.length === 0 ? (
          <EmptyState icon={<Icon name="spark" />} title="No skills found"
            description="Keel found no skills in the bundled or user folders."
            action={<Button size="sm" onClick={reloadAll}>Refresh skills</Button>} />
        ) : (
          <ul className={s.list}>
            {skillsRows.map((row, i) => {
              const name = label(row.name, "Unnamed skill");
              const status = getStatus(row);
              return (
                <li className={s.row} key={String(row.name ?? i)}>
                  <div className={s.rowMain}>
                    <div className={s.rowTitleLine}>
                      <h4 className={s.rowTitle}>{name}</h4>
                      <StatusBadge status={status} />
                      {stringValue(row.scope) && <Badge tone="neutral">{String(row.scope)}</Badge>}
                    </div>
                    {stringValue(row.description) && <p className={s.muted}>{String(row.description)}</p>}
                    {stringValue(row.path) && <p className={s.mono}>{String(row.path)}</p>}
                  </div>
                  <div className={s.rowActions}>
                    <Toggle
                      checked={row.enabled !== false}
                      disabled={!canToggle || busy !== null}
                      onChange={() => { void toggle(row); }}
                      label={`Enable ${name}`}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </PanelState>
    </PanelCard>
  );
}

/* ---------------------------------------------------------------- MCP Servers */

export function McpServersPanel() {
  const serversQ = useResource(() => bridge.mcpServers());
  const [health, setHealth] = useState<Record<string, boolean> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function healthMap(value: unknown): Record<string, boolean> {
    if (Array.isArray(value)) {
      const out: Record<string, boolean> = {};
      for (const entry of value) {
        const rec = readRecord(entry);
        const name = rec.name ?? rec.server;
        if (typeof name === "string") out[name] = Boolean(rec.ok ?? rec.healthy ?? rec.health);
      }
      return out;
    }
    const out: Record<string, boolean> = {};
    for (const [name, val] of Object.entries(readRecord(value))) {
      if (typeof val === "boolean") out[name] = val;
      else {
        const nested = readRecord(val);
        if (typeof nested.ok === "boolean") out[name] = nested.ok;
      }
    }
    return out;
  }

  async function probe() {
    setBusy(true);
    setError(null);
    try {
      const body = readRecord(await bridge.mcpHealth());
      if (typeof body.error === "string") { setError(body.error); return; }
      setHealth(healthMap(body.health));
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PanelCard
      title="MCP servers"
      description="Servers are read from Keel settings. Health is shown only after a real bridge probe, which starts and checks each server."
      action={<Button size="sm" variant="secondary" onClick={() => { setHealth(null); serversQ.reload(); }}>Refresh</Button>}
    >
      <div className={s.controls}>
        <Button size="sm" onClick={() => { void probe(); }} loading={busy}>Run health check</Button>
        {health && <span className={s.muted}>{Object.keys(health).length} server{Object.keys(health).length === 1 ? "" : "s"} checked</span>}
      </div>
      {error && <ErrorNotice message={error} onRetry={() => { void probe(); }} />}
      <PanelState query={serversQ}>
        {() => {
          const servers = rows(serversQ.data, "servers");
          return servers.length === 0 ? (
            <EmptyState icon={<Icon name="link" />} title="No MCP servers configured"
              description="Add an MCP connector in Plugins to extend Keel with real tools."
              action={<Button size="sm" onClick={serversQ.reload}>Refresh servers</Button>} />
          ) : (
            <ul className={s.list}>
              {servers.map((row, i) => {
                const name = label(row.name, "Unnamed server");
                const checked = health !== null && Object.prototype.hasOwnProperty.call(health, name);
                const status = checked ? (health[name] ? "enabled" : "blocked") : "installed";
                return (
                  <li className={s.row} key={String(row.name ?? i)}>
                    <div className={s.rowMain}>
                      <div className={s.rowTitleLine}>
                        <h4 className={s.rowTitle}>{name}</h4>
                        <StatusBadge status={status} />
                        {stringValue(row.transport) && <Badge tone="neutral">{String(row.transport)}</Badge>}
                        {stringValue(row.scope) && <Badge tone="neutral">{String(row.scope)} scope</Badge>}
                      </div>
                      {stringValue(row.command) && <p className={s.mono}>{String(row.command)}</p>}
                      {stringValue(row.url) && <p className={s.mono}>{String(row.url)}</p>}
                    </div>
                  </li>
                );
              })}
            </ul>
          );
        }}
      </PanelState>
    </PanelCard>
  );
}

/* ---------------------------------------------------------------- Tools */

export function ToolsPanel() {
  const toolsQ = useResource(() => api("tools"));
  const [details, setDetails] = useState<Record<string, Row>>({});
  const [busy, setBusy] = useState<string | null>(null);

  async function fetchDetails(name: string) {
    setBusy(name);
    try {
      const body = readRecord(await api("tools/details", { method: "POST", body: JSON.stringify({ name }) }));
      setDetails((prev) => ({ ...prev, [name]: body }));
    } catch (err) {
      setDetails((prev) => ({ ...prev, [name]: { error: errMessage(err) } }));
    } finally {
      setBusy(null);
    }
  }

  return (
    <PanelCard
      title="Tools"
      description="Tools available to agents. Status shows installed/enabled/requires-setup/blocked/not-supported."
      action={<Button size="sm" variant="secondary" onClick={toolsQ.reload}>Refresh</Button>}
    >
      <PanelState query={toolsQ}>
        {() => {
          const tools = rows(toolsQ.data, "tools");
          return tools.length === 0 ? (
            <EmptyState icon={<Icon name="wrench" />} title="No tools found"
              description="The bridge reports no tools on this machine."
              action={<Button size="sm" onClick={toolsQ.reload}>Refresh tools</Button>} />
          ) : (
            <ul className={s.list}>
              {tools.map((row, i) => {
                const name = label(row.name, "Unnamed tool");
                const status = getStatus(row);
                const detail = details[name];
                const expanded = !!detail;
                return (
                  <li className={s.row} key={String(row.name ?? i)}>
                    <div className={s.rowMain}>
                      <div className={s.rowTitleLine}>
                        <h4 className={s.rowTitle}>{name}</h4>
                        <StatusBadge status={status} />
                        {stringValue(row.source) && <Badge tone="neutral">{String(row.source)}</Badge>}
                        {stringValue(row.category) && <Badge tone="neutral">{String(row.category)}</Badge>}
                      </div>
                      {stringValue(row.description) && <p className={s.muted}>{String(row.description)}</p>}
                      <div className={s.actionRow}>
                        <Button size="sm" variant={expanded ? "ghost" : "secondary"} onClick={() => {
                          if (expanded) setDetails((prev) => { const next = { ...prev }; delete next[name]; return next; });
                          else void fetchDetails(name);
                        }} loading={busy === name}>
                          {expanded ? "Hide details" : "Show details"}
                        </Button>
                      </div>
                      {expanded && detail && (
                        <div className={s.subPanel}>
                          {detail.error ? (
                            <p className={s.error}>{String(detail.error)}</p>
                          ) : (
                            <>
                              {stringValue(detail.parameters) && (
                                <p><strong>Parameters:</strong> <code className={s.code}>{JSON.stringify(detail.parameters, null, 2)}</code></p>
                              )}
                              {stringValue(detail.returns) && (
                                <p><strong>Returns:</strong> <code className={s.code}>{JSON.stringify(detail.returns, null, 2)}</code></p>
                              )}
                              {stringValue(detail.permissions) && (
                                <p><strong>Permissions:</strong> <code className={s.code}>{String(detail.permissions)}</code></p>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          );
        }}
      </PanelState>
    </PanelCard>
  );
}

/* ---------------------------------------------------------------- Commands */

interface CommandRow extends Row {
  name?: string;
  description?: string;
  source?: string;
  argument_hint?: string;
}

export function CommandsPanel() {
  const commandsQ = useResource(() => bridge.commands());
  const [target, setTarget] = useState<CommandRow | null>(null);
  const [args, setArgs] = useState("");
  const [projectRoot, setProjectRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  async function execute() {
    if (!target?.name) return;
    setBusy(true);
    setError(null);
    try {
      const payload: Row = { name: target.name, args };
      if (projectRoot.trim()) payload.project_root = projectRoot.trim();
      const body = readRecord(await bridge.executeCommand(payload));
      if (typeof body.error === "string") { setError(body.error); return; }
      setResult({ ok: body.ok === true, text: renderValue(body.result) });
      setTarget(null);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PanelCard
      title="Commands"
      description="The command catalogue from the bridge. Running a command is a guarded backend action; its real output is shown here."
      action={<Button size="sm" variant="secondary" onClick={commandsQ.reload}>Refresh</Button>}
    >
      {result && (
        <Card className={result.ok ? s.resultOk : s.resultFail}>
          <strong>{result.ok ? "Command completed" : "Command reported a failed step"}</strong>
          <pre className={s.mono}>{result.text}</pre>
        </Card>
      )}
      <PanelState query={commandsQ}>
        {() => {
          const commands = rows<CommandRow>(commandsQ.data, "commands").map((row) => ({
            ...row,
            status: row.enabled === false ? "blocked" : "enabled" as const,
          }));
          return commands.length === 0 ? (
            <EmptyState icon={<Icon name="command" />} title="No commands found"
              description="The bridge catalogue is empty on this machine."
              action={<Button size="sm" onClick={commandsQ.reload}>Refresh commands</Button>} />
          ) : (
            <ul className={s.list}>
              {commands.map((row, i) => (
                <li className={s.row} key={String(row.name ?? i)}>
                  <div className={s.rowMain}>
                    <div className={s.rowTitleLine}>
                      <h4 className={s.rowTitle}><code className={s.code}>/{label(row.name, "command")}</code></h4>
                      <StatusBadge status={row.status} />
                      {stringValue(row.source) && <Badge tone="neutral">{String(row.source)}</Badge>}
                    </div>
                    {stringValue(row.description) && <p className={s.muted}>{String(row.description)}</p>}
                    {stringValue(row.argument_hint) && <p className={s.mono}>Usage: {String(row.argument_hint)}</p>}
                  </div>
                  <div className={s.rowActions}>
                    <Button size="sm" onClick={() => { setTarget(row); setArgs(""); setProjectRoot(""); setError(null); }}>
                      Run…
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          );
        }}
      </PanelState>
      <Dialog open={target !== null} onClose={() => setTarget(null)} title={`Run /${target?.name ?? ""}`}
        footer={<>
          <Button variant="ghost" onClick={() => setTarget(null)}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => { void execute(); }}>Run command</Button>
        </>}>
        <p className={s.muted}>This runs the real guarded command through the bridge. Arguments and the result are passed exactly as reported.</p>
        <label className={s.selectLabel}>Arguments
          <input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="Optional arguments" />
        </label>
        <label className={s.selectLabel}>Project root (optional)
          <input value={projectRoot} onChange={(e) => setProjectRoot(e.target.value)} placeholder="Absolute path, or leave empty for the bridge default" />
        </label>
        {error && <ErrorNotice message={error} onRetry={() => { void execute(); }} />}
      </Dialog>
    </PanelCard>
  );
}

/* ---------------------------------------------------------------- Workflows */

interface WorkflowRow extends Row {
  name?: string;
  description?: string;
  source?: string;
  steps?: number;
}

export function WorkflowsPanel() {
  const workflowsQ = useResource(() => bridge.workflows());
  const [target, setTarget] = useState<WorkflowRow | null>(null);
  const [projectRoot, setProjectRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; name: string; results: number } | null>(null);

  async function execute() {
    if (!target?.name) return;
    setBusy(true);
    setError(null);
    try {
      const payload: Row = { name: target.name };
      if (projectRoot.trim()) payload.project_root = projectRoot.trim();
      const body = readRecord(await bridge.executeWorkflow(payload));
      if (typeof body.error === "string") { setError(body.error); return; }
      setResult({
        ok: body.ok === true,
        name: label(body.name, label(target.name, "Workflow")),
        results: Array.isArray(body.results) ? body.results.length : 0,
      });
      setTarget(null);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PanelCard
      title="Workflows"
      description="Workflows discovered by the bridge. Execution is non-interactive and every tool step passes Keel's permission gate."
      action={<Button size="sm" variant="secondary" onClick={workflowsQ.reload}>Refresh</Button>}
    >
      {result && (
        <Card className={result.ok ? s.resultOk : s.resultFail}>
          <strong>{result.ok
            ? `${result.name}: ${result.results} step${result.results === 1 ? "" : "s"} completed`
            : `${result.name}: at least one step failed`}</strong>
        </Card>
      )}
      <PanelState query={workflowsQ}>
        {() => {
          const workflows = rows<WorkflowRow>(workflowsQ.data, "workflows").map((row) => ({
            ...row,
            status: row.enabled === false ? "blocked" : "enabled" as const,
          }));
          return workflows.length === 0 ? (
            <EmptyState icon={<Icon name="routine" />} title="No workflows found"
              description="Keel found no workflow definitions in the bundled or user folders."
              action={<Button size="sm" onClick={workflowsQ.reload}>Refresh workflows</Button>} />
          ) : (
            <ul className={s.list}>
              {workflows.map((row, i) => (
                <li className={s.row} key={String(row.name ?? i)}>
                  <div className={s.rowMain}>
                    <div className={s.rowTitleLine}>
                      <h4 className={s.rowTitle}>{label(row.name, "Unnamed workflow")}</h4>
                      <StatusBadge status={row.status} />
                      {typeof row.steps === "number" && <Badge tone="neutral">{row.steps} step{row.steps === 1 ? "" : "s"}</Badge>}
                      {stringValue(row.source) && <Badge tone="neutral">{String(row.source)}</Badge>}
                    </div>
                    {stringValue(row.description) && <p className={s.muted}>{String(row.description)}</p>}
                  </div>
                  <div className={s.rowActions}>
                    <Button size="sm" onClick={() => { setTarget(row); setProjectRoot(""); setError(null); }}>Run…</Button>
                  </div>
                </li>
              ))}
            </ul>
          );
        }}
      </PanelState>
      <Dialog open={target !== null} onClose={() => setTarget(null)} title={`Run workflow: ${target?.name ?? ""}`}
        footer={<>
          <Button variant="ghost" onClick={() => setTarget(null)}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => { void execute(); }}>Run workflow</Button>
        </>}>
        <p className={s.muted}>This runs real guarded steps on this machine. The bridge's reported outcome is shown after the run.</p>
        <label className={s.selectLabel}>Project root (optional)
          <input value={projectRoot} onChange={(e) => setProjectRoot(e.target.value)} placeholder="Absolute path, or leave empty for the bridge default" />
        </label>
        {error && <ErrorNotice message={error} onRetry={() => { void execute(); }} />}
      </Dialog>
    </PanelCard>
  );
}

/* ---------------------------------------------------------------- Plugins */

interface ConnectorRow extends Row {
  name?: string;
  command?: string;
  scope?: string;
}

export function PluginsPanel() {
  const connectorsQ = useResource(() => bridge.connectors());
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState({ name: "", command: "", args: "" });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; retry?: () => void } | null>(null);
  const [tests, setTests] = useState<Record<string, string>>({});
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);

  async function add() {
    const name = form.name.trim();
    if (!name) { setError({ message: "Enter a connector name." }); return; }
    setBusy("__add");
    setError(null);
    try {
      const payload: Row = { name, command: form.command.trim(), args: form.args.trim() ? form.args.trim().split(/\s+/) : [] };
      const body = readRecord(await bridge.addConnector(payload));
      if (typeof body.error === "string") { setError({ message: body.error, retry: () => { void add(); } }); return; }
      setAddOpen(false);
      setForm({ name: "", command: "", args: "" });
      connectorsQ.reload();
    } catch (err) {
      setError({ message: errMessage(err), retry: () => { void add(); } });
    } finally {
      setBusy(null);
    }
  }

  async function test(name: string) {
    setBusy(name);
    setError(null);
    try {
      const body = readRecord(await bridge.testConnector({ name }));
      setTests((prev) => ({ ...prev, [name]: body.ok === true
        ? `Handshake succeeded (${typeof body.tool_count === "number" ? body.tool_count : 0} tools).`
        : stringValue(body.error) ?? stringValue(body.detail) ?? "The connector could not be reached." }));
    } catch (err) {
      setTests((prev) => ({ ...prev, [name]: errMessage(err) }));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!removeTarget) return;
    setBusy("__remove");
    setError(null);
    try {
      const body = readRecord(await bridge.removeConnector({ name: removeTarget }));
      if (typeof body.error === "string") { setError({ message: body.error, retry: () => { void remove(); } }); return; }
      setRemoveTarget(null);
      connectorsQ.reload();
    } catch (err) {
      setError({ message: errMessage(err), retry: () => { void remove(); } });
    } finally {
      setBusy(null);
    }
  }

  return (
    <PanelCard
      title="Plugins & connectors"
      description="Keel's extension points are skills and MCP connectors. Add, test and remove connectors here; the bridge performs each action."
      action={<Button size="sm" variant="secondary" onClick={connectorsQ.reload}>Refresh</Button>}
    >
      {error && <ErrorNotice message={error.message} onRetry={error.retry} />}
      <PanelState query={connectorsQ}>
        {() => {
          const connectors = rows<ConnectorRow>(connectorsQ.data, "connectors").map((row) => ({
            ...row,
            status: row.enabled === false ? "blocked" : "enabled" as const,
          }));
          return connectors.length === 0 ? (
            <EmptyState icon={<Icon name="capabilities" />} title="No connectors configured"
              description="Add an MCP connector to extend Keel with tools from another process."
              action={<Button size="sm" onClick={() => { setError(null); setAddOpen(true); }}>Add connector</Button>} />
          ) : (
            <ul className={s.list}>
              {connectors.map((row, i) => {
                const name = label(row.name, "Unnamed connector");
                return (
                  <li className={s.row} key={String(row.name ?? i)}>
                    <div className={s.rowMain}>
                      <div className={s.rowTitleLine}>
                        <h4 className={s.rowTitle}>{name}</h4>
                        <StatusBadge status={row.status} />
                        {stringValue(row.command) && <Badge tone="neutral">{String(row.command)}</Badge>}
                        {stringValue(row.scope) && <Badge tone="neutral">{String(row.scope)} scope</Badge>}
                      </div>
                      {tests[name] && <p className={tests[name].startsWith("Handshake") ? s.success : s.error}>{tests[name]}</p>}
                    </div>
                    <div className={s.rowActions}>
                      <Button size="sm" variant="ghost" onClick={() => { void test(name); }} loading={busy === name}>Test</Button>
                      <Button size="sm" variant="ghost" onClick={() => setRemoveTarget(name)}>Remove…</Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          );
        }}
      </PanelState>
      <div className={s.controls}>
        <Button size="sm" onClick={() => { setError(null); setAddOpen(true); }}>Add connector</Button>
      </div>
      <Dialog open={addOpen} onClose={() => setAddOpen(false)} title="Add connector"
        footer={<>
          <Button variant="ghost" onClick={() => setAddOpen(false)}>Cancel</Button>
          <Button variant="primary" loading={busy === "__add"} onClick={() => { void add(); }}>Add connector</Button>
        </>}>
        <p className={s.muted}>The bridge stores the connection in Keel settings. Variable values are never displayed here.</p>
        <label className={s.selectLabel}>Name
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Connector name" />
        </label>
        <label className={s.selectLabel}>Command
          <input value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} placeholder="Executable for the MCP server" />
        </label>
        <label className={s.selectLabel}>Arguments (space separated)
          <input value={form.args} onChange={(e) => setForm({ ...form, args: e.target.value })} placeholder="Optional arguments" />
        </label>
        {error && <ErrorNotice message={error.message} onRetry={error.retry} />}
      </Dialog>
      <Dialog open={removeTarget !== null} onClose={() => setRemoveTarget(null)} title={`Remove ${removeTarget ?? "connector"}?`}
        footer={<>
          <Button variant="ghost" onClick={() => setRemoveTarget(null)}>Cancel</Button>
          <Button variant="danger" loading={busy === "__remove"} onClick={() => { void remove(); }}>Remove connector</Button>
        </>}>
        <p className={s.muted}>This calls the bridge to remove the saved connector. Skills and other connectors are unaffected.</p>
      </Dialog>
    </PanelCard>
  );
}