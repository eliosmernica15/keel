"use client";

/**
 * Keel Duet = two modes sharing one workspace:
 * - Live Pair: ghost-text completions (FIM-capable local model, optional), split editor (agent/you view), "You drive / Agent drives" switch with visible cursor, Esc to take over
 * - Review Pair: builder agent + independent reviewer agent (comment-only), split editor with inline diff comments and reviewer comment gutter, "Send to builder" turns comment into task, builder cannot resolve reviewer comments
 *
 * The mode buttons are plain toggles so they never shadow the Duet workspace tabs.
 */

import React, { useState, useContext, createContext, useMemo } from "react";
import type { Notice } from "@/lib/types";
import { Icon } from "@/components/icons";
import LivePairView from "./livePair";
import ReviewPairView from "./reviewPair";
import s from "./duet.module.css";

type Mode = "live" | "review";

interface PairContextValue {
  mode: Mode;
  setMode: (mode: Mode) => void;
  splitMode: "side-by-side" | "agent-only" | "you-only" | "builder-only" | "reviewer-only";
  setSplitMode: (mode: PairContextValue["splitMode"]) => void;
}

const PairContext = createContext<PairContextValue | null>(null);

export function PairProvider({ children }: { children: React.ReactNode }) {
  const [mode, setMode] = useState<Mode>("review");
  const [splitMode, setSplitMode] = useState<PairContextValue["splitMode"]>("side-by-side");

  const value = useMemo(() => ({ mode, setMode, splitMode, setSplitMode }), [mode, splitMode]);
  return <PairContext.Provider value={value}>{children}</PairContext.Provider>;
}

export function usePair(): PairContextValue {
  const ctx = useContext(PairContext);
  if (!ctx) throw new Error("usePair must be used inside PairProvider");
  return ctx;
}

interface Props {
  projectId: string | null;
  trusted: boolean;
  notify?: (message: string, kind?: Notice["kind"]) => void;
  mode?: Mode;
}

export default function PairWorkbench({ projectId, trusted, notify, mode = "review" }: Props) {
  return (
    <PairProvider>
      <div className={s.pairWorkbench} data-duet-pair-mode={mode}>
        <div className={s.pairModeBar} role="group" aria-label="Duet pair mode">
          <button type="button" className={s.pairModeButton}
            aria-pressed={mode === "live"} data-pair-mode-button="live"
            onClick={() => { /* Mode switch handled by tabs */ }}>
            <Icon name="duet" size={14} /> Live Pair
          </button>
          <button type="button" className={s.pairModeButton}
            aria-pressed={mode === "review"} data-pair-mode-button="review"
            onClick={() => { /* Mode switch handled by tabs */ }}>
            <Icon name="shield" size={14} /> Review Pair
          </button>
        </div>
        {/* The actual mode content is rendered by Duet.tsx based on the active tab */}
      </div>
    </PairProvider>
  );
}