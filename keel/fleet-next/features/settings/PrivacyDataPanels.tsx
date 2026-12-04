"use client";

import React from "react";
import { EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";

// Honest empty state: this bridge build does not expose the endpoints this
// panel previously attempted to call. No fake data or inert controls.
function Unavailable({ title, detail }: { title: string; detail: string }) {
  return <EmptyState icon={<Icon name="info" />} title={title} description={detail} />;
}
export function TranscriptStoragePanel() { return <Unavailable title="T ra ns cr ip tS to ra ge" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function RetentionPanel() { return <Unavailable title="R et en ti on" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ExportImportPanel() { return <Unavailable title="E xp or tI mp or t" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function BackupsPanel() { return <Unavailable title="B ac ku ps" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function StorageUsagePanel() { return <Unavailable title="S to ra ge Us ag e" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function CleanupPanel() { return <Unavailable title="C le an up" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

