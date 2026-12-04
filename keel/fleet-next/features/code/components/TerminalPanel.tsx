"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { bridge, errMessage } from "@/lib/api";
import { Badge, Button, IconButton, TextField } from "@/components/ui";
import { Icon } from "@/components/icons";
import s from "./TerminalPanel.module.css";

interface TerminalPanelProps {
  projectId: string;
  cwd?: string | null;
}

interface TerminalSession {
  id: string;
  handle: string;
  command: string;
  cwd: string | null;
  running: boolean;
  exitCode: number | null;
  output: string;
  error: string | null;
  truncated: boolean;
}

export default function TerminalPanel({ projectId, cwd }: TerminalPanelProps) {
  const [sessions, setSessions] = useState<TerminalSession[]>([]);
  const [command, setCommand] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const outRef = useRef<HTMLDivElement>(null);

  const runningKey = sessions.filter((x) => x.running).map((x) => x.handle).join(",");

  useEffect(() => {
    if (!runningKey) return;
    const handles = runningKey.split(",");
    let alive = true;
    const tick = async () => {
      const results = await Promise.allSettled(handles.map(async (handle) => ({ handle, data: await bridge.shellOutput(handle) })));
      if (!alive) return;
      setSessions((prev) => prev.map((sess) => {
        if (!sess.running) return sess;
        const found = results.find((r) => r.status === "fulfilled" && r.value.handle === sess.handle);
        if (!found || found.status === "rejected") {
          return { ...sess, running: false, error: found?.status === "rejected" ? errMessage(found.reason) : "Output unavailable" };
        }
        const d = found.value.data as any;
        if (typeof d.error === "string" && !d.output) {
          return { ...sess, running: false, error: d.error };
        }
        return {
          ...sess,
          output: typeof d.output === "string" ? d.output : sess.output,
          running: d.running === true,
          exitCode: typeof d.exit_code === "number" ? d.exit_code : null,
          truncated: d.truncated === true,
          error: typeof d.error === "string" ? d.error : null,
        };
      }));
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 1200);
    return () => { alive = false; window.clearInterval(timer); };
  }, [runningKey]);

  useEffect(() => { outRef.current?.scrollTo({ top: outRef.current.scrollHeight }); }, [sessions, activeSessionId]);

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = command.trim();
    if (!cmd || starting) return;
    setStarting(true); setError(null);
    try {
      const res = await bridge.terminalExec(projectId, cmd);
      const handle = String(res?.handle ?? res?.id ?? "");
      if (!handle) throw new Error("The bridge did not return a shell handle.");
      const newSession: TerminalSession = {
        id: `term-${Date.now()}`,
        handle,
        command: cmd,
        cwd: typeof res?.cwd === "string" ? res.cwd : (cwd ?? null),
        running: res?.running !== false,
        exitCode: null,
        output: "",
        error: null,
        truncated: false,
      };
      setSessions((prev) => [...prev, newSession]);
      setActiveSessionId(newSession.id);
      setCommand("");
    } catch (err) {
      setError(errMessage(err));
    } finally { setStarting(false); }
  };

  const clearFinished = async () => {
    try {
      await bridge.clearFinishedShells();
      setSessions((prev) => prev.filter((x) => x.running));
      setActiveSessionId(null);
    } catch (err) { setError(errMessage(err)); }
  };

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); }
    catch { setError("Clipboard access was denied by the browser."); }
  };

  const stop = async (sess: TerminalSession) => {
    setError(null);
    try {
      await bridge.killShell(sess.handle);
      setSessions((prev) => prev.map((x) => x.handle === sess.handle
        ? { ...x, output: `${x.output}${x.output ? "\n" : ""}[Keel] Stop requested…` }
        : x));
      const res = await bridge.shellOutput(sess.handle) as any;
      setSessions((prev) => prev.map((x) => x.handle === sess.handle ? {
        ...x,
        running: res?.running === true,
        exitCode: typeof res?.exit_code === "number" ? res.exit_code : x.exitCode,
        output: typeof res?.output === "string" ? res.output : x.output,
        error: typeof res?.error === "string" ? res.error : null,
      } : x));
    } catch (err) {
      setError(errMessage(err));
    }
  };

  const closeSession = (id: string) => {
    setSessions((prev) => prev.filter((x) => x.id !== id));
    if (activeSessionId === id) setActiveSessionId(prev => sessions.find((s) => s.id !== id)?.id ?? null);
  };

  return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Terminal</h3>
          <p className={s.muted}>Working directory: <code className={s.mono}>{String(cwd ?? "not reported")}</code></p>
        </div>
        <div className={s.headerActions}>
          <Badge tone={sessions.some((x) => x.running) ? "warning" : "neutral"} dot>
            {sessions.some((x) => x.running) ? "Process running" : "Idle"}
          </Badge>
          <Button size="sm" variant="ghost" onClick={clearFinished}>
            <Icon name="trash" size={14} /> Clear finished
          </Button>
        </div>
      </div>

      <p className={s.note}>Commands run in the trusted project folder through Keel's guarded shell runner. The bridge permission system can refuse a command; the refusal is shown here verbatim and is never bypassed.</p>
      {error && <p className={s.error} role="alert">{error}</p>}

      <form className={s.form} onSubmit={run}>
        <label htmlFor={`term-input-${projectId}`} className="sr-only">Shell command</label>
        <span className={s.prompt} aria-hidden="true">$</span>
        <input
          id={`term-input-${projectId}`}
          className={s.input}
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder="Run a command in this project…"
          autoComplete="off"
          spellCheck={false}
          disabled={starting}
        />
        <Button size="sm" variant="primary" type="submit" loading={starting} disabled={!command.trim()}>
          <Icon name="play" size={14} /> Run
        </Button>
      </form>

      <div className={s.tabs} role="tablist" aria-label="Terminal sessions">
        {sessions.map((sess) => (
          <button
            key={sess.id}
            type="button"
            role="tab"
            aria-selected={activeSessionId === sess.id}
            className={`${s.tab} ${activeSessionId === sess.id ? s.tabActive : ""}`}
            onClick={() => setActiveSessionId(sess.id)}
          >
            <Icon name="terminal" size={13} />
            <span>{sess.command}</span>
            <IconButton label="Close" className={s.tabClose} onClick={(e) => { e.stopPropagation(); closeSession(sess.id); }}>
              <Icon name="close" size={12} />
            </IconButton>
          </button>
        ))}
        {sessions.length === 0 && (
          <span className={s.emptyTab}>No active sessions</span>
        )}
      </div>

      <div className={s.outputs} ref={outRef}>
        {!sessions.length ? (
          <div className={s.emptyState}>
            <Icon name="terminal" size={24} />
            <h4>No commands run yet</h4>
            <p>Output and exit codes appear here. Each command runs as a detached process tracked by its bridge handle.</p>
          </div>
        ) : (
          sessions.map((sess) => (
            <section key={sess.id} className={s.session} hidden={activeSessionId !== sess.id} aria-label={`Shell ${sess.handle}`}>
              <header className={s.sessionHead}>
                <code className={s.mono}>$ {sess.command}</code>
                <div className={s.sessionActions}>
                  <Badge tone={sess.running ? "warning" : sess.exitCode === 0 ? "success" : "danger"} dot>
                    {sess.running ? "running" : `exit ${String(sess.exitCode ?? "unknown")}`}
                  </Badge>
                  {sess.running && (
                    <Button size="sm" variant="ghost" onClick={() => stop(sess)}>
                      <Icon name="stop" size={14} /> Stop
                    </Button>
                  )}
                  <IconButton label="Copy output" onClick={() => copy(sess.output)}>
                    <Icon name="copy" size={14} />
                  </IconButton>
                </div>
              </header>
              {sess.cwd && <p className={s.muted}>cwd: <code className={s.mono}>{sess.cwd}</code></p>}
              {sess.error && <p className={s.error} role="alert">{sess.error}</p>}
              {sess.output ? <pre className={s.output}>{sess.output}</pre> : !sess.error && <p className={s.hint}>No output returned yet.</p>}
              {sess.truncated && <p className={s.hint}>Bridge output was truncated at its capture limit.</p>}
            </section>
          ))
        )}
      </div>
    </div>
  );
}