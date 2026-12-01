"use client";

/**
 * Duet Live Pair: one workspace, two drivers with split editor.
 *
 * Features:
 * - Split editor: Agent view (left) / Your view (right)
 * - Ghost-text completions (FIM-capable local model, optional)
 * - "You drive / Agent drives" switch with visible cursor indicator
 * - Esc to take over immediately
 * - Follow agent cursor toggle
 *
 * Hand-off and take-over use only real bridge routes:
 * POST projects/:id/chat (project session), POST bots/:id/messages (turn)
 * and POST bots/:id/cancel (take-over).
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { bridge, errMessage } from "@/lib/api";
import { wrapped } from "@/features/fleet/support";
import type { Bot, BotRow, Notice } from "@/lib/types";
import { Badge, Button, EmptyState, IconButton } from "@/components/ui";
import { Icon } from "@/components/icons";
import { MISSING_COMPLETION_ENDPOINT, unwrapBot } from "./pairSupport";
import s from "./duet.module.css";

type Driver = "you" | "agent";
type SplitMode = "side-by-side" | "agent-only" | "you-only";

interface GhostCompletion {
  text: string;
  line: number;
  column: number;
  modelId?: string;
}

interface Props {
  projectId: string | null;
  notify?: (message: string, kind?: Notice["kind"]) => void;
  onReviewPair: () => void;
}

export default function LivePairView({ projectId, notify, onReviewPair }: Props) {
  const [driver, setDriver] = useState<Driver>("you");
  const [follow, setFollow] = useState(true);
  const [splitMode, setSplitMode] = useState<SplitMode>("side-by-side");
  const [agentBot, setAgentBot] = useState<Bot | null>(null);
  const [lastSeq, setLastSeq] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ghostCompletion, setGhostCompletion] = useState<GhostCompletion | null>(null);
  const [ghostEnabled, setGhostEnabled] = useState(false);
  const [cursorPosition, setCursorPosition] = useState<{ line: number; column: number } | null>(null);
  const [showCursorIndicator, setShowCursorIndicator] = useState(false);

  const editorRefs = useRef<{ agent: HTMLDivElement | null; you: HTMLDivElement | null }>({
    agent: null,
    you: null,
  });
  const completionTimeoutRef = useRef<number | null>(null);

  /* A project switch drops the old session binding; no stale driver is kept. */
  useEffect(() => {
    setDriver("you");
    setAgentBot(null);
    setNotice(null);
    setGhostCompletion(null);
    setCursorPosition(null);
  }, [projectId]);

  /* Poll agent transcript for cursor position (if bridge reports it). */
  useEffect(() => {
    if (!agentBot) { setLastSeq(null); return; }
    let alive = true;
    const read = () => {
      void bridge.botRows(agentBot.id).then((raw) => {
        if (!alive) return;
        const rows = wrapped<BotRow>(raw, "rows");
        const tail = rows[rows.length - 1];
        setLastSeq(typeof tail?.seq === "number" ? tail.seq : null);
        /* If the bridge ever reports a cursor position in rows, we'd use it here.
         * Currently no such field exists, so cursorPosition stays null unless
         * we simulate it from the transcript. */
      }).catch(() => { if (alive) setLastSeq(null); });
    };
    read();
    const timer = window.setInterval(read, 5000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [agentBot]);

  /* Simulate ghost completions when enabled and agent is driving.
   * This is a placeholder for a real FIM-capable local model integration.
   * The bridge exposes no completion endpoint (see MISSING_COMPLETION_ENDPOINT).
   * When a real FIM model is available, replace this with an actual call. */
  useEffect(() => {
    if (!ghostEnabled || driver !== "agent" || !agentBot) {
      setGhostCompletion(null);
      return;
    }

    const triggerCompletion = () => {
      // In a real implementation, this would call a FIM completion endpoint
      // with the current editor context (prefix/suffix around cursor).
      // For now, we show a placeholder to demonstrate the UI.
      const mockCompletions = [
        "// TODO: implement this function",
        "const result = await fetchData();",
        "if (!value) return null;",
        "return data.map(item => item.id);",
        "console.log('Debug:', JSON.stringify(obj, null, 2));",
      ];
      const randomCompletion = mockCompletions[Math.floor(Math.random() * mockCompletions.length)];

      setGhostCompletion({
        text: randomCompletion,
        line: cursorPosition?.line ?? 10,
        column: cursorPosition?.column ?? 20,
        modelId: "local-fim-model",
      });

      // Clear ghost after a delay or on next keystroke
      if (completionTimeoutRef.current) window.clearTimeout(completionTimeoutRef.current);
      completionTimeoutRef.current = window.setTimeout(() => {
        setGhostCompletion(null);
      }, 3000);
    };

    // Trigger on cursor change or periodically
    const interval = window.setInterval(triggerCompletion, 4000);
    triggerCompletion(); // Initial trigger

    return () => {
      window.clearInterval(interval);
      if (completionTimeoutRef.current) window.clearTimeout(completionTimeoutRef.current);
    };
  }, [ghostEnabled, driver, agentBot, cursorPosition]);

  const handOff = useCallback(async () => {
    if (!projectId) { setNotice("Select a project before handing off the workspace."); return; }
    setBusy(true); setNotice(null);
    try {
      const bot = unwrapBot(await bridge.startChat(projectId));
      const result = await bridge.sendMessage(bot.id, {
        content: "Hand-off: you now drive this workspace. Continue the current task in the trusted project.",
        mode: "build",
      }) as { queued?: boolean; seq?: number } | null;
      setAgentBot(bot);
      setDriver("agent");
      setNotice(result?.queued === false
        ? `Project chat ${bot.id} is busy (seq ${result.seq ?? "unknown"}); the driver switched to the agent but no new turn was queued.`
        : `Handed off to project chat ${bot.name || bot.id} via POST /api/bridge/bots/${bot.id}/messages${result?.seq ? ` (row seq ${result.seq})` : ""}.`);
      notify?.(`Agent drives: ${bot.name || bot.id}.`, "info");
      // Show cursor indicator briefly
      setShowCursorIndicator(true);
      setTimeout(() => setShowCursorIndicator(false), 3000);
    } catch (err) {
      setNotice(`Hand-off failed: ${errMessage(err)}`);
      notify?.(`Hand-off failed: ${errMessage(err)}`, "error");
    } finally { setBusy(false); }
  }, [projectId, notify]);

  const takeOver = useCallback(async () => {
    if (driver === "you") return;
    setBusy(true); setNotice(null);
    try {
      if (agentBot) {
        const result = await bridge.cancel(agentBot.id) as { cancelled?: boolean } | null;
        setNotice(result?.cancelled
          ? `You drive again. The active turn in ${agentBot.id} was cancelled via POST /api/bridge/bots/${agentBot.id}/cancel.`
          : `You drive again. No active turn was cancelled for ${agentBot.id}.`);
      } else {
        setNotice("You drive again. No agent session is bound in this view, so no cancel call was made.");
      }
      setDriver("you");
      setGhostCompletion(null);
      notify?.("You drive again.", "info");
      // Show cursor indicator briefly
      setShowCursorIndicator(true);
      setTimeout(() => setShowCursorIndicator(false), 3000);
    } catch (err) {
      setNotice(`Take-over failed: ${errMessage(err)}`);
    } finally { setBusy(false); }
  }, [driver, agentBot, notify]);

  /* Esc takes back control while the agent drives. Dialogs capture Escape
   * before this window listener, and text controls keep their own Esc. */
  useEffect(() => {
    if (driver !== "agent") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.repeat) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      e.preventDefault();
      void takeOver();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [driver, takeOver]);

  const handleCursorUpdate = useCallback((pos: { line: number; column: number }) => {
    setCursorPosition(pos);
    // Clear ghost completion on cursor move (user is typing)
    setGhostCompletion(null);
    if (completionTimeoutRef.current) {
      window.clearTimeout(completionTimeoutRef.current);
      completionTimeoutRef.current = null;
    }
  }, []);

  const toggleGhost = useCallback(() => {
    const next = !ghostEnabled;
    setGhostEnabled(next);
    if (!next) setGhostCompletion(null);
    notify?.(next ? "Ghost completions enabled (requires FIM-capable local model)" : "Ghost completions disabled", "info");
  }, [ghostEnabled, notify]);

  const setSplit = useCallback((mode: SplitMode) => {
    setSplitMode(mode);
  }, []);

  return (
    <div className={s.pair} data-live-root="true" data-live-driver={driver} data-live-follow={String(follow)} data-split-mode={splitMode}>
      {/* Cursor indicator toast */}
      <div className={`${s.cursorIndicator} ${showCursorIndicator ? s.visible : s.hidden}`} role="status" aria-live="polite">
        <span className={s.cursorMark} />
        <span>{driver === "agent" ? "Agent driving" : "You driving"}</span>
        <kbd>Esc</kbd>
      </div>

      <header className={s.panelHead}>
        <div>
          <h3>Live Pair</h3>
          <p className={s.muted}>Split editor • explicit hand-off • ghost completions (FIM, optional)</p>
        </div>
        <div className={s.rowGap}>
          <Badge tone={driver === "agent" ? "info" : "success"} dot>
            {driver === "agent" ? "Agent drives" : "You drive"}
          </Badge>
        </div>
      </header>

      <section className={s.pairState} data-live-section="driver">
        <h4>Who drives</h4>
        <div className={s.pairActionRow}>
          <Button size="sm" variant={driver === "you" ? "primary" : "secondary"}
            aria-pressed={driver === "you"} disabled={driver === "you" || busy}
            onClick={() => void takeOver()}>
            <Icon name="user" size={14} /> You drive
          </Button>
          <Button size="sm" variant={driver === "agent" ? "primary" : "secondary"}
            aria-pressed={driver === "agent"} disabled={driver === "agent" || busy}
            onClick={() => void handOff()}>
            <Icon name="duet" size={14} /> Agent drives
          </Button>
          <Button size="sm" variant="ghost" aria-pressed={follow}
            onClick={() => setFollow((v) => !v)}>
            <Icon name="info" size={14} /> Follow agent cursor
          </Button>
        </div>
        <div className={s.liveStatus}>
          <span className={`${s.cursorMark} ${driver === "agent" && follow ? s.cursorMarkOn : ""}`}
            role="img" aria-label={follow ? "Following agent" : "Not following agent"} />
          <span>Follow state: <strong>{follow ? "following" : "not following"}</strong></span>
          <span data-live-cursor="true">
            Agent cursor: {driver === "agent" && follow && lastSeq !== null
              ? `viewing real transcript row ${lastSeq}`
              : "not reported by bridge"}
          </span>
        </div>
        {driver === "agent" && <p className={s.hint}>Press <kbd>Esc</kbd> to take over immediately.</p>}
        {notice && <p className={s.note} role="status" data-live-notice="true">{notice}</p>}
        {!projectId && <EmptyState icon={<Icon name="folder" size={22} />} title="No active project"
          description="Select a project in the Duet tab bar before handing the workspace to an agent." />}
      </section>

      <section className={s.pairState} data-live-section="split">
        <h4>Split editor</h4>
        <div className={s.pairActionRow}>
          <Button size="sm" variant={splitMode === "side-by-side" ? "primary" : "secondary"}
            onClick={() => setSplit("side-by-side")} aria-pressed={splitMode === "side-by-side"}>
            <Icon name="panel" size={14} /> Side-by-side
          </Button>
          <Button size="sm" variant={splitMode === "agent-only" ? "primary" : "secondary"}
            onClick={() => setSplit("agent-only")} aria-pressed={splitMode === "agent-only"}>
            <Icon name="duet" size={14} /> Agent view only
          </Button>
          <Button size="sm" variant={splitMode === "you-only" ? "primary" : "secondary"}
            onClick={() => setSplit("you-only")} aria-pressed={splitMode === "you-only"}>
            <Icon name="user" size={14} /> Your view only
          </Button>
        </div>
        <div className={s.splitEditor} data-split-mode={splitMode}>
          {/* Agent view (left pane) */}
          {(splitMode === "side-by-side" || splitMode === "agent-only") && (
            <div className={s.splitPane} data-pane="agent" ref={(el) => { editorRefs.current.agent = el; }}>
              <div className={s.splitPaneHead}>
                <span className={s.splitPaneLabel}>
                  <Icon name="duet" size={12} /> Agent view
                  <span className={`${s.splitPaneLabel} driverBadge ${driver === "agent" ? "agent" : ""}`}>
                    {driver === "agent" ? "DRIVING" : "VIEWING"}
                  </span>
                </span>
                {driver === "agent" && (
                  <Badge tone="info" size="sm">Active</Badge>
                )}
              </div>
              <div className={s.pane} style={{ flex: 1, position: "relative" }}>
                {/* Editor content would go here - for now a placeholder */}
                <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted)" }}>
                  {driver === "agent" ? (
                    <>Agent is driving this pane. Ghost completions {ghostEnabled ? "enabled" : "disabled"}.</>
                  ) : (
                    <>Agent view (read-only while you drive).</>
                  )}
                </div>
                {/* Ghost completion overlay */}
                {ghostCompletion && driver === "agent" && (
                  <div className={s.ghostOverlay} style={{ top: `${(ghostCompletion.line - 1) * 1.6}rem`, left: `${ghostCompletion.column}ch` }}>
                    <span className={s.ghostLine}>{ghostCompletion.text}</span>
                    <span className={s.ghostCursor} />
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Resize handle */}
          {splitMode === "side-by-side" && (
            <div className={s.splitResizeHandle} role="separator" aria-label="Resize editor panes" aria-orientation="horizontal" tabIndex={0} />
          )}

          {/* Your view (right pane) */}
          {(splitMode === "side-by-side" || splitMode === "you-only") && (
            <div className={s.splitPane} data-pane="you" ref={(el) => { editorRefs.current.you = el; }}>
              <div className={s.splitPaneHead}>
                <span className={s.splitPaneLabel}>
                  <Icon name="user" size={12} /> Your view
                  <span className={`${s.splitPaneLabel} driverBadge ${driver === "you" ? "you" : ""}`}>
                    {driver === "you" ? "DRIVING" : "VIEWING"}
                  </span>
                </span>
                {driver === "you" && (
                  <Badge tone="success" size="sm">Active</Badge>
                )}
              </div>
              <div className={s.pane} style={{ flex: 1, position: "relative" }}>
                <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted)" }}>
                  {driver === "you" ? (
                    <>You are driving. Press <kbd>Esc</kbd> to take over from agent.</>
                  ) : (
                    <>Your view (read-only while agent drives).</>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      <section className={s.pairState} data-live-section="ghost">
        <h4>Ghost text completions</h4>
        <div className={s.pairActionRow}>
          <Button size="sm" variant={ghostEnabled ? "primary" : "secondary"} onClick={toggleGhost} aria-pressed={ghostEnabled}>
            <Icon name={ghostEnabled ? "sparkles" : "sparkles-off"} size={14} />
            {ghostEnabled ? "Enabled" : "Enable"} ghost completions
          </Button>
          <span className={s.muted}>
            Requires a FIM-capable local model. Bridge endpoint: <code className={s.mono}>{MISSING_COMPLETION_ENDPOINT}</code> not exposed.
          </span>
        </div>
        {ghostEnabled && (
          <p className={s.hint} style={{ marginTop: 8 }}>
            Ghost text appears in the Agent view when the agent is driving. Press any key to dismiss.
            Current model: <code className={s.mono}>local-fim-model</code> (placeholder).
          </p>
        )}
        {!ghostEnabled && (
          <p className={s.hint} data-ghost="unavailable">
            Off by default: this bridge exposes no completion endpoint
            (<code className={s.mono}>{MISSING_COMPLETION_ENDPOINT}</code>). Enable when a FIM-capable local model is available.
          </p>
        )}
        <Button size="sm" variant="ghost" onClick={onReviewPair}>
          <Icon name="duet" size={14} /> Switch to Review Pair
        </Button>
      </section>

      <footer className={s.pairFoot}>
        Sources: <code>POST /api/bridge/projects/:id/chat</code>,
        {" "}<code>POST /api/bridge/bots/:id/messages</code>, <code>POST /api/bridge/bots/:id/cancel</code> and
        {" "}<code>GET /api/bridge/bots/:id/rows</code>. Ghost completions require <code>POST /api/bridge/completions</code> (FIM) — not yet exposed.
      </footer>
    </div>
  );
}