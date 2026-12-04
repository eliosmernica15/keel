"use client";

import React from "react";
import { EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";

// Honest empty state: this bridge build does not expose the endpoints this
// panel previously attempted to call. No fake data or inert controls.
function Unavailable({ title, detail }: { title: string; detail: string }) {
  return <EmptyState icon={<Icon name="info" />} title={title} description={detail} />;
}
export function ThemePanel() { return <Unavailable title="T he me" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function TypographyPanel() { return <Unavailable title="T yp og ra ph y" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function MotionPanel() { return <Unavailable title="M ot io n" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function DensityPanel() { return <Unavailable title="D en si ty" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ContrastPanel() { return <Unavailable title="C on tr as t" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ScreenReaderPanel() { return <Unavailable title="S cr ee nR ea de r" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

export function ShortcutsPanel() { return <Unavailable title="S ho rt cu ts" detail="Not available in this build: the local bridge does not expose the required endpoint. No status or data is shown." />; }

