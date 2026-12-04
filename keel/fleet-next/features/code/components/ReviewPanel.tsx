"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { Badge, Button, IconButton, SectionTitle } from "@/components/ui";
import { Icon } from "@/components/icons";
import s from "./ReviewPanel.module.css";

interface ReviewPanelProps {
  projectId: string;
}

interface FileChange {
  path: string;
  state: string;
  additions?: number;
  deletions?: number;
  staged?: boolean;
}

interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: Array<{ type: "context" | "add" | "del"; content: string; oldLine?: number; newLine?: number }>;
}

interface FileDiff {
  path: string;
  hunks: Hunk[];
}

function normalizeStatus(value: unknown): FileChange[] {
  const out: FileChange[] = [];
  if (Array.isArray(value)) {
    for (const v of value) {
      if (!v || typeof v !== "object") continue;
      const o = v as Record<string, unknown>;
      const p = String(o.path ?? o.file ?? "");
      if (!p) continue;
      out.push({
        path: p,
        state: String(o.state ?? o.status ?? "?"),
        additions: typeof o.additions === "number" ? o.additions : undefined,
        deletions: typeof o.deletions === "number" ? o.deletions : undefined,
        staged: o.staged === true,
      });
    }
    return out;
  }
  if (typeof value === "string") {
    for (const line of value.split(/\r?\n/)) {
      const m = line.match(/^([ \t]?[A-Za-z?!][A-Za-z?!]?)[ \t]+(.+)$/);
      if (!m) continue;
      out.push({ path: m[2].trim(), state: m[1].trim() });
    }
  }
  return out;
}

function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  const lines = diff.split("\n");
  let currentFile: FileDiff | null = null;
  let currentHunk: Hunk | null = null;

  for (const line of lines) {
    if (line.startsWith("diff --git")) {
      if (currentFile) files.push(currentFile);
      const match = line.match(/diff --git a\/(.+) b\/(.+)/);
      currentFile = { path: match ? match[1] : "", hunks: [] };
      currentHunk = null;
    } else if (line.startsWith("@@")) {
      if (currentFile && currentHunk) currentFile.hunks.push(currentHunk);
      const match = line.match(/@@ -(\d+),(\d+) \+(\d+),(\d+) @@/);
      currentHunk = {
        oldStart: match ? parseInt(match[1], 10) : 1,
        oldLines: match ? parseInt(match[2], 10) : 0,
        newStart: match ? parseInt(match[3], 10) : 1,
        newLines: match ? parseInt(match[4], 10) : 0,
        lines: [],
      };
    } else if (currentHunk) {
      if (line.startsWith("+")) {
        currentHunk.lines.push({ type: "add", content: line.slice(1), newLine: currentHunk.newStart + currentHunk.lines.length });
      } else if (line.startsWith("-")) {
        currentHunk.lines.push({ type: "del", content: line.slice(1), oldLine: currentHunk.oldStart + currentHunk.lines.length });
      } else if (line.startsWith(" ")) {
        currentHunk.lines.push({ type: "context", content: line.slice(1), oldLine: currentHunk.oldStart + currentHunk.lines.length, newLine: currentHunk.newStart + currentHunk.lines.length });
      }
    }
  }
  if (currentFile && currentHunk) currentFile.hunks.push(currentHunk);
  return files;
}

function textBlock(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((v) => String(v)).join("\n");
  if (value && typeof value === "object") return JSON.stringify(value, null, 2);
  return "";
}

