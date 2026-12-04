"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { useApp } from "@/lib/state";
import type { Project } from "@/lib/types";
import { Badge, Button, IconButton, SegmentedControl, StatusDot } from "@/components/ui";
import { Icon } from "@/components/icons";
import s from "./CodeHeader.module.css";

interface CodeHeaderProps {
  project: Project | null;
  trusted: boolean;
  projects: Project[];
  selectedProjectId: string | null;
  onSelectProject: (id: string | null) => void;
  onAddProject: () => void;
  onRefresh: () => void;
  mode: "plan" | "ask" | "auto" | "trusted";
  onModeChange: (mode: "plan" | "ask" | "auto" | "trusted") => void;
  branch: string;
  model: string;
  usage: { input: number; output: number } | null;
  narrow: boolean;
}

const MODE_OPTIONS = [
  { value: "plan" as const, label: "Plan", icon: <Icon name="tasks" size={12} /> },
  { value: "ask" as const, label: "Ask", icon: <Icon name="info" size={12} /> },
  { value: "auto" as const, label: "Auto-edit", icon: <Icon name="spark" size={12} /> },
  { value: "trusted" as const, label: "Trusted", icon: <Icon name="shield" size={12} /> },
];

const MODE_DESCRIPTIONS: Record<string, string> = {
  plan: "Read-only — shows planned changes without applying",
  ask: "Confirm each action before applying",
  auto: "Automatically apply edits after confirmation",
  trusted: "Full autonomous operation — no confirmations",
};

export default function CodeHeader({
  project,
  trusted,
  projects,
  selectedProjectId,
  onSelectProject,
  onAddProject,
  onRefresh,
  mode,
  onModeChange,
  branch,
  model,
  usage,
  narrow,
}: CodeHeaderProps) {
  const { notify, setRightPanelOpen } = useApp();
  const [bridgeStatus, setBridgeStatus] = useState<"checking" | "online" | "offline" | "unconfigured">("checking");
  const [bridgeDetail, setBridgeDetail] = useState("");

  const probe = useCallback(async () => {
    setBridgeStatus("checking");
    try {
      await bridge.providers();
      setBridgeStatus("online");
      setBridgeDetail("Local bridge connected");
    } catch (err) {
      const msg = errMessage(err);
      if (isBridgeUnavailable(err)) {
        setBridgeStatus("unconfigured");
        setBridgeDetail("Bridge not configured — start `keel fleet`");
      } else {
        setBridgeStatus("offline");
        setBridgeDetail(msg);
      }
    }
  }, []);

  useEffect(() => {
    void probe();
  }, [probe]);

  const bridgeTone = bridgeStatus === "online" ? "success" : bridgeStatus === "checking" ? "warning" : "danger";
  const bridgeLabel = bridgeStatus === "online" ? "Connected" : bridgeStatus === "checking" ? "Checking…" : bridgeStatus === "unconfigured" ? "Not configured" : "Offline";

  const formatUsage = (usage: { input: number; output: number } | null) => {
    if (!usage) return "—";
    const total = usage.input + usage.output;
    if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M`;
    if (total >= 1_000) return `${(total / 1_000).toFixed(1)}K`;
    return String(total);
  };

  return (
    <header className={s.header} data-narrow={narrow ? "true" : "false"}>
      <div className={s.left}>
        <div className={s.projectSelector}>
          <label htmlFor="code-project-select" className={s.srOnly}>Active project</label>
          <select
            id="code-project-select"
            className={s.select}
            value={String(selectedProjectId ?? "")}
            onChange={(e) => onSelectProject(e.target.value || null)}
            disabled={projects.length === 0}
            aria-label="Active project"
          >
            {projects.length === 0 && <option value="">No projects</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name ?? p.path ?? p.id}
              </option>
            ))}
          </select>
        </div>

        {project && (
          <Badge tone={trusted ? "success" : "warning"} dot className={s.badge}>
            {trusted ? "Trusted" : "Not trusted"}
          </Badge>
        )}

        {project && branch && (
          <span className={s.chip} title={`Branch: ${branch}`}>
            <Icon name="branch" size={12} />
            <span>{branch}</span>
          </span>
        )}

        {project && model && (
          <span className={s.chip} title={`Model: ${model}`}>
            <Icon name="spark" size={12} />
            <span>{model}</span>
          </span>
        )}
      </div>

      <div className={s.center}>
        <SegmentedControl
          value={mode}
          onChange={onModeChange}
          label="Permission mode"
          options={MODE_OPTIONS}
        />
        <span className={s.modeHint}>{MODE_DESCRIPTIONS[mode]}</span>
      </div>

      <div className={s.right}>
        {usage && (
          <div className={s.usage} title="Token usage this session">
            <Icon name="clock" size={12} />
            <span>{formatUsage(usage)}</span>
          </div>
        )}

        <div className={s.bridgeStatus} title={bridgeDetail}>
          <StatusDot tone={bridgeTone} label={bridgeLabel} />
          <span>{bridgeLabel}</span>
        </div>

        {!narrow && (
          <>
            <IconButton label="Add project" onClick={onAddProject}><Icon name="plus" size={16} /></IconButton>
            <IconButton label="Refresh" onClick={onRefresh}><Icon name="refresh" size={16} /></IconButton>
            <IconButton label="Quick open (Ctrl+P)" onClick={() => window.dispatchEvent(new CustomEvent("keel:quick-open"))}><Icon name="search" size={16} /></IconButton>
          </>
        )}

        <IconButton
          label="Toggle right dock"
          onClick={() => setRightPanelOpen(!setRightPanelOpen)}
          active={false}
        >
          <Icon name="panel" size={16} />
        </IconButton>
      </div>
    </header>
  );
}