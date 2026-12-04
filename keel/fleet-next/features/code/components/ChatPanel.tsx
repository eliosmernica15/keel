"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { bridge, errMessage, isBridgeUnavailable, subscribeEvents } from "@/lib/api";
import { useApp } from "@/lib/state";
import type { Bot, BotRow } from "@/lib/types";
import { Badge, Button, IconButton, Skeleton, TextField } from "@/components/ui";
import { Icon } from "@/components/icons";
import Composer from "@/features/cowork/Composer";
import Timeline from "@/features/cowork/Timeline";
import { LiveBubble, StreamBuffer } from "@/features/cowork/LiveStream";
import { deriveStatus, findRowMatches, formatTime, textOf, toBots, toRows, type RowView } from "@/features/cowork/shared";
import s from "./ChatPanel.module.css";

const WINDOW_SIZE = 100;
const WINDOW_PAGE = 50;

interface ChatPanelProps {
  projectId: string | null;
  project: any;
  trusted: boolean;
  narrow: boolean;
}

function unwrapBot(input: unknown): Bot | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const bot = (obj.bot ?? obj) as Record<string, unknown>;
  return typeof bot.id === "string" ? (bot as unknown as Bot) : null;
}

export default function ChatPanel({ projectId, project, trusted, narrow }: ChatPanelProps) {
  const { notify, reduceMotion, registerCommands } = useApp();

  const [bots, setBots] = useState<Bot[]>([]);
  const [botsLoading, setBotsLoading] = useState(true);
  const [botId, setBotId] = useState<string | null>(null);
  const [rows, setRows] = useState<RowView[]>([]);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [streamKey, setStreamKey] = useState(0);
  const [sendError, setSendError] = useState<string | null>(null);
  const [windowCount, setWindowCount] = useState(WINDOW_SIZE);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(-1);
  const [showJump, setShowJump] = useState(false);

  const botIdRef = useRef<string | null>(null);
  const rowsReq = useRef(0);
  const lastEventSeq = useRef(0);
  const lastAttempt = useRef<{ text: string; uploaded: any[]; botId: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const scrollRestore = useRef<{ seq: string | null; offset: number; distance: number } | null>(null);
  const pendingSeq = useRef<string | null>(null);
  const streamRef = useRef<StreamBuffer | null>(null);
  if (!streamRef.current) streamRef.current = new StreamBuffer();
  const stream = streamRef.current;

  useEffect(() => { botIdRef.current = botId; }, [botId]);
  useEffect(() => () => stream.dispose(), [stream]);

  const loadBots = useCallback(async () => {
    setBotsLoading(true);
    try {
      setBots(toBots(await bridge.listBots()));
    } catch (err) {
      console.error("Failed to load bots:", err);
    } finally { setBotsLoading(false); }
  }, []);

  const loadRows = useCallback(async (id?: string | null) => {
    const target = id ?? botIdRef.current;
    if (!target) { setRows([]); return; }
    const req = ++rowsReq.current;
    setRowsLoading(true);
    try {
      const next = toRows(await bridge.botRows(target));
      if (req === rowsReq.current) setRows(next);
    } catch (err) {
      if (req === rowsReq.current) {
        console.error("Failed to load rows:", err);
      }
    } finally { if (req === rowsReq.current) setRowsLoading(false); }
  }, []);

  const selectBot = useCallback((id: string | null) => {
    setBotId(id);
    setSendError(null);
    setRowsError(null);
    setSearchOpen(false); setQuery(""); setActiveMatch(-1);
    setWindowCount(WINDOW_SIZE);
    scrollRestore.current = null; pendingSeq.current = null;
    stream.clear();
    lastEventSeq.current = 0;
    lastAttempt.current = null;
  }, [stream]);

  const [rowsError, setRowsError] = useState<string | null>(null);

  useEffect(() => {
    void loadBots();
  }, [loadBots]);

  useEffect(() => {
    stream.clear();
    setWindowCount(WINDOW_SIZE);
    setSearchOpen(false); setQuery(""); setActiveMatch(-1);
    scrollRestore.current = null; pendingSeq.current = null;
    if (!botId) { setRows([]); setBusy(false); return; }
    void loadRows(botId);
  }, [botId, loadRows, stream]);

  // Live event stream
  useEffect(() => {
    let disposed = false;
    lastEventSeq.current = 0;
    const unsubscribe = subscribeEvents(
      (message: MessageEvent) => {
        if (disposed) return;
        let ev: Record<string, unknown>;
        try { ev = JSON.parse(message.data) as Record<string, unknown>; } catch { return; }
        if (!ev || typeof ev !== "object") return;

        const seq = typeof ev.seq === "number" ? ev.seq : typeof ev.cursor === "number" ? ev.cursor : null;
        if (seq != null) {
          if (seq <= lastEventSeq.current) return;
          lastEventSeq.current = seq;
        }

        const eventBot = typeof ev.bot_id === "string" ? ev.bot_id : null;
        if (eventBot && eventBot !== botIdRef.current) return;

        if (ev.type === "stream" || ev.kind === "stream") {
          const delta = typeof ev.delta === "string" ? ev.delta : typeof ev.text === "string" ? ev.text : "";
          stream.append(delta);
          return;
        }

        if (ev.kind === "error" || ev.type === "error") {
          setStreaming(false); setBusy(false);
          stream.clear();
          return;
        }

        const durable = ["turn_end", "message", "step", "approval", "ask", "notice", "plan"];
        if (typeof ev.kind === "string" && durable.includes(ev.kind)) {
          if (ev.kind === "turn_end") {
            setBusy(false);
            setStreaming(false);
            stream.clear();
          }
          if (botIdRef.current) void loadRows(botIdRef.current);
        }
      },
      () => {
        if (disposed) return;
        setStreaming(true);
      },
    );
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [streamKey, loadRows, stream]);

  // Stream subscription for scrolling
  useEffect(() => stream.subscribe(() => {
    setStreaming(stream.getLiveSnapshot());
    if (!atBottom.current) return;
    const el = scrollRef.current;
    if (!el) return;
    requestAnimationFrame(() => { if (atBottom.current) el.scrollTop = el.scrollHeight; });
  }), [stream]);

  const visibleRows = rows.length > windowCount ? rows.slice(rows.length - windowCount) : rows;
  const hiddenCount = rows.length - visibleRows.length;
  const matches = findRowMatches(rows, query);
  const activeSeq = searchOpen && activeMatch >= 0 ? matches[activeMatch]?.seq ?? null : null;

  const bot = bots.find((b) => b.id === botId) ?? null;
  const status = deriveStatus(bot, rows, busy || streaming, new Set());
  const liveBubble = <LiveBubble stream={stream} active={streaming || busy} botName={bot?.name ?? "Keel"} />;

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    atBottom.current = near;
    setShowJump(!near);
  }, []);

  const showEarlier = useCallback(() => {
    const el = scrollRef.current;
    if (el) scrollRestore.current = { seq: null, offset: 0, distance: Math.max(0, el.scrollHeight - el.scrollTop) };
    setWindowCount((count) => Math.min(rows.length, count + WINDOW_PAGE));
  }, [rows.length]);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (hiddenCount > 0) {
      scrollRestore.current = { seq: null, offset: 0, distance: 0 };
      setWindowCount(WINDOW_SIZE);
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
    }
    atBottom.current = true; setShowJump(false);
  }, [hiddenCount, reduceMotion]);

  const handleSearch = useCallback((value: string) => {
    setQuery(value);
    setActiveMatch(-1);
  }, []);

  const stepMatch = useCallback((delta: number) => {
    if (!matches.length) return;
    const base = activeMatch < 0 ? (delta > 0 ? -1 : 0) : activeMatch;
    setActiveMatch((base + delta + matches.length) % matches.length);
  }, [matches.length, activeMatch]);

  const selectMatch = useCallback((index: number) => {
    const match = matches[index];
    if (!match) return;
    setActiveMatch(index);
    pendingSeq.current = String(match.seq);
    const windowStart = rows.length - visibleRows.length;
    if (match.index < windowStart) {
      setWindowCount(rows.length - match.index + Math.floor(WINDOW_SIZE / 2));
    }
  }, [matches, rows.length, visibleRows.length]);

  const openSearch = useCallback(() => {
    if (!botIdRef.current) return;
    setSearchOpen(true);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false); setActiveMatch(-1);
  }, []);

  const createTask = useCallback(async (): Promise<Bot | null> => {
    try {
      const created = unwrapBot(await bridge.createBot({
        name: "Untitled task",
        role: "General assistant",
        engine: "provider",
      }));
      if (!created?.id) throw new Error("The bridge did not return a new task id.");
      setBots((prev) => [created, ...prev]);
      selectBot(created.id);
      notify("New chat task created.", "success");
      return created;
    } catch (err) {
      notify(`Could not create a task: ${errMessage(err)}`, "error");
      return null;
    }
  }, [notify, selectBot]);

  const ensureBot = useCallback(async (): Promise<string | null> => {
    if (botIdRef.current) return botIdRef.current;
    const created = await createTask();
    return created?.id ?? null;
  }, [createTask]);

  const send = useCallback(async (text: string, uploaded: any[], id: string): Promise<boolean> => {
    let content = text;
    if (uploaded.length) {
      const names = uploaded.map((f) => f.name).join(", ");
      content += `\n\n[Library files: ${names}]`;
    }
    if (content.length > 32000) {
      setSendError("Message is too long — the bridge accepts at most 32,000 characters.");
      return false;
    }
    lastAttempt.current = { text, uploaded, botId: id };
    setSendError(null);
    setBusy(true);
    try {
      const result = await bridge.sendMessage(id, { content, mode: "build" }) as { queued?: boolean; busy?: boolean } | null;
      if (result && result.queued === false) {
        await loadRows(id);
        setSendError("The agent is busy — your message was not queued.");
        notify("Agent is busy — message not queued.", "info");
        return false;
      }
      stream.clear();
      await loadRows(id);
      setBusy(false);
      return true;
    } catch (err) {
      const msg = errMessage(err);
      await loadRows(id);
      setBusy(false);
      setSendError(`Message failed: ${msg}`);
      notify(`Message failed: ${msg}`, "error");
      return false;
    }
  }, [loadRows, notify, stream]);

  const stop = useCallback(() => {
    const id = botIdRef.current;
    if (!id) return;
    void (async () => {
      try {
        await bridge.cancel(id);
        setBusy(false); setStreaming(false);
        stream.clear();
        notify("Stop requested.", "info");
        await loadRows(id);
      } catch (err) {
        notify(`Stop failed: ${errMessage(err)}`, "error");
      }
    })();
  }, [loadRows, notify, stream]);

  const composer = (
    <Composer
      key={String(botId ?? "home")}
      botId={botId}
      busy={busy || streaming}
      onSend={send}
      ensureBot={ensureBot}
      onStop={stop}
      mode="build"
      onModeChange={() => {}}
      modelLabel={bot?.model}
      providerLabel={bot?.provider}
      models={[]}
      modelSaving={false}
      onModelChange={() => {}}
      error={sendError}
      onRetry={() => {
        const attempt = lastAttempt.current;
        if (!attempt) { setSendError(null); return; }
        void send(attempt.text, attempt.uploaded, attempt.botId);
      }}
      seed={{ text: "", nonce: 0 }}
      focusSignal={0}
      notify={notify}
    />
  );

  if (!projectId || !trusted) {
    return (
      <div className={s.panel}>
        <div className={s.emptyState}>
          <Icon name={!projectId ? "folder" : "shield"} size={24} />
          <h3>{!projectId ? "No project selected" : "Trust required"}</h3>
          <p>{!projectId ? "Select a project to start chatting." : "Trust the folder to enable chat."}</p>
        </div>
      </div>
    );
  }

  return (
    <div className={s.panel} data-narrow={narrow ? "true" : "false"}>
      <div className={s.header}>
        <div className={s.headerLeft}>
          {!botId && !botsLoading && bots.length > 0 && (
            <select className={s.botSelect} value={String(botId ?? "")} onChange={(e) => selectBot(e.target.value || null)} aria-label="Select task">
              <option value="">New chat…</option>
              {bots.map((b) => <option key={b.id} value={b.id}>{b.name ?? b.id}</option>)}
            </select>
          )}
          {botId && bot && (
            <>
              <h3>{String(bot.name ?? "Chat")}</h3>
              <Badge tone="info" dot>{status.label}</Badge>
            </>
          )}
        </div>
        <div className={s.headerRight}>
          {botId && (
            <Button size="sm" variant="ghost" onClick={() => selectBot(null)}>
              <Icon name="plus" size={13} /> New
            </Button>
          )}
          <IconButton label="Search" onClick={openSearch}><Icon name="search" size={14} /></IconButton>
        </div>
      </div>

      {searchOpen && (
        <div className={s.searchBar}>
          <Icon name="search" size={14} />
          <input
            type="text"
            value={query}
            onChange={(e) => handleSearch(e.target.value)}
            placeholder="Search conversation…"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                if (e.shiftKey) stepMatch(-1);
                else stepMatch(1);
              } else if (e.key === "Escape") closeSearch();
            }}
          />
          {matches.length && (
            <>
              <span className={s.searchCount}>{matches.length} match{matches.length !== 1 ? "es" : ""}</span>
              <IconButton label="Previous" onClick={() => stepMatch(-1)} disabled={matches.length === 0}><Icon name="chevron" size={14} style={{ transform: "rotate(-90deg)" }} /></IconButton>
              <IconButton label="Next" onClick={() => stepMatch(1)} disabled={matches.length === 0}><Icon name="chevron" size={14} style={{ transform: "rotate(90deg)" }} /></IconButton>
            </>
          )}
          <IconButton label="Close" onClick={closeSearch}><Icon name="close" size={14} /></IconButton>
        </div>
      )}

      <div className={s.scroll} ref={scrollRef} onScroll={onScroll} role="log" aria-label="Chat conversation">
        {rowsLoading && rows.length === 0 ? (
          <div className={s.skeletonWrap} aria-label="Loading conversation">
            <Skeleton width="60%" height={18} /><Skeleton width="85%" /><Skeleton width="72%" />
          </div>
        ) : rows.length === 0 && !streaming ? (
          <div className={s.emptyState}>
            <Icon name="cowork" size={26} />
            <h4>No messages yet</h4>
            <p>Send a message below to start a conversation.</p>
          </div>
        ) : (
          <>
            <Timeline
              rows={visibleRows}
              botName={bot?.name ?? "Keel"}
              library={[]}
              usage={null}
              answeredAskIds={new Set()}
              onCopy={() => {}}
              onFork={() => {}}
              onRewind={() => {}}
              onDecide={async () => false}
              onAnswer={async () => false}
              activeSeq={activeSeq}
              live={liveBubble}
            />
            {hiddenCount > 0 && (
              <div className={s.windowBar}>
                <button type="button" className={s.windowEarlier} onClick={showEarlier}>
                  <Icon name="chevron" size={13} /> Show earlier — {Math.min(WINDOW_PAGE, hiddenCount)} of {hiddenCount} hidden
                </button>
              </div>
            )}
          </>
        )}

        {showJump && (
          <button type="button" className={s.jump} onClick={jumpToLatest}>
            <Icon name="chevron" size={14} /> Jump to latest
          </button>
        )}
      </div>

      <div className={s.composerWrap}>{composer}</div>
    </div>
  );
}