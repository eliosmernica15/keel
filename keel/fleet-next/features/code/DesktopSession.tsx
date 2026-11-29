"use client";

// The reference Code landing view: a terminal-style composer with honest
// controls. Actions reuse the Code surface's existing bridge commands; where
// the bridge has no concept (worktrees) the control explains itself instead
// of pretending to switch context.

import React, { useEffect, useState } from "react";
import { bridge, errMessage } from "@/lib/api";
import { useApp } from "@/lib/state";
import type { Project } from "@/lib/types";
import { Icon } from "@/components/icons";
import { Button, Dialog } from "@/components/ui";
import { COMPOSER_MODES, type ComposerMode } from "@/features/cowork/Composer";
import s from "./desktopSession.module.css";

export interface DesktopSessionProps {
  project: Project | null;
  onAddProject: () => void;
  onOpenTerminal: () => void;
}

export default function DesktopSession({ project, onAddProject, onOpenTerminal }: DesktopSessionProps) {
  const { notify } = useApp();
  const [text, setText] = useState("");
  const [mode, setMode] = useState<ComposerMode>("build");
  const [worktreeNote, setWorktreeNote] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem("keel-mode");
      if (raw && COMPOSER_MODES.some((m) => m.value === raw)) setMode(raw as ComposerMode);
    } catch { /* storage disabled */ }
  }, []);

  useEffect(() => {
    const onOpen = () => onOpenTerminal();
    window.addEventListener("keel:open-terminal", onOpen);
    return () => window.removeEventListener("keel:open-terminal", onOpen);
  }, [onOpenTerminal]);

  const changeMode = (value: ComposerMode) => {
    setMode(value);
    try { localStorage.setItem("keel-mode", value); } catch { /* ignore */ }
  };

  const submit = async () => {
    if (!text.trim()) { notify("Describe a task first.", "info"); return; }
    if (!project) { onAddProject(); return; }
    setBusy(true);
    try {
      const result = await bridge.startChat(project.id) as { bot?: { name?: string; id?: string } } | null;
      const name = result?.bot?.name ?? result?.bot?.id;
      notify(name ? `Project chat is ready: ${name}. Describe the task in Cowork.` : "Project chat is ready.", "success");
    } catch (err) { notify(errMessage(err), "error"); }
    finally { setBusy(false); }
  };

  return (
    <div className={s.wrap}>
      <div className={s.session}>
        <div className={s.lead}>
          <Icon name="code" size={26} />
          <h2>New session</h2>
          <p>Start a project chat, or open the guarded terminal for this workspace.</p>
        </div>
        <div className={s.composer}>
          <input
            aria-label="Describe a code task"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }}
            placeholder="Describe a task or ask a question"
          />
          <Button variant="primary" size="sm" loading={busy} onClick={() => void submit()} aria-label="Start code session">
            <Icon name="send" size={14} />
          </Button>
        </div>
        <div className={s.opts}>
          <span><Icon name="shield" size={14} /> This computer</span>
          <span><Icon name="folder" size={14} /> {project ? (project.name ?? project.path ?? project.id) : "No project selected"}</span>
          <button type="button" className={s.optBtn} onClick={() => setWorktreeNote(true)}><Icon name="code" size={14} /> Worktree</button>
          <label>
            <Icon name="terminal" size={14} />
            <select aria-label="Permission mode" value={mode} onChange={(e) => changeMode(e.target.value as ComposerMode)}>
              {COMPOSER_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </label>
          <button type="button" className={s.optBtn} onClick={onOpenTerminal}><Icon name="terminal" size={14} /> Terminal</button>
        </div>
      </div>
      <Dialog open={worktreeNote} onClose={() => setWorktreeNote(false)} title="Worktrees">
        <p className={s.note}>This bridge build does not expose a worktree endpoint. Keel will not claim a worktree is active.</p>
        <p className={s.note}>Keep work in the trusted project folder, or add a separate project for a second checkout.</p>
      </Dialog>
    </div>
  );
}
