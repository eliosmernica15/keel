"use client";

import React, { useCallback, useMemo, useState } from "react";
import { Tabs } from "@/components/ui";
import { Icon } from "@/components/icons";
import ReviewPanel from "./ReviewPanel";
import TerminalPanel from "./TerminalPanel";
import ContextPanel from "./ContextPanel";
import EnvironmentPanel from "./EnvironmentPanel";
import PlanPanel from "./PlanPanel";
import s from "./RightDock.module.css";

type RightDockTab = "review" | "terminal" | "context" | "environment" | "plan";

interface RightDockProps {
  projectId: string | null;
  project: any;
  trusted: boolean;
  activeTab: RightDockTab;
  onTabChange: (tab: RightDockTab) => void;
  narrow: boolean;
}

const DOCK_TABS: Array<{ value: RightDockTab; label: string; icon: React.ReactNode }> = [
  { value: "review", label: "Review", icon: <Icon name="tasks" size={14} /> },
  { value: "terminal", label: "Terminal", icon: <Icon name="terminal" size={14} /> },
  { value: "context", label: "Context", icon: <Icon name="info" size={14} /> },
  { value: "environment", label: "Environment", icon: <Icon name="settings" size={14} /> },
  { value: "plan", label: "Plan", icon: <Icon name="list" size={14} /> },
];

export default function RightDock({
  projectId,
  project,
  trusted,
  activeTab,
  onTabChange,
  narrow,
}: RightDockProps) {
  return (
    <aside className={`${s.dock} ${narrow ? s.drawer : ""}`} aria-label="Code context panels">
      <div className={s.tabs}>
        <Tabs tabs={DOCK_TABS} value={activeTab} onChange={onTabChange} label="Context panels" />
      </div>
      <div className={s.body}>
        {!projectId ? (
          <div className={s.emptyState}>
            <Icon name="panel" size={24} />
            <h3>No project selected</h3>
            <p>Add a trusted project to see review, terminal and environment details.</p>
          </div>
        ) : !trusted ? (
          <div className={s.emptyState}>
            <Icon name="shield" size={24} />
            <h3>Trust required</h3>
            <p>Review and terminal access stay disabled until you trust this folder.</p>
          </div>
        ) : activeTab === "review" ? (
          <ReviewPanel projectId={projectId as string} />
        ) : activeTab === "terminal" ? (
          <TerminalPanel projectId={projectId as string} cwd={project?.path} />
        ) : activeTab === "context" ? (
          <ContextPanel project={project} />
        ) : activeTab === "environment" ? (
          <EnvironmentPanel project={project} projectId={projectId} />
        ) : (
          <PlanPanel projectId={projectId as string} />
        )}
      </div>
    </aside>
  );
}