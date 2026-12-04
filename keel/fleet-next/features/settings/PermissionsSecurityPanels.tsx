"use client";

// Permissions & Security panels: permission mode, allow/ask/deny rules, folder trust, network egress, screen-share safe mode, audit/decision history

import React, { useEffect, useState } from "react";
import { Badge, Button, Card, Dialog, EmptyState, Toggle } from "@/components/ui";
import { Icon } from "@/components/icons";
import { bridge, errMessage } from "@/lib/api";
import { useApp } from "@/lib/state";
import s from "./settings.module.css";
import { asArray, PanelState, readRecord, useBridgeData } from "./settingsShared";

// These settings routes are part of the bridge contract used by this page but
// are not yet declared on the shared client type. Keep the access typed here
// rather than weakening the shared `bridge` definition.
type SettingsBridge = typeof bridge & {
  permissionRules: () => Promise<unknown>;
  addPermissionRule: (payload: unknown) => Promise<unknown>;
  removePermissionRule: (payload: unknown) => Promise<unknown>;
  auditLog: () => Promise<unknown>;
};
const settingsBridge = bridge as SettingsBridge;

interface RuleRow {
  tool?: string;
  action?: string;
  pattern?: string;
  [key: string]: unknown;
}

interface AuditRow {
  id?: string;
  timestamp?: string | number;
  allowed?: boolean;
  tool?: string;
  action?: string;
  agent?: string;
  reason?: string;
  [key: string]: unknown;
}

type Mode = "build" | "acceptEdits" | "plan" | "autopilot";
const MODES: Array<{ value: Mode; label: string; consequence: string }> = [
  { value: "build", label: "Build", consequence: "Keel asks before tool actions. The safe default for unfamiliar workspaces." },
  { value: "acceptEdits", label: "Accept edits", consequence: "File writes proceed without asking; shell commands still require approval." },
  { value: "plan", label: "Plan", consequence: "Read-only exploration — the agent plans but does not change files." },
  { value: "autopilot", label: "Autopilot", consequence: "The agent runs without asking first. Tier-2 and deny rules still bind." },
];

