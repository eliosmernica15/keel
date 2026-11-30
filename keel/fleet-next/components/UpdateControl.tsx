"use client";

/* Top-bar update control. Present only in the Electron shell, where the
   preload exposes window.keelUpdater. The main process owns all downloading,
   hashing and signature verification; this component only reports status and
   sends the one-click install request. No link to any download page. */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import type {
  KeelUpdateInfo, KeelUpdateResult, KeelUpdateStatus,
} from "./keel-updater";

export interface UpdateControlProps {
  enabled: boolean;
  onError: (message: string) => void;
}

const BUSY_STATES = new Set(["checking", "downloading", "verifying", "installing"]);

function progressLabel(status: KeelUpdateStatus): string | null {
  switch (status.state) {
    case "checking": return "Checking for updates…";
    case "downloading":
      return typeof status.percent === "number"
        ? `Downloading ${status.percent}%…` : "Downloading…";
    case "verifying": return "Verifying update…";
    case "installing": return "Installing update…";
    case "done": return status.message || "Update complete";
    default: return null;
  }
}

export default function UpdateControl({ enabled, onError }: UpdateControlProps) {
  const [status, setStatus] = useState<KeelUpdateStatus>({ state: "idle" });
  const [info, setInfo] = useState<KeelUpdateInfo | null>(null);
  const mounted = useRef(true);
  const lastError = useRef("");

  useEffect(() => {
    mounted.current = true;
    if (!enabled || typeof window === "undefined" || !window.keelUpdater) return;
    const api = window.keelUpdater;
    const off = api.onStatus((next) => {
      if (!mounted.current) return;
      setStatus(next);
      if (next.state === "error" && next.message && next.message !== lastError.current) {
        lastError.current = next.message;
        onError(next.message);
      }
    });
    void api.getStatus().then((initial) => {
      if (!mounted.current) return;
      setStatus(initial);
      // A startup check can fail or race the renderer; retry once so the
      // button still appears when an update really is available.
      if (initial.state === "idle" && !initial.available) {
        void api.check().then((result) => {
          if (!mounted.current) return;
          setInfo(result);
          if (result.available) setStatus({ state: "available", ...result });
        }).catch(() => { /* the status event carries any error */ });
      }
    }).catch(() => { /* desktop bridge unavailable: render nothing */ });
    return () => { mounted.current = false; off(); };
  }, [enabled, onError]);

  const install = useCallback(async () => {
    if (!window.keelUpdater) return;
    try {
      const result: KeelUpdateResult = await window.keelUpdater.install();
      if (!result.ok && result.message && result.message !== lastError.current) {
        lastError.current = result.message;
        onError(result.message);
      }
    } catch {
      // Errors are reported through the status channel; never surface a raw
      // exception (it could contain a path or URL) in the renderer.
    }
  }, [onError]);

  if (!enabled || typeof window === "undefined" || !window.keelUpdater) return null;

  const busy = BUSY_STATES.has(status.state);
  const showButton = !busy && status.state !== "error" && status.state !== "done" &&
    (status.available === true || info?.available === true);
  const version = status.version || info?.version || "";
  const label = progressLabel(status);

  if (showButton) {
    return (
      <button
        type="button"
        className="keel-context-chip"
        style={{ cursor: "pointer", color: "var(--k-accent)", borderColor: "var(--k-line-strong)" }}
        aria-label={`Install update${version ? ` ${version}` : ""}`}
        title="Download and install the verified update"
        onClick={() => { void install(); }}
      >
        <Icon name="download" size={14} />
        <span>Update</span>
        {version && <span>{version}</span>}
      </button>
    );
  }

  if (busy || (status.state === "done" && label)) {
    return (
      <div className="keel-context-chip" role="status" aria-live="polite"
        title={status.message || label || ""}>
        <Icon name={status.state === "error" ? "warning" : "refresh"} size={14} />
        <span>{label}</span>
      </div>
    );
  }

  return null;
}
