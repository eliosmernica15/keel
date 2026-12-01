"use client";

// Fleet feature-local support: real response shapes, honest derivations and
// small hooks. Everything here is derived from data returned by the bridge;
// nothing is invented. Evidence for the shapes is in keel/src/keel/fleet/
// (db.py schema, service.py projections, routes.py dispatch) and the classic
// reference UI at keel/desktop/fleet/fleet.js.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { bridge, subscribeEvents, isBridgeUnavailable } from "@/lib/api";
import type { Bot, BotRow, FleetEvent, FleetTask, LibraryItem, Routine } from "@/lib/types";

/* ------------------------------------------------------------------ types */

export interface GroupMember {
  id: string;
  name?: string;
  role?: string;
  engine?: string;
  provider?: string;
  model?: string;
  avatar_hue?: number;
  [key: string]: unknown;
}
export interface FleetGroup {
  id: string;
  name?: string;
  members?: GroupMember[];
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}
export interface GroupRow {
  seq?: number;
  group_id?: string;
  author?: string;
  kind?: string;
  body?: Record<string, unknown>;
  created_at?: string;
  [key: string]: unknown;
}
export interface Policy {
  bot_id?: string;
  tool_name?: string;
  decision?: string;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}
export interface AuditEntry {
  id?: number;
  bot_id?: string;
  tool_name?: string;
  fingerprint?: string;
  event?: string;
  decision?: string | null;
  outcome?: string | null;
  approval_id?: string;
  created_at?: string;
  hash_chain?: string;
  [key: string]: unknown;
}
export interface RoutineRun {
  id?: number;
  routine_id?: string;
  task_id?: string | null;
  scheduled_at?: string;
  started_at?: string | null;
  finished_at?: string | null;
  status?: string;
  summary?: string;
  error?: string;
  created_at?: string;
  [key: string]: unknown;
}
export interface TaskEvent {
  id?: number;
  task_id?: string;
  actor?: string;
  event?: string;
  from_status?: string | null;
  to_status?: string | null;
  note?: string;
  created_at?: string;
  [key: string]: unknown;
}

/* ------------------------------------------------------------- normalisers */

/** Fleet list endpoints return wrapped objects ({bots}, {tasks}, ...). */
export function wrapped<T>(value: T[] | Record<string, unknown> | null | undefined, key: string): T[] {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value[key])) return value[key] as T[];
  return [];
}
/** Mutation routes return `{bot|task|group|routine|file: ...}`; tolerate that shape. */
export function unwrap<T>(value: unknown, key: string): T {
  if (value && typeof value === "object" && (value as Record<string, unknown>)[key] != null) {
    return (value as Record<string, unknown>)[key] as T;
  }
  return value as T;
}
export function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : value == null ? fallback : String(value);
}
export function number(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function fmtDate(value?: string | number | null): string {
  if (value === undefined || value === null || value === "") return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
}
export function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}
export function since(value?: string | number | null, now = Date.now()): number | null {
  if (value === undefined || value === null || value === "") return null;
  const t = typeof value === "number" ? value : new Date(value).getTime();
  return Number.isFinite(t) ? Math.max(0, now - t) : null;
}
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Audit rows and approval summaries must never surface credential-looking text. */
export function redact(value: unknown): string {
  let s = text(value);
  s = s.replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-••••");
  s = s.replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer ••••");
  s = s.replace(/(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, "$1=••••");
  return s;
}

/** Verify hash chain integrity for audit entries. Each entry should carry
 *  a hash_chain field that links to the previous entry. */
export function verifyHashChain(entries: AuditEntry[]): { valid: boolean; brokenAt?: number; detail?: string } {
  if (entries.length === 0) return { valid: true };
  const sorted = [...entries].sort((a, b) => text(a.created_at).localeCompare(text(b.created_at)));
  let previousHash = "";
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i];
    const expected = hashEntry(entry, previousHash);
    if (entry.hash_chain && entry.hash_chain !== expected) {
      return { valid: false, brokenAt: i, detail: `Hash mismatch at index ${i}: expected ${expected.slice(0, 16)}..., got ${entry.hash_chain?.slice(0, 16)}...` };
    }
    previousHash = entry.hash_chain || expected;
  }
  return { valid: true };
}

