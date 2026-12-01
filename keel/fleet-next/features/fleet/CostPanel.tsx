"use client";

// Cost per agent / task / day. A dollar figure is rendered ONLY when a real
// `cost_usd` field is present in bridge-reported `usage` rows or task rows.
// The current bridge emits token counts with `cost_basis: "unknown
// (no provider-reported cost)"` and no per-agent cost route, so the honest
// unavailable state is the normal case. No token-to-dollar conversion,
// estimate or inference happens here. Caps are shown when the bridge reports
// them via routine/task limits.

import React, { useCallback, useMemo, useState } from "react";
import { Badge, Button, SegmentedControl } from "@/components/ui";
import { Icon } from "@/components/icons";
import { bridge, errMessage } from "@/lib/api";
import type { Bot, FleetTask } from "@/lib/types";
import s from "./fleet.module.css";
import { ResourceNotice } from "./Bits";
import { agentUsage, fmtDate, number, text, wrapped, type AgentUsage, type BotRowsView, type Resource, useBridgeResource } from "./support";

type ViewMode = "agents" | "tasks" | "daily";

export default function CostPanel({ bots, rowsResource }: {
  bots: Bot[];
  rowsResource: Resource<BotRowsView[]>;
}) {
  const [mode, setMode] = useState<ViewMode>("agents");
  const tasksResource = useBridgeResource(
    useCallback(() => bridge.tasks().then((r) => wrapped<FleetTask>(r, "tasks")), []), []
  );

  return (
    <div className={s.stack}>
      <div className={s.panelHead}>
        <div>
          <h3 className={s.panelTitle}>Cost & usage</h3>
          <p className={s.panelHint}>Only bridge-reported cost is shown. Token counts are not a cost estimate. Switch views to see per-agent, per-task, or daily breakdowns.</p>
        </div>
        <div className={s.row}>
          <SegmentedControl<ViewMode> value={mode} onChange={setMode} options={[
            { value: "agents", label: "By agent" },
            { value: "tasks", label: "By task" },
            { value: "daily", label: "Daily" },
          ]} />
          <Button size="sm" variant="secondary" onClick={rowsResource.reload}><Icon name="refresh" size={14} /> Refresh</Button>
        </div>
      </div>

      {mode === "agents" && (
        <ResourceNotice resource={rowsResource} emptyTitle="No usage rows reported"
          emptyDescription="The bridge reported no agent transcripts, so no usage or cost data is available.">
          {(views) => <AgentsCostView bots={bots} rows={views} />}
        </ResourceNotice>
      )}

      {mode === "tasks" && (
        <ResourceNotice resource={tasksResource} emptyTitle="No tasks reported"
          emptyDescription="The bridge reported no tasks, so no task cost data is available.">
          {(tasks) => <TasksCostView tasks={tasks} bots={bots} />}
        </ResourceNotice>
      )}

      {mode === "daily" && (
        <ResourceNotice resource={rowsResource} emptyTitle="No usage rows reported"
          emptyDescription="The bridge reported no agent transcripts, so no daily cost data is available.">
          {(views) => <DailyCostView bots={bots} rows={views} />}
        </ResourceNotice>
      )}

      {rowsResource.error !== null && (
        <div className={s.errorText}>Could not refresh usage rows: {errMessage(rowsResource.error)}</div>
      )}
      {tasksResource.error !== null && (
        <div className={s.errorText}>Could not refresh tasks: {errMessage(tasksResource.error)}</div>
      )}
    </div>
  );
}

