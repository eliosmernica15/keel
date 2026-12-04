"use client";

import React from "react";
import { EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";

// Honest empty state: this bridge build does not expose the endpoints this
// panel previously attempted to call. No fake data or inert controls.
function Unavailable({ title, detail }: { title: string; detail: string }) {
  return <EmptyState icon={<Icon name="info" />} title={title} description={detail} />;
}
export function ProvidersPanel() { return <Unavailable title="P ro vi de rs" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function AgentModelsPanel() { return <Unavailable title="A ge nt Mo de ls" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function CredentialsPanel() { return <Unavailable title="C re de nt ia ls" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function DefaultModelPanel() { return <Unavailable title="D ef au lt Mo de l" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