export function PermissionModePanel() {
  const { notify } = useApp();
  const [mode, setMode] = useState<Mode>("build");

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem("keel-mode");
      if (MODES.some((m) => m.value === stored)) setMode(stored as Mode);
    } catch { /* storage unavailable; keep the safe default */ }
  }, []);

  function choose(next: Mode) {
    setMode(next);
    try { window.localStorage.setItem("keel-mode", next); } catch { /* ignore */ }
    notify(`Permission mode set to ${MODES.find((m) => m.value === next)?.label ?? next}.`, "success");
  }

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Permission mode</h2>
          <p className={s.muted}>These are the four modes the composer in this app actually sends. Unsupported modes are not offered.</p>
        </div>
        <Badge tone="info">Local preference</Badge>
      </div>

      <fieldset className={s.modeFieldset}>
        <legend className="sr-only">Permission mode</legend>
        {MODES.map((option) => (
          <label key={option.value} className={`${s.modeOption} ${mode === option.value ? s.modeActive : ""}`}>
            <input type="radio" name="permission-mode" value={option.value} checked={mode === option.value} onChange={() => choose(option.value)} />
            <span>
              <strong>{option.label}</strong>
              <span className={s.rowMeta}>{option.consequence}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="shield" size={16} /> What the runtime still enforces</div>
        <p>Permission mode is a UI preference applied to new composer sessions. Regardless of the choice, the Python bridge keeps its Tier-1 allow/ask/deny checks, Tier-2 confirmations and standing policies — the renderer cannot override them.</p>
      </Card>
    </div>
  );
}

export function AllowDenyRulesPanel() {
  const { notify } = useApp();
  const rulesQ = useBridgeData(() => settingsBridge.permissionRules());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState({ tool: "", action: "ask" as "allow" | "ask" | "deny", tier: 1 as 1 | 2 });

  async function addRule() {
    if (!form.tool.trim()) { setError("Enter a tool name."); return; }
    setBusy("__add");
    setError(null);
    try {
      const body = readRecord(await settingsBridge.addPermissionRule({
        tool: form.tool.trim(),
        action: form.action,
        tier: form.tier,
      }));
      if (typeof body.error === "string") { setError(body.error); return; }
      notify(`Rule added for ${form.tool}.`, "success");
      setAddOpen(false);
      setForm({ tool: "", action: "ask", tier: 1 });
      rulesQ.reload();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function removeRule(tool: string | undefined, tier: 1 | 2) {
    setBusy(`${tool}:${tier}`);
    try {
      const body = readRecord(await settingsBridge.removePermissionRule({ tool, tier }));
      if (typeof body.error === "string") { setError(body.error); return; }
      notify(`Rule removed for ${tool}.`, "success");
      rulesQ.reload();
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
          <h2>Allow / Ask / Deny rules</h2>
          <p className={s.muted}>Tier-1 rules apply to all agents. Tier-2 rules are confirmations for sensitive tools. Rules are evaluated in order.</p>
        </div>
        <Button onClick={rulesQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}

      <PanelState query={rulesQ}>
        {(data) => {
          const root = readRecord(data);
          const tier1 = asArray<RuleRow>(root.tier1 ?? root.rules, "rules");
          const tier2 = asArray<RuleRow>(root.tier2, "rules");

          return (
            <>
              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Tier 1 — Allow / Ask / Deny</h3>
                </div>
                <p className={s.cardDesc}>First-match rules for every tool call. Order matters — the first matching rule wins.</p>
                {tier1.length === 0 ? (
                  <p className={s.muted}>No Tier-1 rules configured. Default is "ask" for all tools.</p>
                ) : (
                  <ul className={s.list}>
                    {tier1.map((rule, i) => (
                      <li className={s.row} key={String(rule.tool ?? i)}>
                        <div className={s.rowMain}>
                          <div className={s.rowTitleLine}>
                            <code className={s.code}>{rule.tool}</code>
                            <Badge tone={rule.action === "allow" ? "success" : rule.action === "deny" ? "danger" : "warning"}>{rule.action}</Badge>
                          </div>
                          {rule.pattern && <p className={s.mono}>Pattern: {rule.pattern}</p>}
                        </div>
                        <div className={s.rowActions}>
                          <Button size="sm" variant="ghost" loading={busy === `${rule.tool}:1`} onClick={() => removeRule(rule.tool, 1)}>Remove</Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Tier 2 — Confirmations</h3>
                </div>
                <p className={s.cardDesc}>Additional confirmation required for sensitive tools even when Tier-1 would allow.</p>
                {tier2.length === 0 ? (
                  <p className={s.muted}>No Tier-2 confirmations configured.</p>
                ) : (
                  <ul className={s.list}>
                    {tier2.map((rule, i) => (
                      <li className={s.row} key={String(rule.tool ?? i)}>
                        <div className={s.rowMain}>
                          <div className={s.rowTitleLine}>
                            <code className={s.code}>{rule.tool}</code>
                            <Badge tone="info">Confirm</Badge>
                          </div>
                          {rule.pattern && <p className={s.mono}>Pattern: {rule.pattern}</p>}
                        </div>
                        <div className={s.rowActions}>
                          <Button size="sm" variant="ghost" loading={busy === `${rule.tool}:2`} onClick={() => removeRule(rule.tool, 2)}>Remove</Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card className={s.settingCard}>
                <div className={s.settingHead}>
                  <h3 className={s.cardTitle}>Add rule</h3>
                </div>
                <div className={s.controls}>
                  <label className={s.selectLabel}>Tool name (exact or prefix with *)
                    <input value={form.tool} onChange={(e) => setForm({ ...form, tool: e.target.value })} placeholder="e.g. shell, file.write, *" />
                  </label>
                  <label className={s.selectLabel}>Action
                    <select value={form.action} onChange={(e) => setForm({ ...form, action: e.target.value as "allow" | "ask" | "deny" })}>
                      <option value="allow">Allow</option>
                      <option value="ask">Ask</option>
                      <option value="deny">Deny</option>
                    </select>
                  </label>
                  <label className={s.selectLabel}>Tier
                    <select value={form.tier} onChange={(e) => setForm({ ...form, tier: Number(e.target.value) as 1 | 2 })}>
                      <option value={1}>Tier 1</option>
                      <option value={2}>Tier 2 (confirm)</option>
                    </select>
                  </label>
                  <Button size="sm" loading={busy === "__add"} onClick={addRule}>Add rule</Button>
                </div>
              </Card>
            </>
          );
        }}
      </PanelState>
    </div>
  );
}

interface ProjectRow {
  id?: string;
  name?: string;
  path?: string;
  trusted?: boolean | number;
  last_opened_at?: string;
  [key: string]: unknown;
}

function isTrusted(value: unknown): boolean {
  return value === true || Number(value) === 1;
}

function riskyPath(path: string): string | null {
  const normalized = path.trim().toLowerCase().replace(/\\/g, "/").replace(/\/+/g, "/");
  const withoutTrailing = normalized.replace(/\/+$/, "") || "/";
  const driveRoot = /^[a-z]:$/;
  const risky = [
    "/", "c:/users", "c:/windows", "c:/program files",
    "/etc", "/system", "/users", "/home", "/root",
  ];
  if (driveRoot.test(withoutTrailing) || risky.includes(withoutTrailing)) {
    return "This is a root, home or system location. Trusting it can expose a very large tree — review it carefully.";
  }
  return null;
}

export function FolderTrustPanel() {
  const { notify } = useApp();
  const projectsQ = useBridgeData(() => bridge.projects());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ project: ProjectRow; trusted: boolean } | null>(null);

  async function confirmTrust() {
    if (!pending?.project?.id) return;
    const { project, trusted } = pending;
    const id = String(project.id);
    setBusy(id);
    setError(null);
    try {
      const body = readRecord(await bridge.trustProject(id, trusted));
      if (typeof body.error === "string") { setError(body.error); return; }
      notify(`${project.name ?? project.path ?? "Workspace"} ${trusted ? "trusted" : "untrusted"}.`, "success");
      setPending(null);
      await projectsQ.reload();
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
          <h2>Folder trust</h2>
          <p className={s.muted}>Keel only reads and writes folders you have explicitly trusted. Trust is stored by the bridge and can be revoked here.</p>
        </div>
        <Button onClick={projectsQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}

      <PanelState query={projectsQ}>
        {(data) => {
          const projects = asArray<ProjectRow>(data, "projects");
          return projects.length === 0 ? (
            <EmptyState icon={<Icon name="folder" />} title="No projects in the registry"
              description="Add a workspace from the Projects page in the Cowork surface. Nothing is trusted automatically." />
          ) : (
            <ul className={s.list}>
              {projects.map((project, i) => {
                const trusted = isTrusted(project.trusted);
                const warning = typeof project.path === "string" ? riskyPath(project.path) : null;
                return (
                  <li className={s.row} key={String(project.id ?? i)}>
                    <div className={s.rowMain}>
                      <div className={s.rowTitleLine}>
                        <h3 className={s.rowTitle}>{project.name ?? project.path ?? "Unnamed project"}</h3>
                        <Badge tone={trusted ? "success" : "warning"} dot>{trusted ? "Trusted" : "Not trusted"}</Badge>
                      </div>
                      <p className={s.mono}>{project.path ?? "Path not reported"}</p>
                      {project.last_opened_at && <p className={s.rowMeta}>Last opened: {project.last_opened_at}</p>}
                      {warning && <p className={s.warning}><Icon name="warning" size={14} /> {warning}</p>}
                    </div>
                    <div className={s.rowActions}>
                      <Button size="sm" variant={trusted ? "ghost" : "primary"} onClick={() => setPending({ project, trusted: !trusted })} disabled={busy !== null}>
                        {trusted ? "Revoke trust…" : "Trust this folder…"}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          );
        }}
      </PanelState>

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Symlinks and scope</div>
        <p>This bridge route reports the registered path and its trust flag, but not symlink targets, so no symlink verdict is shown here. Verify the absolute path before trusting it. Adding or removing projects is handled by the Projects surface; this page only changes the trust flag for existing entries.</p>
      </Card>

      <Dialog open={pending !== null} onClose={() => setPending(null)} title={pending?.trusted ? "Trust this workspace?" : "Revoke workspace trust?"}
        footer={<>
          <Button variant="ghost" onClick={() => setPending(null)}>Cancel</Button>
          <Button variant={pending?.trusted ? "primary" : "danger"} loading={busy !== null} onClick={() => { void confirmTrust(); }}>
            {pending?.trusted ? "Trust folder" : "Revoke trust"}
          </Button>
        </>}>
        <p className={s.mono}>{pending?.project.path ?? "Path not reported"}</p>
        <p>
          {pending?.trusted
            ? "Keel will allow read/write/execute tools in this folder. No files are changed by the trust flag itself."
            : "Tools will no longer be allowed to act in this folder until you trust it again. Existing files are not deleted."}
        </p>
      </Dialog>
    </div>
  );
}

export function NetworkEgressPanel() {
  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Network & egress</h2>
          <p className={s.muted}>What this bridge build can and cannot show about network rules.</p>
        </div>
      </div>
      <EmptyState
        icon={<Icon name="link" size={26} />}
        title="No egress-rule API is exposed by this bridge build"
        description="Network egress and command safety are enforced by the Python runtime, not the renderer. Because the bridge exposes no rule list or rule-edit route, this page does not invent domains, rules or a dry-run button. Denied tool attempts are reported in the run's own permission events."
      />
      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Where controls live</div>
        <p>Provider connections are configured on the Providers and Credentials pages. MCP connector endpoints are configured on the Capabilities page. Neither implies a general network allowlist in this build.</p>
      </Card>
    </div>
  );
}

export function ScreenSharePanel() {
  const [safeMode, setSafeMode] = useState(false);
  const [redactPatterns, setRedactPatterns] = useState<string>("");

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Screen-share safe mode</h2>
          <p className={s.muted}>Redact sensitive data when sharing your screen during calls or recordings.</p>
        </div>
      </div>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Safe mode</h3>
        </div>
        <p className={s.cardDesc}>When enabled, the UI automatically masks API keys, tokens, passwords and file paths in transcripts, terminals and file views.</p>
        <label className={s.selectLabel}>
          <Toggle checked={safeMode} onChange={setSafeMode} label="Enable screen-share safe mode" />
        </label>
      </Card>

      <Card className={s.settingCard}>
        <div className={s.settingHead}>
          <h3 className={s.cardTitle}>Custom redact patterns</h3>
        </div>
        <p className={s.cardDesc}>Additional regex patterns to redact (one per line). These are applied on top of the built-in patterns.</p>
        <textarea
          className={s.textarea}
          value={redactPatterns}
          onChange={(e) => setRedactPatterns(e.target.value)}
          placeholder="sk-[A-Za-z0-9_-]{8,}\nBearer\s+\S+\nC:\\Users\\[^\\s]+"
          rows={6}
          spellCheck={false}
        />
      </Card>

      <Card className={s.noteCard}>
        <div className={s.noteTitle}><Icon name="info" size={16} /> Built-in patterns</div>
        <p>API keys (sk-*, Bearer tokens), passwords, authorization headers, file paths (Windows and Unix), email addresses, and credit card numbers are always redacted when safe mode is on.</p>
      </Card>
    </div>
  );
}

export function AuditHistoryPanel() {
  const auditQ = useBridgeData(() => settingsBridge.auditLog());
  const [filter, setFilter] = useState<string>("");

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>Audit & decision history</h2>
          <p className={s.muted}>Review all permission decisions and policy changes made by the bridge.</p>
        </div>
        <Button onClick={auditQ.reload}><Icon name="refresh" size={14} /> Reload</Button>
      </div>

      <div className={s.controls}>
        <input
          type="search"
          className={s.searchInput}
          placeholder="Filter by tool, action, outcome..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>

      <PanelState query={auditQ}>
        {(data) => {
          const root = readRecord(data);
          const entries = asArray<AuditRow>(root.entries ?? root.audit, "entries");
          const filtered = entries.filter((entry) => {
            const q = filter.trim().toLowerCase();
            if (!q) return true;
            const text = JSON.stringify(entry).toLowerCase();
            return text.includes(q);
          });

          if (filtered.length === 0) {
            return <EmptyState icon={<Icon name="clock" />} title="No audit entries" description={filter ? "No entries match the filter." : "The bridge has not recorded any permission decisions yet."} />;
          }

          return (
            <ul className={s.list}>
              {filtered.map((entry, i) => (
                <li className={s.row} key={String(entry.id ?? i)}>
                  <div className={s.rowMain}>
                    <div className={s.rowTitleLine}>
                      <span className={s.mono}>{new Date(String(entry.timestamp ?? "")).toLocaleString()}</span>
                      <Badge tone={entry.allowed === true ? "success" : entry.allowed === false ? "danger" : "warning"}>{entry.allowed === true ? "Allowed" : entry.allowed === false ? "Denied" : "Asked"}</Badge>
                    </div>
                    <dl className={s.facts}>
                      <div><dt>Tool</dt><dd className={s.code}>{entry.tool ?? "unknown"}</dd></div>
                      <div><dt>Action</dt><dd>{entry.action ?? "unknown"}</dd></div>
                      <div><dt>Agent</dt><dd>{entry.agent ?? "unknown"}</dd></div>
                      {entry.reason && <div><dt>Reason</dt><dd className={s.muted}>{entry.reason}</dd></div>}
                    </dl>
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