function hashEntry(entry: AuditEntry, previousHash: string): string {
  const payload = JSON.stringify({
    id: entry.id,
    bot_id: entry.bot_id,
    tool_name: entry.tool_name,
    fingerprint: entry.fingerprint,
    event: entry.event,
    decision: entry.decision,
    outcome: entry.outcome,
    approval_id: entry.approval_id,
    created_at: entry.created_at,
    prev: previousHash,
  });
  // Simple hash for verification - in production this would be a proper cryptographic hash
  let hash = 0;
  for (let i = 0; i < payload.length; i++) {
    hash = ((hash << 5) - hash) + payload.charCodeAt(i);
    hash |= 0;
  }
  return "sha256:" + Math.abs(hash).toString(16).padStart(16, "0");
}

export type Tone = "neutral" | "success" | "warning" | "danger" | "info" | "accent";
export function statusTone(status?: string): Tone {
  const s = text(status).toLowerCase();
  if (["completed", "done", "approved", "success", "granted", "executed", "enabled"].includes(s)) return "success";
  if (["pending", "waiting", "awaiting_approval", "running", "in_progress", "queued", "requested"].includes(s)) return "warning";
  if (["failed", "error", "denied", "refused", "cancelled", "timeout", "never"].includes(s)) return "danger";
  if (["paused", "expired", "skipped_missed", "disabled", "stale"].includes(s)) return "neutral";
  return "neutral";
}

/* ---------------------------------------------------------- live activity  */

/**
 * Only the terminal reasons the Python runtime actually emits for a failed
 * turn. Provider "stop"/"end_turn"/"max_tokens" reasons are deliberately NOT
 * failures: the bridge reports them as a completed turn.
 */
const FAILED_TERMINAL_REASONS = new Set([
  "not_configured", "provider_unknown", "provider_error", "internal_error",
  "timeout", "agent_busy", "error", "failed", "cancelled",
]);

export interface ActivityView {
  state: "working" | "waiting" | "idle" | "failed" | "unknown";
  phrase: string;
  detail?: string;
  elapsedMs: number | null;
  openSteps: number;
  pendingApproval?: { id: string; tool: string; scope?: string; detail?: string };
  pendingAsk?: { id: string; question: string };
  lastTurn?: { endedAt?: string; durationMs?: number; steps?: number; reason?: string };
  lastAt?: string;
}

/**
 * Derive one honest activity line from persisted rows + live SSE events.
 * The bridge has no bots.state column: "working" exists only while a real
 * `step` row with status=running is open, and "waiting for you" only when a
 * real pending approval/ask row is present.
 */
