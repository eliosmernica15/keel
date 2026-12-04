"use client";

import React from "react";
import { EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";

// Honest empty state: this bridge build does not expose the endpoints this
// panel previously attempted to call. No fake data or inert controls.
function Unavailable({ title, detail }: { title: string; detail: string }) {
  return <EmptyState icon={<Icon name="info" />} title={title} description={detail} />;
}
export function AgentFilesPanel() { return <Unavailable title="A ge nt Fi le s" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function PreviewsPanel() { return <Unavailable title="P re vi ew s" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function DownloadRecoverPanel() { return <Unavailable title="D ow nl oa dR ec ov er" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function LibrarySettingsPanel() { return <Unavailable title="L ib ra ry Se tt in gs" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

