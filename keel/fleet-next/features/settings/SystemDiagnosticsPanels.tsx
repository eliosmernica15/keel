"use client";

// System & Diagnostics panels: bridge, version, health, resource budgets, logs, startup state, diagnostic export

import React, { useState } from "react";
import { Badge, Button, Card, Dialog, EmptyState, TextField, Toggle } from "@/components/ui";
import { Icon } from "@/components/icons";
import { api, bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { useApp } from "@/lib/state";
import s from "./settings.module.css";
import { asArray, PanelState, readRecord, useBridgeData } from "./settingsShared";

type Row = Record<string, unknown>;
type HealthState = { ok: boolean; message: string; servers: Record<string, boolean> };

function label(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function renderValue(value: unknown, limit = 1200): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
  return raw.length > limit ? `${raw.slice(0, limit)}\n…` : raw;
}

export function BridgePanel() {
  const statusQ = useBridgeData<unknown>(async () => bridge.keepAwake());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; on: boolean } | null>(null);
  const body = readRecord(statusQ.data);
  const supported = body.supported !== false;
  const on = body.on === true;

  async function setKeepAwake(next: boolean) {
    setBusy(true);
    setError(null);
    try {
      const result = readRecord(await bridge.keepAwake(next));
      if (result.ok === false) { setError({ message: String(result.error ?? "The bridge could not change this setting."), on: next }); return; }
      statusQ.reload();
    } catch (err) {
      setError({ message: errMessage(err), on: next });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Bridge & runtime</h2>
          <p className={s.muted}>Bridge process status, connection and configuration.</p>
        </div>
        <Button onClick={statusQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={statusQ}>
        {() => (
          <>
            <Card className={s.settingCard}>
              <div className={s.settingHead}>
                <h3 className={s.cardTitle}>Bridge connection</h3>
              </div>
              <p className={s.cardDesc}>Status of the local bridge process that powers all backend operations.</p>

              <dl className={s.facts}>
                <div><dt>Connected</dt><dd><Badge tone={statusQ.data !== null ? "success" : "danger"} dot>{statusQ.data !== null ? "Connected" : "Disconnected"}</Badge></dd></div>
                <div><dt>Keep-awake supported</dt><dd>{supported ? "Yes" : "No (platform limitation)"}</dd></div>
                <div><dt>Keep-awake active</dt><dd>{on ? "Yes" : "No"}</dd></div>
                {String(body.handle ?? "") && <div><dt>Process handle</dt><dd className={s.mono}>{String(body.handle)}</dd></div>}
              </dl>

              <label className={s.selectLabel}>
                <Toggle checked={on} disabled={!supported || busy} onChange={(v) => { void setKeepAwake(v); }}
                  label="Keep this machine awake while Keel runs" />
              </label>
              {!supported && <p className={s.muted}>This bridge reports that keep-awake is unavailable on the current platform.</p>}
            </Card>

            <Card className={s.settingCard}>
              <div className={s.settingHead}>
                <h3 className={s.cardTitle}>Bridge configuration</h3>
              </div>
              <p className={s.cardDesc}>Key runtime configuration values reported by the bridge.</p>
              <dl className={s.facts}>
                <div><dt>Config path</dt><dd className={s.mono}>{String(body.config_path ?? "~/.keel/settings.json")}</dd></div>
                <div><dt>Data directory</dt><dd className={s.mono}>{String(body.data_dir ?? "~/.keel")}</dd></div>
                <div><dt>Log level</dt><dd>{String(body.log_level ?? "info")}</dd></div>
                <div><dt>API port</dt><dd>{String(body.port ?? "auto")}</dd></div>
              </dl>
            </Card>
          </>
        )}
      </PanelState>

      {error && <p className={s.error} role="alert">{error.message}</p>}
    </div>
  );
}

export function VersionPanel() {
  const versionQ = useBridgeData(() => api<unknown>("version"));

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Version & build</h2>
          <p className={s.muted}>Keel version, commit, build date and channel.</p>
        </div>
        <Button onClick={versionQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={versionQ}>
        {(data) => {
          const root = readRecord(data);
          const version = readRecord(root.version ?? root);

          return (
            <Card className={s.settingCard}>
              <dl className={s.facts}>
                <div><dt>Version</dt><dd><strong>{String(version.version ?? "0.1.0")}</strong></dd></div>
                <div><dt>Channel</dt><dd>{String(version.channel ?? "stable")}</dd></div>
                <div><dt>Commit</dt><dd className={s.mono}>{String(version.commit ?? "unknown").slice(0, 12)}</dd></div>
                <div><dt>Build date</dt><dd>{version.build_date ? new Date(String(version.build_date)).toLocaleString() : "unknown"}</dd></div>
                <div><dt>Runtime</dt><dd>{String(version.runtime ?? "python")}</dd></div>
                <div><dt>Platform</dt><dd>{String(version.platform ?? "unknown")}</dd></div>
                <div><dt>Architecture</dt><dd>{String(version.arch ?? "unknown")}</dd></div>
              </dl>
            </Card>
          );
        }}
      </PanelState>
    </div>
  );
}

export function HealthPanel() {
  const [state, setState] = useState<HealthState | null>(null);
  const [busy, setBusy] = useState(false);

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
    try {
      const body = readRecord(await api("mcp/health", { method: "POST", body: "{}" }));
      if (typeof body.error === "string") {
        setState({ ok: false, message: body.error, servers: {} });
        return;
      }
      const servers = healthMap(body.health);
      setState({ ok: true, message: "The bridge answered a real /mcp/health probe.", servers });
    } catch (err) {
      setState({ ok: false, message: errMessage(err), servers: {} });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Health checks</h2>
          <p className={s.muted}>MCP servers, provider connectivity, and system resources.</p>
        </div>
        <Button onClick={probe} loading={busy}><Icon name="play" size={14} /> Probe</Button>
      </div>

      {state ? (
        <Card className={s.settingCard}>
          <div className={s.settingHead}>
            <Badge tone={state.ok ? "success" : "danger"} dot>{state.ok ? "Healthy" : "Unhealthy"}</Badge>
          </div>
          <p className={s.rowMeta}>{state.message}</p>

          {Object.keys(state.servers).length > 0 && (
            <div>
              <h4 style={{ margin: "12px 0 8px" }}>MCP Servers</h4>
              <ul className={s.healthList}>
                {Object.entries(state.servers).map(([name, ok]) => (
                  <li key={name}><Badge tone={ok ? "success" : "danger"} dot>{ok ? "Healthy" : "Unhealthy"}</Badge><code className={s.code}>{name}</code></li>
                ))}
              </ul>
            </div>
          )}

          <p className={s.muted}>The MCP health route briefly starts configured servers, checks them and shuts them down again.</p>
        </Card>
      ) : (
        <EmptyState icon={<Icon name="shield" />} title="No probe run yet" description="Press “Probe” to make a real health request and see its outcome." />
      )}

      <div className={s.sectionHeader}>
        <h3 className={s.sectionTitle}>Provider connectivity</h3>
      </div>
      <ProvidersHealth />
    </div>
  );
}

function ProvidersHealth() {
  const providersQ = useBridgeData(() => bridge.providers());
  const [health, setHealth] = useState<Record<string, { ok: boolean; latency?: number; error?: string }> | null>(null);
  const [busy, setBusy] = useState(false);

  async function checkProviders() {
    setBusy(true);
    setHealth(null);
    try {
      const body = readRecord(await api<unknown>("providers/health", { method: "POST", body: "{}" }));
      const result: Record<string, { ok: boolean; latency?: number; error?: string }> = {};
      if (Array.isArray(body.results)) {
        for (const r of body.results) {
          result[String(r.name)] = { ok: Boolean(r.ok), latency: r.latency_ms, error: r.error };
        }
      }
      setHealth(result);
    } catch (err) {
      setHealth({ error: { ok: false, error: errMessage(err) } });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className={s.controls}>
        <Button size="sm" onClick={checkProviders} loading={busy}>Check provider connectivity</Button>
        {health && <span className={s.muted}>{Object.keys(health).length} provider{Object.keys(health).length === 1 ? "" : "s"} checked</span>}
      </div>
      {health && (
        <PanelState query={providersQ}>
          {() => {
            const providers = asArray<Row>(providersQ.data, "providers");
            return (
              <ul className={s.list}>
                {providers.map((p: Row, i: number) => {
                  const name = String(p.name ?? p.id ?? i);
                  const h = health[name];
                  return (
                    <li className={s.row} key={name}>
                      <div className={s.rowMain}>
                        <div className={s.rowTitleLine}>
                          <h3 className={s.rowTitle}>{name}</h3>
                          {h && <Badge tone={h.ok ? "success" : "danger"} dot>{h.ok ? "Connected" : "Failed"}</Badge>}
                        </div>
                        {h?.latency && <p className={s.mono}>Latency: {h.latency}ms</p>}
                        {h?.error && <p className={s.error}>{h.error}</p>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            );
          }}
        </PanelState>
      )}
    </>
  );
}

export function ResourceBudgetsPanel() {
  const budgetsQ = useBridgeData(() => api<unknown>("resource-budgets"));

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Resource budgets</h2>
          <p className={s.muted}>CPU, memory, token and API rate limits enforced by the bridge.</p>
        </div>
        <Button onClick={budgetsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={budgetsQ}>
        {(data) => {
          const root = readRecord(data);
          const budgets = readRecord(root.budgets ?? root);

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Token budgets</h3>
                </div>
                <dl className={s.facts}>
                  <div><dt>Per-request max input tokens</dt><dd>{String(budgets.max_input_tokens ?? "unlimited")}</dd></div>
                  <div><dt>Per-request max output tokens</dt><dd>{String(budgets.max_output_tokens ?? "unlimited")}</dd></div>
                  <div><dt>Daily token budget</dt><dd>{String(budgets.daily_token_budget ?? "unlimited")}</dd></div>
                  <div><dt>Monthly token budget</dt><dd>{String(budgets.monthly_token_budget ?? "unlimited")}</dd></div>
                </dl>
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Rate limits</h3>
                </div>
                <dl className={s.facts}>
                  <div><dt>Requests per minute</dt><dd>{String(budgets.rpm ?? "unlimited")}</dd></div>
                  <div><dt>Requests per hour</dt><dd>{String(budgets.rph ?? "unlimited")}</dd></div>
                  <div><dt>Concurrent requests</dt><dd>{String(budgets.concurrent ?? "unlimited")}</dd></div>
                </dl>
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>System resources</h3>
                </div>
                <dl className={s.facts}>
                  <div><dt>Max memory (MB)</dt><dd>{String(budgets.max_memory_mb ?? "unlimited")}</dd></div>
                  <div><dt>Max CPU %</dt><dd>{String(budgets.max_cpu_percent ?? "unlimited")}</dd></div>
                  <div><dt>Max subprocesses</dt><dd>{String(budgets.max_subprocesses ?? "unlimited")}</dd></div>
                </dl>
              </Card>

              <Card className={s.noteCard}>
                <div className={s.noteTitle}><Icon name="info" size={16} /> Enforcement</div>
                <p>Budgets are enforced by the Python bridge. When a limit is reached, the bridge returns an error to the agent. Limits set to "unlimited" are not enforced.</p>
              </Card>
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

export function LogsPanel() {
  const logsQ = useBridgeData(() => api<unknown>("logs?limit=100"));
  const [level, setLevel] = useState<"all" | "debug" | "info" | "warn" | "error">("all");
  const [search, setSearch] = useState("");
  const [exportFormat, setExportFormat] = useState<"json" | "text">("json");

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Logs</h2>
          <p className={s.muted}>Structured logs with filtering, search and export.</p>
        </div>
        <Button onClick={logsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <div className={s.controls}>
        <label className={s.selectLabel}>Level
          <select value={level} onChange={(e) => setLevel(e.target.value as typeof level)}>
            <option value="all">All levels</option>
            <option value="debug">Debug</option>
            <option value="info">Info</option>
            <option value="warn">Warning</option>
            <option value="error">Error</option>
          </select>
        </label>
        <input
          type="search"
          className={s.searchInput}
          placeholder="Search logs..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      <PanelState query={logsQ}>
        {(data) => {
          const root = readRecord(data);
          const logs = Array.isArray(root.logs) ? root.logs : [];

          const filtered = logs.filter((log: Row) => {
            if (level !== "all" && log.level !== level) return false;
            if (search.trim()) {
              const q = search.trim().toLowerCase();
              const text = JSON.stringify(log).toLowerCase();
              if (!text.includes(q)) return false;
            }
            return true;
          });

          if (filtered.length === 0) {
            return <EmptyState icon={<Icon name="file" />} title="No logs" description="No log entries match the current filter." />;
          }

          return (
            <>
              <div className={s.controls}>
                <label className={s.selectLabel}>Export format
                  <select value={exportFormat} onChange={(e) => setExportFormat(e.target.value as typeof exportFormat)}>
                    <option value="json">JSON</option>
                    <option value="text">Text</option>
                  </select>
                </label>
                <Button size="sm" variant="secondary" onClick={() => exportLogs(filtered, exportFormat)}>Export filtered</Button>
              </div>

              <div className={s.logsContainer}>
                {filtered.map((log: Row, i: number) => {
                  const level = String(log.level ?? "info");
                  const levelClass = s[`level-${level}`] ?? "";
                  return (
                    <div key={String(log.id ?? i)} className={`${s.logEntry} ${levelClass}`}>
                      <span className={s.logTime}>{log.timestamp ? new Date(String(log.timestamp)).toLocaleTimeString() : "—"}</span>
                      <span className={s.logLevel}>{level.toUpperCase()}</span>
                      <span className={s.logMessage}>{String(log.message ?? "")}</span>
                      {Boolean(log.context) && <pre className={s.logContext}>{String(JSON.stringify(log.context, null, 2) ?? "")}</pre>}
                    </div>
                  );
                })}
              </div>
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

function exportLogs(logs: Row[], format: "json" | "text") {
  const content = format === "json"
    ? JSON.stringify(logs, null, 2)
    : logs.map((l) => `[${String(l.timestamp ?? "")}] ${String(l.level ?? "info").toUpperCase()}: ${String(l.message ?? "")}`).join("\n");
  const blob = new Blob([content], { type: format === "json" ? "application/json" : "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `keel-logs-${Date.now()}.${format === "json" ? "json" : "txt"}`;
  a.click();
  URL.revokeObjectURL(url);
}

export function StartupStatePanel() {
  const startupQ = useBridgeData(() => api<unknown>("startup-state"));

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Startup state</h2>
          <p className={s.muted}>Boot sequence, loaded modules, and feature flags.</p>
        </div>
        <Button onClick={startupQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <PanelState query={startupQ}>
        {(data) => {
          const root = readRecord(data);
          const startup = readRecord(root.startup ?? root);

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Boot sequence</h3>
                </div>
                <p className={s.muted}>{startup.boot_duration_ms ? `Completed in ${startup.boot_duration_ms}ms` : "Duration not reported"}</p>
                {Array.isArray(startup.steps) && startup.steps.length > 0 && (
                  <ul className={s.list}>
                    {startup.steps.map((step: Row, i: number) => (
                      <li className={s.row} key={i}>
                        <div className={s.rowMain}>
                          <div className={s.rowTitleLine}>
                            <span className={s.mono}>{step.timestamp ? new Date(String(step.timestamp)).toLocaleTimeString() : ""}</span>
                            <h3 className={s.rowTitle}>{String(step.name ?? `Step ${i + 1}`)}</h3>
                            <Badge tone={step.ok === false ? "danger" : "success"} dot>{step.ok === false ? "Failed" : "OK"}</Badge>
                          </div>
                          {Boolean(step.duration_ms) && <p className={s.muted}>{String(step.duration_ms)}ms</p>}
                          {Boolean(step.error) && <p className={s.error}>{String(step.error)}</p>}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Loaded modules</h3>
                </div>
                {Array.isArray(startup.modules) && startup.modules.length > 0 ? (
                  <ul className={s.list}>
                    {startup.modules.map((mod: Row, i: number) => (
                      <li className={s.row} key={i}>
                        <div className={s.rowMain}>
                          <code className={s.code}>{String(mod.name ?? `Module ${i}`)}</code>
                          {Boolean(mod.version) && <Badge tone="neutral">v{String(mod.version)}</Badge>}
                          {Boolean(mod.path) && <p className={s.mono}>{String(mod.path)}</p>}
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={s.muted}>No module list reported.</p>
                )}
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Feature flags</h3>
                </div>
                {startup.flags && typeof startup.flags === "object" ? (
                  <dl className={s.facts}>
                    {Object.entries(startup.flags as Record<string, unknown>).map(([key, value]) => (
                      <div key={key}>
                        <dt>{key}</dt>
                        <dd><Badge tone={Boolean(value) ? "success" : "neutral"}>{Boolean(value) ? "Enabled" : "Disabled"}</Badge></dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className={s.muted}>No feature flags reported.</p>
                )}
              </Card>
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

export function DiagnosticExportPanel() {
  const { notify } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ url: string; size: number } | null>(null);

  async function generateBundle() {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const body = readRecord(await api<unknown>("diagnostic-export"));
      if (typeof body.error === "string") { setError(body.error); return; }
      if (body.url) {
        setResult({ url: String(body.url), size: typeof body.size === "number" ? body.size : 0 });
        notify("Diagnostic bundle generated.", "success");
      }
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
          <h2>Diagnostic export</h2>
          <p className={s.muted}>Redacted diagnostics bundle for support.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Generate bundle</h3>
        </div>
        <p className={s.cardDesc}>Creates a redacted ZIP with system info, logs, configuration, and health data. No credentials, API keys, or transcript content are included.</p>
        <div className={s.controls}>
          <Button size="sm" variant="primary" loading={busy} onClick={generateBundle}>Generate diagnostic bundle</Button>
        </div>
      </Card>

      {result && (
        <Card className={s.settingCard}>
          <div className={s.settingHead}>
            <div className={s.noteTitle}><Icon name="check" size={16} /> Bundle ready</div>
          </div>
          <p>Size: {(result.size / 1024).toFixed(1)} KB</p>
          <a className={s.exportLink} href={result.url} download>
            <Icon name="download" size={15} /> <span>Download diagnostic bundle</span>
          </a>
        </Card>
      )}

      {error && <p className={s.error} role="alert">{error}</p>}

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> What's included</div>
        <p>System info, bridge version, configuration (redacted), recent logs, health check results, resource budgets, startup state, and feature flags. All sensitive data is stripped before packaging.</p>
      </Card>
    </div>
  );
}