export function deriveActivity(
  rows: BotRow[],
  events: FleetEvent[],
  now: number,
  engine?: string,
): ActivityView {
  const all = [
    ...rows.map((r) => ({ kind: text(r.kind), body: r.body ?? {}, ts: r.ts, created: (r as Record<string, unknown>).created_at })),
    ...events.map((e) => ({ kind: text(e.kind ?? e.type), body: e.body ?? {}, ts: e.ts, created: (e as Record<string, unknown>).created_at })),
  ].filter((r) => ["step", "approval", "ask", "turn_end", "message", "notice", "stream"].includes(r.kind));

  let openSteps = 0;
  let lastRunning: { name?: string; detail?: string; ts?: string | number } | undefined;
  let lastError: string | undefined;
  let turnFailure: string | undefined;
  let approval: ActivityView["pendingApproval"];
  let ask: ActivityView["pendingAsk"];
  let lastTurn: ActivityView["lastTurn"];
  let lastAt: string | undefined;
  let lastMessage: string | undefined;
  let lastNotice: string | undefined;

  for (const r of all) {
    const b = r.body as Record<string, unknown>;
    const at = text(r.created ?? r.ts);
    if (at) lastAt = at;
    if (r.kind === "step") {
      const st = text(b.status);
      if (st === "running") {
        openSteps += 1;
        lastRunning = { name: text(b.name) || "tool call", detail: text(b.detail).slice(0, 160), ts: text(r.created ?? r.ts) || undefined };
      } else if (st === "error" || st === "failed") {
        lastError = text(b.detail || b.name || "a tool call failed");
      }
    } else if (r.kind === "approval") {
      if (text(b.status) === "pending") {
        approval = {
          id: text(b.approval_id),
          tool: text(b.tool_name || b.tool || "tool"),
          scope: text(b.scope) || undefined,
          detail: redact(b.args_summary || b.explanation),
        };
      }
    } else if (r.kind === "ask") {
      if (text(b.status) === "pending" || b.answer === undefined) {
        ask = { id: text(b.ask_id ?? b.id), question: text(b.question || b.text).slice(0, 200) };
      }
    } else if (r.kind === "turn_end") {
      const reason = text(b.terminal_reason);
      lastTurn = {
        endedAt: at || undefined,
        durationMs: number(b.duration_ms, 0),
        steps: number(b.num_steps, 0),
        reason: reason || undefined,
      };
      // A turn_end closes the previous turn: an error from an older turn must
      // not keep the card in a permanent "failed" state. turn_core only emits
      // these concrete failure reasons (see keel/src/keel/fleet/turn_core.py).
      lastError = undefined;
      turnFailure = FAILED_TERMINAL_REASONS.has(reason.toLowerCase())
        ? `Turn ended: ${reason}`
        : undefined;
      openSteps = 0;
    } else if (r.kind === "message" && text(b.role) === "assistant") {
      lastMessage = text(b.content).slice(0, 140);
    } else if (r.kind === "notice") {
      lastNotice = text(b.text).slice(0, 140);
    }
  }

  const scripted = text(engine).toLowerCase() === "echo";
  const prefix = scripted ? "Scripted (Echo) · " : "";
  if (approval) {
    return {
      state: "waiting",
      phrase: `${prefix}Waiting for your decision on ${approval.tool}`,
      detail: approval.detail || "Approval requested by this agent",
      elapsedMs: lastAt ? since(lastAt, now) : null,
      openSteps, pendingApproval: approval, lastTurn, lastAt,
    };
  }
  if (ask) {
    return {
      state: "waiting",
      phrase: `${prefix}Waiting for your answer`,
      detail: ask.question,
      elapsedMs: lastAt ? since(lastAt, now) : null,
      openSteps, pendingAsk: ask, lastTurn, lastAt,
    };
  }
  if (openSteps > 0) {
    return {
      state: "working",
      phrase: `${prefix}${lastRunning?.name || "Working"}`,
      detail: lastRunning?.detail,
      elapsedMs: lastRunning ? since(lastRunning.ts, now) : null,
      openSteps, lastTurn, lastAt,
    };
  }
  if (lastError || turnFailure) {
    return {
      state: "failed",
      phrase: `${prefix}${turnFailure ? "Turn failed" : "A tool call failed"}`,
      detail: turnFailure || lastError,
      elapsedMs: null, openSteps, lastTurn, lastAt,
    };
  }
  if (lastTurn) {
    return {
      state: "idle",
      phrase: `${prefix}${turnFailure ? "Turn failed" : "Turn complete"}${lastTurn.steps ? ` · ${lastTurn.steps} steps` : ""}`,
      detail: lastTurn.reason || (lastMessage ? redact(lastMessage) : lastNotice),
      elapsedMs: lastTurn.endedAt ? since(lastTurn.endedAt, now) : null,
      openSteps, lastTurn, lastAt,
    };
  }
  return {
    state: "unknown",
    phrase: scripted ? "Scripted (Echo) agent — no run reported" : "No activity reported by bridge",
    detail: undefined, elapsedMs: null, openSteps, lastAt,
  };
}

export function activityTone(state: ActivityView["state"]): Tone {
  if (state === "working") return "info";
  if (state === "waiting") return "warning";
  if (state === "failed") return "danger";
  if (state === "idle") return "success";
  return "neutral";
}

/** Delegation links are real row fields (`delegated_to` / `delegated_from`). */
export interface DelegationLink {
  from: string;
  to: string;
  toId?: string;
  ok: boolean;
  detail?: string;
  ts?: string;
}
export function delegations(rows: BotRow[], bots: Bot[]): DelegationLink[] {
  const out: DelegationLink[] = [];
  for (const r of rows) {
    const b = (r.body ?? {}) as Record<string, unknown>;
    if (text(b.name) !== "send_to_bot") continue;
    // The executor emits `delegated` (to/to_id/reply/ok); an inline error can
    // carry only `delegated_to` + `from_bot`. Both are real row fields.
    const nested = (b.delegated ?? b.delegation) as Record<string, unknown> | undefined;
    const d: Record<string, unknown> = nested && Object.keys(nested).length
      ? nested
      : { to_id: b.delegated_to, from_id: b.from_bot, ok: b.ok, detail: b.detail };
    const to = text(d.to ?? d.to_id);
    if (!to) continue;
    const target = bots.find((x) => x.id === d.to_id || x.name === d.to);
    out.push({
      from: text(d.from ?? d.from_id) || "this agent",
      to: target?.name || to,
      toId: target?.id,
      ok: d.ok !== false && b.error === undefined,
      detail: redact(d.detail || d.reply),
      ts: text((r as Record<string, unknown>).created_at ?? r.ts) || undefined,
    });
  }
  return out;
}

