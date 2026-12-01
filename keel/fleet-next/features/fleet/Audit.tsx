"use client";

import React, { useCallback, useMemo, useState } from "react";
import { Badge, Button, EmptyState, SegmentedControl } from "@/components/ui";
import { Icon } from "@/components/icons";
import { bridge, errMessage } from "@/lib/api";
import type { Bot } from "@/lib/types";
import s from "./fleet.module.css";
import { ResourceNotice } from "./Bits";
import {
  fmtDate, redact, statusTone, text, wrapped,
  useBridgeResource, type AuditEntry, type Resource, verifyHashChain,
} from "./support";

interface Row extends AuditEntry { agent_id: string; agent_name: string }

export default function Audit({ botsResource }: { botsResource: Resource<Bot[]> }) {
  const bots = botsResource.data ?? [];
  const key = bots.map((b) => b.id).join(",");
  const auditResource = useBridgeResource(
    useCallback(async () => {
      const groups = await Promise.all(bots.map(async (b) => {
        const res = await bridge.botAudit(b.id, 100);
        return wrapped<AuditEntry>(res as Record<string, unknown>, "audit")
          .map((a) => ({ ...a, agent_id: b.id, agent_name: b.name || b.id }));
      }));
      return groups.flat().sort((a, b) => text(b.created_at).localeCompare(text(a.created_at)));
    }, [key]), // eslint-disable-line react-hooks/exhaustive-deps
    [key]);

  const [agent, setAgent] = useState("");
  const [tool, setTool] = useState("");
  const [result, setResult] = useState("all");
  const [date, setDate] = useState("");
  const [viewMode, setViewMode] = useState<"list" | "chain">("list");

  const rows: Row[] = auditResource.data ?? [];
  const filtered = useMemo(() => rows.filter((a) => {
    if (agent && a.agent_id !== agent) return false;
    if (tool && !text(a.tool_name).toLowerCase().includes(tool.toLowerCase())) return false;
    if (date && !text(a.created_at).startsWith(date)) return false;
    if (result !== "all" && ![a.event, a.decision, a.outcome].some((v) => text(v).toLowerCase() === result)) return false;
    return true;
  }), [rows, agent, tool, date, result]);

  // Verify hash chain
  const chainResult = useMemo(() => verifyHashChain(rows), [rows]);

  return (
    <div className={s.stack}>
      <div className={s.panelHead}>
        <div>
          <h3 className={s.panelTitle}>Decision history</h3>
          <p className={s.panelHint}>Audit rows recorded by the bridge: tool, event, permission decision and outcome. Raw tool arguments are never stored in this log; displayed text is redacted defensively.</p>
        </div>
        <div className={s.row}>
          <SegmentedControl<"list" | "chain"> value={viewMode} onChange={setViewMode} options={[
            { value: "list", label: "List" },
            { value: "chain", label: "Hash chain" },
          ]} />
          <Button size="sm" variant="secondary" onClick={auditResource.reload}><Icon name="refresh" size={14} /> Refresh</Button>
        </div>
      </div>

      {viewMode === "chain" && (
        <div className={s.panel} style={{ marginBottom: 12 }}>
          <div className={s.panelHead}>
            <h4 className={s.panelTitle}>Hash chain integrity</h4>
            <Badge tone={chainResult.valid ? "success" : "danger"} dot>
              {chainResult.valid ? "Chain valid" : `Broken at index ${chainResult.brokenAt}`}
            </Badge>
          </div>
          <p className={s.hintNote}>
            Each audit entry carries a <code>hash_chain</code> field linking it to the previous entry.
            {chainResult.valid
              ? "All entries verify correctly — the log is tamper-evident."
              : `Chain broken: ${chainResult.detail}. This indicates the log may have been modified.`}
          </p>
          {chainResult.brokenAt !== undefined && (
            <div className={s.errorText} role="alert">
              Verification failed at index {chainResult.brokenAt}: {chainResult.detail}
            </div>
          )}
        </div>
      )}

      <ResourceNotice resource={auditResource} emptyTitle="No decisions recorded" emptyDescription="Permission decisions appear here when an agent requests a tool call." >
        {(data) => (
          <div className={s.stack}>
            <div className={s.filters}>
              <select aria-label="Filter by agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
                <option value="">All agents</option>
                {bots.map((b) => <option key={b.id} value={b.id}>{b.name || b.id}</option>)}
              </select>
              <input aria-label="Filter by tool" placeholder="Filter tool…" value={tool} onChange={(e) => setTool(e.target.value)} />
              <select aria-label="Filter by result" value={result} onChange={(e) => setResult(e.target.value)}>
                <option value="all">All results</option>
                <option value="requested">requested</option>
                <option value="decided">decided</option>
                <option value="outcome">outcome</option>
                <option value="policy_revoked">policy_revoked</option>
                <option value="granted">granted</option>
                <option value="refused">refused</option>
                <option value="executed">executed</option>
                <option value="error">error</option>
                <option value="timeout">timeout</option>
                <option value="delegate">delegate</option>
              </select>
              <input aria-label="Filter by date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              <span className={s.hintNote}>{filtered.length} of {data.length} entries</span>
            </div>
            {viewMode === "list" ? (
              <>
                {filtered.length === 0 ? (
                  <EmptyState title="No entries match these filters" description="Try widening the date, tool or result filters." />
                ) : filtered.map((a, i) => {
                  const outcome = text(a.outcome ?? a.decision ?? a.event);
                  return (
                    <div className={s.item} key={`${text(a.id)}-${i}`}>
                      <Icon name="shield" size={16} />
                      <div className={s.grow}>
                        <div className={s.itemTitle}>{redact(a.tool_name)} · {redact(a.event)}</div>
                        <div className={s.itemMeta}>agent {a.agent_name} · {fmtDate(text(a.created_at))}</div>
                        <div className={s.itemMeta}>
                          {a.decision ? `decision ${redact(a.decision)}` : "no decision"}
                          {a.outcome ? ` · outcome ${redact(a.outcome)}` : ""}
                          {a.approval_id ? ` · scope: approval ${redact(a.approval_id)}` : ""}
                        </div>
                        {a.fingerprint && <div className={s.itemMeta}>fingerprint <span className={s.mono}>{redact(a.fingerprint)}</span></div>}
                        {a.hash_chain && <div className={s.itemMeta}>hash <span className={s.mono}>{a.hash_chain.slice(0, 16)}…</span></div>}
                      </div>
                      <Badge tone={statusTone(outcome)}>{outcome}</Badge>
                    </div>
                  );
                })}
              </>
            ) : (
              <>
                <div className={s.panel}>
                  <div className={s.panelHead}>
                    <h4 className={s.panelTitle}>Hash chain view (chronological)</h4>
                    <Badge tone="neutral">{rows.length} entries</Badge>
                  </div>
                  <p className={s.hintNote}>Entries shown in chronological order with their hash chain links. Each entry's hash_chain incorporates the previous entry's hash.</p>
                  {rows.length === 0 ? (
                    <EmptyState title="No audit entries" description="No entries to display in chain view." />
                  ) : (
                    <div className={s.stack}>
                      {rows.slice().reverse().map((a, i) => {
                        const outcome = text(a.outcome ?? a.decision ?? a.event);
                        const isBroken = chainResult.brokenAt !== undefined && i >= rows.length - 1 - chainResult.brokenAt;
                        return (
                          <div className={`${s.item} ${isBroken ? s.chainBroken : ""}`} key={`${text(a.id)}-${i}`}>
                            <div className={s.chainEntry}>
                              <div className={s.chainLink}>
                                <Icon name={isBroken ? "warning" : "link"} size={14} />
                                <span className={s.mono}>{a.hash_chain ? a.hash_chain.slice(0, 16) + "…" : "genesis"}</span>
                              </div>
                              <div className={s.grow}>
                                <div className={s.itemTitle}>{redact(a.tool_name)} · {redact(a.event)}</div>
                                <div className={s.itemMeta}>agent {a.agent_name} · {fmtDate(text(a.created_at))}</div>
                                <div className={s.itemMeta}>
                                  {a.decision ? `decision ${redact(a.decision)}` : "no decision"}
                                  {a.outcome ? ` · outcome ${redact(a.outcome)}` : ""}
                                </div>
                              </div>
                              <Badge tone={statusTone(outcome)}>{outcome}</Badge>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
            {auditResource.error !== null && <div className={s.errorText}>Some agents could not be loaded: {errMessage(auditResource.error)}</div>}
          </div>
        )}
      </ResourceNotice>
    </div>
  );
}