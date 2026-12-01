"use client";

import React, { useState, useCallback } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui";
import type { RowView } from "./shared";
import s from "./cowork.module.css";

export interface TaskChecklistProps {
  /** Turn-end row that contains the plan/steps */
  turnEndRow?: RowView | null;
  /** All rows for context (to find related steps) */
  rows?: RowView[];
  /** Callback when a step is toggled (for persistence if needed) */
  onToggleStep?: (stepIndex: number, done: boolean) => void;
  /** Title for the checklist */
  title?: string;
  /** Whether this is a per-turn checklist (more compact) */
  perTurn?: boolean;
  /** Show as readonly (no interaction) */
  readOnly?: boolean;
}

interface ChecklistStep {
  index: number;
  title: string;
  description?: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  toolName?: string;
  detail?: string;
  seq?: number | string;
}

function extractSteps(turnEndRow?: RowView | null, rows?: RowView[]): ChecklistStep[] {
  if (!turnEndRow) return [];

  const steps: ChecklistStep[] = [];

  // First check for explicit plan/steps in the turn_end row
  const rawSteps = turnEndRow.body.steps ?? turnEndRow.body.plan ?? turnEndRow.body.tasks;
  if (Array.isArray(rawSteps)) {
    rawSteps.forEach((step, i) => {
      if (!step || typeof step !== "object") return;
      const s = step as Record<string, unknown>;
      const state = String(s.status ?? s.state ?? "").toLowerCase();
      let status: ChecklistStep["status"] = "pending";
      if (/done|complete|success|ok/.test(state)) status = "done";
      else if (/fail|error/.test(state)) status = "failed";
      else if (/running|progress|active/.test(state)) status = "running";
      else if (/skip/.test(state)) status = "skipped";

      steps.push({
        index: i,
        title: String(s.title ?? s.text ?? s.description ?? s.step ?? `Step ${i + 1}`),
        description: String(s.description ?? s.detail ?? ""),
        status,
        toolName: String(s.tool ?? s.name ?? ""),
        detail: String(s.detail ?? ""),
        seq: (s.seq as string | number | undefined),
      });
    });
  }

  // If no explicit steps, derive from step rows that happened during this turn
  if (steps.length === 0 && rows) {
    const turnEndSeq = typeof turnEndRow.seq === "number" ? turnEndRow.seq : Infinity;
    const turnStartSeq = rows
      .filter((r) => typeof r.seq === "number" && r.seq < turnEndSeq)
      .reduce((min, r) => Math.min(min, r.seq as number), turnEndSeq);

    const stepRows = rows.filter((r) =>
      r.kind === "step" &&
      typeof r.seq === "number" &&
      r.seq >= turnStartSeq &&
      r.seq < turnEndSeq
    );

    const latestByTool = new Map<string, RowView>();
    for (const row of stepRows) {
      const key = `${row.body.name ?? row.body.tool}|${row.body.detail ?? row.body.path ?? row.body.command ?? ""}`;
      const existing = latestByTool.get(key);
      if (!existing || (typeof row.seq === "number" && typeof existing.seq === "number" && row.seq > existing.seq)) {
        latestByTool.set(key, row);
      }
    }

    Array.from(latestByTool.values()).forEach((row, i) => {
      const status = String(row.body.status ?? "").toLowerCase();
      let stepStatus: ChecklistStep["status"] = "pending";
      if (/done|complete|success|ok/.test(status)) stepStatus = "done";
      else if (/fail|error/.test(status)) stepStatus = "failed";
      else if (/running|progress|active/.test(status)) stepStatus = "running";

      steps.push({
        index: i,
        title: `${row.body.name ?? row.body.tool ?? "tool"}`,
        description: String(row.body.detail ?? row.body.path ?? row.body.command ?? ""),
        status: stepStatus,
        toolName: String(row.body.name ?? row.body.tool ?? ""),
        detail: String(row.body.detail ?? ""),
        seq: (row.seq as string | number | undefined),
      });
    });
  }

  return steps;
}

function getStatusIcon(status: ChecklistStep["status"]): React.ReactNode {
  switch (status) {
    case "done":
      return <Icon name="check" size={14} className={s.stepDoneIcon} />;
    case "running":
      return <Icon name="clock" size={14} className={s.stepRunningIcon} />;
    case "failed":
      return <Icon name="error" size={14} className={s.stepFailedIcon} />;
    case "skipped":
      return <Icon name="more" size={14} className={s.stepSkippedIcon} />;
    default:
      return <Icon name="file" size={14} className={s.stepPendingIcon} />;
  }
}

