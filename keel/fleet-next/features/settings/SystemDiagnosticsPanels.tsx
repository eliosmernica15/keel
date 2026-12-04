"use client";

import React from "react";
import { EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";

// Honest empty state: this bridge build does not expose the endpoints this
// panel previously attempted to call. No fake data or inert controls.
function Unavailable({ title, detail }: { title: string; detail: string }) {
  return <EmptyState icon={<Icon name="info" />} title={title} description={detail} />;
}
export function BridgePanel() { return <Unavailable title="B ri dg e" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function VersionPanel() { return <Unavailable title="V er si on" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function HealthPanel() { return <Unavailable title="H ea lt h" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ResourceBudgetsPanel() { return <Unavailable title="R es ou rc eB ud ge ts" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function LogsPanel() { return <Unavailable title="L og s" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function StartupStatePanel() { return <Unavailable title="S ta rt up St at e" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function DiagnosticExportPanel() { return <Unavailable title="D ia gn os ti cE xp or t" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

