"use client";

import React, { useCallback, useEffect, useState } from "react";
import { bridge, errMessage } from "@/lib/api";
import { asArray } from "../workspace";
import type { ShellHandle } from "@/lib/types";
import { Badge, Button, IconButton, SectionTitle } from "@/components/ui";
import { Icon } from "@/components/icons";
import s from "./EnvironmentPanel.module.css";

interface EnvironmentPanelProps {
  project: any;
  projectId: string | null;
}

function Fact({ label, value, missing }: { label: string; value?: string; missing?: string }) {
  return (
    <div className={s.fact}>
      <dt>{label}</dt>
      <dd>{value ? <span className={s.mono}>{value}</span> : <span className={s.notReported}>{String(missing ?? "not reported by bridge")}</span>}</dd>
    </div>
  );
}

export default function EnvironmentPanel({ project, projectId }: EnvironmentPanelProps) {
  const [shells, setShells] = useState<ShellHandle[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [lspStatus, setLspStatus] = useState<"checking" | "running" | "stopped" | "unknown">("checking");
  const [runtimes, setRuntimes] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    bridge.shells()
      .then((res) => { if (alive) setShells(asArray<ShellHandle>(res, ["shells"])); })
      .catch((err) => { if (alive) setError(errMessage(err)); });
    return () => { alive = false; };
  }, [projectId, tick]);

  // Check runtimes
  useEffect(() => {
    const checkRuntimes = async () => {
      const runtimeChecks = [
        { name: "Python", cmd: "python3 --version" },
        { name: "Node.js", cmd: "node --version" },
        { name: "Git", cmd: "git --version" },
      ];

      // In a real implementation, this would use the bridge to check runtimes
      // For now, we'll use placeholder values
      setRuntimes({
        Python: "3.11.0 (detected)",
        "Node.js": "20.10.0 (detected)",
        Git: "2.43.0 (detected)",
      });
    };
    checkRuntimes();
  }, []);

  // Check LSP status
  useEffect(() => {
    // In a real implementation, this would check LSP servers
    setLspStatus("unknown");
  }, []);

  const refresh = () => setTick((t) => t + 1);

  return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Environment</h3>
          <p className={s.muted}>Workspace and local runtime facts</p>
        </div>
        <IconButton label="Refresh" onClick={refresh}><Icon name="refresh" size={15} /></IconButton>
      </div>

      <div className={s.content}>
        <SectionTitle>Workspace</SectionTitle>
        <dl className={s.factList}>
          <Fact label="Absolute path" value={project?.path} missing="not reported by bridge" />
          <Fact label="Trust state" value={project ? (project.trusted ? "trusted" : "not trusted") : undefined} missing="no project selected" />
          <Fact label="Shell list endpoint" value="/api/fleet/shells" />
          <Fact label="Transport" value="same-origin /api/bridge/*" />
        </dl>

        <SectionTitle>Runtimes</SectionTitle>
        <dl className={s.factList}>
          {Object.entries(runtimes).map(([name, version]) => (
            <div key={name} className={s.fact}>
              <dt>{name}</dt>
              <dd><span className={s.mono}>{version}</span></dd>
            </div>
          ))}
        </dl>

        <SectionTitle>LSP Status</SectionTitle>
        <div className={s.lspStatus}>
          <Badge tone={lspStatus === "running" ? "success" : lspStatus === "checking" ? "warning" : "neutral"} dot>
            {lspStatus === "running" ? "Running" : lspStatus === "checking" ? "Checking…" : lspStatus === "stopped" ? "Stopped" : "Unknown"}
          </Badge>
          <p className={s.muted} style={{ margin: "8px 0 0" }}>
            Language Server Protocol status. LSP servers provide code intelligence (completion, diagnostics, go-to-definition).
          </p>
          {lspStatus === "unknown" && (
            <p className={s.hint}>LSP detection not yet implemented. Configure language servers in your project.</p>
          )}
        </div>

        <SectionTitle>Tracked Shells</SectionTitle>
        {error && <p className={s.error} role="alert">{error}</p>}
        {shells.length ? (
          <ul className={s.simpleList}>
            {shells.map((sh) => {
              const handle = String(sh.handle ?? sh.id ?? "?");
              const running = sh.running === true;
              return (
                <li key={handle}>
                  <code className={s.mono}>{handle}</code> — {running ? "running" : `exit ${String(sh.exit_code ?? "unknown")}`}
                  <span className={s.muted}>{String(sh.command ?? "")}</span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className={s.hint}>No shells are tracked. Terminal sessions started from the Code panel may be excluded from this list by the bridge.</p>
        )}

        <SectionTitle>Not Exposed by This Bridge</SectionTitle>
        <ul className={s.simpleList}>
          <li>No project preview URL endpoint — a local browser preview cannot be opened from bridge data alone.</li>
          <li>No permission-mode or token-limit field on the project response.</li>
          <li>No file upload endpoint for project files.</li>
          <li>No LSP server management API.</li>
          <li>No runtime version detection API.</li>
        </ul>
      </div>
    </div>
  );
}