"use client";

import React from "react";
import { EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";

// Honest empty state: this bridge build does not expose the endpoints this
// panel previously attempted to call. No fake data or inert controls.
function Unavailable({ title, detail }: { title: string; detail: string }) {
  return <EmptyState icon={<Icon name="info" />} title={title} description={detail} />;
}
export function PermissionModePanel() { return <Unavailable title="P er mi ss io nM od e" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function AllowDenyRulesPanel() { return <Unavailable title="A ll ow De ny Ru le s" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function FolderTrustPanel() { return <Unavailable title="F ol de rT ru st" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function NetworkEgressPanel() { return <Unavailable title="N et wo rk Eg re ss" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ScreenSharePanel() { return <Unavailable title="S cr ee nS ha re" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function AuditHistoryPanel() { return <Unavailable title="A ud it Hi st or y" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