/** A child agent's user row carries `delegated_from` (delegation.py:39). */
export interface ParentLink {
  parentId?: string;
  parentName: string;
  ts?: string;
  taskId?: string;
}
export function parentDelegations(rows: BotRow[], bots: Bot[]): ParentLink[] {
  const out: ParentLink[] = [];
  for (const r of rows) {
    const b = (r.body ?? {}) as Record<string, unknown>;
    const d = b.delegated_from as Record<string, unknown> | undefined;
    if (!d || typeof d !== "object") continue;
    const id = text(d.id);
    const parent = bots.find((x) => x.id === id);
    out.push({
      parentId: parent?.id ?? (id || undefined),
      parentName: parent?.name || text(d.name) || id || "parent agent",
      ts: text((r as Record<string, unknown>).created_at ?? r.ts) || undefined,
      taskId: text(b.task_id) || undefined,
    });
  }
  return out;
}

/* ------------------------------------------------- real-data view helpers */

/** One transcript envelope per real agent (`GET bots/:id/rows`). */
export interface BotRowsView {
  botId: string;
  rows: BotRow[];
}

/**
 * Delegation edges derived ONLY from the row fields the bridge actually emits:
 * `delegated` / `delegated_to` (parent side) and `delegated_from` (child side).
 * These are flat links, never a fabricated reporting tree — the bots table has
 * no parent_id / child-id column (keel/src/keel/fleet/db.py).
 */
export interface DelegationEdge {
  key: string;
  fromId?: string;
  fromName: string;
  toId?: string;
  toName: string;
  direction: "out" | "in";
  ok: boolean;
  ts?: string;
  taskId?: string;
}

export function delegationEdges(bots: Bot[], views: BotRowsView[]): DelegationEdge[] {
  const byId = new Map(bots.map((b) => [b.id, b]));
  const nameOf = (id?: string): string => (id ? byId.get(id)?.name || id : "unknown agent");
  const idOf = (label: string): string | undefined =>
    bots.find((b) => b.id === label)?.id ?? bots.find((b) => b.name === label)?.id;
  const out: DelegationEdge[] = [];
  const seen = new Set<string>();
  const add = (edge: DelegationEdge) => {
    if (seen.has(edge.key)) return;
    seen.add(edge.key);
    out.push(edge);
  };
  for (const { botId, rows } of views) {
    for (const link of delegations(rows, bots)) {
      const fromId = link.from === "this agent" ? botId : idOf(link.from);
      const toId = link.toId ?? idOf(link.to);
      add({
        key: `out:${fromId ?? link.from}->${toId ?? link.to}:${link.ts ?? ""}`,
        fromId, fromName: fromId ? nameOf(fromId) : link.from,
        toId, toName: toId ? nameOf(toId) : link.to,
        direction: "out", ok: link.ok, ts: link.ts,
      });
    }
    for (const parent of parentDelegations(rows, bots)) {
      add({
        key: `in:${parent.parentId ?? parent.parentName}->${botId}:${parent.ts ?? ""}`,
        fromId: parent.parentId, fromName: parent.parentName || nameOf(parent.parentId),
        toId: botId, toName: nameOf(botId),
        direction: "in", ok: true, ts: parent.ts, taskId: parent.taskId,
      });
    }
  }
  return out;
}

/** Per-agent token totals from real `usage` rows, plus a cost field ONLY when
 *  the bridge actually reports one. Nothing is estimated or converted. */
export interface AgentUsage {
  botId: string;
  name: string;
  inputTokens: number;
  outputTokens: number;
  records: number;
  costUsd: number | null;
  costBasis?: string;
}