export default function ReviewPanel({ projectId }: ReviewPanelProps) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bridgeDown, setBridgeDown] = useState(false);
  const [tick, setTick] = useState(0);
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(new Set());
  const [commitMessage, setCommitMessage] = useState("");
  const requestId = useRef(0);

  useEffect(() => {
    const id = ++requestId.current;
    let alive = true;
    const current = () => alive && id === requestId.current;
    setLoading(true); setError(null); setBridgeDown(false);
    bridge.review(projectId)
      .then((res) => { if (current()) setData(res); })
      .catch((err) => {
        if (!current()) return;
        setError(errMessage(err)); setBridgeDown(isBridgeUnavailable(err)); setData(null);
      })
      .finally(() => { if (current()) setLoading(false); });
    return () => { alive = false; };
  }, [projectId, tick]);

  const refresh = () => setTick((t) => t + 1);

  const reportedBranch = data && typeof (data as Record<string, unknown>).branch === "string"
    ? (data as Record<string, unknown>).branch as string : "";
  const raw = data as Record<string, unknown>;
  const isGit = raw.is_git === true || (raw.is_git === undefined && (Boolean(raw.status) || Boolean(raw.diff_stat)));
  const statusRows = normalizeStatus(raw.status);
  const diffStat = textBlock(raw.diff_stat ?? raw.diffstat);
  const diff = textBlock(raw.diff);
  const fileDiffs = diff ? parseDiff(diff) : [];

  const toggleFile = useCallback((path: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const handleHunkAction = useCallback(async (filePath: string, hunkIndex: number, action: "accept" | "reject") => {
    // In a real implementation, this would apply/revert the specific hunk
    // For now, we'll just show a notification
    alert(`Hunk ${action} not yet implemented. Would ${action} hunk ${hunkIndex} of ${filePath}`);
  }, []);

  if (loading) return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Review</h3>
          <p className={s.muted}>{reportedBranch ? `Branch: ${reportedBranch}` : "Branch not reported"}</p>
        </div>
        <div className={s.headerActions}>
          <Badge tone="info">Read-only</Badge>
          <IconButton label="Refresh" onClick={refresh}><Icon name="refresh" size={15} /></IconButton>
        </div>
      </div>
      <div className={s.centered}><span className="keel-spinner" /> Reading Git state…</div>
    </div>
  );

  if (bridgeDown) return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Review</h3>
          <p className={s.muted}>{reportedBranch ? `Branch: ${reportedBranch}` : "Branch not reported"}</p>
        </div>
        <div className={s.headerActions}>
          <Badge tone="info">Read-only</Badge>
          <IconButton label="Refresh" onClick={refresh}><Icon name="refresh" size={15} /></IconButton>
        </div>
      </div>
      <div className={s.errorState}>
        <Icon name="warning" size={26} />
        <h4>Bridge unavailable</h4>
        <p>{String(error ?? "The bridge could not be reached.")}</p>
        <Button variant="primary" onClick={refresh}>Retry</Button>
      </div>
    </div>
  );

  if (error) return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Review</h3>
          <p className={s.muted}>{reportedBranch ? `Branch: ${reportedBranch}` : "Branch not reported"}</p>
        </div>
        <div className={s.headerActions}>
          <Badge tone="info">Read-only</Badge>
          <IconButton label="Refresh" onClick={refresh}><Icon name="refresh" size={15} /></IconButton>
        </div>
      </div>
      <div className={s.errorState}>
        <Icon name="error" size={26} />
        <h4>Review failed</h4>
        <p>{error}</p>
        <Button onClick={refresh}>Retry</Button>
      </div>
    </div>
  );

  if (!data) return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Review</h3>
          <p className={s.muted}>{reportedBranch ? `Branch: ${reportedBranch}` : "Branch not reported"}</p>
        </div>
        <div className={s.headerActions}>
          <Badge tone="info">Read-only</Badge>
          <IconButton label="Refresh" onClick={refresh}><Icon name="refresh" size={15} /></IconButton>
        </div>
      </div>
      <div className={s.errorState}>
        <Icon name="info" size={26} />
        <h4>No review data</h4>
        <p>The bridge returned no review payload.</p>
        <Button size="sm" onClick={refresh}>Retry</Button>
      </div>
    </div>
  );

  if (!isGit) return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Review</h3>
          <p className={s.muted}>{reportedBranch ? `Branch: ${reportedBranch}` : "Branch not reported"}</p>
        </div>
        <div className={s.headerActions}>
          <Badge tone="info">Read-only</Badge>
          <IconButton label="Refresh" onClick={refresh}><Icon name="refresh" size={15} /></IconButton>
        </div>
      </div>
      <div className={s.errorState}>
        <Icon name="info" size={24} />
        <h4>No Git work tree</h4>
        <p>This project is not inside a Git work tree, so there is no status or diff to show.</p>
        <div style={{ display: "flex", gap: 8 }}>
          <Button size="sm" onClick={async () => {
            try { await bridge.gitInit(projectId); refresh(); }
            catch (e) { alert(`Could not initialize Git: ${errMessage(e)}`); }
          }}>Initialize Git</Button>
          <Button size="sm" variant="ghost" onClick={refresh}>Retry</Button>
        </div>
      </div>
    </div>
  );

  return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Review</h3>
          <p className={s.muted}>{reportedBranch ? `Branch: ${reportedBranch}` : "Branch not reported"}</p>
        </div>
        <div className={s.headerActions}>
          <Badge tone="info">Read-only</Badge>
          <IconButton label="Refresh" onClick={refresh}><Icon name="refresh" size={15} /></IconButton>
        </div>
      </div>

      <div className={s.content}>
        <SectionTitle action={statusRows.length ? <Badge>{statusRows.length} changed</Badge> : undefined}>Working tree</SectionTitle>
        {statusRows.length ? (
          <ul className={s.statusList}>
            {statusRows.map((r) => (
              <li key={r.path} className={s.statusRow}>
                <code className={s.statusCode}>{r.state}</code>
                <span className={s.statusPath} title={r.path}>{r.path}</span>
                <div className={s.statusActions}>
                  {(typeof r.additions === "number" || typeof r.deletions === "number") && (
                    <span className={s.statusNums}>
                      {typeof r.additions === "number" && <span className={s.add}>+{r.additions}</span>}
                      {typeof r.deletions === "number" && <span className={s.del}>−{r.deletions}</span>}
                    </span>
                  )}
                  <IconButton
                    label="View diff"
                    onClick={() => toggleFile(r.path)}
                    active={expandedFiles.has(r.path)}
                  >
                    <Icon name={expandedFiles.has(r.path) ? "chevron" : "chevron"} size={13} style={{ transform: expandedFiles.has(r.path) ? "rotate(90deg)" : "" }} />
                  </IconButton>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className={s.hint}>No working-tree changes reported.</p>
        )}

        {statusRows.length && (
          <div className={s.commitArea}>
            <SectionTitle>Commit message</SectionTitle>
            <textarea
              className={s.commitInput}
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              placeholder="Write a commit message…"
              rows={3}
              spellCheck={false}
            />
            <div className={s.commitActions}>
              <Button variant="primary" disabled={!commitMessage.trim() || statusRows.length === 0}>
                <Icon name="check" size={14} /> Commit staged changes
              </Button>
              <Button variant="ghost" onClick={() => setCommitMessage("")}>Clear</Button>
            </div>
          </div>
        )}

        {diff && (
          <>
            <SectionTitle>File diffs</SectionTitle>
            {fileDiffs.map((fileDiff) => (
              <div key={fileDiff.path} className={s.fileDiff}>
                <div className={s.fileDiffHeader} onClick={() => toggleFile(fileDiff.path)}>
                  <Icon name={expandedFiles.has(fileDiff.path) ? "chevron" : "chevron"} size={13} style={{ transform: expandedFiles.has(fileDiff.path) ? "rotate(90deg)" : "" }} />
                  <span className={s.fileDiffPath}>{fileDiff.path}</span>
                  <span className={s.fileDiffStats}>
                    {fileDiff.hunks.reduce((sum, h) => sum + h.lines.filter(l => l.type === "add").length, 0)} additions,{" "}
                    {fileDiff.hunks.reduce((sum, h) => sum + h.lines.filter(l => l.type === "del").length, 0)} deletions
                  </span>
                </div>
                {expandedFiles.has(fileDiff.path) && (
                  <div className={s.fileDiffContent}>
                    {fileDiff.hunks.map((hunk, hunkIndex) => (
                      <div key={hunkIndex} className={s.hunk}>
                        <div className={s.hunkHeader}>
                          <span>@@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@</span>
                          <div className={s.hunkActions}>
                            <Button size="sm" variant="ghost" onClick={() => handleHunkAction(fileDiff.path, hunkIndex, "accept")}>
                              <Icon name="check" size={12} /> Accept
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => handleHunkAction(fileDiff.path, hunkIndex, "reject")}>
                              <Icon name="close" size={12} /> Reject
                            </Button>
                          </div>
                        </div>
                        <pre className={s.hunkContent}>
                          {hunk.lines.map((line, lineIndex) => (
                            <div key={lineIndex} className={`${s.diffLine} ${line.type === "add" ? s.diffAdd : line.type === "del" ? s.diffDel : ""}`}>
                              <span className={s.lineNo}>
                                {line.type !== "del" ? line.newLine : ""}
                              </span>
                              <span className={s.lineNo}>
                                {line.type !== "add" ? line.oldLine : ""}
                              </span>
                              <span className={s.lineContent}>
                                {line.type === "add" ? "+" : line.type === "del" ? "−" : " "}{line.content}
                              </span>
                            </div>
                          ))}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </>
        )}

        <SectionTitle>Raw git status</SectionTitle>
        {textBlock(raw.status) ? <pre className={s.output}>{textBlock(raw.status)}</pre> : <p className={s.hint}>The bridge reported an empty working tree.</p>}

        <SectionTitle>Diffstat</SectionTitle>
        {diffStat ? <pre className={s.output}>{diffStat}</pre> : <p className={s.hint}>The bridge did not report a diffstat.</p>}

        <SectionTitle>Recent log</SectionTitle>
        {textBlock(raw.log) ? <pre className={s.output}>{textBlock(raw.log)}</pre> : <p className={s.hint}>The bridge did not report a commit log.</p>}
      </div>
    </div>
  );
}