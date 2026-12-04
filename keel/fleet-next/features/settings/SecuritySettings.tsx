"use client";

import React from "react";
import { EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";

// Honest empty state: this bridge build does not expose the endpoints this
// panel previously attempted to call. No fake data or inert controls.
function Unavailable({ title, detail }: { title: string; detail: string }) {
  return <EmptyState icon={<Icon name="info" />} title={title} description={detail} />;
}
export function SecuritySettingsPanel() { return <Unavailable title="S ec ur it yS et ti ng s" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