function AgentsCostView({ bots, rows }: { bots: Bot[]; rows: BotRowsView[] }) {
  const usage = agentUsage(bots, rows);
  const withCost = usage
    .filter((u) => u.costUsd !== null)
    .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0));
  const withTokens = usage.filter((u) => u.records > 0);

  return (
    <div className={s.stack}>
      {withCost.length === 0 ? (
        <div className={s.unavailable} role="status">
          <Icon name="info" size={18} />
          <div className={s.grow}>
            <strong>Not reported by bridge</strong>
            <p className={s.hintNote}>
              No provider-reported cost is available per agent. The bridge&apos;s <code>usage</code> rows
              carry token counts with <code>cost_basis: "unknown (no provider-reported cost)"</code>,
              and <code>GET /api/fleet/usage</code> returns global token totals only — there is no
              per-agent cost route. No cost is estimated, converted or inferred here.
            </p>
          </div>
        </div>
      ) : (
        <div className={s.panel}>
          <div className={s.panelHead}>
            <h4 className={s.panelTitle}>Reported cost by agent</h4>
            <Badge tone="success">{withCost.length} reported</Badge>
          </div>
          <p className={s.hintNote}>Ranked from the bridge&apos;s own <code>cost_usd</code> field; no derived values.</p>
          <table className={s.costTable}>
            <thead><tr><th scope="col">Agent</th><th scope="col">Reported cost (USD)</th><th scope="col">Basis</th><th scope="col">Input tokens</th><th scope="col">Output tokens</th></tr></thead>
            <tbody>
              {withCost.map((u) => (
                <tr key={u.botId}>
                  <th scope="row">{u.name}</th>
                  <td>{String(u.costUsd)}</td>
                  <td>{u.costBasis || "not reported"}</td>
                  <td>{String(u.inputTokens)}</td>
                  <td>{String(u.outputTokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {withTokens.length > 0 && (
        <div className={s.panel}>
          <div className={s.panelHead}>
            <h4 className={s.panelTitle}>Reported token usage (not cost)</h4>
            <Badge tone="neutral">{withTokens.reduce((n, u) => n + u.records, 0)} usage rows</Badge>
          </div>
          <table className={s.costTable}>
            <thead><tr><th scope="col">Agent</th><th scope="col">Input tokens</th><th scope="col">Output tokens</th><th scope="col">Records</th></tr></thead>
            <tbody>
              {withTokens.map((u: AgentUsage) => (
                <tr key={u.botId}>
                  <th scope="row">{u.name}</th>
                  <td>{String(u.inputTokens)}</td>
                  <td>{String(u.outputTokens)}</td>
                  <td>{String(u.records)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {withTokens.length === 0 && withCost.length === 0 && (
        <p className={s.hintNote} role="status">No agent reported any usage rows. Nothing is shown as a cost.</p>
      )}
    </div>
  );
}

function TasksCostView({ tasks, bots }: { tasks: FleetTask[]; bots: Bot[] }) {
  const tasksWithCost = tasks
    .filter(t => {
      const cost = (t as Record<string, unknown>).cost_usd;
      return typeof cost === "number" && Number.isFinite(cost);
    })
    .sort((a, b) => {
      const ca = (a as Record<string, unknown>).cost_usd as number;
      const cb = (b as Record<string, unknown>).cost_usd as number;
      return cb - ca;
    });

  const tasksWithTokens = tasks.filter(t => {
    const input = (t as Record<string, unknown>).input_tokens;
    const output = (t as Record<string, unknown>).output_tokens;
    return (typeof input === "number" && input > 0) || (typeof output === "number" && output > 0);
  });

  return (
    <div className={s.stack}>
      {tasksWithCost.length === 0 ? (
        <div className={s.unavailable} role="status">
          <Icon name="info" size={18} />
          <div className={s.grow}>
            <strong>No task cost reported</strong>
            <p className={s.hintNote}>
              The bridge does not currently report per-task cost. Costs appear here only when
              the bridge emits a <code>cost_usd</code> field on task rows.
            </p>
          </div>
        </div>
      ) : (
        <div className={s.panel}>
          <div className={s.panelHead}>
            <h4 className={s.panelTitle}>Reported cost by task</h4>
            <Badge tone="success">{tasksWithCost.length} reported</Badge>
          </div>
          <table className={s.costTable}>
            <thead><tr><th scope="col">Task</th><th scope="col">Agent</th><th scope="col">Status</th><th scope="col">Cost (USD)</th><th scope="col">Basis</th><th scope="col">Created</th></tr></thead>
            <tbody>
              {tasksWithCost.map((t) => {
                const cost = (t as Record<string, unknown>).cost_usd as number;
                const basis = text((t as Record<string, unknown>).cost_basis);
                const assignee = text(t.assignee) || text((t as Record<string, unknown>).assigned_bot_id);
                const agent = bots.find(b => b.id === assignee);
                return (
                  <tr key={t.id}>
                    <th scope="row">{text(t.title) || t.id}</th>
                    <td>{agent?.name || assignee || "unassigned"}</td>
                    <td>{text(t.status)}</td>
                    <td>${cost.toFixed(4)}</td>
                    <td>{basis || "not reported"}</td>
                    <td>{fmtDate(t.created)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {(tasksWithTokens.length > 0 || tasksWithCost.length === 0) && (
        <div className={s.panel}>
          <div className={s.panelHead}>
            <h4 className={s.panelTitle}>Task token usage (when reported)</h4>
            <Badge tone="neutral">{tasksWithTokens.length} tasks with tokens</Badge>
          </div>
          <table className={s.costTable}>
            <thead><tr><th scope="col">Task</th><th scope="col">Agent</th><th scope="col">Input tokens</th><th scope="col">Output tokens</th><th scope="col">Status</th></tr></thead>
            <tbody>
              {tasksWithTokens.map((t) => {
                const input = (t as Record<string, unknown>).input_tokens as number | undefined;
                const output = (t as Record<string, unknown>).output_tokens as number | undefined;
                const assignee = text(t.assignee) || text((t as Record<string, unknown>).assigned_bot_id);
                const agent = bots.find(b => b.id === assignee);
                return (
                  <tr key={t.id}>
                    <th scope="row">{text(t.title) || t.id}</th>
                    <td>{agent?.name || assignee || "unassigned"}</td>
                    <td>{input !== undefined ? String(input) : "—"}</td>
                    <td>{output !== undefined ? String(output) : "—"}</td>
                    <td>{text(t.status)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {tasksWithCost.length === 0 && tasksWithTokens.length === 0 && (
        <p className={s.hintNote} role="status">No task reported any cost or token usage. Nothing is shown.</p>
      )}
    </div>
  );
}

function DailyCostView({ bots, rows }: { bots: Bot[]; rows: BotRowsView[] }) {
  // Group usage by date
  const dailyMap = new Map<string, { inputTokens: number; outputTokens: number; costUsd: number; agents: Set<string> }>();

  for (const view of rows) {
    for (const row of view.rows) {
      if (text(row.kind) !== "usage") continue;
      const body = (row.body ?? {}) as Record<string, unknown>;
      const created = text((row as Record<string, unknown>).created_at);
      if (!created) continue;
      const date = created.split("T")[0]; // YYYY-MM-DD
      const input = number(body.input_tokens, 0);
      const output = number(body.output_tokens, 0);
      let cost = 0;
      if (typeof body.cost_usd === "number" && Number.isFinite(body.cost_usd)) {
        cost = body.cost_usd;
      }
      const existing = dailyMap.get(date) ?? { inputTokens: 0, outputTokens: 0, costUsd: 0, agents: new Set() };
      existing.inputTokens += input;
      existing.outputTokens += output;
      existing.costUsd += cost;
      existing.agents.add(view.botId);
      dailyMap.set(date, existing);
    }
  }

  const dailyEntries = [...dailyMap.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([date, data]) => ({ date, ...data, agentCount: data.agents.size }));

  const hasAnyCost = dailyEntries.some(d => d.costUsd > 0);

  return (
    <div className={s.stack}>
      {!hasAnyCost && (
        <div className={s.unavailable} role="status">
          <Icon name="info" size={18} />
          <div className={s.grow}>
            <strong>No daily cost reported</strong>
            <p className={s.hintNote}>
              The bridge does not currently report per-day cost. Daily costs appear here only when
              the bridge emits <code>cost_usd</code> on usage rows. Token totals are shown regardless.
            </p>
          </div>
        </div>
      )}

      <div className={s.panel}>
        <div className={s.panelHead}>
          <h4 className={s.panelTitle}>Daily breakdown</h4>
          <Badge tone="neutral">{dailyEntries.length} day(s)</Badge>
        </div>
        <table className={s.costTable}>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Agents</th>
              <th scope="col">Input tokens</th>
              <th scope="col">Output tokens</th>
              <th scope="col">Reported cost (USD)</th>
            </tr>
          </thead>
          <tbody>
            {dailyEntries.map((d) => (
              <tr key={d.date}>
                <th scope="row">{d.date}</th>
                <td>{d.agentCount}</td>
                <td>{String(d.inputTokens)}</td>
                <td>{String(d.outputTokens)}</td>
                <td>{d.costUsd > 0 ? `$${d.costUsd.toFixed(4)}` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {dailyEntries.length === 0 && (
        <p className={s.hintNote} role="status">No usage rows with dates found. Nothing to show.</p>
      )}
    </div>
  );
}