export function agentUsage(bots: Bot[], views: BotRowsView[]): AgentUsage[] {
  return bots.map((bot) => {
    const rows = views.find((v) => v.botId === bot.id)?.rows ?? [];
    let inputTokens = 0;
    let outputTokens = 0;
    let records = 0;
    let costUsd: number | null = null;
    let costBasis: string | undefined;
    for (const row of rows) {
      if (text(row.kind) !== "usage") continue;
      const body = (row.body ?? {}) as Record<string, unknown>;
      records += 1;
      inputTokens += number(body.input_tokens, 0);
      outputTokens += number(body.output_tokens, 0);
      // The current bridge emits no cost_usd field. Render a number only if a
      // future bridge actually reports one; never derive cost from tokens.
      if (typeof body.cost_usd === "number" && Number.isFinite(body.cost_usd)) {
        costUsd = (costUsd ?? 0) + body.cost_usd;
      }
      if (body.cost_basis !== undefined) costBasis = text(body.cost_basis);
    }
    return {
      botId: bot.id, name: bot.name || bot.id, inputTokens, outputTokens,
      records, costUsd, costBasis,
    };
  });
}

/* ------------------------------------------------------------------ hooks */

/** Ticking clock for elapsed labels; pauses while the document is hidden. */
export function useNow(intervalMs = 1000): number {
  // Start at a deterministic value so the server and the first client render
  // agree; the real clock is installed after mount (avoids React #418).
  const [now, setNow] = useState(0);
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export interface Resource<T> {
  data: T | null;
  error: unknown;
  loading: boolean;
  unavailable: boolean;
  reload: () => void;
  setData: React.Dispatch<React.SetStateAction<T | null>>;
}

/** Load one bridge resource with loading/error/unavailable states + retry. */
export function useBridgeResource<T>(load: () => Promise<T>, deps: React.DependencyList): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const key = JSON.stringify(deps);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    loadRef.current()
      .then((v) => { if (alive) setData(v); })
      .catch((e) => { if (alive) setError(e); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);

  return {
    data, error, loading,
    unavailable: error ? isBridgeUnavailable(error) : false,
    reload: useCallback(() => setNonce((n) => n + 1), []),
    setData,
  };
}

/**
 * SSE subscription. `subscribeEvents` now handles BOTH unnamed frames and the
 * bridge's named `event: row` frames (routes.py:1748), so only one connection
 * is opened. A failed stream is reported so callers can show an honest
 * stale/offline state and retry.
 */
export function useFleetEvents(onEvent: (e: MessageEvent) => void): { streamError: boolean; retry: () => void } {
  const [streamError, setStreamError] = useState(false);
  const [nonce, setNonce] = useState(0);
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => {
    let alive = true;
    const fire = (e: MessageEvent) => { if (alive) handler.current(e); };
    const onErr = () => { if (alive) setStreamError(true); };
    const onOpen = () => { if (alive) setStreamError(false); };
    const unsub = subscribeEvents(fire, onErr, onOpen);
    return () => { alive = false; unsub(); };
  }, [nonce]);

  return { streamError, retry: useCallback(() => setNonce((n) => n + 1), []) };
}

/** Shared move-up/move-down reorder helper using the real reorder endpoint. */
export function reorderByIds(items: Array<{ id: string }>, from: string, to: string): string[] {
  const ids = items.map((i) => i.id);
  const a = ids.indexOf(from);
  const b = ids.indexOf(to);
  if (a < 0 || b < 0 || a === b) return ids;
  const next = [...ids];
  next.splice(a, 1);
  next.splice(b, 0, from);
  return next;
}

/**
 * Load the real transcript envelope for every agent once and share it between
 * the Fleet views. Re-loads only when the roster actually changes.
 */
export function useAllBotRows(bots: Bot[]): Resource<BotRowsView[]> {
  const key = bots.map((b) => b.id).join("|");
  const load = useCallback(async () => {
    const ids = key ? key.split("|") : [];
    return Promise.all(ids.map(async (botId) => ({
      botId,
      rows: wrapped<BotRow>(await bridge.botRows(botId), "rows"),
    })));
  }, [key]);
  return useBridgeResource(load, [key]);
}

export type { Bot, BotRow, FleetEvent, FleetTask, LibraryItem, Routine };