function getStatusBadge(status: ChecklistStep["status"]) {
  switch (status) {
    case "done": return <Badge tone="success">Done</Badge>;
    case "running": return <Badge tone="info">Running</Badge>;
    case "failed": return <Badge tone="danger">Failed</Badge>;
    case "skipped": return <Badge tone="neutral">Skipped</Badge>;
    default: return <Badge tone="neutral">Pending</Badge>;
  }
}

export default function TaskChecklist({
  turnEndRow,
  rows,
  onToggleStep,
  title = "Task checklist",
  perTurn = false,
  readOnly = false,
}: TaskChecklistProps) {
  const steps = React.useMemo(() => extractSteps(turnEndRow, rows), [turnEndRow, rows]);
  const [expanded, setExpanded] = useState(true);

  if (steps.length === 0) {
    return perTurn ? null : (
      <section className={`${s.card} ${s.taskChecklist}`} aria-label={title}>
        <header className={s.cardHead}>
          <Icon name="tasks" size={16} />
          <h4>{title}</h4>
        </header>
        <p className={s.cardNote}>No checklist available for this turn.</p>
      </section>
    );
  }

  const doneCount = steps.filter((s) => s.status === "done").length;
  const failedCount = steps.filter((s) => s.status === "failed").length;
  const runningCount = steps.filter((s) => s.status === "running").length;
  const pendingCount = steps.filter((s) => s.status === "pending").length;

  const handleToggle = (index: number) => {
    if (readOnly || !onToggleStep) return;
    const step = steps[index];
    const newStatus = step.status === "done" ? "pending" : "done";
    // Create a new steps array with updated status (local UI only)
    // In a real implementation, this would persist to the local backend
    onToggleStep(index, newStatus === "done");
  };

  return (
    <section className={`${s.card} ${s.taskChecklist}`} aria-label={title}>
      <header className={s.cardHead}>
        <Icon name="tasks" size={16} />
        <h4>{title}</h4>
        <div className={s.checklistSummary}>
          <Badge tone="success">{doneCount}</Badge>
          {runningCount > 0 && <Badge tone="info">{runningCount}</Badge>}
          {failedCount > 0 && <Badge tone="danger">{failedCount}</Badge>}
          {pendingCount > 0 && <Badge tone="neutral">{pendingCount}</Badge>}
        </div>
        {!perTurn && steps.length > 3 && (
          <button
            type="button"
            className={s.expandBtn}
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
          >
            {expanded ? "Collapse" : "Expand"}
            <Icon name="chevron" size={10} className={expanded ? s.chevOpen : ""} />
          </button>
        )}
      </header>

      {expanded && (
        <ol className={s.checklist}>
          {steps.map((step, i) => (
            <li key={step.index} className={`${s.checklistItem} ${s[`step${step.status.charAt(0).toUpperCase() + step.status.slice(1)}`] ?? ""}`}>
              <div className={s.stepMain}>
                <button
                  type="button"
                  className={s.stepCheckbox}
                  onClick={() => handleToggle(i)}
                  disabled={readOnly}
                  aria-checked={step.status === "done"}
                  aria-label={`${step.status === "done" ? "Undo" : "Mark"} step ${i + 1}`}
                >
                  {getStatusIcon(step.status)}
                </button>
                <div className={s.stepContent}>
                  <div className={s.stepTitle}>{step.title}</div>
                  {step.description && <div className={s.stepDesc}>{step.description}</div>}
                  {step.toolName && (
                    <span className={s.stepTool}>{step.toolName}</span>
                  )}
                </div>
              </div>
              <div className={s.stepStatus}>
                {getStatusBadge(step.status)}
              </div>
            </li>
          ))}
        </ol>
      )}

      {!expanded && (
        <p className={s.cardNote}>
          {steps.length} step{steps.length === 1 ? "" : "s"} — {doneCount} done
          {runningCount > 0 ? `, ${runningCount} running` : ""}
          {failedCount > 0 ? `, ${failedCount} failed` : ""}
          <button
            type="button"
            className={s.inlineLink}
            onClick={() => setExpanded(true)}
          >
            Show all
          </button>
        </p>
      )}
    </section>
  );
}