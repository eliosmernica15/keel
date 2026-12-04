"use client";

import React from "react";
import { EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";

// Honest empty state: this bridge build does not expose the endpoints this
// panel previously attempted to call. No fake data or inert controls.
function Unavailable({ title, detail }: { title: string; detail: string }) {
  return <EmptyState icon={<Icon name="info" />} title={title} description={detail} />;
}
export function RecentWorkspacesPanel() { return <Unavailable title="R ec en tW or ks pa ce s" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function TrustedPathsPanel() { return <Unavailable title="T ru st ed Pa th s" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ProjectInstructionsPanel() { return <Unavailable title="P ro je ct In st ru ct io ns" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ExcludedFoldersPanel() { return <Unavailable title="E xc lu de dF ol de rs" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ProjectSettingsPanel() { return <Unavailable title="P ro je ct Se tt in gs" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

