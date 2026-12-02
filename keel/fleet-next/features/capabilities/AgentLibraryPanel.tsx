"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Badge, Button, Dialog, EmptyState, TextField } from "@/components/ui";
import { Icon } from "@/components/icons";
import { bridge, errMessage } from "@/lib/api";
import { useApp } from "@/lib/state";
import s from "./capabilities.module.css";

interface EccAgent {
  id: string;
  name: string;
  description: string;
  model?: string | null;
  tools?: string | null;
  sha256?: string;
  path?: string;
}
interface EccAgentDetail extends EccAgent {
  content: string;
}
interface EccSummary {
  installed?: boolean;
  revision?: string;
  counts?: Record<string, number>;
  license?: string | null;
}

export default function AgentLibraryPanel() {
  const { notify } = useApp();
  const [agents, setAgents] = useState<EccAgent[]>([]);
  const [summary, setSummary] = useState<EccSummary | null>(null);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<EccAgent | null>(null);
  const [detail, setDetail] = useState<EccAgentDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  async function reload() {
    setLoading(true);
    setError(null);
    try {
      const [status, listing] = await Promise.all([
        bridge.eccSummary() as Promise<EccSummary>,
        bridge.eccAgents() as Promise<{ agents?: EccAgent[] }>,
      ]);
      setSummary(status);
      setAgents(Array.isArray(listing?.agents) ? listing.agents : []);
    } catch (err) {
      setError(errMessage(err));
      setSummary(null);
      setAgents([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void reload(); }, []);

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return agents;
    return agents.filter((agent) =>
      [agent.name, agent.description, agent.tools ?? "", agent.model ?? ""]
        .some((value) => value.toLowerCase().includes(term)));
  }, [agents, query]);

  async function openAgent(agent: EccAgent) {
    setSelected(agent);
    setDetail(null);
    setDetailLoading(true);
    try {
      const result = await bridge.eccAgent(agent.id) as { agent?: EccAgentDetail };
      if (!result?.agent || typeof result.agent.content !== "string") {
        throw new Error("The bridge did not return an agent prompt.");
      }
      setDetail(result.agent);
    } catch (err) {
      notify(errMessage(err), "error");
      setSelected(null);
    } finally {
      setDetailLoading(false);
    }
  }

  async function copyPrompt() {
    if (!detail?.content) return;
    try {
      await navigator.clipboard.writeText(detail.content);
      notify("Agent prompt copied. Review Keel tool permissions before using it.", "success");
    } catch {
      notify("Clipboard access is unavailable in this session.", "error");
    }
  }

  function closeDetail() {
    setSelected(null);
    setDetail(null);
  }

  const counts = summary?.counts ?? {};

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>ECC agent templates</h2>
          <p className={s.muted}>Browse the pinned upstream agent prompts. Templates are read-only; tool and model hints are not imported into Keel.</p>
        </div>
        <div className={s.actionRow}>
          <Badge tone="neutral">{summary?.license ?? "ECC upstream"}</Badge>
          <Button variant="ghost" onClick={() => { void reload(); }} disabled={loading}>
            <Icon name="refresh" size={14} /> Refresh
          </Button>
        </div>
      </div>

      {summary?.installed && (
        <div className={s.actionRow}>
          <Badge tone="neutral">{counts.agents ?? agents.length} agents</Badge>
          <Badge tone="neutral">{counts.skills ?? 0} skills</Badge>
          <Badge tone="neutral">{counts.commands ?? 0} commands</Badge>
          <span className={s.mono}>Pinned {summary.revision ?? "revision not reported"}</span>
        </div>
      )}

      {error && <p className={s.error} role="alert">Could not load ECC library: {error}</p>}
      {!loading && summary?.installed === false && (
        <div className={s.noteCard}>
          <strong className={s.noteTitle}>ECC library not installed</strong>
          <p>Initialise Keel&apos;s pinned vendor submodule with <code>git submodule update --init --recursive</code>, then rebuild the desktop sidecar.</p>
        </div>
      )}

      {loading ? (
        <p className={s.muted}>Loading agent templates…</p>
      ) : visible.length === 0 ? (
        <EmptyState icon={<Icon name="agents" />} title="No agent templates found"
          description={agents.length ? "Try another search term." : "The pinned ECC agent catalog is unavailable or empty."} />
      ) : (
        <>
          <TextField type="search" label="Search agent templates" placeholder="Filter by role, description, tools or model"
            value={query} onChange={(event) => setQuery(event.target.value)} className={s.filter} />
          <ul className={s.list}>
            {visible.map((agent) => (
              <li className={s.row} key={agent.id}>
                <div className={s.rowMain}>
                  <div className={s.rowTitleLine}>
                    <h3 className={s.rowTitle}>{agent.name}</h3>
                    <Badge tone="neutral">ECC</Badge>
                    {agent.model && <Badge tone="neutral">{agent.model}</Badge>}
                  </div>
                  <p className={s.rowDesc}>{agent.description}</p>
                  {agent.tools && <p className={s.rowMeta}>Upstream tool hints: {agent.tools}</p>}
                </div>
                <div className={s.rowActions}>
                  <Button size="sm" variant="secondary" onClick={() => { void openAgent(agent); }}>
                    View prompt
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      <p className={s.footerNote}>ECC prompts are reference material, not executable agents. Keel&apos;s own model routing, tool registry, permissions, sandbox and approvals remain authoritative.</p>

      <Dialog open={selected !== null} onClose={closeDetail}
        title={detail?.name ?? selected?.name ?? "Agent template"}
        footer={<>
          <Button variant="ghost" onClick={closeDetail}>Close</Button>
          <Button variant="primary" onClick={() => { void copyPrompt(); }} disabled={!detail || detailLoading}>
            <Icon name="copy" size={14} /> Copy prompt
          </Button>
        </>}>
        {detailLoading && <p className={s.muted}>Loading prompt…</p>}
        {detail && (
          <div className={s.detail}>
            <p>{detail.description}</p>
            <p className={s.warning}>Review the prompt before use. Upstream tools and model declarations are informational only.</p>
            <pre className={s.pre}>{detail.content}</pre>
            <p className={s.mono}>SHA-256: {detail.sha256 ?? "not reported"}</p>
          </div>
        )}
      </Dialog>
    </div>
  );
}
