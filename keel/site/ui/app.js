"use strict";

/* Keel — public mirror build for https://keel-desktop.vercel.app
   Same UI as the local app (http://127.0.0.1:8744 via `keel serve`), but the
   backend is entirely client-side: this page has NO local bridge, no agent,
   no file access. Chat streams straight from your browser to your provider
   (OpenRouter / Google AI Studio) with the key you save in Settings →
   Providers — the key lives in THIS browser's localStorage and nowhere
   else. Anything that needs a local backend (folder attach, agent runs,
   skills, connectors, import/export) says so honestly in the UI. */

const $ = (id) => document.getElementById(id);
const rootEl = document.querySelector(".app");

/* ========================================================================
   UNIFIED APPLICATION SHELL - New Components
   ======================================================================== */

// Shell state
const shellState = {
  railCollapsed: false,
  contextOpen: false,
  contextWidth: 360,
  railWidth: 240,
  activeContextTab: "files",
  notifications: [],
  commandPaletteOpen: false,
  projectSelectorOpen: false,
  notificationsOpen: false,
  userMenuOpen: false,
  surface: "cowork", // cowork, code, duet, fleet
  project: null,
  connectionStatus: "connecting", // connecting, connected, disconnected
};

// Surface configuration
const surfaces = {
  cowork: { id: "cowork", name: "Cowork", icon: "chat", viewId: "view-cowork", threadId: "thread-cowork", promptId: "prompt-cowork", formId: "form-cowork", sendBtnId: "btn-send-cowork", attachBtnId: "attach-cowork", heroId: "hero-cowork" },
  code: { id: "code", name: "Code", icon: "code", viewId: "view-code", threadId: "thread-code", promptId: "prompt-code", formId: "form-code", sendBtnId: "btn-send-code", attachBtnId: "attach-code", heroId: "start-code" },
  duet: { id: "duet", name: "Duet", icon: "duet", viewId: "view-duet", threadId: "thread-duet", promptId: "prompt-duet", formId: "form-duet", sendBtnId: "btn-send-duet", attachBtnId: "attach-duet", heroId: "hero-duet" },
  fleet: { id: "fleet", name: "Fleet", icon: "fleet", viewId: "view-fleet", threadId: "thread-fleet", promptId: null, formId: null, sendBtnId: null, attachBtnId: null, heroId: "hero-fleet" },
};

const surfaceIds = Object.keys(surfaces);
let currentSurface = "cowork";

// Threads and views for all surfaces
const threads = {
  cowork: $("thread-cowork"),
  code: $("thread-code"),
  duet: $("thread-duet"),
  fleet: $("thread-fleet"),
};

const views = {
  cowork: $("view-cowork"),
  code: $("view-code"),
  duet: $("view-duet"),
  fleet: $("view-fleet"),
};

const prompts = {
  cowork: $("prompt-cowork"),
  code: $("prompt-code"),
  duet: $("prompt-duet"),
  fleet: null,
};

const sendBtns = {
  cowork: $("btn-send-cowork"),
  code: $("btn-send-code"),
  duet: $("btn-send-duet"),
  fleet: null,
};

const state = {
  running: false,
  runSurface: null,
  surface: "cowork",
  sessionId: null,
  turns: 0,
  tokens: 0,
};

const surfaceName = {
  cowork: "Keel Cowork",
  code: "Keel Code",
  duet: "Keel Duet",
  fleet: "Keel Fleet"
};

/* ====================================================================
   mirror build — client-side provider engine (no local bridge exists).
   Keys/models come from THIS browser's localStorage (keel_mirror_settings_v1).
   ==================================================================== */
const MIRROR_SETTINGS_KEY = "keel_mirror_settings_v1";
const MIRROR_USAGE_KEY = "keel_mirror_usage_v1";
const mirrorNote = "Keel is a local, private agent. Install the desktop application from the official website to use this screen with your own files and tools.";
// openrouter/google only — the mirror cannot reach providers that need a
// server-side agent loop. Attribution headers identify Keel to OpenRouter.
const OPENROUTER_ATTRIBUTION = {
  "HTTP-Referer": "https://keel-desktop.vercel.app",
  "X-OpenRouter-Title": "Keel",
  "X-OpenRouter-Categories": "general-chat",
};
const MIRROR_PROVIDER_DEFS = {
  openrouter: {
    name: "openrouter", label: "OpenRouter", tag: "unified gateway · browser → openrouter.ai", hint: "sk-or-.",
    defaultModel: "openrouter/auto",
    verifyUrl: (key) => "https://openrouter.ai/api/v1/auth/key",
    verifyHeaders: (key) => ({ Authorization: `Bearer ${key}`, ...OPENROUTER_ATTRIBUTION }),
    catalogUrl: () => "https://openrouter.ai/api/v1/models",
    catalogHeaders: () => ({ ...OPENROUTER_ATTRIBUTION }),
    parseCatalog: (doc) => (Array.isArray(doc?.data) ? doc.data.map((m) => m?.id) : []),
    chat: (key, model, messages) => ({
      url: "https://openrouter.ai/api/v1/chat/completions",
      init: {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...OPENROUTER_ATTRIBUTION },
        body: JSON.stringify({ model, stream: true, usage: { include: true }, messages }),
      },
      extractDelta: (evt) => evt?.choices?.[0]?.delta?.content || "",
      extractUsage: (evt) => (evt?.usage
        ? { prompt_tokens: evt.usage.prompt_tokens || 0, completion_tokens: evt.usage.completion_tokens || 0 }
        : null),
    }),
  },
  google: {
    name: "google", label: "Google AI Studio", tag: "gemini · browser → googleapis.com", hint: "AIza.",
    defaultModel: "gemini-2.0-flash",
    verifyUrl: (key) => `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
    verifyHeaders: () => ({}),
    catalogUrl: (key) => `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
    catalogHeaders: () => ({}),
    parseCatalog: (doc) => (Array.isArray(doc?.models) ? doc.models.map((m) => String(m?.name || "").replace(/^models\//, "")) : []),
    chat: (key, model, messages) => {
      const toParts = (content) => {
        if (typeof content === "string") return content.trim() ? [{ text: content }] : [];
        const parts = [];
        for (const p of content || []) {
          if (p.type === "text" && p.text) parts.push({ text: p.text });
          else if (p.type === "image_url" && p.image_url?.url) {
            const m = /^data:([^;]+);base64,(.*)$/.exec(p.image_url.url);
            if (m) parts.push({ inlineData: { mimeType: m[1], data: m[2] } });
          }
        }
        return parts;
      };
      const sys = messages.find((m) => m.role === "system");
      const convo = messages.filter((m) => m.role !== "system");
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`,
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(sys ? { systemInstruction: { parts: toParts(sys.content) } } : {}),
            contents: convo.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: toParts(m.content) })),
          }),
        },
        extractDelta: (evt) => (evt?.candidates?.[0]?.content?.parts || []).map((p) => p?.text || "").join(""),
        extractUsage: (evt) => (evt?.usageMetadata
          ? { prompt_tokens: evt.usageMetadata.promptTokenCount || 0, completion_tokens: evt.usageMetadata.candidatesTokenCount || 0 }
          : null),
      };
    },
  },
};
function loadMirrorSettings() {
  try { return JSON.parse(localStorage.getItem(MIRROR_SETTINGS_KEY) || "{}") || {}; } catch { return {}; }
}
let mirrorSettings = loadMirrorSettings();
const getProviders = () => (mirrorSettings.providers && typeof mirrorSettings.providers === "object" ? mirrorSettings.providers : {});
const configuredProvider = () => {
  const p = getProviders();
  if (p.openrouter?.key) return "openrouter";
  if (p.google?.key) return "google";
  return null;
};
const providerModel = (name) => (getProviders()[name] && getProviders()[name].model) || MIRROR_PROVIDER_DEFS[name].defaultModel;
function saveMirrorSettings(patch) {
  mirrorSettings = {
    ...mirrorSettings,
    ...patch,
    ui: { ...(mirrorSettings.ui || {}), ...(patch.ui || {}) },
    providerConfig: {
      ...(mirrorSettings.providerConfig || {}),
      ...(patch.providerConfig || {}),
      models: { ...((mirrorSettings.providerConfig || {}).models || {}), ...((patch.providerConfig || {}).models || {}) },
    },
  };
  try { localStorage.setItem(MIRROR_SETTINGS_KEY, JSON.stringify(mirrorSettings)); } catch {}
  return mirrorSettings;
}
function loadUsage() {
  try { return JSON.parse(sessionStorage.getItem(MIRROR_USAGE_KEY) || '{"prompts":0,"replies":0,"tokens":0}'); } catch { return { prompts: 0, replies: 0, tokens: 0 }; }
}
function bumpUsage(kind) {
  try {
    const u = loadUsage();
    u[kind] = (u[kind] || 0) + 1;
    sessionStorage.setItem(MIRROR_USAGE_KEY, JSON.stringify(u));
  } catch {}
  if (typeof refreshUsage === "function") refreshUsage();
}
function bumpTokens(n) {
  if (!n) return;
  try {
    const u = loadUsage();
    u.tokens = (u.tokens || 0) + n;
    sessionStorage.setItem(MIRROR_USAGE_KEY, JSON.stringify(u));
  } catch {}
  if (typeof refreshUsage === "function") refreshUsage();
}
function fetchCatalog(name) {
  const def = MIRROR_PROVIDER_DEFS[name];
  const key = getProviders()[name]?.key || "";
  // Local Keel bridge first: the bundled offline catalog works without network.
  // The public mirror falls back to the provider's live catalog.
  return fetch(`/api/model-catalog/${encodeURIComponent(name)}`, { headers: fsHeaders() })
    .then((r) => { if (!r.ok) throw new Error(`offline catalog ${r.status}`); return r.json(); })
    .then((doc) => (Array.isArray(doc?.models) ? doc.models : []).filter(Boolean).slice(0, 300))
    .catch(() => fetch(def.catalogUrl(key), { headers: def.catalogHeaders() })
      .then((r) => { if (!r.ok) throw new Error(`catalog http ${r.status}`); return r.json(); })
      .then((doc) => def.parseCatalog(doc).filter(Boolean).slice(0, 300)));
}

/* local(Storage)-only helpers used across modules */
const fsToken = () => {
  const p = new URLSearchParams(location.search);
  return p.get("t") || sessionStorage.getItem("keel_token") || "";
};
const fsHeaders = () => ({ "X-Keel-Token": fsToken() });
const jsonHeaders = () => ({ ...fsHeaders(), "Content-Type": "application/json" });
const els = (sel, root = document) => [...root.querySelectorAll(sel)];

/* ============================================================ surfaces */

function setSurface(name, { focus = true } = {}) {
  if (!views[name]) return;
  state.surface = name;
  for (const [key, view] of Object.entries(views)) {
    view.classList.toggle("hidden", key !== name);
  }
  for (const key of Object.keys(views)) {
    const seg = $(`seg-${key}`);
    const on = key === name;
    seg.classList.toggle("on", on);
    seg.setAttribute("aria-selected", String(on));
  }
  $("head-title").textContent = state.sessionId
    ? `session ${String(state.sessionId).slice(0, 8)}`
    : surfaceName[name];
  try { localStorage.setItem("keel_surface", name); } catch { /* private mode */ }
  applySurfaceBadge();
  if (focus) prompts[name]?.focus();
}

/* C2.5 — per-surface agent and permission defaults from the Python runtime. */
let surfaceConfig = {};
function applySurfaceBadge() {
  const badge = document.querySelector(".surface-agent-badge");
  if (!badge) return;
  const cfg = surfaceConfig[state.surface];
  badge.textContent = cfg
    ? `${cfg.name} · ${cfg.default_agent} · ${cfg.permission_mode}` : "";
}
async function loadSurfaceConfig() {
  // `agent.ready` is the real bridge probe (/api/health). The mock bridge
  // object below is never live, so gating local-only controls on its flag
  // left them permanently disconnected even inside the installed app.
  if (!agent.ready) return;
  try {
    const res = await fetch("/api/surfaces", { headers: fsHeaders() });
    if (!res.ok) return;
    const doc = await res.json();
    // The bridge keys surfaces by id (cowork/code/duet/fleet); this UI keeps
    // the persisted view keys (chat/code). Index by `view`, first entry wins,
    // so the badge matches the surface actually on screen.
    surfaceConfig = {};
    for (const s of doc.surfaces || []) {
      if (s && s.view && !surfaceConfig[s.view]) surfaceConfig[s.view] = s;
    }
    applySurfaceBadge();
  } catch { /* the mirror works without the bridge */ }
}
// Surface switcher event listeners are now handled in initSurfaceSwitcher()

/* ===================================================================== bridge */
/* mirror build - no local bridge exists. Chat streams client-side to the
   provider you linked in Settings -> Providers (BYOK). */
async function mirrorSend(payload) {
  const surface = state.runSurface;
  bumpUsage("prompts");
  const history = [...threadOf(surface).querySelectorAll(".msg")].map((m) => {
    const role = (m.querySelector(".role")?.textContent || "").trim();
    const text = (m.querySelector(".body")?.textContent || "").trim();
    const isUser = role === "you";
    const isKeel = /^keel/i.test(role);
    return text && (isUser || isKeel) ? { role: isUser ? "user" : "assistant", content: text } : null;
  }).filter(Boolean);
  // the newest user bubble is a short marker; the wire prompt is the real
  // payload (instructions + attachments + workspace text) — swap it in so the
  // provider actually receives the file contents.
  if (payload && typeof payload.prompt === "string" && payload.prompt.trim()) {
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].role === "user") { history[i] = { role: "user", content: payload.prompt }; break; }
    }
  }
  const configured = configuredProvider();
  const named = payload && payload.provider && payload.provider !== "auto"
    && MIRROR_PROVIDER_DEFS[payload.provider] && getProviders()[payload.provider]?.key
    ? payload.provider : null;
  const picked = named || configured;
  if (!picked) {
    appendMessage("assistant", surface === "code" ? "keel code" : surface === "cowork" ? "keel" : "keel", (body) => {
      body.textContent = mirrorNote;
    }, surface);
    bumpUsage("replies");
    finishRun();
    return "mirror";
  }
  const def = MIRROR_PROVIDER_DEFS[picked];
  const key = getProviders()[picked].key;
  const model = providerModel(picked);
  const instructions = (uiSettings.instructions || "").trim();
  const images = Array.isArray(payload?.images) ? payload.images : [];
  const messages = [
    ...(instructions ? [{ role: "system", content: instructions }] : []),
    ...history,
  ];
  if (images.length) {
    // fold the attached images into the final user turn (OpenAI-compatible shape;
    // the Google def converts to inline_data parts)
    const last = messages[messages.length - 1];
    const text = last && last.role === "user" && typeof last.content === "string" ? last.content : "";
    const parts = [];
    if (text.trim()) parts.push({ type: "text", text });
    for (const img of images) parts.push({ type: "image_url", image_url: { url: `data:${img.mime};base64,${img.data}` } });
    messages[messages.length - 1] = { role: "user", content: parts };
  }
  const holder = { body: null };
  appendMessage("assistant", surface === "code" ? "keel code" : surface === "cowork" ? "keel" : "keel", (body) => {
    holder.body = body;
    body.textContent = "";
  }, surface);
  const scroll = () => { const t = threadOf(surface); if (t) t.scrollTop = t.scrollHeight; };
  try {
    const { url, init, extractDelta, extractUsage } = def.chat(key, model, messages);
    const resp = await fetch(url, init);
    if (!resp.ok || !resp.body) {
      const text = await resp.text().catch(() => "");
      throw new Error(`http ${resp.status} - ${text.slice(0, 200)}`);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";
    let usage = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const linesOut = buffer.split("\n");
      buffer = linesOut.pop() || "";
      for (const raw of linesOut) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let evt;
        try { evt = JSON.parse(data); } catch { continue; }
        const delta = extractDelta(evt);
        if (delta) {
          full += delta;
          holder.body.textContent = full;
          scroll();
        }
        const u = extractUsage(evt);
        if (u) usage = u;
      }
    }
    if (!holder.body.textContent.trim()) holder.body.textContent = full || "(empty reply)";
    if (usage) {
      bumpTokens((usage.prompt_tokens || 0) + (usage.completion_tokens || 0));
      state.tokens += (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);
    }
    state.turns += 1;
    const tEl = $("turn-count"); if (tEl) tEl.textContent = `${state.turns} turns`;
    const kEl = $("token-count"); if (kEl) kEl.textContent = `${state.tokens} tokens`;
    updateRing();
  } catch (err) {
    holder.body.textContent = `the provider refused: ${String((err && err.message) || err).slice(0, 240)}`;
  }
  bumpUsage("replies");
  finishRun();
  return "mirror";
}
function mkBridge() {
  return {
    live: false,
    send(payload) { return mirrorSend(payload); },
    listen() { return Promise.resolve(() => {}); },
    providers() { return Promise.resolve([]); },
  };
}
const bridge = mkBridge();

/* =====================================================================
   v2 agent path — when this page is served by the local bridge (Keel
   Desktop / `keel serve`), the chat drives the local Python runtime
   through /api/v2: sessions persist in ~/.keel/fleet.db, tools run with
   real Tier-1/2 permissions, and consequential actions wait for your
   approval. On the static mirror, this path is unreachable and the
   client-side engine above handles chat.
   ===================================================================== */

const agent = {
  ready: false,
  sessions: { chat: null, code: null },  // surface -> {id, seq}
  live: null,                           // EventSource for the running surface
  streamEl: null,                       // body element filling with streamed tokens
};

const AGENT_SESSION_KEY = (surface) => "keel_v2_session_" + surface;

async function agentProbe() {
  try {
    const r = await fetch("/api/health", { headers: fsHeaders(), cache: "no-store" });
    agent.ready = r.ok;
  } catch {
    agent.ready = false;
  }
  return agent.ready;
}

async function agentEnsureSession(surface, create) {
  const cached = agent.sessions[surface];
  if (cached) return cached;
  const stored = localStorage.getItem(AGENT_SESSION_KEY(surface));
  if (stored) {
    try {
      const r = await fetch("/api/v2/sessions/" + encodeURIComponent(stored),
                            { headers: fsHeaders() });
      if (r.ok) {
        agent.sessions[surface] = {
          id: stored,
          seq: Number(localStorage.getItem("keel_v2_seq_" + surface) || 0),
        };
        return agent.sessions[surface];
      }
    } catch { /* stale session id — re-create */ }
    localStorage.removeItem(AGENT_SESSION_KEY(surface));
  }
  if (!create) return null;
  const r = await fetch("/api/v2/sessions", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ title: "session " + surface }),
  });
  if (!r.ok) return null;
  const doc = await r.json();
  agent.sessions[surface] = { id: doc.id, seq: 0 };
  localStorage.setItem(AGENT_SESSION_KEY(surface), doc.id);
  return agent.sessions[surface];
}

function setAgentHeader(surface) {
  const sess = agent.sessions[surface];
  const label = sess ? `session ${String(sess.id).slice(0, 8)}` : surfaceName[surface];
  $("head-title").textContent = label;
  const tag = $("session-id-label");
  if (tag && sess) tag.textContent = label;
}

async function restoreAgentSession(surface) {
  if (!agent.ready) return;
  const sess = await agentEnsureSession(surface, false);
  if (!sess) return;
  try {
    const r = await fetch(`/api/v2/sessions/${encodeURIComponent(sess.id)}/messages`,
                          { headers: fsHeaders() });
    if (!r.ok) return;
    const doc = await r.json();
    const label = surface === "code" ? "keel code" : surface === "cowork" ? "keel" : "keel";
    for (const m of doc.messages || []) {
      const isUser = m.role === "user";
      appendMessage(isUser ? "user" : "assistant", isUser ? "you" : label,
                    (body) => { body.textContent = m.content || ""; }, surface);
    }
    if ((doc.messages || []).length) hideEmptyState(surface);
    syncSessionUsage(surface);
    setAgentHeader(surface);
    agentRefreshPending(surface);
  } catch { /* restore is best-effort */ }
}

function streamAppend(text, surface) {
  if (!agent.streamEl) {
    const label = surface === "code" ? "keel code" : surface === "cowork" ? "keel" : "keel";
    agent.streamEl = appendMessage("assistant", label, (body) => { body.textContent = ""; }, surface)
      .querySelector(".body");
  }
  if (agent.streamEl) agent.streamEl.textContent += text;
  threadOf(surface).scrollTop = threadOf(surface).scrollHeight;
}

function streamCommit() {
  agent.streamEl = null;
}

function renderToolLine(evt, surface) {
  const status = evt.status || "running";
  const isError = status === "error";
  appendMessage(isError ? "denied" : "tool", "tool", (body) => {
    const box = el("div", { className: isError ? "tool-result-error" : "tool-call" });
    box.appendChild(el("span", { className: "tool-name", textContent: evt.name || "tool" }));
    box.appendChild(el("span", { className: "tool-status", textContent: " " + status }));
    if (evt.detail) {
      box.appendChild(document.createTextNode("  "));
      box.appendChild(el("span", { className: "tool-detail",
        textContent: String(evt.detail).slice(0, 300) }));
    }
    body.appendChild(box);
  }, surface);
}

function approvalCardExists(id, surface) {
  return !!threadOf(surface).querySelector(`.approval-card[data-id="${CSS.escape(id)}"]`);
}

function renderApprovalCard(evt, surface) {
  const id = evt.approval_id || "";
  if (id && approvalCardExists(id, surface)) return;
  appendMessage("approval", "approval", (body) => {
    const card = el("div", { className: "approval-card", "data-id": id });
    const head = el("div", { className: "approval-head" });
    head.appendChild(el("span", { className: "tool-name",
      textContent: evt.tool_name || "tool" }));
    head.appendChild(el("span", { className: "approval-badge pending",
      textContent: "approval needed" }));
    card.appendChild(head);
    card.appendChild(el("div", { className: "approval-summary",
      textContent: evt.summary || "" }));
    if (evt.explanation) {
      card.appendChild(el("div", { className: "approval-explain",
        textContent: evt.explanation }));
    }
    if (evt.expires_at) {
      card.appendChild(el("div", { className: "approval-expiry",
        textContent: "expires " + evt.expires_at }));
    }
    const actions = el("div", { className: "approval-actions" });
    const allow = el("button", { className: "btn-approve", type: "button",
      textContent: "Allow once" });
    const deny = el("button", { className: "btn-deny", type: "button",
      textContent: "Deny" });
    allow.addEventListener("click", () => decideApproval(id, "approve", card, surface));
    deny.addEventListener("click", () => decideApproval(id, "reject", card, surface));
    actions.append(allow, deny);
    card.appendChild(actions);
    body.appendChild(card);
  }, surface);
}

async function decideApproval(id, decision, card, surface) {
  const sess = agent.sessions[surface];
  if (!sess) return;
  const buttons = card.querySelectorAll("button");
  buttons.forEach((b) => { b.disabled = true; });
  const r = await fetch(`/api/v2/sessions/${encodeURIComponent(sess.id)}/${decision}`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ approval_id: id }),
  }).catch(() => null);
  const badge = card.querySelector(".approval-badge");
  if (r && r.ok) {
    badge.textContent = decision === "approve" ? "approved once" : "denied";
    badge.className = "approval-badge " + (decision === "approve" ? "ok" : "deny");
    card.querySelector(".approval-actions")?.remove();
  } else if (r && r.status === 404) {
    badge.textContent = "already decided";
    badge.className = "approval-badge deny";
    card.querySelector(".approval-actions")?.remove();
  } else {
    badge.textContent = r ? `failed (http ${r.status})` : "bridge unreachable";
    badge.className = "approval-badge deny";
    buttons.forEach((b) => { b.disabled = false; });
    agentRefreshPending(surface);
  }
}

async function agentRefreshPending(surface) {
  const sess = agent.sessions[surface];
  if (!sess) return;
  try {
    const r = await fetch(`/api/v2/sessions/${encodeURIComponent(sess.id)}/pending`,
                          { headers: fsHeaders() });
    if (!r.ok) return;
    const doc = await r.json();
    for (const a of doc.approvals || []) renderApprovalCard(a, surface);
  } catch { /* best-effort */ }
}

async function syncSessionUsage(surface) {
  // fleet_usage is the source of truth: the live `usage` event is only a
  // progress hint, so re-read the aggregate when a turn finishes.
  const sess = agent.sessions[surface];
  if (!sess) return;
  try {
    const r = await fetch(`/api/v2/sessions/${encodeURIComponent(sess.id)}`,
                          { headers: fsHeaders() });
    if (!r.ok) return;
    const doc = await r.json();
    const u = doc.session && doc.session.usage;
    if (!u) return;
    state.tokens = (u.input_tokens || 0) + (u.output_tokens || 0);
    const el = $("token-count");
    if (el) el.textContent = `${state.tokens} tokens`;
    updateRing();
  } catch { /* best-effort */ }
}

function markApprovalResolved(evt, surface) {
  const card = threadOf(surface).querySelector(
    `.approval-card[data-id="${CSS.escape(evt.approval_id || "")}"]`);
  if (!card) return;
  const approved = evt.status === "approved";
  const badge = card.querySelector(".approval-badge");
  badge.textContent = approved ? `approved (${evt.decision || "once"})` : (evt.status || "denied");
  badge.className = "approval-badge " + (approved ? "ok" : "deny");
  card.querySelector(".approval-actions")?.remove();
}

function showStop() {
  const btn = $("btn-stop");
  if (btn) { btn.hidden = false; btn.disabled = false; btn.textContent = "Stop"; }
}

function hideStop() {
  const btn = $("btn-stop");
  if (btn) btn.hidden = true;
}

function agentEvent(evt, surface) {
  const sess = agent.sessions[surface];
  if (sess && typeof evt.seq === "number" && evt.seq > 0) {
    sess.seq = Math.max(sess.seq || 0, evt.seq);
    try { localStorage.setItem("keel_v2_seq_" + surface, String(sess.seq)); } catch {}
  }
  switch (evt.type) {
    case "token":
      streamAppend(evt.text || "", surface);
      return;
    case "assistant":
      if (agent.streamEl) streamCommit();
      else if (evt.text) {
        const label = surface === "code" ? "keel code" : surface === "cowork" ? "keel" : "keel";
        appendMessage("assistant", label, (body) => { body.textContent = evt.text; }, surface);
      }
      return;
    case "user":
      return;  // the sender renders their own bubble
    case "tool":
      renderToolLine(evt, surface);
      return;
    case "notice":
      systemNote(evt.text || "", evt.level === "error" ? "denied" : "system", surface);
      return;
    case "approval":
      if (evt.status === "pending") renderApprovalCard(evt, surface);
      else markApprovalResolved(evt, surface);
      return;
    case "usage":
      if (typeof evt.input_tokens === "number") {
        state.tokens += (evt.input_tokens || 0) + (evt.output_tokens || 0);
        const el = $("token-count");
        if (el) el.textContent = `${state.tokens} tokens`;
        updateRing();
      }
      return;
    case "done": {
      streamCommit();
      if (agent.live) { agent.live.close(); agent.live = null; }
      hideStop();
      finishRun();
      const u = evt.usage || {};
      renderResult({
        num_turns: evt.num_turns,
        usage: { input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0 },
        stop_reason: evt.terminal_reason,
        is_error: evt.terminal_reason !== "completed",
        total_cost_usd: null,  // cost basis is unknown until a provider reports it
      }, surface, false);  // the usage event already counted this turn
      syncSessionUsage(surface);  // then trust the server aggregate
      setAgentHeader(surface);
      agentRefreshPending(surface);
      return;
    }
    default:
      return;
  }
}

function startAgentStream(surface, sess) {
  const url = `/api/v2/sessions/${encodeURIComponent(sess.id)}/events?since=${sess.seq || 0}`;
  if (agent.live) { try { agent.live.close(); } catch {} }
  const es = new EventSource(url);
  agent.live = es;
  es.onmessage = (e) => {
    try {
      const evt = JSON.parse(e.data);
      agentEvent(evt, surface);
    } catch { /* malformed frame */ }
  };
  es.onerror = () => {
    // EventSource reconnects automatically; terminal events close it via 'done'.
  };
}

async function agentRun(surface, wire, images) {
  state.runSurface = surface;
  const sess = await agentEnsureSession(surface, true);
  if (!sess) {
    systemNote("agent unavailable — is the bridge running?", "denied", surface);
    finishRun();
    return;
  }
  setAgentHeader(surface);
  try {
    const body = { text: wire, permission_mode: currentMode() };
    if (images && images.length) body.images = images;
    const r = await fetch(`/api/v2/sessions/${encodeURIComponent(sess.id)}/messages`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(body),
    });
    if (r.status === 409) {
      systemNote("a turn is already running — wait for it, or press Stop", "denied", surface);
      finishRun();
      return;
    }
    if (!r.ok) {
      systemNote(`bridge refused (http ${r.status})`, "denied", surface);
      finishRun();
      return;
    }
    showStop();
    startAgentStream(surface, sess);
  } catch (err) {
    systemNote(`bridge unreachable: ${err}`, "denied", surface);
    finishRun();
  }
}

async function agentStopRun() {
  const surface = state.runSurface || state.surface;
  const sess = agent.sessions[surface];
  const btn = $("btn-stop");
  if (btn) { btn.disabled = true; btn.textContent = "stopping…"; }
  if (!sess) return;
  try {
    await fetch(`/api/v2/sessions/${encodeURIComponent(sess.id)}/cancel`,
                { method: "POST", headers: fsHeaders() });
  } catch { /* cancellation is best-effort; the turn ends on the server either way */ }
}

/* ================================================================= rendering */

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key.startsWith("data-") || key === "role" || key.startsWith("aria-")) {
      node.setAttribute(key, String(value));
    } else {
      node[key] = value;
    }
  }
  for (const child of children) {
    if (child == null) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}
const threadOf = (surface) => threads[surface] || threads[state.surface];

function hideEmptyState(surface) {
  const heroIds = {
    cowork: "hero-cowork",
    code: "start-code",
    duet: "hero-duet",
    fleet: "hero-fleet"
  };
  const target = $(heroIds[surface]);
  if (target) target.classList.add("hidden");
}
function showEmptyState(surface) {
  const heroIds = {
    cowork: "hero-cowork",
    code: "start-code",
    duet: "hero-duet",
    fleet: "hero-fleet"
  };
  const target = $(heroIds[surface]);
  if (target) target.classList.remove("hidden");
}

function appendMessage(kind, role, build, surface) {
  const target = threadOf(surface);
  hideEmptyState(surface || state.surface);
  const msg = el("div", { className: `msg ${kind}` });
  msg.appendChild(el("small", { className: "role", textContent: role }));
  const body = el("div", { className: "body" });
  build(body);
  msg.appendChild(body);
  target.appendChild(msg);
  target.scrollTop = target.scrollHeight;
  return msg;
}
function systemNote(text, cls = "system", surface) {
  appendMessage(cls, "system", (body) => { body.textContent = text; }, surface);
}
function renderToolUse(block, surface) {
  appendMessage("tool", "tool call", (body) => {
    const box = el("div", { className: "tool-call" });
    box.appendChild(el("span", { className: "tool-name", textContent: String(block.name) }));
    box.appendChild(document.createTextNode("  " + JSON.stringify(block.input || {})));
    body.appendChild(box);
  }, surface);
}
function renderToolResult(block, surface) {
  const text = String(block.content ?? "");
  const isError = text.startsWith("<tool_use_error>");
  appendMessage(isError ? "denied" : "tool", "tool result", (body) => {
    body.appendChild(el("div", {
      className: isError ? "tool-result-error" : "tool-call",
      textContent: text.slice(0, 4000),
    }));
  }, surface);
}
function renderResult(evt, surface, countTokens = true) {
  const u = evt.usage || {};
  if (countTokens) state.tokens += (u.input_tokens || 0) + (u.output_tokens || 0);
  state.turns = evt.num_turns ?? state.turns + 1;
  appendMessage("result", "result", (body) => {
    const grid = el("div", { className: "result-grid" });
    const cell = (label, value) => {
      const div = el("div");
      div.appendChild(el("span", { textContent: label }));
      div.appendChild(el("strong", { textContent: String(value) }));
      grid.appendChild(div);
    };
    cell("turns", evt.num_turns ?? 0);
    cell("tokens", (u.input_tokens || 0) + (u.output_tokens || 0));
    cell("cost", evt.total_cost_usd == null
      ? "unknown"
      : `$${Number(evt.total_cost_usd).toFixed(4)}`);
    cell("stop", evt.stop_reason ?? "?");
    cell("is error", evt.is_error ? "yes" : "no");
    body.appendChild(grid);
  }, surface);
  $("turn-count").textContent = `${evt.num_turns ?? state.turns} turns`;
  $("token-count").textContent = `${state.tokens} tokens`;
  updateRing();
  notifyResponseDone(evt);
}
function updateRing() {
  const ring = $("usage-ring");
  if (ring) ring.title = `${state.turns} turn(s) · ${state.tokens} token(s) this session`;
}

function handleEvent(evt, surface) {
  const s = surface || state.runSurface || state.surface;
  switch (evt.type) {
    case "system": {
      const sub = evt.subtype;
      if (sub === "init") {
        state.sessionId = evt.session_id;
        $("session-id-label").textContent = `session ${String(evt.session_id).slice(0, 8)}`;
        $("head-title").textContent = `session ${String(evt.session_id).slice(0, 8)}`;
        const toolCount = Array.isArray(evt.tools) ? evt.tools.length : 0;
        const mcp = Array.isArray(evt.mcp_servers) ? evt.mcp_servers.length : 0;
        systemNote(`session started — ${toolCount} tools, ${mcp} MCP server(s), model ${evt.model}`, "system", s);
        return;
      }
      if (sub === "permission_denied") {
        systemNote(`permission denied: ${evt.tool_name} — ${evt.decision_reason}`, "denied", s);
        return;
      }
      if (sub === "informational" || sub === "compact_boundary") {
        systemNote(evt.content || JSON.stringify(evt), "system", s);
        return;
      }
      if (sub === "hook_response") { systemNote(`hook ${evt.hook_name}: ${evt.verdict}`, "system", s); return; }
      return;
    }
    case "assistant": {
      for (const block of evt.message?.content || []) {
        if (block.type === "text") {
          appendMessage("assistant", s === "code" ? "keel code" : "keel", (body) => { body.textContent = block.text; }, s);
        } else if (block.type === "tool_use") {
          renderToolUse(block, s);
        } else if (block.type === "thinking") {
          appendMessage("system", "thinking", (body) => { body.textContent = block.thinking || block.text || ""; }, s);
        }
      }
      return;
    }
    case "user": {
      for (const block of evt.message?.content || []) {
        if (block.type === "tool_result") renderToolResult(block, s);
      }
      return;
    }
    case "result":
      renderResult(evt, s);
      finishRun();
      return;
  }
}

/* ================================================================ control */

function setStatus(text, kind) {
  $("status-text").textContent = text;
  const dot = $("status-dot");
  dot.className = `dot ${kind === "busy" ? "dot-busy" : kind === "err" ? "dot-err" : "dot-ok"}`;
}
function finishRun() {
  state.running = false;
  state.runSurface = null;
  for (const btn of Object.values(sendBtns)) btn.disabled = false;
  setStatus("idle", "ok");
}
function startRun() {
  state.running = true;
  for (const btn of Object.values(sendBtns)) btn.disabled = true;
  setStatus("running…", "busy");
}

const MODE_LABEL = { default: "manual", acceptEdits: "accept edits", dontAsk: "dont ask", bypassPermissions: "bypass" };
const MODE_TO_PROVIDER_ENV = {
  openrouter: "KEEL_OPENROUTER_MODEL", google: "KEEL_GOOGLE_MODEL",
  nvidia: "KEEL_NVIDIA_MODEL", anthropic: "KEEL_ANTHROPIC_MODEL",
};
const currentMode = () => $("mode-select").value;
const acceptRisk = () => $("accept-risk").checked;
const currentProvider = () => providerConfig.preferred || "auto";
const pinnedModelFor = (provider) => (providerConfig.models && providerConfig.models[provider]) || "";

function syncModeUI() {
  const label = MODE_LABEL[currentMode()] || currentMode();
  const cap = label.charAt(0).toUpperCase() + label.slice(1);
  $("mode-pill").textContent = label;
  $("chip-perm-label").textContent = cap;
  $("chip-perm").classList.toggle("bypass", currentMode() === "bypassPermissions");
  document.querySelectorAll("#pop-perm .pop-item").forEach((item) => {
    item.classList.toggle("sel", item.dataset.mode === currentMode());
  });
  $("provider-pill").textContent = currentProvider();
  const pinned = pinnedModelFor(currentProvider());
  $("model-pill-chat").textContent = pinned
    ? `${currentProvider()} · ${pinned.split("/").pop().slice(0, 34)}`
    : `Keel · ${currentProvider()}`;
}
function requestMode(mode) {
  if (mode === "bypassPermissions" && !acceptRisk()) {
    systemNote("bypass requires 'I accept the risk of bypass mode' in Providers → Session — not enabling it.", "denied", state.surface);
    openSettings("providers");
    return false;
  }
  $("mode-select").value = mode;
  syncModeUI();
  return true;
}

function notifyResponseDone(evt) {
  if (!uiSettings.notifications || uiSettings.notifications.response === false) return;
  if (!document.hidden) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    new Notification("Keel finished", {
      body: `${evt.num_turns ?? 0} turn(s) · ${
        ((evt.usage?.input_tokens || 0) + (evt.usage?.output_tokens || 0))} token(s)`,
      icon: "/ui/icons/icon-192.png",
    });
  } catch { /* permission revoked mid-run */ }
}

async function send(surface) {
  const active = surface || state.surface;
  const promptEl = prompts[active];
  const raw = promptEl.value.trim();
  if (!raw || state.running) return;

  const permission_mode = currentMode();
  if (permission_mode === "bypassPermissions" && !acceptRisk()) {
    systemNote("bypass mode requires 'I accept the risk' before sending", "denied", active);
    openSettings("providers");
    return;
  }

  const instructions = (uiSettings.instructions || "").trim();
  const pending = attachments[active].slice();
  const images = pending.filter((f) => f.kind === "image").map((f) => ({ mime: f.mime, data: f.b64, name: f.name }));
  const attachNote = pending.length
    ? `\n\n[attachments: ${pending.map((f) => f.name).join(", ")}]`
    : "";
  const outbound = (instructions ? `${instructions}\n\n` : "") + raw;
  let workspaceBlock = "";
  if (workspaceHandle && workspaceQueued) {
    try {
      const collected = [];
      const skipped = [];
      await collectFromDirectory(workspaceHandle, workspaceName, collected, skipped);
      if (collected.length) {
        workspaceBlock = `\n\n[Workspace: ${workspaceName} — ${collected.length} text file(s), read-only]\n`
          + collected.map((f) => `### ${f.name} (${fmtBytes(f.bytes)})\n${f.content}`).join("\n\n");
      } else {
        systemNote("workspace bound but it has no readable text files — sending without file context", "system", active);
      }
    } catch {
      systemNote("couldn't read the workspace — sending without file context", "system", active);
    }
    workspaceQueued = false;
  }
  const wire = (pending.length ? outbound + attachmentBlock(pending) : outbound) + workspaceBlock;
  appendMessage("user", "you", (body) => { body.textContent = outbound + attachNote; }, active);
  addRecent(raw, active);
  state.runSurface = active;
  attachments[active] = [];
  renderAttachments(active);
  startRun();

  const provider = currentProvider();
  const payload = {
    prompt: wire,
    provider,
    permission_mode,
    accept_risk: acceptRisk(),
    model: pinnedModelFor(provider),
    images,
  };
  const maybePromise = agent.ready ? null : bridge.send(payload);
  if (agent.ready) {
    if (pending.length) {
      // text files already inlined into the wire prompt; images go as base64
      if (images.length) {
        systemNote(`${images.length} image(s) attached — the agent receives them for vision-capable providers`,
                   "system", active);
      }
    }
    agentRun(active, wire, images);
    promptEl.value = "";
    if (promptEl.tagName === "TEXTAREA") promptEl.style.height = "";
    return;
  }
  if (maybePromise && maybePromise.catch) {
    maybePromise.catch((err) => {
      systemNote(`backend error: ${err}`, "denied", state.runSurface || active);
      finishRun();
    });
  }
  promptEl.value = "";
  if (promptEl.tagName === "TEXTAREA") promptEl.style.height = "";
}
function handleEnter(ev, surface) {
  if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); send(surface); }
}
$("form-cowork").addEventListener("submit", (ev) => { ev.preventDefault(); send("cowork"); });
$("form-code").addEventListener("submit", (ev) => { ev.preventDefault(); send("code"); });
$("form-duet").addEventListener("submit", (ev) => { ev.preventDefault(); send("duet"); });
prompts.cowork.addEventListener("keydown", (ev) => handleEnter(ev, "cowork"));
prompts.code.addEventListener("keydown", (ev) => handleEnter(ev, "code"));
prompts.duet.addEventListener("keydown", (ev) => handleEnter(ev, "duet"));
/* ================================================================ attachments
   The + (Add) button opens a per-surface attach menu:

   - Keel Cowork: upload Documents / Images / Spreadsheets / Code files
     (images go to the vision model of the provider you linked);
   - Keel Code:    upload ANYTHING — files, images, .zip archives, and
     whole desktop folders (their text files become read-only context).

   .zip archives are unpacked in the browser (stored + deflate entries) —
   text files come along as inline context. Attachments are inlined into
   the next message. Caps: 8 files, 4 MB each, 12 MB total. */
const attachments = { cowork: [], code: [], duet: [] };
const ATTACH_MAX_FILES = 8;
const ATTACH_MAX_FILE = 4 * 1024 * 1024;
const ATTACH_MAX_TOTAL = 12 * 1024 * 1024;
const DESKTOP_ACCEPT = ".pdf,.doc,.docx,.odt,.rtf,.txt,.md,.markdown,.csv,.tsv,.xls,.xlsx,.ods,.png,.jpg,.jpeg,.gif,.webp,.svg,.json,.xml,.yaml,.yml,.toml,.ini,.cfg,.log,.sql,.css,.html,.htm,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.java,.c,.h,.cpp,.cs,.go,.rs,.rb,.php,.sh,.ps1,.bat,.env,.ipynb";
const attachInput = $("attach-file-input");
/* workspace binding (mirror): the + folder item binds a folder as your
   session workspace — the chip shows its name; its text files are read
   ONCE and ride along with your next message as read-only context. */
let workspaceHandle = null;
let workspaceName = "";
let workspaceQueued = false;
function mirrorBindWorkspace(dirHandle) {
  workspaceHandle = dirHandle;
  workspaceName = dirHandle.name;
  workspaceQueued = true;
  setWorkdirUI(workspaceName);
  const detach = $("pop-workspace-detach");
  if (detach) detach.hidden = false;
  systemNote(`workspace bound: ${workspaceName} — its text files will ride along with your next message as read-only context (no agent on this mirror)`, "system", state.surface);
}
function mirrorUnbindWorkspace() {
  workspaceHandle = null;
  workspaceName = "";
  workspaceQueued = false;
  setWorkdirUI(null);
  const detach = $("pop-workspace-detach");
  if (detach) detach.hidden = true;
  systemNote("workspace detached", "system", state.surface);
}
async function pickAndBindWorkspace(surface) {
  const msg = "Picking a folder needs Chrome or Edge on this page — use Attach files… instead.";
  if (!window.showDirectoryPicker) {
    systemNote(msg, "system", surface);
    return;
  }
  let dirHandle;
  try {
    dirHandle = await window.showDirectoryPicker({ mode: "read" });
  } catch (err) {
    if (err && err.name === "AbortError") return;
    systemNote(`couldn't open the folder picker: ${String((err && err.message) || err).slice(0, 120)}`, "system", surface);
    return;
  }
  mirrorBindWorkspace(dirHandle);
}
const attachmentBytes = (list) => list.reduce((sum, f) => sum + f.bytes, 0);
const fmtBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|x-sh|x-sql|sql|csv|x-python|x-rust)|image\/svg\+xml)/;

function renderAttachments(surface) {
  const box = $(`attachments-${surface}`);
  if (!box) return;
  const list = attachments[surface];
  box.textContent = "";
  box.hidden = list.length === 0;
  list.forEach((file, index) => {
    const chip = el("span", { className: "attach-chip", title: file.name });
    const icon = el("svg", { viewBox: "0 0 16 16" });
    icon.innerHTML = file.kind === "image"
      ? '<rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5" cy="6.2" r=".9"/><path d="M3 11.5l3.5-3.5 3 3M9.5 9l1.5-1.5 2.5 2.5"/>'
      : '<path d="M3 3.5a1.5 1.5 0 0 1 1.5-1.5h4.2L13 6.3V12.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 3 12.5z"/><path d="M9 2v4.5h4.5"/>';
    chip.appendChild(icon);
    chip.appendChild(el("span", { className: "n", textContent: file.name }));
    chip.appendChild(el("span", { className: "sz", textContent: (file.kind === "image" ? "image · " : "") + fmtBytes(file.bytes) }));
    const drop = el("button", { className: "x", type: "button", "aria-label": `Remove ${file.name}`, title: "Remove" });
    drop.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
    drop.addEventListener("click", () => {
      attachments[surface].splice(index, 1);
      renderAttachments(surface);
    });
    chip.appendChild(drop);
    box.appendChild(chip);
  });
}
function noteSkipped(surface, reasons) {
  if (!reasons.length) return;
  systemNote(`skipped ${reasons.length}: ${reasons.slice(0, 3).join("; ")}${reasons.length > 3 ? "; …" : ""}`, "system", surface);
}
function attachmentBlock(list) {
  const textFiles = list.filter((f) => f.kind !== "image");
  if (!textFiles.length) return "";
  return `\n\n[Attached files — read-only context, ${textFiles.length} file(s)]\n` + textFiles.map((f) =>
    `### ${f.name} (${fmtBytes(f.bytes)})\n${f.content}`).join("\n\n");
}
function addAttachments(surface, files) {
  const skipped = [];
  let total = attachmentBytes(attachments[surface]);
  for (const file of files) {
    if (attachments[surface].length >= ATTACH_MAX_FILES) { skipped.push(`${file.name} (8-file cap)`); continue; }
    if (file.bytes > ATTACH_MAX_FILE) { skipped.push(`${file.name} (4 MB cap)`); continue; }
    if (total + file.bytes > ATTACH_MAX_TOTAL) { skipped.push(`${file.name} (12 MB per-send cap)`); continue; }
    attachments[surface].push(file);
    total += file.bytes;
  }
  renderAttachments(surface);
  noteSkipped(surface, skipped);
}
async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
async function inflateRaw(compressed) {
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function unzipTexts(file) {
  const buf = await file.arrayBuffer();
  const b = new Uint8Array(buf), dv = new DataView(buf);
  // locate End Of Central Directory (last 64 KiB + 22 bytes)
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip (no end-of-central-directory record)");
  const total = dv.getUint16(eocd + 10, true);
  let offset = dv.getUint32(eocd + 16, true);
  const out = [];
  const td = new TextDecoder();
  for (let n = 0; n < total && out.length < ATTACH_MAX_FILES; n++) {
    if (dv.getUint32(offset, true) !== 0x02014b50) break;
    const method = dv.getUint16(offset + 10, true);
    const compSize = dv.getUint32(offset + 20, true);
    const nameLen = dv.getUint16(offset + 28, true);
    const extraLen = dv.getUint16(offset + 30, true);
    const commentLen = dv.getUint16(offset + 32, true);
    const localOffset = dv.getUint32(offset + 42, true);
    const name = td.decode(b.subarray(offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (dv.getUint32(localOffset, true) !== 0x04034b50) continue;
    const lNameLen = dv.getUint16(localOffset + 26, true);
    const lExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    try {
      const slice = b.subarray(dataStart, dataStart + compSize);
      const raw = method === 0 ? slice : method === 8 ? await inflateRaw(slice) : null;
      if (!raw) continue;
      if (raw.includes(0)) continue; // binary entry
      out.push({ name: `${file.name}/${name}`, bytes: raw.length, kind: "text", content: td.decode(raw) });
    } catch { /* entry unreadable - skip */ }
  }
  if (!out.length) throw new Error("zip contained no readable text files");
  return out;
}
async function fileToAttachment(file) {
  if (file.type && file.type.startsWith("image/")) {
    return { name: file.name, bytes: file.size, kind: "image", mime: file.type, b64: await blobToBase64(file) };
  }
  const isZip = /\.zip$/i.test(file.name) || file.type === "application/zip" || file.type === "application/x-zip-compressed";
  if (isZip) {
    try {
      const entries = await unzipTexts(file);
      return { zip: entries };
    } catch (err) {
      return { skip: `${file.name} (${String((err && err.message) || err).slice(0, 60)})` };
    }
  }
  const text = await file.text();
  if (text.includes("\u0000")) return null; // binary
  if (!TEXT_MIME.test(file.type) && /[\x00-\x08\x0E-\x1F]/.test(text.slice(0, 512))) return null;
  return { name: file.name, bytes: file.size, kind: "text", content: text };
}
async function readFileHandle(handle, relName) {
  try {
    const file = await handle.getFile();
    if (file.size > ATTACH_MAX_FILE) return { skip: `${relName} (4 MB cap)` };
    const text = await file.text();
    if (text.includes("\u0000")) return { skip: `${relName} (binary)` };
    return { file: { name: relName, bytes: file.size, kind: "text", content: text } };
  } catch {
    return { skip: `${relName} (unreadable)` };
  }
}
async function collectFromDirectory(dirHandle, prefix, out, skipped, depth = 0) {
  if (depth > 3 || out.length >= ATTACH_MAX_FILES) return;
  for await (const entry of dirHandle.values()) {
    if (out.length >= ATTACH_MAX_FILES) return;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === "directory") {
      await collectFromDirectory(entry, rel, out, skipped, depth + 1);
    } else if (entry.kind === "file") {
      const result = await readFileHandle(entry, rel);
      if (result.file) out.push(result.file);
      else skipped.push(result.skip);
    }
  }
}

function closeAttachMenu() {
  const menu = $("attach-menu");
  if (!menu) return;
  menu.hidden = true;
  for (const id of ["attach-cowork", "attach-code", "attach-duet"]) $(id).classList.remove("on");
}
function openAttachMenu(surface) {
  const menu = $("attach-menu");
  const btn = $(surface === "code" ? "attach-code" : surface === "duet" ? "attach-duet" : "attach-cowork");
  $("attach-menu-files").querySelector(".ctx-label").textContent = surface === "code"
    ? "Attach files (any type)…"
    : "Attach files (docs, images, spreadsheets, code)…";
  $("attach-menu-folder").querySelector(".ctx-label").textContent = "Select folder as workspace…";
  $("attach-menu-folder").hidden = false;
  const r = btn.getBoundingClientRect();
  menu.hidden = false;
  const h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.left - 4, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.bottom = `${window.innerHeight - r.top + 8}px`;
  menu.style.top = "";
  btn.classList.add("on");
}
function toggleAttachMenu(surface) {
  const menu = $("attach-menu");
  const opening = menu.hidden;
  closeAttachMenu();
  if (opening) openAttachMenu(surface);
}
for (const surface of ["cowork", "code", "duet"]) {
  $(surface === "code" ? "attach-code" : surface === "duet" ? "attach-duet" : "attach-cowork").addEventListener("click", (ev) => {
    ev.stopPropagation();
    toggleAttachMenu(surface);
  });
}
$("attach-menu").addEventListener("click", (ev) => ev.stopPropagation());
document.addEventListener("click", closeAttachMenu);
window.addEventListener("resize", closeAttachMenu);

$("attach-menu-files").addEventListener("click", () => {
  const surface = state.surface;
  closeAttachMenu();
  attachInput.accept = surface === "code" ? "" : DESKTOP_ACCEPT;
  attachInput.click();
});
$("attach-menu-folder").addEventListener("click", () => {
  const surface = state.surface;
  closeAttachMenu();
  // With the local bridge, use its real directory browser so the chosen
  // folder is bound through POST /api/workdir. Without it, keep the honest
  // browser-only workspace binding.
  if (agent.ready) openFsPicker();
  else pickAndBindWorkspace(surface);
});
attachInput.addEventListener("change", async () => {
  const surface = state.surface;
  const ready = [];
  const skipped = [];
  for (const file of attachInput.files || []) {
    try {
      const result = await fileToAttachment(file);
      if (result && result.zip) ready.push(...result.zip);
      else if (result && result.skip) skipped.push(result.skip);
      else if (result) ready.push(result);
      else skipped.push(`${file.name} (binary)`);
    } catch {
      skipped.push(`${file.name} (unreadable)`);
    }
  }
  attachInput.value = "";
  if (ready.length) addAttachments(surface, ready);
  if (skipped.length) noteSkipped(surface, skipped);
});

/* A1.9 — paste/drag images into the composer and fuzzy @file search. */
async function ingestFiles(surface, files) {
  const ready = [], skipped = [];
  for (const file of files) {
    try {
      const result = await fileToAttachment(file);
      if (result && result.zip) ready.push(...result.zip);
      else if (result && result.skip) skipped.push(result.skip);
      else if (result) ready.push(result);
      else skipped.push(`${file.name || "file"} (binary)`);
    } catch {
      skipped.push(`${file.name || "file"} (unreadable)`);
    }
  }
  if (ready.length) addAttachments(surface, ready);
  if (skipped.length) noteSkipped(surface, skipped);
}

const atMenu = el("div", { className: "at-menu", hidden: true });
document.body.appendChild(atMenu);
let atState = { surface: null, start: -1, items: [], index: 0, seq: 0 };
function closeAtMenu() {
  atMenu.hidden = true;
  atState.items = [];
}
async function refreshAtMenu(surface, query) {
  const seq = ++atState.seq;
  if (!agent.ready) { closeAtMenu(); return; }
  try {
    const res = await fetch(`/api/files/search?query=${encodeURIComponent(query)}&limit=12`, { headers: fsHeaders() });
    if (!res.ok || seq !== atState.seq) return;
    const doc = await res.json();
    atState.items = (doc.files || []).slice(0, 12);
    atState.index = 0;
    renderAtMenu();
  } catch { closeAtMenu(); }
}
function renderAtMenu() {
  if (!atState.items.length) { closeAtMenu(); return; }
  atMenu.textContent = "";
  atState.items.forEach((path, i) => {
    const row = el("button", { type: "button", className: `at-row${i === atState.index ? " active" : ""}` });
    row.textContent = path;
    row.addEventListener("mousedown", (ev) => { ev.preventDefault(); insertAtFile(atState.surface, path); });
    atMenu.appendChild(row);
  });
  const input = prompts[atState.surface];
  const r = input.getBoundingClientRect();
  atMenu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - atMenu.offsetWidth - 8))}px`;
  atMenu.style.top = `${Math.max(8, r.top - atMenu.offsetHeight - 6)}px`;
  atMenu.hidden = false;
}
function insertAtFile(surface, path) {
  const input = prompts[surface];
  const end = input.selectionStart;
  const before = input.value.slice(0, atState.start) + "@" + path + " ";
  input.value = before + input.value.slice(end);
  const pos = before.length;
  input.setSelectionRange(pos, pos);
  input.focus();
  closeAtMenu();
}
for (const surface of ["cowork", "code", "duet"]) {
  const input = prompts[surface];
  if (!input) continue;
  const zone = input.closest(".composer") || input.parentElement;
  input.addEventListener("paste", (ev) => {
    const items = Array.from(ev.clipboardData?.items || []);
    const images = items.filter((i) => i.kind === "file" && i.type.startsWith("image/"))
      .map((i) => i.getAsFile()).filter(Boolean);
    if (!images.length) return;
    ev.preventDefault();
    images.forEach((f, i) => {
      if (!f.name) Object.defineProperty(f, "name", { value: `pasted-image-${Date.now()}-${i}.png` });
    });
    ingestFiles(surface, images);
  });
  zone.addEventListener("dragover", (ev) => {
    if (Array.from(ev.dataTransfer?.types || []).includes("Files")) {
      ev.preventDefault();
      zone.classList.add("drag-over");
    }
  });
  zone.addEventListener("dragleave", () => zone.classList.remove("drag-over"));
  zone.addEventListener("drop", (ev) => {
    const files = Array.from(ev.dataTransfer?.files || []);
    if (!files.length) return;
    ev.preventDefault();
    zone.classList.remove("drag-over");
    ingestFiles(surface, files);
  });
  input.addEventListener("input", () => {
    const end = input.selectionStart;
    const prefix = input.value.slice(0, end);
    const match = /@([^\s@]*)$/.exec(prefix);
    if (!match) { closeAtMenu(); return; }
    atState.surface = surface;
    atState.start = end - match[0].length;
    refreshAtMenu(surface, match[1]);
  });
  input.addEventListener("keydown", (ev) => {
    if (atMenu.hidden) return;
    if (ev.key === "Escape") { ev.preventDefault(); closeAtMenu(); }
    else if (ev.key === "ArrowDown") { ev.preventDefault(); atState.index = (atState.index + 1) % atState.items.length; renderAtMenu(); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); atState.index = (atState.index - 1 + atState.items.length) % atState.items.length; renderAtMenu(); }
    else if (ev.key === "Enter" && atState.items.length) { ev.preventDefault(); insertAtFile(surface, atState.items[atState.index]); }
  });
}

/* ================================================================ recents */

const RECENT_KEY = "keel_recents_v1";
const RECENT_CAP = 50;
let recentFilter = "";
let showArchived = false;
let recentsExpanded = false;
function loadRecents() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; }
}
function saveRecents(items) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, RECENT_CAP))); } catch { /* full/private */ }
}
function patchItem(id, patch) {
  saveRecents(loadRecents().map((item) => (item.id === id ? { ...item, ...patch } : item)));
  renderRecents();
}
function addRecent(text, surface) {
  const items = loadRecents();
  items.unshift({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, text, surface, ts: Date.now(), pinned: false, unread: false, archived: false });
  saveRecents(items);
  renderRecents();
}
function togglePin(id) {
  const items = loadRecents();
  const target = items.find((i) => i.id === id);
  patchItem(id, { pinned: !(target && target.pinned) });
}
function toggleUnread(id) {
  const items = loadRecents();
  const target = items.find((i) => i.id === id);
  patchItem(id, { unread: !(target && target.unread) });
}

/* ---------------------------------------------------- chat item context menu */

const recentsMenu = $("recents-menu");
let menuItemId = null;

function populateSectionFlyout(container, currentItem) {
  container.textContent = "";
  const items = loadRecents();
  const names = [...new Set(items.map((i) => i.section).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })).slice(0, 8);
  for (const name of names) {
    const b = el("button", { className: "fly-item", type: "button" });
    b.textContent = name;
    if (currentItem.section === name) b.appendChild(el("span", { className: "tag", textContent: "current" }));
    b.addEventListener("click", () => { patchItem(menuItemId, { section: name }); closeRecentsMenu(); });
    container.appendChild(b);
  }
  const fresh = el("button", { className: "fly-item fly-new", type: "button" });
  fresh.textContent = "New section…";
  fresh.addEventListener("click", () => {
    const name = window.prompt("New section name:");
    if (name && name.trim()) patchItem(menuItemId, { section: name.trim() });
    closeRecentsMenu();
  });
  container.appendChild(fresh);
}

function openRecentsMenu(item, anchor) {
  menuItemId = item.id;
  recentsMenu.hidden = false;
  // position: open upwards when near the bottom
  const mw = 240, mh = recentsMenu.offsetHeight || 320;
  let left = Math.max(8, Math.min(window.innerWidth - mw - 8, anchor.right - mw));
  let top = anchor.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, anchor.top - mh - 6);
  recentsMenu.style.left = `${left}px`;
  recentsMenu.style.top = `${top}px`;
  // reflect item state
  recentsMenu.querySelector('[data-action="unread"] .ctx-label').textContent = item.unread ? "Mark as read" : "Mark as unread";
  recentsMenu.querySelector('[data-action="pin"] .ctx-label').textContent = item.pinned ? "Unpin" : "Pin";
  recentsMenu.querySelector('[data-action="archive"] .ctx-label').textContent = item.archived ? "Unarchive" : "Archive";
  $("ctx-detach").hidden = !item.section;
  // fill flyouts
  populateFlyout("project", $("project-list"), item.project, "Remove from project");
  populateFlyout("group", $("group-list"), item.group, "Move out of group");
  populateSectionFlyout($("section-list"), item);
  anchor.focus?.({ preventScroll: true });
}
function closeRecentsMenu() {
  recentsMenu.hidden = true;
  menuItemId = null;
}
function menuAction(action) {
  const id = menuItemId;
  if (!id) return;
  const items = loadRecents();
  const item = items.find((i) => i.id === id);
  if (!item) { closeRecentsMenu(); return; }
  switch (action) {
    case "unread": toggleUnread(id); break;
    case "pin": togglePin(id); break;
    case "rename": {
      const next = window.prompt("Rename this chat:", item.text);
      if (next && next.trim()) patchItem(id, { text: next.trim() });
      break;
    }
    case "fork": {
      const fork = { ...item, id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, ts: Date.now(), pinned: false, unread: true, archived: false };
      items.unshift(fork);
      saveRecents(items.slice(0, RECENT_CAP));
      renderRecents();
      setSurface(item.surface === "code" ? "code" : "cowork");
      prompts[state.surface].value = item.text;
      updateRing();
      prompts[state.surface].focus();
      systemNote("Forked — prompt ready in a fresh conversation.", "system", state.surface);
      break;
    }
    case "detach":
      patchItem(id, { section: undefined });
      break;
    case "open-new-tab":
      window.open(location.href, "_blank", "noopener");
      break;
    case "open-new-window":
      window.open(location.href, "_blank", "width=1280,height=860,noopener");
      break;
    case "archive":
      patchItem(id, { archived: !item.archived });
      if (!item.archived) systemNote("Archived — hidden from Recents; toggle “Archived” to see it again.", "system", state.surface);
      break;
    case "delete":
      if (!window.confirm("Delete this chat from this machine? This can't be undone.")) break;
      saveRecents(items.filter((i) => i.id !== id));
      renderRecents();
      break;
  }
  closeRecentsMenu();
}
recentsMenu.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-action]");
  if (btn) { ev.stopPropagation(); menuAction(btn.dataset.action); }
});
document.addEventListener("click", (ev) => {
  if (!recentsMenu.hidden && !recentsMenu.contains(ev.target)) closeRecentsMenu();
});
document.addEventListener("keydown", (ev) => {
  if (!recentsMenu.hidden) {
    if (ev.key === "Escape") { closeRecentsMenu(); return; }
    const k = ev.key.toLowerCase();
    if (k === "u") { ev.preventDefault(); menuAction("unread"); }
    else if (k === "p") { ev.preventDefault(); menuAction("pin"); }
    else if (k === "r") { ev.preventDefault(); menuAction("rename"); }
    else if (k === "f") { ev.preventDefault(); menuAction("fork"); }
    else if (k === "a") { ev.preventDefault(); menuAction("archive"); }
    else if (k === "d") { ev.preventDefault(); menuAction("delete"); }
  }
});

function populateFlyout(kind, container, current, clearLabel) {
  container.textContent = "";
  const items = loadRecents();
  const names = [...new Set(items.map((i) => i[kind]).filter(Boolean))].slice(0, 6);
  for (const name of names) {
    const b = el("button", { className: "fly-item", type: "button" });
    b.textContent = name;
    if (name === current) b.appendChild(el("span", { className: "tag", textContent: "current" }));
    b.addEventListener("click", () => { patchItem(menuItemId, { [kind]: name }); closeRecentsMenu(); });
    container.appendChild(b);
  }
  if (current) {
    const clear = el("button", { className: "fly-item fly-clear", type: "button" });
    clear.textContent = clearLabel;
    clear.addEventListener("click", () => { patchItem(menuItemId, { [kind]: undefined }); closeRecentsMenu(); });
    container.appendChild(clear);
  }
  const fresh = el("button", { className: "fly-item fly-new", type: "button" });
  fresh.textContent = kind === "project" ? "New project…" : "New group…";
  fresh.addEventListener("click", () => {
    const name = window.prompt(kind === "project" ? "New project name:" : "New group name:");
    if (name && name.trim()) patchItem(menuItemId, { [kind]: name.trim() });
    closeRecentsMenu();
  });
  container.appendChild(fresh);
}

function refreshArchivedToggle(items) {
  const archived = (items || loadRecents()).filter((i) => i.archived).length;
  const btn = $("btn-show-archived");
  btn.hidden = archived === 0;
  btn.textContent = `Archived (${archived})`;
  btn.classList.toggle("on", showArchived);
}
$("btn-show-archived").addEventListener("click", () => { showArchived = !showArchived; renderRecents(); });

const moreIconSvg = '<svg viewBox="0 0 16 16"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></svg>';

function makeVisitRow(item) {
  const row = el("div", { className: `item${item.pinned ? " pinned" : ""}${item.unread ? " unread" : ""}${item.archived ? " archived" : ""}`, tabindex: "0", role: "button", title: item.text });
  if (item.unread) row.appendChild(el("span", { className: "dot" }));
  const icon = el("svg", { className: "ic", viewBox: "0 0 16 16" });
  icon.innerHTML = item.surface === "code"
    ? '<path d="M5.5 5L2.5 8l3 3M10.5 5l3 3-3 3M9 4l-2 8"/>'
    : '<path d="M9.5 3.5h-5a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h.5v2l2.5-2h2a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2z"/>';
  row.appendChild(icon);
  row.appendChild(el("span", { className: "t", textContent: item.text }));
  const tag = item.project || item.group;
  if (tag) row.appendChild(el("span", { className: "tag-chip", textContent: tag }));
  const more = el("button", { className: "more", "aria-label": "Chat options", type: "button" });
  more.innerHTML = moreIconSvg;
  more.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!recentsMenu.hidden && menuItemId === item.id) { closeRecentsMenu(); return; }
    openRecentsMenu(item, more.getBoundingClientRect());
  });
  row.appendChild(more);
  const launch = () => {
    setSurface(item.surface === "code" ? "code" : "cowork");
    prompts[state.surface].value = item.text;
    patchItem(item.id, { unread: false });
    prompts[state.surface].focus();
  };
  row.addEventListener("click", launch);
  row.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); launch(); } });
  return row;
}

function renderRecents() {
  const items = loadRecents();
  const match = (item) => !recentFilter || item.text.toLowerCase().includes(recentFilter);
  const pinnedList = $("pinned-list");
  const recentsList = $("recents-list");
  const groupsBox = $("recents-groups");
  pinnedList.textContent = "";
  recentsList.textContent = "";
  groupsBox.textContent = "";
  const visible = items.filter((item) => showArchived || !item.archived);
  const pinned = visible.filter((item) => item.pinned && match(item));
  const restAll = visible.filter((item) => !item.pinned && match(item));
  const sectionNames = [...new Set(restAll.map((i) => i.section).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  for (const name of sectionNames) {
    const lbl = el("div", { className: "lbl" });
    lbl.appendChild(el("span", { textContent: name }));
    groupsBox.appendChild(lbl);
    const box = el("div", { className: "recents" });
    for (const item of restAll.filter((i) => i.section === name && match(i))) box.appendChild(makeVisitRow(item));
    groupsBox.appendChild(box);
  }
  for (const item of pinned) pinnedList.appendChild(makeVisitRow(item));
  for (const item of restAll.filter((i) => !i.section).slice(0, recentsExpanded ? RECENT_CAP : 20)) {
    if (match(item)) recentsList.appendChild(makeVisitRow(item));
  }
  $("recents-empty").style.display = items.length === 0 ? "" : "none";
  refreshArchivedToggle(items);
}
$("btn-clear-recents").addEventListener("click", () => {
  if (!confirm("Clear all locally stored prompts? This only affects this machine.")) return;
  saveRecents([]);
  renderRecents();
});
$("btn-search-recents").addEventListener("click", promptRecentsFilter);

/* ===================================================================== wiring */

$("nav-new").addEventListener("click", () => {
  for (const thread of Object.values(threads)) thread.textContent = "";
  $("session-id-label").textContent = "no session";
  $("turn-count").textContent = "0 turns";
  $("token-count").textContent = "0 tokens";
  state.sessionId = null;
  state.turns = 0;
  state.tokens = 0;
  updateRing();
  for (const [key, thread] of Object.entries(threads)) {
    if (!thread.children.length) showEmptyState(key);
  }
  $("head-title").textContent = surfaceName[state.surface];
  setStatus("idle", "ok");
});

/* ------------------------------------------------------------- settings */

let uiSettings = {};
let providerConfig = { preferred: "auto", models: {} };

const settingsPanel = $("settings-panel");
function openSettings(pane = "general") {
  settingsPanel.hidden = false;
  showPane(pane);
  refreshProviders();
}
const openConfig = openSettings; // legacy alias used by legacy handlers
function closeSettings() { settingsPanel.hidden = true; }
$("nav-customize").addEventListener("click", () => openSettings("general"));
$("settings-close").addEventListener("click", closeSettings);
$("settings-backdrop").addEventListener("click", closeSettings);
$("model-pill-chat").addEventListener("click", () => openSettings("providers"));

function showPane(name) {
  els(".rail-item").forEach((b) => b.classList.toggle("on", b.dataset.section === name));
  els(".pane").forEach((p) => p.classList.toggle("on", p.id === `pane-${name}`));
  if (name === "skills") loadSkills();
  if (name === "connectors") loadConnectors();
  if (name === "system") refreshSystem();
  if (name === "admin") loadAdmin();
  if (name === "policies") loadPolicy();
  if (name === "privacy") refreshStorageUsage();
  if (name === "usage") refreshUsage();
  if (name === "keel-code" || name === "keel-desktop") refreshBridgeStatus();
  if (name === "general") hydrateGeneral();
  if (name === "providers") { loadSettings().then(refreshProviders); }
}
els(".rail-item").forEach((btn) => btn.addEventListener("click", () => showPane(btn.dataset.section)));
$("settings-search").addEventListener("input", (ev) => {
  const needle = ev.target.value.trim().toLowerCase();
  els(".rail-item").forEach((btn) => {
    btn.classList.toggle("hidden-by-filter", !!needle && !btn.textContent.toLowerCase().includes(needle));
  });
  els(".rail-group").forEach((group) => {
    let el = group.nextElementSibling;
    let visible = 0;
    while (el && el.classList.contains("rail-item")) {
      if (!el.classList.contains("hidden-by-filter")) visible++;
      el = el.nextElementSibling;
    }
    group.style.display = visible || !needle ? "" : "none";
  });
});

/* mirror: settings live in THIS browser (localStorage), never on a server */
async function loadSettings() {
  const m = loadMirrorSettings();
  uiSettings = m.ui || {};
  providerConfig = m.providerConfig || { preferred: configuredProvider() || "auto", models: {} };
  providerConfig.models = providerConfig.models || {};
  return m;
}

async function saveSettingsPatch(patch) {
  const merged = saveMirrorSettings(patch || {});
  uiSettings = merged.ui || uiSettings;
  providerConfig = merged.providerConfig || providerConfig;
  providerConfig.models = providerConfig.models || {};
  syncModeUI();
  return merged;
}

/* ---------- General section ---------- */

const instructionsEl = $("instructions");
const instructionsMeta = $("instructions-meta");
function hydrateGeneral() {
  $("work-select").value = uiSettings.work || "";
  if (document.activeElement !== instructionsEl) instructionsEl.value = uiSettings.instructions || "";
  instructionsMeta.textContent = `${(uiSettings.instructions || "").length} characters`;
  const font = uiSettings.font || "body";
  els("#font-chips button").forEach((b) => b.classList.toggle("on", b.dataset.font === font));
  document.body.dataset.font = font;
  const motion = uiSettings.motion || "system";
  els("#motion-seg button").forEach((b) => b.classList.toggle("on", b.dataset.motion === motion));
  document.body.classList.toggle("reduce-motion", motion === "reduced");
  const notif = !uiSettings.notifications || uiSettings.notifications.response !== false;
  $("notif-toggle").checked = notif;
  applyTheme(uiSettings.theme || "dark");
}
$("work-select").addEventListener("change", (ev) => {
  saveSettingsPatch({ ui: { work: ev.target.value } }).catch(() => {});
});
instructionsEl.addEventListener("input", () => {
  instructionsMeta.textContent = `${instructionsEl.value.length} characters`;
});
$("save-instructions").addEventListener("click", async () => {
  try {
    await saveSettingsPatch({ ui: { instructions: instructionsEl.value.trim() } });
    instructionsMeta.textContent = `${instructionsEl.value.length} characters · saved`;
    instructionsMeta.className = "hint ok";
  } catch {
    instructionsMeta.textContent = "could not save — is the bridge running?";
    instructionsMeta.className = "hint err";
  }
});
els("#font-chips button").forEach((btn) => btn.addEventListener("click", () => {
  document.body.dataset.font = btn.dataset.font;
  els("#font-chips button").forEach((b) => b.classList.toggle("on", b === btn));
  saveSettingsPatch({ ui: { font: btn.dataset.font } }).catch(() => {});
}));
function applyTheme(mode) {
  if (mode === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", mode);
  document.querySelectorAll("#theme-seg button").forEach((b) => b.classList.toggle("on", b.dataset.theme === mode));
}
els("#theme-seg button").forEach((btn) => btn.addEventListener("click", () => {
  applyTheme(btn.dataset.theme);
  saveSettingsPatch({ ui: { theme: btn.dataset.theme } }).catch(() => {});
}));
els("#motion-seg button").forEach((btn) => btn.addEventListener("click", () => {
  document.body.classList.toggle("reduce-motion", btn.dataset.motion === "reduced");
  els("#motion-seg button").forEach((b) => b.classList.toggle("on", b === btn));
  saveSettingsPatch({ ui: { motion: btn.dataset.motion } }).catch(() => {});
}));
$("notif-toggle").addEventListener("change", async (ev) => {
  const wanted = ev.target.checked;
  if (wanted && typeof Notification !== "undefined" && Notification.permission === "default") {
    try { await Notification.requestPermission(); } catch { /* denied silently */ }
  }
  saveSettingsPatch({ ui: { notifications: { response: wanted } } }).catch(() => {});
});

/* ---------- Providers section ---------- */

const PROVIDER_DEFS = [
  { name: "openrouter", label: "OpenRouter", tag: "browser → openrouter.ai", hint: "sk-or-…" },
  { name: "google", label: "Google AI Studio", tag: "gemini · browser → googleapis.com", hint: "AIza…" },
];

function providerStatusLine(p) {
  if (!p) return { text: "not linked", cls: "unset" };
  return { text: `saved •• ${p.key_hint || "…"} — this browser only`, cls: "", sensitive: true };
}

async function refreshProviders() {
  const providers = getProviders();
  const infoByName = Object.fromEntries(Object.entries(providers).map(([name, entry]) => [
    name, { configured: Boolean(entry && entry.key), key_source: "mirror", key_hint: (entry && entry.hint) || String((entry && entry.key) || "").slice(-4), default_model: MIRROR_PROVIDER_DEFS[name]?.defaultModel },
  ]));
  const linked = Object.keys(MIRROR_PROVIDER_DEFS).filter((name) => infoByName[name]?.configured).length;
  $("rail-configured").textContent = `${linked} linked`;
  const preferred = providerConfig.preferred && providerConfig.preferred !== "auto"
    ? providerConfig.preferred
    : (configuredProvider() || "auto");
  $("preferred-select").value = preferred;
  $("provider-select").value = preferred;

  const wrap = $("provider-rows");
  wrap.textContent = "";
  for (const def of PROVIDER_DEFS) {
    const info = infoByName[def.name] || null;
    const st = providerStatusLine(info);
    const pinned = pinnedModelFor(def.name);
    const row = el("div", { className: `provider-row${info && info.configured ? " is-linked" : ""}`, "data-provider": def.name });
    row.innerHTML = `
      <div class="provider-head">
        <span class="provider-name">${def.label}</span>
        <span class="provider-src${st.cls === "unset" ? " unset" : ""}"${st.sensitive ? ' data-sensitive="true"' : ""}>${st.text}</span>
      </div>
      <div class="provider-model">${info && info.default_model ? `default: ${info.default_model}` : ""}${def.tag ? " · " + def.tag : ""}</div>
      <div class="provider-actions">
        <button class="btn-ghost small save-btn">${info && info.configured && info.key_source === "settings.json" ? "Replace key…" : "Save key…"}</button>
        <button class="btn-ghost small use-btn">Use this provider</button>
        <button class="btn-ghost small models-btn">Models…</button>
        ${info && info.configured ? '<button class="btn-ghost small danger remove-btn">Remove saved key</button>' : ""}
      </div>
      <div class="provider-verify">
        <input type="password" class="key-input" placeholder="${def.hint}" aria-label="API key for ${def.label}" autocomplete="off">
        <button class="btn-primary small verify-btn">Verify &amp; save</button>
        <span class="hint verify-msg"></span>
      </div>
      <div class="provider-models">
        <input class="model-filter" type="text" placeholder="Filter models…" aria-label="Filter models" autocomplete="off">
        <p class="hint models-meta">loading catalog…</p>
        <div class="model-options" role="listbox" aria-label="Models"></div>
        <p class="pinned-line" hidden></p>
      </div>`;
    wrap.appendChild(row);

    const verifyBox = els(".provider-verify", row)[0];
    const modelsBox = els(".provider-models", row)[0];
    const keyInput = els(".key-input", row)[0];
    const verifyMsg = els(".verify-msg", row)[0];

    els(".save-btn", row)[0].addEventListener("click", () => row.classList.toggle("verifying"));
    els(".use-btn", row)[0].addEventListener("click", async () => {
      await saveSettingsPatch({ providerConfig: { preferred: def.name } });
      syncModeUI();
      refreshProviders();
    });
    els(".remove-btn", row)[0]?.addEventListener("click", async () => {
      if (!confirm(`Forget the saved ${def.label} key in this browser?`)) return;
      const next = { ...getProviders() };
      delete next[def.name];
      saveMirrorSettings({ providers: next });
      const msg = els(".verify-msg", row)[0];
      if (msg) { msg.textContent = "forgotten"; msg.className = "hint"; }
      await loadSettings();
      refreshProviders();
    });
    els(".verify-btn", row)[0].addEventListener("click", async () => {
      const key = keyInput.value.trim();
      if (!key) { verifyMsg.textContent = "key is empty"; verifyMsg.className = "hint err"; return; }
      verifyMsg.textContent = "verifying against the provider…";
      verifyMsg.className = "hint";
      const mdef = MIRROR_PROVIDER_DEFS[def.name];
      try {
        const resp = await fetch(mdef.verifyUrl(key), { headers: mdef.verifyHeaders(key) });
        if (!resp.ok) {
          verifyMsg.textContent = `rejected — HTTP ${resp.status}`;
          verifyMsg.className = "hint err";
          return;
        }
        const prior = getProviders()[def.name] || {};
        saveMirrorSettings({ providers: { ...getProviders(), [def.name]: { key, hint: key.slice(-4), model: prior.model || mdef.defaultModel } } });
        verifyMsg.textContent = "saved — this browser only; nothing else can read it";
        verifyMsg.className = "hint ok";
        keyInput.value = "";
        await loadSettings();
        refreshProviders();
      } catch {
        verifyMsg.textContent = "could not reach the provider — offline, or it refused us";
        verifyMsg.className = "hint err";
      }
    });
    els(".models-btn", row)[0].addEventListener("click", async () => {
      const open = row.classList.toggle("models-open");
      if (!open) return;
      const meta = els(".models-meta", row)[0];
      const options = els(".model-options", row)[0];
      const filter = els(".model-filter", row)[0];
      const pinnedLine = els(".pinned-line", row)[0];
      meta.textContent = "loading catalog from the provider…";
      options.textContent = "";
      let models = [];
      try {
        models = await fetchCatalog(def.name);
      } catch (err) {
        meta.textContent = getProviders()[def.name]?.key
          ? `could not reach the provider (${String((err && err.message) || err).slice(0, 80)})`
          : "no key configured — save one first";
        meta.className = "hint err";
        return;
      }
      meta.textContent = `${models.length} models — click to pin one`;
      meta.className = "hint ok";
      const renderOptions = () => {
        const needle = filter.value.trim().toLowerCase();
        options.textContent = "";
        let shown = 0;
        for (const id of models) {
          if (needle && !id.toLowerCase().includes(needle)) continue;
          if (shown >= 80) break;
          shown++;
          const opt = el("button", { className: "model-option", type: "button", role: "option" });
          opt.appendChild(el("span", { className: "id", textContent: id }));
          opt.appendChild(el("span", { className: "pin", textContent: "pin" }));
          opt.addEventListener("click", async () => {
            const modelsMap = { ...(providerConfig.models || {}), [def.name]: id };
            await saveSettingsPatch({ providerConfig: { models: modelsMap } });
            const current = getProviders()[def.name];
            if (current) saveMirrorSettings({ providers: { ...getProviders(), [def.name]: { ...current, model: id } } });
            syncModeUI();
            const note = `pinned: ${id}`;
            pinnedLine.hidden = false;
            pinnedLine.textContent = note;
          });
          options.appendChild(opt);
        }
        if (!shown) options.appendChild(el("p", { className: "hint", textContent: "no match" }));
      };
      filter.addEventListener("input", renderOptions);
      renderOptions();
      if (pinned) {
        pinnedLine.hidden = false;
        pinnedLine.textContent = `pinned: ${pinned}`;
      }
    });
  }
  syncModeUI();
}
$("preferred-select").addEventListener("change", async (ev) => {
  await saveSettingsPatch({ providerConfig: { preferred: ev.target.value } });
  $("provider-select").value = providerConfig.preferred;
  syncModeUI();
  refreshProviders();
});
$("mode-select").addEventListener("change", syncModeUI);
$("accept-risk").addEventListener("change", () => {
  if (!$("accept-risk").checked && currentMode() === "bypassPermissions") $("mode-select").value = "default";
  syncModeUI();
});
$("provider-select").addEventListener("change", syncModeUI); // hidden carrier

/* ---------- Usage / Privacy / Import ---------- */

function refreshUsage() {
  const u = loadUsage();
  $("stat-turns").textContent = String(u.replies || 0);
  $("stat-tokens").textContent = String(u.tokens || 0);
}
function storageBytes() {
  let total = 0;
  for (const key of Object.keys(localStorage)) total += localStorage.getItem(key)?.length || 0;
  return total;
}
function refreshStorageUsage() {
  const kb = storageBytes() / 1024;
  $("storage-usage").textContent = `localStorage on this browser: ~${kb.toFixed(1)} KB across ${localStorage.length} key(s) — cleared only by you.`;
}
$("clear-recents-pwa").addEventListener("click", () => { saveRecents([]); renderRecents(); refreshStorageUsage(); });
$("clear-visit-prompts").addEventListener("click", () => {
  try { sessionStorage.removeItem(MIRROR_USAGE_KEY); } catch {}
  refreshUsage();
  refreshStorageUsage();
});
/* mirror: export carries UI + provider preferences, never keys */
$("export-settings").addEventListener("click", () => {
  const m = loadMirrorSettings();
  const doc = {
    ui: m.ui || {},
    providerConfig: m.providerConfig || {},
    providers: Object.fromEntries(Object.entries(m.providers || {}).map(([name, p]) => [
      name, { hint: p.hint, model: p.model },
    ])),
    _kind: "keel-mirror-settings",
  };
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "keel-mirror-settings.json";
  a.click();
  URL.revokeObjectURL(a.href);
});
const importFile = $("import-file");
$("import-pick").addEventListener("click", () => importFile.click());
importFile.addEventListener("change", async () => {
  const file = importFile.files && importFile.files[0];
  if (!file) return;
  const note = $("import-result");
  let doc;
  try { doc = JSON.parse(await file.text()); } catch {
    note.textContent = "not valid JSON";
    note.className = "hint err";
    return;
  }
  if (!confirm("Merge this file into this browser's mirror settings?")) return;
  const includeKeys = $("import-include-keys").checked;
  try {
    const patch = {};
    if (doc.ui && typeof doc.ui === "object") patch.ui = doc.ui;
    if (doc.providerConfig && typeof doc.providerConfig === "object") patch.providerConfig = doc.providerConfig;
    if (includeKeys && doc.providers && typeof doc.providers === "object") {
      const next = { ...getProviders() };
      for (const [name, p] of Object.entries(doc.providers)) {
        if (p && typeof p === "object" && p.key) next[name] = { key: p.key, hint: p.hint || String(p.key).slice(-4), model: p.model || MIRROR_PROVIDER_DEFS[name]?.defaultModel };
      }
      patch.providers = next;
    }
    saveMirrorSettings(patch);
    note.textContent = includeKeys
      ? "imported — UI, preferences and keys merged into this browser"
      : "imported — UI and provider preferences merged (keys untouched)";
    note.className = "hint ok";
    await loadSettings();
    refreshProviders();
  } catch {
    note.textContent = "import failed";
    note.className = "hint err";
  }
});

/* ---------- Keel Code / Desktop / System / Developer ---------- */

function refreshBridgeStatus() {
  // The bridge has no /download route (GET /download -> 404 JSON). Inside the
  // installed app the download link is a dead end, so don't offer it there.
  const downloadLink = $("nav-download");
  if (downloadLink) downloadLink.hidden = agent.ready;
  if (agent.ready) {
    $("keelcode-status").textContent = "agent mode — chats drive the local Keel agent on this machine";
    $("keeldesktop-status").textContent = "agent mode — chats drive the local Keel agent on this machine";
    return;
  }
  $("keelcode-status").textContent = "n/a — the mirror has no local bridge; chat works client-side";
  $("keeldesktop-status").textContent = "n/a — the mirror has no local bridge; chat works client-side";
}
async function refreshSystem() {
  if (agent.ready) {
    try {
      const r = await fetch("/api/health", { headers: fsHeaders() });
      if (r.ok) {
        const doc = await r.json();
        $("sys-version").textContent = "Keel " + (doc.version || "unknown");
        $("sys-origin").textContent = window.location.origin;
        if (workdir) $("sys-workdir").textContent = workdir;
        return;
      }
    } catch { /* fall through to static text */ }
  }
  $("sys-version").textContent = "mirror";
  $("sys-origin").textContent = "none — this browser only";
  $("sys-workdir").textContent = agent.ready && workdir ? workdir : "not available — the mirror cannot see your disk";
}
$("goto-code").addEventListener("click", () => { setSurface("code"); closeSettings(); });
$("goto-desktop").addEventListener("click", () => { setSurface("cowork"); closeSettings(); });
$("goto-connectors").addEventListener("click", () => showPane("connectors"));

/* ---------- Skills / Connectors ---------- */

async function loadSkills() {
  if (window.__keelManagementActive) return; // management.js owns this pane
  const wrap = $("skills-list");
  wrap.textContent = "";
  wrap.innerHTML = '<p class="hint">Not available on the mirror — skills live on your machine and run inside `keel serve`. Install Keel to use them.</p>';
}
async function loadConnectors() {
  const wrap = $("connectors-list");
  wrap.textContent = "";
  wrap.innerHTML = '<p class="hint">Not available on the mirror — MCP connectors live in the local fleet console (`keel fleet`). Install Keel to use them.</p>';
}

/* ---------- folder picker (unchanged behaviour) ---------- */

const picker = $("fs-picker");
const fsListEl = $("fs-list");
const fsErrorEl = $("fs-error");
const fsPathEl = $("fs-path");
const fsRootsEl = $("fs-roots");
let pickerPath = "";
let workdir = null;

function fsError(msg) {
  fsErrorEl.hidden = !msg;
  fsErrorEl.textContent = msg || "";
}
function joinPath(base, name) {
  const sep = base.includes("\\") ? "\\" : "/";
  return base.endsWith("\\") || base.endsWith("/") ? base + name : base + sep + name;
}
function baseName(path) {
  const parts = String(path).split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}
function openFsPicker() {
  if (!agent.ready) {
    systemNote("the folder browser is part of the local app — no bridge is running here. Run `keel serve` and open the printed URL.", "system", state.surface);
    return;
  }
  picker.hidden = false;
  fsError("");
  loadFs(workdir || "");
}
function closeFsPicker() { picker.hidden = true; }
async function loadFs(path) {
  if (!agent.ready) return;
  fsError("");
  try {
    const q = path ? `?path=${encodeURIComponent(path)}` : "";
    const r = await fetch(`/api/fs/list${q}`, { headers: fsHeaders() });
    if (r.status === 404 || r.status === 405) {
      fsPathEl.textContent = "—";
      fsRootsEl.textContent = "";
      fsListEl.textContent = "";
      fsError("This folder browser needs the updated bridge — quit and restart `keel serve`, then reopen this window.");
      return;
    }
    if (!r.ok) { fsError(`bridge refused the listing (http ${r.status}).`); return; }
    const doc = await r.json();
    pickerPath = doc.path || "";
    fsPathEl.textContent = pickerPath;
    fsRootsEl.textContent = "";
    for (const root of doc.roots || []) {
      const chip = el("button", { className: "root-chip", type: "button", textContent: root });
      chip.addEventListener("click", () => loadFs(root));
      fsRootsEl.appendChild(chip);
    }
    const rows = [];
    if (doc.parent) rows.push({ name: "..", up: true });
    for (const dir of doc.dirs || []) rows.push({ name: dir.name });
    fsListEl.textContent = "";
    if (!rows.length) {
      fsListEl.appendChild(el("p", { className: "picker-empty", textContent: "No subfolders here — this folder itself can be used." }));
    } else {
      for (const row of rows) {
        const btn = el("button", { className: "picker-row", type: "button", role: "option" });
        const icon = el("svg", { viewBox: "0 0 16 16" });
        icon.innerHTML = row.up
          ? '<path d="M8 13V3M3.5 7.5L8 3l4.5 4.5"/>'
          : '<path d="M2.5 6.5h11v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM4 4.5h8M5 2.5h6"/>';
        btn.appendChild(icon);
        btn.appendChild(el("span", { className: "name", textContent: row.name }));
        btn.addEventListener("click", () => loadFs(row.up ? doc.parent : joinPath(pickerPath, row.name)));
        fsListEl.appendChild(btn);
      }
    }
    if (doc.warning) fsError(doc.warning);
    if (doc.truncated) fsError("Showing the first folders only.");
  } catch {
    fsError("Bridge unreachable — is `keel serve` running?");
  }
}
function setWorkdirUI(path) {
  workdir = path || null;
  for (const id of ["workdir-pill-chat", "workdir-pill-code"]) {
    const pill = $(id);
    if (!pill) continue;
    pill.hidden = !workdir;
    pill.querySelector("span").textContent = workdir ? `working in: ${baseName(workdir)}` : "";
    pill.title = workdir ? `Working folder: ${workdir}` : "No working folder set";
  }
  const chip = $("chip-folder");
  if (chip) {
    chip.querySelector("span").textContent = workdir ? baseName(workdir) : "Select folder…";
    chip.title = workdir
      ? `Working folder: ${workdir}\nThe agent's tools run inside this folder`
      : "Choose the working folder — the agent's tools run inside it";
  }
  const sysWorkdir = $("sys-workdir");
  if (sysWorkdir) sysWorkdir.textContent = workdir || "not available — the mirror cannot see your disk";
}

/* recent working folders — kept in THIS machine's storage, capped */
const RECENT_DIRS_KEY = "keel_recent_workdirs_v1";
function loadRecentDirs() {
  try { return JSON.parse(localStorage.getItem(RECENT_DIRS_KEY) || "[]"); } catch { return []; }
}
function saveRecentDirs(list) {
  try { localStorage.setItem(RECENT_DIRS_KEY, JSON.stringify(list.slice(0, 10))); } catch {}
}
function recordRecentDir(path) {
  if (!path) return;
  const rest = loadRecentDirs().filter((p) => p !== path);
  saveRecentDirs([path, ...rest]);
}
/* footer popovers — environment · folder · permissions (Keel Code footer) */
const pops = { env: $("pop-env"), folder: $("pop-folder"), perm: $("pop-perm") };
const chips = { env: $("chip-env"), folder: $("chip-folder"), perm: $("chip-perm") };
const anyPopOpen = () => Object.values(pops).some((p) => p && !p.hidden);
function closePops(except) {
  for (const key of Object.keys(pops)) {
    if (key === except || !pops[key]) continue;
    pops[key].hidden = true;
    if (chips[key]) chips[key].classList.remove("on");
  }
}
function togglePop(key) {
  const pop = pops[key];
  if (!pop) return;
  const show = pop.hidden;
  closePops();
  if (!show) return;
  pop.hidden = false;
  const r = chips[key].getBoundingClientRect();
  const w = pop.offsetWidth;
  pop.style.left = `${Math.max(8, Math.min(r.left - 1, window.innerWidth - w - 8))}px`;
  pop.style.bottom = `${window.innerHeight - r.top + 6}px`;
  pop.style.top = "";
  chips[key].classList.add("on");
  if (key === "folder") {
    const search = $("pop-folder-search");
    search.value = "";
    renderPopFolder("");
    search.focus();
  }
}
function renderPopFolder(filter) {
  const needle = (filter || "").trim().toLowerCase();
  const list = $("pop-folder-list");
  list.textContent = "";
  const dirs = loadRecentDirs().filter((p) => !needle || p.toLowerCase().includes(needle));
  if (!dirs.length) {
    const empty = el("p", { className: "pop-empty" });
    empty.textContent = needle
      ? "No recent folder matches — press Enter to try it as a full path, or Open folder… to browse the disk."
      : "No recent folders yet — Open folder… to browse the disk.";
    list.appendChild(empty);
    return;
  }
  for (const path of dirs) {
    const btn = el("button", {
      className: `pop-row${path === workdir ? " active" : ""}`,
      type: "button", role: "option", title: path,
    });
    const icon = el("svg", { viewBox: "0 0 16 16" });
    icon.innerHTML = '<path d="M2 4.2a1 1 0 0 1 1-1h3.2l1.5 1.6H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/>';
    btn.appendChild(icon);
    btn.appendChild(el("span", { className: "n", textContent: baseName(path) }));
    const parts = path.split(/[\\/]+/).filter(Boolean);
    btn.appendChild(el("span", {
      className: "d",
      textContent: path === workdir ? "current" : (parts.length >= 2 ? parts[parts.length - 2] : ""),
    }));
    btn.addEventListener("click", () => { closePops(); applyWorkdir(path); });
    list.appendChild(btn);
  }
}
$("chip-env").addEventListener("click", (ev) => { ev.stopPropagation(); togglePop("env"); });
$("chip-folder").addEventListener("click", (ev) => { ev.stopPropagation(); togglePop("folder"); });
$("chip-perm").addEventListener("click", (ev) => { ev.stopPropagation(); togglePop("perm"); });
for (const pop of Object.values(pops)) {
  if (pop) pop.addEventListener("click", (ev) => ev.stopPropagation());
}
$("pop-folder-search").addEventListener("input", (ev) => renderPopFolder(ev.target.value));
$("pop-folder-search").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    const value = ev.target.value.trim();
    if (value) { closePops(); applyWorkdir(value); }
  }
});
$("pop-folder-open").addEventListener("click", () => {
  closePops();
  if (agent.ready) openFsPicker();
  else pickAndBindWorkspace(state.surface);
});
$("pop-workspace-detach").addEventListener("click", () => { closePops(); mirrorUnbindWorkspace(); });
$("pop-perm").addEventListener("click", (ev) => {
  const item = ev.target.closest(".pop-item");
  if (!item) return;
  if (requestMode(item.dataset.mode)) closePops();
});
$("pop-env").addEventListener("click", (ev) => {
  if (ev.target.closest(".pop-sel")) closePops();
});
document.addEventListener("click", () => closePops());
window.addEventListener("resize", () => closePops());
async function applyWorkdir(path) {
  if (!agent.ready) {
    systemNote("no local bridge is running — folder binding (POST /api/workdir) needs the installed app or `keel serve`.", "system", state.surface);
    return;
  }
  try {
    const r = await fetch("/api/workdir", {
      method: "POST", headers: jsonHeaders(), body: JSON.stringify({ path }),
    });
    const doc = await r.json().catch(() => ({}));
    if (!r.ok) { fsError(doc.error || `bridge refused (http ${r.status}).`); return; }
    recordRecentDir(doc.path);
    setWorkdirUI(doc.path);
    closeFsPicker();
    systemNote(doc.path
      ? `working folder set to ${doc.path} — the agent's tools will run there.`
      : "working folder reset — the agent runs from the bridge's folder.", "system", state.surface);
  } catch {
    fsError("Bridge unreachable — is `keel serve` running?");
  }
}
$("fs-use").addEventListener("click", () => applyWorkdir(pickerPath));
$("fs-reset").addEventListener("click", () => applyWorkdir(null));
$("fs-close").addEventListener("click", closeFsPicker);
$("fs-backdrop").addEventListener("click", closeFsPicker);
$("fs-up").addEventListener("click", () => {
  if (!pickerPath) return;
  const trimmed = pickerPath.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  loadFs(idx > 0 ? trimmed.slice(0, idx) : trimmed.slice(0, idx + 1));
});

/* ---------- key bindings shared by overlays ---------- */
document.addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "u") {
    ev.preventDefault();
    closeAttachMenu();
    attachInput.accept = state.surface === "code" ? "" : DESKTOP_ACCEPT;
    attachInput.click();
    return;
  }
  if (ev.key === "Escape") {
    if (!$("attach-menu").hidden) { closeAttachMenu(); return; }
    if (anyPopOpen()) { closePops(); return; }
    if (!recentsMenu.hidden) { closeRecentsMenu(); return; }
    if (!picker.hidden) closeFsPicker();
    if (!settingsPanel.hidden) closeSettings();
  }
});

/* ---------- window chrome / sidebar ---------- */
const toggleSidebar = () => rootEl.classList.toggle("sidebar-hidden");
$("tgl-menu").addEventListener("click", toggleSidebar);
$("tgl-sidebar").addEventListener("click", toggleSidebar);
$("win-min").addEventListener("click", toggleSidebar);
$("win-restore").addEventListener("click", () => rootEl.classList.toggle("sidebar-hidden"));
$("win-close").addEventListener("click", () => window.close());
/* This is a single-window app shell, not a browsing session: Back/Forward
   are dead controls unless this tab actually inherited history. Track the
   local cursor and disable them instead of silently doing nothing. */
const navBack = $("nav-back"), navForward = $("nav-forward");
let navCursor = 0;
function syncNavButtons() {
  if (navBack) navBack.disabled = navCursor <= 0 || history.length <= 1;
  if (navForward) navForward.disabled = navCursor <= 0;
}
if (navBack) navBack.addEventListener("click", () => {
  if (navBack.disabled || history.length <= 1) return;
  navCursor += 1; history.back(); syncNavButtons();
});
if (navForward) navForward.addEventListener("click", () => {
  if (navForward.disabled) return;
  navCursor = Math.max(0, navCursor - 1); history.forward(); syncNavButtons();
});
window.addEventListener("popstate", syncNavButtons);
syncNavButtons();
$("folder-chat").addEventListener("click", openFsPicker);
document.querySelectorAll(".idea").forEach((btn) =>
  btn.addEventListener("click", () => {
    setSurface("cowork");
    prompts.cowork.value = btn.dataset.prompt || "";
    prompts.cowork.focus();
  }));
$("start-new").addEventListener("click", () => { prompts.code.focus(); });
$("start-auto").addEventListener("click", () => {
  if (!acceptRisk()) {
    systemNote("Autopilot first needs 'I accept the risk of bypass mode' in Providers → Session.", "denied", "code");
    openSettings("providers");
    return;
  }
  requestMode("bypassPermissions");
  systemNote("Autopilot armed — Keel will not ask before running tools. Stay nearby.", "system", "code");
});
$("btn-term").addEventListener("click", () =>
  systemNote("There is no terminal inside this browser surface. The live terminal lives in the Keel Fleet console — this surface drives the agent with prompts.", "system", state.surface));
$("btn-files").addEventListener("click", () =>
  systemNote("No file browser here — ask the agent instead: it reads and writes your tree with its tools. Try: “list the project tree and find the tests”.", "system", state.surface));

$("copy-transcript").addEventListener("click", () => {
  const text = [...threads[state.surface].querySelectorAll(".msg")]
    .map((m) => `[${m.querySelector(".role")?.textContent || "?"}] ${m.querySelector(".body")?.textContent || ""}`)
    .join("\n\n");
  navigator.clipboard?.writeText(text).catch(() => {});
});
$("clear-transcript").addEventListener("click", () => {
  threads[state.surface].textContent = "";
  showEmptyState(state.surface);
});

/* ================================================================= startup */

syncModeUI();
renderRecents();
setSurface(localStorage.getItem("keel_surface") === "code" ? "code" : "cowork", { focus: false });
if (window.innerWidth <= 900) rootEl.classList.add("sidebar-hidden");
loadSettings().then(() => { refreshProviders(); hydrateGeneral(); refreshUsage(); }).catch(() => {});

const stopBtn = $("btn-stop");
if (stopBtn) stopBtn.addEventListener("click", () => { agentStopRun(); });

/* B3.9/A3.6 — global stop: cancel every turn and rotate the client token. */
const killBtn = $("btn-kill");
if (killBtn) killBtn.addEventListener("click", async () => {
  if (!agent.ready) { systemNote("global stop needs the local bridge", "denied", state.surface); return; }
  try {
    const res = await fetch("/api/kill-switch", {
      method: "POST", headers: jsonHeaders(), body: "{}" });
    if (!res.ok) throw new Error(String(res.status));
    const doc = await res.json();
    if (doc.token) {
      sessionStorage.setItem("keel_token", doc.token);
      // fsToken() (and the management script) prefer ?t= from the URL. Keep
      // the launch URL in sync with the rotated credential, otherwise every
      // following request still sends the revoked token and gets a 403.
      const url = new URL(location.href);
      if (url.searchParams.has("t")) {
        url.searchParams.set("t", doc.token);
        history.replaceState(null, "", url.pathname + url.search + url.hash);
      }
      systemNote(`stopped ${doc.cancelled} agent turn(s); all client tokens revoked`, "system", state.surface);
    }
  } catch (err) { systemNote(`global stop failed: ${err}`, "denied", state.surface); }
});

/* B4.1 — Quick Ask overlay: real prompts through the backend runtime. */
function openQuickAsk() {
  const overlay = $("quick-overlay");
  if (!overlay) return;
  overlay.hidden = false;
  const result = $("quick-result");
  if (result) result.hidden = true;
  const status = $("quick-status");
  if (status) status.textContent = "";
  $("quick-input")?.focus();
}
function closeQuickAsk() {
  const overlay = $("quick-overlay");
  if (overlay) overlay.hidden = true;
}
async function submitQuickAsk() {
  const input = $("quick-input");
  const prompt = (input?.value || "").trim();
  if (!prompt) return;
  const status = $("quick-status");
  const result = $("quick-result");
  if (status) status.textContent = "Working…";
  try {
    const res = await fetch("/api/quick-ask", {
      method: "POST", headers: jsonHeaders(),
      body: JSON.stringify({ prompt }) });
    const doc = await res.json();
    if (!res.ok || !doc.ok) throw new Error(doc.error || String(res.status));
    if (result) { result.textContent = doc.result || "(no result)"; result.hidden = false; }
    if (status) status.textContent = doc.subtype || "done";
    if (input) input.value = "";
  } catch (err) {
    if (status) status.textContent = `Error: ${err.message}`;
    if (result) { result.textContent = String(err.message || err); result.hidden = false; }
  }
}
const quickBtn = $("btn-quick");
if (quickBtn) quickBtn.addEventListener("click", openQuickAsk);
$("quick-input")?.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") { ev.preventDefault(); submitQuickAsk(); }
  else if (ev.key === "Escape") { ev.preventDefault(); closeQuickAsk(); }
});
$("quick-overlay")?.addEventListener("click", (ev) => {
  if (ev.target === $("quick-overlay")) closeQuickAsk();
});
document.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey && ev.shiftKey && String(ev.key).toLowerCase() === "k") {
    ev.preventDefault();
    $("quick-overlay")?.hidden ? openQuickAsk() : closeQuickAsk();
  }
});

/* Final integration — Capability browser: every local module invokable
   through the real backend with permission and confirmation gating. */
let capsState = { list: [], selected: null };
async function loadCapabilities(surface) {
  const url = "/api/capabilities" + (surface ? "?surface=" + encodeURIComponent(surface) : "");
  const res = await fetch(url, { headers: fsHeaders() });
  if (!res.ok) throw new Error(String(res.status));
  const doc = await res.json();
  capsState.list = doc.capabilities || [];
  renderCapabilityList();
}
function renderCapabilityList() {
  const box = $("caps-list");
  if (!box) return;
  box.textContent = "";
  for (const cap of capsState.list) {
    const row = el("button", { type: "button", className: "cap-row" });
    row.innerHTML = `<span class="cap-id">${cap.id}</span>` +
      `<span class="cap-meta">${cap.surface} · ${cap.permission}</span>` +
      `<span class="cap-desc">${String(cap.description || "").slice(0, 80)}</span>`;
    row.addEventListener("click", () => selectCapability(cap));
    box.appendChild(row);
  }
}
function selectCapability(cap) {
  capsState.selected = cap;
  const panel = $("caps-invoke");
  if (!panel) return;
  panel.hidden = false;
  $("caps-invoke-title").textContent = `${cap.id} — ${cap.description}`;
  const props = (cap.input_schema && cap.input_schema.properties) || {};
  const sample = {};
  for (const [key, spec] of Object.entries(props)) {
    sample[key] = spec.type === "integer" || spec.type === "number" ? 0
      : spec.type === "boolean" ? false : "";
  }
  $("caps-params").value = JSON.stringify(sample, null, 2);
  $("caps-result").hidden = true;
}
async function invokeCapability() {
  const cap = capsState.selected;
  if (!cap) return;
  let params;
  try { params = JSON.parse($("caps-params").value || "{}"); }
  catch (err) {
    $("caps-result").textContent = "Invalid JSON: " + err.message;
    $("caps-result").hidden = false;
    return;
  }
  const body = { id: cap.id, params,
                 confirm: $("caps-confirm").checked };
  try {
    const res = await fetch("/api/capabilities/invoke", {
      method: "POST", headers: jsonHeaders(), body: JSON.stringify(body) });
    const doc = await res.json();
    if (!res.ok) throw new Error(doc.error || String(res.status));
    $("caps-result").textContent = JSON.stringify(doc.result, null, 2);
  } catch (err) {
    $("caps-result").textContent = "Error: " + err.message;
  }
  $("caps-result").hidden = false;
}
function openCaps() {
  const overlay = $("caps-overlay");
  if (!overlay) return;
  overlay.hidden = false;
  loadCapabilities($("caps-surface")?.value || "").catch((err) => {
    $("caps-list").textContent = "Failed to load: " + err.message;
  });
}
function closeCaps() {
  const overlay = $("caps-overlay");
  if (overlay) overlay.hidden = true;
}
$("btn-caps")?.addEventListener("click", openCaps);
$("caps-close")?.addEventListener("click", closeCaps);
$("caps-surface")?.addEventListener("change", () =>
  loadCapabilities($("caps-surface").value).catch(() => {}));
$("caps-run")?.addEventListener("click", invokeCapability);
$("caps-overlay")?.addEventListener("click", (ev) => {
  if (ev.target === $("caps-overlay")) closeCaps();
});
document.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey && ev.shiftKey && String(ev.key).toLowerCase() === "m") {
    ev.preventDefault();
    $("caps-overlay")?.hidden ? openCaps() : closeCaps();
  }
});

/* ====================================================================
   C10.1 — Interactive tutorial. Steps and progress come from the real
   `cowork.tutorial.*` capabilities when the local bridge is available.
   The public mirror ships the same real step content and stores progress in
   localStorage only, and labels that state honestly.
   ==================================================================== */
const TOUR_STEPS_FALLBACK = [
  { id: "welcome", title: "Welcome to Keel",
    text: "Keel is local-first. Your files stay on your machine.",
    target: "#head-title", hint: "This header shows the active product surface." },
  { id: "workspace", title: "Bind a workspace",
    text: "Select a folder; tools run only inside it.",
    target: "#chip-folder", hint: "In Keel Code, choose the working folder here." },
  { id: "first_prompt", title: "Send a prompt",
    text: "Ask a question or request a change; approve tool calls.",
    target: "#prompt-chat", hint: "Type your request and press Send." },
  { id: "verify", title: "Verify the result",
    text: "Keel runs detected checks after edits; review the evidence.",
    target: "#btn-caps", hint: "Open Modules to inspect real local capabilities." },
];
const TOUR_KEY = "keel_tutorial_progress_v1";
const TOUR_SEEN = "keel_tutorial_seen_v1";
const WHATSNEW_SEEN = "keel_whatsnew_seen_v1";
const TIP_SEEN = "keel_tip_seen_v1";
const tour = { steps: TOUR_STEPS_FALLBACK, completed: new Set(),
               index: 0, backend: false, source: "", busy: false };

function tourReadLocal() {
  try {
    const value = JSON.parse(localStorage.getItem(TOUR_KEY) || "[]");
    return Array.isArray(value) ? value.filter((x) => typeof x === "string") : [];
  } catch { return []; }
}
function tourWriteLocal(ids) {
  try { localStorage.setItem(TOUR_KEY, JSON.stringify(ids)); } catch { /* private mode */ }
}
async function tourInvoke(id, params) {
  const res = await fetch("/api/capabilities/invoke", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ id, params, confirm: true }),
  });
  const doc = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(String(doc.error || "http " + res.status));
    err.denied = res.status === 403;
    throw err;
  }
  return doc.result;
}
async function tourLoad() {
  const status = $("tour-status"), loading = $("tour-loading");
  const content = $("tour-content"), empty = $("tour-empty");
  if (status) { status.hidden = true; status.textContent = ""; }
  if (loading) loading.hidden = false;
  if (content) content.hidden = true;
  if (empty) empty.hidden = true;
  const local = tourReadLocal();
  tour.completed = new Set(local);
  try {
    const doc = await tourInvoke("cowork.tutorial.state", { persist: true });
    tour.backend = true;
    tour.steps = Array.isArray(doc.steps) && doc.steps.length ? doc.steps : TOUR_STEPS_FALLBACK;
    if (Array.isArray(doc.completed)) {
      tour.completed = new Set(doc.completed);
      tourWriteLocal(doc.completed);
    }
    tour.source = "Progress saved to your local Keel state";
  } catch (err) {
    tour.backend = false;
    tour.steps = TOUR_STEPS_FALLBACK;
    tour.source = err.denied
      ? "Permission denied by the local bridge — showing this browser's progress only"
      : "Local bridge unavailable — progress is stored in this browser only";
  }
  if (loading) loading.hidden = true;
  tour.index = tour.steps.findIndex((s) => !tour.completed.has(s.id));
  if (tour.index < 0) tour.index = Math.max(0, tour.steps.length - 1);
  if (!tour.steps.length) { if (empty) empty.hidden = false; return; }
  if (content) content.hidden = false;
  tourRender();
}
function tourHighlight() {
  els(".tour-highlight").forEach((n) => n.classList.remove("tour-highlight"));
  const step = tour.steps[tour.index];
  if (!step || !step.target) return;
  try { document.querySelector(step.target)?.classList.add("tour-highlight"); } catch { /* bad selector */ }
}
function tourRender() {
  const step = tour.steps[tour.index];
  if (!step) return;
  const count = $("tour-step-count"); if (count) count.textContent =
    `STEP ${tour.index + 1} OF ${tour.steps.length}`;
  const title = $("tour-title"); if (title) title.textContent = String(step.title || "");
  const text = $("tour-text"); if (text) text.textContent = String(step.text || "");
  const hint = $("tour-hint");
  if (hint) { hint.textContent = String(step.hint || ""); hint.hidden = !step.hint; }
  const dots = $("tour-dots");
  if (dots) {
    dots.textContent = "";
    tour.steps.forEach((s, i) => {
      const dot = el("button", { type: "button", className: "tour-dot" +
        (tour.completed.has(s.id) ? " done" : "") + (i === tour.index ? " current" : ""),
        "aria-label": "Step " + (i + 1) + ": " + s.title, role: "tab",
        "aria-selected": String(i === tour.index) });
      dot.addEventListener("click", () => { tour.index = i; tourRender(); });
      dots.appendChild(dot);
    });
  }
  const back = $("tour-back"); if (back) back.hidden = tour.index === 0;
  const next = $("tour-next"); if (next) next.textContent =
    tour.index === tour.steps.length - 1 ? "Finish" : "Next";
  const source = $("tour-source"); if (source) source.textContent = tour.source;
  tourHighlight();
}
function tourSetBusy(busy, message) {
  tour.busy = busy;
  for (const id of ["tour-next", "tour-back", "tour-skip"]) {
    const btn = $(id); if (btn) btn.disabled = busy;
  }
  const status = $("tour-status");
  if (status) { status.hidden = !message; status.textContent = message || ""; }
}
async function tourCompleteCurrent() {
  const step = tour.steps[tour.index];
  if (!step) return;
  tour.completed.add(step.id);
  const ids = [...tour.completed];
  tourWriteLocal(ids);
  if (tour.backend) {
    tourSetBusy(true, "");
    try { await tourInvoke("cowork.tutorial.complete", { step_id: step.id }); }
    catch (err) {
      tour.backend = false;
      tour.source = err.denied
        ? "Could not save progress (permission denied) — kept in this browser"
        : "Local bridge unavailable — kept in this browser";
      const src = $("tour-source"); if (src) src.textContent = tour.source;
    } finally { tourSetBusy(false); }
  }
}
async function tourNext() {
  if (tour.busy) return;
  await tourCompleteCurrent();
  if (tour.index >= tour.steps.length - 1) { closeTour(); return; }
  tour.index += 1;
  tourRender();
}
function tourBack() {
  if (tour.busy || tour.index === 0) return;
  tour.index -= 1;
  tourRender();
}
async function tourSkip() {
  if (tour.busy) return;
  tourSetBusy(true, "");
  if (tour.backend) {
    try { await tourInvoke("cowork.tutorial.reset", {}); } catch { /* local only */ }
  }
  tourWriteLocal([]);
  tour.completed = new Set();
  tourSetBusy(false);
  closeTour();
}
function openTour() {
  const overlay = $("tutorial-overlay");
  if (!overlay) return;
  overlay.hidden = false;
  tourLoad().catch((err) => {
    const status = $("tour-status");
    if (status) { status.hidden = false; status.textContent = "Error: " + err.message; }
  });
}
function closeTour() {
  const overlay = $("tutorial-overlay");
  if (overlay) overlay.hidden = true;
  els(".tour-highlight").forEach((n) => n.classList.remove("tour-highlight"));
  try { localStorage.setItem(TOUR_SEEN, "1"); } catch { /* private mode */ }
  showFirstTip();
}
$("nav-tutorial")?.addEventListener("click", openTour);
$("btn-tutorial")?.addEventListener("click", openTour);
$("tour-close")?.addEventListener("click", closeTour);
$("tour-backdrop")?.addEventListener("click", closeTour);
$("tour-next")?.addEventListener("click", tourNext);
$("tour-back")?.addEventListener("click", tourBack);
$("tour-skip")?.addEventListener("click", tourSkip);
document.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey && ev.shiftKey && String(ev.key).toLowerCase() === "t") {
    ev.preventDefault();
    $("tutorial-overlay")?.hidden ? openTour() : closeTour();
  } else if (ev.key === "Escape" && !$("tutorial-overlay")?.hidden) {
    ev.preventDefault(); closeTour();
  }
});

/* What's new — real registry-derived record via capability, honest fallback. */
const WHATSNEW_FALLBACK = [
  { version: "0.1.1", title: "Local workspace, real modules",
    text: "Notebooks, spec-driven mode, offline doc packs, repository indexing and an honest status page." },
];
async function openWhatsNew() {
  const overlay = $("whatsnew-overlay");
  if (!overlay) return;
  overlay.hidden = false;
  let items = WHATSNEW_FALLBACK;
  try {
    const doc = await tourInvoke("cowork.tutorial.whats_new", {});
    if (Array.isArray(doc.items) && doc.items.length) items = doc.items;
  } catch { /* mirror: shipped record is still real content */ }
  const list = $("whatsnew-list");
  if (list) {
    list.textContent = "";
    items.forEach((item) => {
      const card = el("div", { className: "whatsnew-item" });
      const head = el("b"); head.textContent = String(item.title || "");
      const ver = el("small"); ver.textContent = String(item.version || "");
      const body = el("p"); body.textContent = String(item.text || "");
      card.append(ver, head, body); list.appendChild(card);
    });
  }
}
function closeWhatsNew() {
  const overlay = $("whatsnew-overlay");
  if (overlay) overlay.hidden = true;
  if ($("whatsnew-remember")?.checked) {
    try { localStorage.setItem(WHATSNEW_SEEN, "1"); } catch { /* private mode */ }
  }
  showFirstTip();
}
$("whatsnew-close")?.addEventListener("click", closeWhatsNew);
$("whatsnew-backdrop")?.addEventListener("click", closeWhatsNew);
$("whatsnew-ok")?.addEventListener("click", closeWhatsNew);

/* First-visit tips — one short, honest tip, dismissed persistently. */
const TOUR_TIPS = [
  "Local-first: no account is needed and your files stay on this machine.",
  "Keel asks before changing files. You can change the permission mode in the Code footer.",
  "Press Ctrl+Shift+M to browse every real local capability.",
];
function showFirstTip() {
  if ($("tutorial-overlay") && !$("tutorial-overlay").hidden) return;
  let seen = false;
  try { seen = localStorage.getItem(TIP_SEEN) === "1"; } catch { /* private mode */ }
  if (seen) return;
  const banner = $("tip-banner"); if (!banner) return;
  const text = $("tip-text");
  if (text) text.textContent = TOUR_TIPS[0];
  banner.hidden = false;
}
$("tip-dismiss")?.addEventListener("click", () => {
  const banner = $("tip-banner"); if (banner) banner.hidden = true;
  try { localStorage.setItem(TIP_SEEN, "1"); } catch { /* private mode */ }
});
setTimeout(() => {
  /* The public mirror opens straight into the home state shown on the site.
     The what's-new and tour dialogs stay reachable with ?whatsnew / ?tour
     (and the tour is also in the header and on Ctrl+Shift+T). */
  const params = new URLSearchParams(location.search);
  if (params.has("whatsnew")) openWhatsNew();
  else if (params.has("tour")) openTour();
  else showFirstTip();
}, 600);

/* A2.2 — push-to-talk dictation and voice-to-task handoff (opt-in). */
const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
const voiceState = { surface: null, recognition: null, text: "", sendOnDone: false };
function showVoiceStatus(surface, text) {
  const node = $(`voice-status-${surface}`);
  if (!node) return;
  node.hidden = false;
  node.textContent = text;
}
function hideVoiceStatus() {
  for (const surface of ["cowork", "code", "duet"]) {
    const node = $(`voice-status-${surface}`);
    if (node) node.hidden = true;
  }
}
function voiceConsent() {
  try { return localStorage.getItem("keel_voice_consent") === "yes"; } catch { return false; }
}
function grantVoiceConsent() {
  try { localStorage.setItem("keel_voice_consent", "yes"); } catch { /* private mode */ }
}
function startVoice(surface, sendOnDone) {
  if (!SpeechRecognitionCtor) {
    systemNote("speech recognition is not available in this browser", "denied", surface);
    return;
  }
  if (!voiceConsent()) {
    const ok = window.confirm(
      "Dictation uses your browser's speech service. Audio may be processed by that service, not by Keel. Enable it only if you are comfortable with this; Keel never records audio itself.");
    if (!ok) return;
    grantVoiceConsent();
  }
  if (voiceState.recognition) return;
  const recognition = new SpeechRecognitionCtor();
  recognition.lang = navigator.language || "en-US";
  recognition.continuous = true;
  recognition.interimResults = true;
  voiceState.surface = surface;
  voiceState.text = "";
  voiceState.sendOnDone = Boolean(sendOnDone);
  recognition.onresult = (event) => {
    let finalText = "", interim = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const item = event.results[i];
      if (item.isFinal) finalText += item[0].transcript;
      else interim += item[0].transcript;
    }
    if (finalText) voiceState.text += finalText;
    showVoiceStatus(voiceState.surface, `Listening… ${(voiceState.text + interim).slice(-80)}`);
  };
  recognition.onerror = (event) => {
    hideVoiceStatus();
    systemNote(`dictation error: ${event.error}`, "denied", voiceState.surface || surface);
  };
  recognition.onend = () => {
    const target = voiceState.surface || surface;
    const text = voiceState.text.trim();
    voiceState.recognition = null;
    hideVoiceStatus();
    if (!text) return;
    const input = prompts[target];
    if (input) {
      const prefix = input.value && !input.value.endsWith(" ") ? " " : "";
      input.value = input.value + prefix + text;
      input.focus();
    }
    if (voiceState.sendOnDone) {
      const form = $(`form-${target}`);
      if (form) form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit", { cancelable: true }));
    }
  };
  voiceState.recognition = recognition;
  showVoiceStatus(surface, "Listening…");
  try { recognition.start(); } catch (err) {
    voiceState.recognition = null;
    hideVoiceStatus();
    systemNote(`dictation could not start: ${err}`, "denied", surface);
  }
}
function stopVoice() {
  if (voiceState.recognition) {
    try { voiceState.recognition.stop(); } catch { /* already stopped */ }
  }
}
for (const surface of ["cowork", "code", "duet"]) {
  const button = $(`mic-${surface}`);
  if (!button) continue;
  if (!SpeechRecognitionCtor) {
    button.disabled = true;
    button.title = "Speech recognition is not available in this browser";
    continue;
  }
  button.addEventListener("pointerdown", (ev) => { ev.preventDefault(); startVoice(surface, ev.shiftKey); });
  button.addEventListener("pointerup", (ev) => { ev.preventDefault(); stopVoice(); });
  button.addEventListener("pointerleave", () => stopVoice());
  button.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      if (voiceState.recognition) stopVoice();
      else startVoice(surface, ev.shiftKey);
    }
  });
}

/* C10.5 — spoken responses and live-region announcements (opt-in,
   persisted through cowork.accessibility.* when the bridge is present). */
const a11y = { settings: { announce_tool_calls: true, live_region: "polite",
                           spoken_responses: false }, backend: false };
function a11yInvoke(id, params) {
  return fetch("/api/capabilities/invoke", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ id, params, confirm: true }),
  }).then((r) => { if (!r.ok) throw new Error("http " + r.status); return r.json(); })
    .then((d) => d.result);
}
function applyLiveRegion() {
  const region = $("a11y-live-region"); if (!region) return;
  const mode = a11y.settings.live_region || "polite";
  region.setAttribute("aria-live", mode === "off" ? "off" : mode);
}
function loadAccessibility() {
  return a11yInvoke("cowork.accessibility.get", {}).then((settings) => {
    a11y.settings = settings; a11y.backend = true; applyLiveRegion();
  }).catch(() => { applyLiveRegion(); });
}
function announce(text) {
  if (!text || (a11y.settings.live_region || "polite") === "off") return;
  const region = $("a11y-live-region");
  if (region) region.textContent = String(text).slice(0, 240);
}
function speak(text) {
  if (!a11y.settings.spoken_responses || !("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(String(text).slice(0, 400)));
  } catch { /* unavailable */ }
}
$("a11y-spoken")?.addEventListener("change", (ev) => {
  a11y.settings.spoken_responses = ev.target.checked;
  if (a11y.backend) a11yInvoke("cowork.accessibility.set",
    { settings: { spoken_responses: ev.target.checked } }).catch(() => {});
});
$("a11y-live")?.addEventListener("change", (ev) => {
  a11y.settings.live_region = ev.target.value; applyLiveRegion();
  if (a11y.backend) a11yInvoke("cowork.accessibility.set",
    { settings: { live_region: ev.target.value } }).catch(() => {});
});
loadAccessibility();
window.__keelAnnounce = (text) => announce(text);
window.__keelSpeak = (text) => speak(text);

agentProbe().then(() => {
  refreshBridgeStatus();
  refreshSystem();
  loadSurfaceConfig().catch(() => {});
  restoreAgentSession("cowork").catch(() => {});
  restoreAgentSession("code").catch(() => {});

  if (agent.ready) {
    fetch("/api/workdir", { headers: fsHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((doc) => { if (doc && doc.path) setWorkdirUI(doc.path); })
      .catch(() => {});
    // Keep the home state clean on the public mirror: mode information is
    // shown in the dismissible tip banner, not as a thread message that would
    // hide the “You're here!” greeting.
    showFirstTip();
    return;
  }
  showFirstTip();
}).catch(() => {});

/* The legacy mock-bridge event listeners are intentionally gone: the real
   backend drives turns through the v2 EventSource in startAgentStream(). */

/* Service worker retired: the old app-shell worker could cache the local
   mirror and serve it on unrelated pages. No registration here. */

// C1.4: screen-share / recording safe mode. Masks key hints, tokens and local
// paths while presenting or recording. Toggle with Ctrl+Shift+S.
function setSafeScreen(enabled) {
  document.body.classList.toggle("safe-screen", Boolean(enabled));
  const badge = document.querySelector(".safe-mode-badge");
  if (badge) badge.hidden = !enabled;
}
window.__keelSetSafeScreen = setSafeScreen;
document.addEventListener("keydown", (event) => {
  if (event.ctrlKey && event.shiftKey && String(event.key).toLowerCase() === "s") {
    event.preventDefault();
    setSafeScreen(!document.body.classList.contains("safe-screen"));
  }
});

/* A3.9 — Admin pane: real local state via core.admin.overview. */
function adminInvoke() {
  return fetch("/api/capabilities/invoke", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ id: "core.admin.overview", params: {}, confirm: true }),
  }).then((r) => r.json().then((d) => ({ ok: r.ok, doc: d })));
}
function adminRow(title, value) {
  const row = el("div", { className: "kv" });
  const b = el("b"); b.textContent = String(value ?? "");
  row.append(el("span", {}, String(title)), b); return row;
}
function adminFill(id, rows) {
  const box = $(id); if (!box) return;
  box.textContent = "";
  if (!rows.length) {
    const empty = el("p", { className: "tour-empty" });
    empty.textContent = "No data recorded yet."; box.appendChild(empty); return;
  }
  rows.forEach((r) => box.appendChild(adminRow(r[0], r[1])));
}
function adminRender(data) {
  const generated = $("admin-generated");
  if (generated) generated.textContent = data.generated_at
    ? `Read from local runtime at ${data.generated_at}.` : "Read from local runtime.";
  adminFill("admin-alerts", (data.alerts || []).map((a) => [a.title, `${a.detail} (${a.level})`]));
  const meters = (data.resources?.meters || []).map((m) => [m.feature, `${m.used}/${m.cap}`]);
  Object.entries(data.resources?.limits || {}).forEach(([k, v]) =>
    meters.push([`limit: ${k}`, typeof v === "object" ? JSON.stringify(v) : String(v)]));
  adminFill("admin-resources", meters);
  const bg = data.background || {};
  adminFill("admin-background", [["Idle timeout", `${bg.timeout_s ?? "?"}s`],
    ["Suspended", bg.suspended ? "yes" : "no"]]);
  adminFill("admin-flags", Object.entries(data.flags || {}).map(([k, v]) =>
    [k, v && v.enabled ? "enabled" : "disabled"]));
  const audit = data.audit || {};
  adminFill("admin-audit", [["Recorded calls", audit.count ?? 0]]);
  const health = data.health || {}, keys = Object.keys(health);
  const healthEl = $("admin-health"), emptyEl = $("admin-health-empty");
  if (healthEl && keys.length) {
    healthEl.hidden = false; healthEl.textContent = JSON.stringify(health, null, 2);
    if (emptyEl) emptyEl.hidden = true;
  } else if (emptyEl) { emptyEl.hidden = false; if (healthEl) healthEl.hidden = true; }
  adminFill("admin-diagnostics", [["Diagnostics bundle",
    data.diagnostics?.available ? "available" : "not generated"]]);
}
async function loadAdmin() {
  const status = $("admin-status"), loading = $("admin-loading");
  if (status) { status.hidden = true; status.textContent = ""; }
  if (loading) loading.hidden = false;
  const btn = $("admin-refresh"); if (btn) btn.disabled = true;
  try {
    const { ok, doc } = await adminInvoke();
    if (!ok || !doc.ok) throw new Error(String(doc.error || "http error"));
    adminRender(doc.result);
  } catch (err) {
    const denied = String(err.message || "").toLowerCase().includes("denied");
    if (status) {
      status.hidden = false;
      status.textContent = denied
        ? "Permission denied — the local bridge refused this read."
        : "Could not read local state: " + String(err.message).slice(0, 200);
    }
  } finally {
    if (loading) loading.hidden = true;
    if (btn) btn.disabled = false;
  }
}
$("admin-refresh")?.addEventListener("click", loadAdmin);

/* A1.6/B3.4 — Policy panel: real validation, activation and evaluation. */
function policyInvoke(id, params) {
  return fetch("/api/capabilities/invoke", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ id, params: params || {}, confirm: true }),
  }).then((r) => r.json().then((d) => ({ ok: r.ok, doc: d })));
}
function policyStatus(message, isError) {
  const node = $("policy-status"); if (!node) return;
  node.hidden = !message; node.textContent = message || "";
  node.style.color = isError ? "#f0b9a8" : "";
}
function policyRenderEgress(doc) {
  const box = $("policy-egress"); if (!box) return;
  box.textContent = "";
  const rules = (doc && doc.network_rules) || [];
  if (!rules.length) {
    const p = el("p", { className: "tour-empty" });
    p.textContent = "No network rules in this document."; box.appendChild(p); return;
  }
  rules.forEach((r) => box.appendChild(adminRow(
    `${r.protocol} ${r.host}`, r.decision || "prompt")));
}
async function loadPolicy() {
  policyStatus("");
  try {
    const { ok, doc } = await policyInvoke("core.execpolicy.document", {});
    if (!ok) throw new Error(String(doc.error || "http error"));
    const label = $("policy-active");
    if (label) label.textContent = doc.result.active
      ? "A policy is active and enforced at the permission boundary."
      : "No active policy — default permission modes apply.";
    const editor = $("policy-editor");
    if (editor && doc.result.document) {
      editor.value = JSON.stringify(doc.result.document, null, 2);
    }
    policyRenderEgress(doc.result.document);
  } catch (err) {
    const offline = String(err.message).includes("<!DOCTYPE") ||
      String(err.message).includes("Unexpected token");
    policyStatus(offline
      ? "No local bridge on this page — open the installed Keel app to manage policies."
      : "Could not read policy state: " + String(err.message).slice(0, 200), true);
    const label = $("policy-active");
    if (label) label.textContent = "Unavailable on the public mirror.";
  }
}
function policyDocument() {
  const editor = $("policy-editor");
  try { return JSON.parse(editor.value); }
  catch (err) { policyStatus("Invalid JSON: " + err.message, true); return null; }
}
$("policy-refresh")?.addEventListener("click", loadPolicy);
$("policy-validate")?.addEventListener("click", async () => {
  const doc = policyDocument(); if (!doc) return;
  try {
    const { ok, doc: res } = await policyInvoke("core.execpolicy.validate", { policy: doc });
    const out = $("policy-result");
    if (out) { out.hidden = false; out.textContent = JSON.stringify(res.result || res, null, 2); }
    const v = $("policy-validation");
    if (v) v.textContent = ok ? "Valid — self-tests passed." : "Validation failed.";
    policyStatus("");
  } catch (err) { policyStatus("Validation error: " + err.message, true); }
});
$("policy-save")?.addEventListener("click", async () => {
  const doc = policyDocument(); if (!doc) return;
  try {
    const { ok, doc: res } = await policyInvoke("core.execpolicy.save",
      { name: "default", policy: doc });
    policyStatus(ok ? "Saved locally. Activate to make it binding." :
      "Save failed: " + (res.error || "unknown"), !ok);
  } catch (err) { policyStatus("Save error: " + err.message, true); }
});
$("policy-activate")?.addEventListener("click", async () => {
  const doc = policyDocument(); if (!doc) return;
  try {
    let res = await policyInvoke("core.execpolicy.save", { name: "default", policy: doc });
    if (!res.ok) throw new Error(res.doc.error || "save failed");
    res = await policyInvoke("core.execpolicy.activate", { name: "default" });
    if (!res.ok) throw new Error(res.doc.error || "activation failed");
    policyStatus("Policy active — enforced before commands and network calls.");
    loadPolicy();
  } catch (err) { policyStatus("Activation failed: " + err.message, true); }
});
$("policy-deactivate")?.addEventListener("click", async () => {
  try {
    const { ok, doc } = await policyInvoke("core.execpolicy.deactivate", {});
    policyStatus(ok ? "Policy deactivated; default modes apply." :
      "Deactivation failed: " + doc.error, !ok);
    loadPolicy();
  } catch (err) { policyStatus("Deactivation error: " + err.message, true); }
});
/* B4.9 — high-legibility font and composer vim keybindings. */
function applyReadabilitySettings() {
  let legible = false, vim = false;
  try {
    legible = localStorage.getItem("keel_readable_font") === "1";
    vim = localStorage.getItem("keel_vim_mode") === "1";
  } catch { /* private mode */ }
  document.body.classList.toggle("a11y-legible", legible);
  document.body.classList.toggle("vim-mode", vim);
  const fontBox = $("readable-font"), vimBox = $("vim-mode");
  if (fontBox) fontBox.checked = legible;
  if (vimBox) vimBox.checked = vim;
  const status = $("vim-status-text");
  if (status) { status.hidden = !vim; status.textContent = "INSERT"; }
}
$("readable-font")?.addEventListener("change", (ev) => {
  try { localStorage.setItem("keel_readable_font", ev.target.checked ? "1" : "0"); }
  catch { /* private mode */ }
  applyReadabilitySettings();
});
$("vim-mode")?.addEventListener("change", (ev) => {
  try { localStorage.setItem("keel_vim_mode", ev.target.checked ? "1" : "0"); }
  catch { /* private mode */ }
  applyReadabilitySettings();
});
const vimState = { mode: "insert" };
function vimEnabled() {
  try { return localStorage.getItem("keel_vim_mode") === "1"; }
  catch { return false; }
}
function vimSetMode(mode) {
  vimState.mode = mode;
  const status = $("vim-status-text");
  if (status) status.textContent = mode.toUpperCase();
}
for (const input of [$("prompt-chat"), $("prompt-code")]) {
  if (!input) continue;
  input.addEventListener("keydown", (ev) => {
    if (!vimEnabled()) return;
    if (ev.key === "Escape") { ev.preventDefault(); vimSetMode("normal"); return; }
    if (vimState.mode !== "normal") return;
    const value = input.value, pos = input.selectionStart || 0;
    const move = (next) => { ev.preventDefault(); input.setSelectionRange(next, next); };
    if (ev.key === "i") { ev.preventDefault(); vimSetMode("insert"); }
    else if (ev.key === "a") { ev.preventDefault(); vimSetMode("insert"); move(pos + 1); }
    else if (ev.key === "h" && pos > 0) move(pos - 1);
    else if (ev.key === "l" && pos < value.length) move(pos + 1);
    else if (ev.key === "0") move(0);
    else if (ev.key === "$") move(value.length);
    else if (ev.key === "x" && pos < value.length) {
      ev.preventDefault();
      input.value = value.slice(0, pos) + value.slice(pos + 1);
      input.setSelectionRange(pos, pos);
    } else if (ev.key.length === 1) ev.preventDefault();
  });
  input.addEventListener("input", () => {
    if (vimEnabled() && vimState.mode === "normal") vimSetMode("insert");
  });
}
applyReadabilitySettings();

$("policy-test-run")?.addEventListener("click", async () => {
  const command = $("policy-test-command")?.value || "";
  try {
    const { ok, doc } = await policyInvoke("core.execpolicy.evaluate", { command });
    const out = $("policy-test-result");
    if (out) { out.hidden = false; out.textContent = JSON.stringify(doc.result || doc, null, 2); }
    if (!ok) policyStatus("Evaluation failed: " + doc.error, true);
  } catch (err) { policyStatus("Evaluation error: " + err.message, true); }
});

/* ====================================================================
   after-login home entry points — wired locally, Keel design untouched.
   BYOK chat, settings persistence, permissions and safety rules unchanged.
   ==================================================================== */

/* Account chip reflects the flag the website sets when you log in. */
function applyAccountChip() {
  let loggedIn = false;
  try {
    const raw = localStorage.getItem("keel_logged_in");
    loggedIn = !!raw && raw !== "0" && raw !== "false" && raw !== "null";
  } catch { /* private mode */ }
  const name = $("acct-name"), plan = $("acct-plan");
  if (name) name.textContent = loggedIn ? "Elios" : "You";
  if (plan) plan.textContent = loggedIn ? "· Free" : "local";
}
applyAccountChip();

/* Keel-styled plans dialog — informational; full table lives at /#plans. */
function openPlans() {
  const overlay = $("plans-overlay");
  if (overlay) overlay.hidden = false;
}
function closePlans() {
  const overlay = $("plans-overlay");
  if (overlay) overlay.hidden = true;
}
els("[data-upgrade]").forEach((btn) => btn.addEventListener("click", openPlans));
$("plans-close")?.addEventListener("click", closePlans);
els("[data-close-plans]").forEach((btn) => btn.addEventListener("click", closePlans));
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && $("plans-overlay") && !$("plans-overlay").hidden) closePlans();
});

function promptRecentsFilter() {
  const next = window.prompt("Filter recents (empty to clear filter):", recentFilter);
  if (next === null) return;
  recentFilter = next.trim().toLowerCase();
  renderRecents();
}
function showProjectsNote() {
  systemNote("Projects are part of the local Keel app — they group chats and give the agent a folder to work inside. This browser mirror only keeps prompts locally.", "system", state.surface);
}

$("nav-search")?.addEventListener("click", promptRecentsFilter);
$("nav-projects")?.addEventListener("click", showProjectsNote);
$("home-project")?.addEventListener("click", showProjectsNote);
$("nav-artifacts")?.addEventListener("click", () => {
  const sec = $("recent-artifacts");
  if (!sec) return;
  try { sec.scrollIntoView({ behavior: "smooth", block: "nearest" }); } catch { /* older browsers */ }
  sec.classList.add("attention");
  setTimeout(() => sec.classList.remove("attention"), 1600);
});
$("nav-plugins")?.addEventListener("click", () => openSettings("plugins"));

$("btn-recents-view-all")?.addEventListener("click", (ev) => {
  recentsExpanded = !recentsExpanded;
  ev.currentTarget.textContent = recentsExpanded ? "Show less" : "View all";
  ev.currentTarget.title = recentsExpanded ? "Show fewer recents" : "Show all recents";
  renderRecents();
});

$("home-model")?.addEventListener("click", () => openSettings("providers"));
$("home-auto")?.addEventListener("click", async () => {
  try { await saveSettingsPatch({ providerConfig: { preferred: "auto" } }); } catch { /* private mode */ }
  syncModeUI();
  refreshProviders();
  setStatus("preferred provider: auto", "ok");
});

$("btn-artifacts-view-all")?.addEventListener("click", (ev) => {
  const more = $("artifact-card-more");
  if (!more) return;
  more.hidden = !more.hidden;
  ev.currentTarget.textContent = more.hidden ? "View all" : "Show less";
});
function prefillArtifact(button) {
  if (!button) return;
  setSurface("cowork");
  const input = prompts.chat;
  if (!input) return;
  input.value = button.dataset.prompt || "";
  input.focus();
  setStatus("prompt ready from artifact", "ok");
}
$("artifact-card")?.addEventListener("click", () => prefillArtifact($("artifact-card")));
$("artifact-card-more")?.addEventListener("click", () => prefillArtifact($("artifact-card-more")));

/* Voice-wave control: same opt-in dictation path as the microphone. */
const voiceWaveBtn = $("voice-chat");
let wavePoll = null;
function syncVoiceWave() {
  if (!voiceWaveBtn) return;
  voiceWaveBtn.classList.toggle("on", !!voiceState.recognition);
  if (!voiceState.recognition && wavePoll) { clearInterval(wavePoll); wavePoll = null; }
}
voiceWaveBtn?.addEventListener("click", () => {
  if (voiceState.recognition) stopVoice();
  else startVoice("cowork", false);
  if (!wavePoll) wavePoll = setInterval(syncVoiceWave, 300);
  syncVoiceWave();
});

/* ========================================================================
   UNIFIED APPLICATION SHELL - Initialization & Functionality
   ======================================================================== */

// Shell initialization
function initShell() {
  // Load persisted shell state
  try {
    const saved = JSON.parse(localStorage.getItem("keel_shell_v1") || "{}");
    if (saved.railCollapsed !== undefined) shellState.railCollapsed = saved.railCollapsed;
    if (saved.contextWidth) shellState.contextWidth = saved.contextWidth;
    if (saved.railWidth) shellState.railWidth = saved.railWidth;
    if (saved.surface) shellState.surface = saved.surface;
    if (saved.project) shellState.project = saved.project;
  } catch {}

  // Apply rail collapsed state
  if (shellState.railCollapsed) {
    rootEl.classList.add("rail-collapsed");
  }

  // Apply context panel width
  document.documentElement.style.setProperty("--context-width", `${shellState.contextWidth}px`);
  document.documentElement.style.setProperty("--rail-width", `${shellState.railWidth}px`);

  // Initialize surface switcher
  initSurfaceSwitcher();

  // Initialize project selector
  initProjectSelector();

  // Initialize command palette
  initCommandPalette();

  // Initialize notifications
  initNotifications();

  // Initialize user menu
  initUserMenu();

  // Initialize left rail
  initLeftRail();

  // Initialize right context panel
  initContextPanel();

  // Initialize connection status
  initConnectionStatus();

  // Initialize global status strip
  initStatusStrip();

  // Initialize keyboard shortcuts
  initKeyboardShortcuts();

  // Initialize resize handles
  initResizeHandles();

  // Set initial surface
  setSurface(shellState.surface, { focus: false });

  // Update status strip surface indicator
  updateSurfaceIndicator(shellState.surface);
}

function saveShellState() {
  try {
    localStorage.setItem("keel_shell_v1", JSON.stringify({
      railCollapsed: shellState.railCollapsed,
      contextWidth: shellState.contextWidth,
      railWidth: shellState.railWidth,
      surface: shellState.surface,
      project: shellState.project,
    }));
  } catch {}
}

/* -------------------- Surface Switcher -------------------- */
function initSurfaceSwitcher() {
  for (const surfaceId of surfaceIds) {
    const btn = $(`seg-${surfaceId}`);
    if (btn) {
      btn.addEventListener("click", () => {
        setSurface(surfaceId);
        shellState.surface = surfaceId;
        saveShellState();
      });
    }
  }
}

/* -------------------- Project Selector -------------------- */
const mockProjects = [
  { id: "1", name: "Keel Core", path: "~/code/keel", icon: "folder" },
  { id: "2", name: "Keel Site", path: "~/code/keel/site", icon: "folder" },
  { id: "3", name: "Personal", path: "~/personal", icon: "folder" },
];

function initProjectSelector() {
  const btn = $("project-btn");
  const popover = $("project-popover");
  const search = $("project-search");
  const list = $("project-list");
  const newBtn = $("project-new");
  const manageBtn = $("project-manage");

  if (!btn || !popover) return;

  // Toggle popover
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const isOpen = popover.hidden;
    closeAllPopovers();
    if (isOpen) {
      popover.hidden = false;
      btn.setAttribute("aria-expanded", "true");
      shellState.projectSelectorOpen = true;
      renderProjectList("");
      search.focus();
    } else {
      popover.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      shellState.projectSelectorOpen = false;
    }
  });

  // Search
  search.addEventListener("input", (ev) => {
    renderProjectList(ev.target.value);
  });

  // New project
  newBtn?.addEventListener("click", () => {
    const name = prompt("New project name:");
    if (name) {
      const project = { id: Date.now().toString(), name, path: `~/${name.toLowerCase().replace(/\s+/g, "-")}`, icon: "folder" };
      mockProjects.unshift(project);
      selectProject(project);
    }
  });

  // Manage projects
  manageBtn?.addEventListener("click", () => {
    openSettings("projects");
    closeAllPopovers();
  });

  // Close on outside click
  document.addEventListener("click", (ev) => {
    if (shellState.projectSelectorOpen && !popover.contains(ev.target) && ev.target !== btn) {
      popover.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      shellState.projectSelectorOpen = false;
    }
  });
}

function renderProjectList(filter) {
  const list = $("project-list");
  if (!list) return;

  const filtered = mockProjects.filter(p =>
    p.name.toLowerCase().includes(filter.toLowerCase())
  );

  list.innerHTML = "";
  for (const project of filtered) {
    const item = document.createElement("button");
    item.className = "popover-item" + (shellState.project?.id === project.id ? " active" : "");
    item.setAttribute("role", "option");
    item.innerHTML = `
      <svg viewBox="0 0 16 16"><use href="#${project.icon}"/></svg>
      <span>${project.name}</span>
      <small style="margin-left:auto;color:var(--muted);font-size:10px;font-family:var(--mono);">${project.path}</small>
    `;
    item.addEventListener("click", () => {
      selectProject(project);
    });
    list.appendChild(item);
  }

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "popover-item";
    empty.style.color = "var(--muted)";
    empty.style.cursor = "default";
    empty.textContent = filter ? "No projects match" : "No projects yet";
    list.appendChild(empty);
  }
}

function selectProject(project) {
  shellState.project = project;
  $("project-name").textContent = project.name;
  $("project-btn").setAttribute("aria-expanded", "false");
  $("project-popover").hidden = true;
  shellState.projectSelectorOpen = false;
  saveShellState();
  setStatus(`Project: ${project.name}`, "ok");
}

/* -------------------- Command Palette -------------------- */
const commandPaletteCommands = [
  // Navigation
  { id: "cmd-new-task", title: "New Task", description: "Create a new task", shortcut: "⌘N", section: "Navigation", action: () => handleNewTask() },
  { id: "cmd-toggle-rail", title: "Toggle Navigation Rail", description: "Show/hide the left navigation rail", shortcut: "⌘B", section: "Navigation", action: () => toggleRail() },
  { id: "cmd-toggle-context", title: "Toggle Context Panel", description: "Show/hide the right context panel", shortcut: "⌘⇧E", section: "Navigation", action: () => toggleContextPanel() },
  { id: "cmd-focus-editor", title: "Focus Editor", description: "Focus the main editor/composer", shortcut: "⌘1", section: "Navigation", action: () => focusComposer() },

  // Surfaces
  { id: "cmd-surface-cowork", title: "Switch to Cowork", description: "Open Keel Cowork surface", shortcut: "⌘2", section: "Surfaces", action: () => setSurface("cowork") },
  { id: "cmd-surface-code", title: "Switch to Code", description: "Open Keel Code surface", shortcut: "⌘3", section: "Surfaces", action: () => setSurface("code") },
  { id: "cmd-surface-duet", title: "Switch to Duet", description: "Open Keel Duet surface", shortcut: "⌘4", section: "Surfaces", action: () => setSurface("duet") },
  { id: "cmd-surface-fleet", title: "Switch to Fleet", description: "Open Keel Fleet surface", shortcut: "⌘5", section: "Surfaces", action: () => setSurface("fleet") },

  // Actions
  { id: "cmd-quick-ask", title: "Quick Ask", description: "Open quick ask overlay", shortcut: "⌘⇧K", section: "Actions", action: () => openQuickAsk() },
  { id: "cmd-command-palette", title: "Command Palette", description: "Open command palette", shortcut: "⌘K", section: "Actions", action: () => openCommandPalette() },
  { id: "cmd-settings", title: "Settings", description: "Open settings", shortcut: "⌘,", section: "Actions", action: () => openSettings("general") },
  { id: "cmd-shortcuts", title: "Keyboard Shortcuts", description: "Show keyboard shortcuts", shortcut: "⌘/", section: "Actions", action: () => showShortcuts() },

  // Tools
  { id: "cmd-capabilities", title: "Capabilities Browser", description: "Browse available capabilities", shortcut: "⌘⇧M", section: "Tools", action: () => openCaps() },
  { id: "cmd-tutorial", title: "Guided Tour", description: "Start guided tour", shortcut: "⌘⇧T", section: "Tools", action: () => openTour() },
  { id: "cmd-stop", title: "Stop Current Run", description: "Stop the running agent turn", shortcut: "⌘.", section: "Tools", action: () => agentStopRun() },
  { id: "cmd-kill", title: "Stop All Agents", description: "Stop all agents and revoke tokens", shortcut: null, section: "Tools", action: () => killAllAgents() },

  // View
  { id: "cmd-toggle-theme", title: "Toggle Theme", description: "Switch between light/dark theme", shortcut: "⌘⇧L", section: "View", action: () => toggleTheme() },
  { id: "cmd-zen-mode", title: "Zen Mode", description: "Toggle zen mode (hide UI chrome)", shortcut: "⌘⇧Z", section: "View", action: () => toggleZenMode() },
];

let paletteSelectedIndex = 0;
let paletteFilteredCommands = [];

function initCommandPalette() {
  const btn = $("cmd-palette-btn");
  const palette = $("command-palette");
  const input = $("palette-input");
  const backdrop = $("palette-backdrop");
  const sections = $("palette-sections");

  if (!btn || !palette || !input) return;

  // Open palette
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openCommandPalette();
  });

  // Close on backdrop click
  backdrop?.addEventListener("click", closeCommandPalette);

  // Input handling
  input.addEventListener("input", (ev) => {
    filterCommands(ev.target.value);
  });

  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeCommandPalette();
    } else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      paletteSelectedIndex = Math.min(paletteSelectedIndex + 1, paletteFilteredCommands.length - 1);
      renderPalette();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      paletteSelectedIndex = Math.max(paletteSelectedIndex - 1, 0);
      renderPalette();
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (paletteFilteredCommands[paletteSelectedIndex]) {
        paletteFilteredCommands[paletteSelectedIndex].action();
        closeCommandPalette();
      }
    }
  });

  // Keyboard shortcut to open (Cmd+K)
  document.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      // Don't interfere with input focus
      if (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA" || ev.target.isContentEditable) return;
      ev.preventDefault();
      if (shellState.commandPaletteOpen) {
        closeCommandPalette();
      } else {
        openCommandPalette();
      }
    }
  });
}

function openCommandPalette() {
  const palette = $("command-palette");
  const input = $("palette-input");
  if (!palette || !input) return;

  palette.hidden = false;
  shellState.commandPaletteOpen = true;
  rootEl.classList.add("palette-open");
  paletteSelectedIndex = 0;
  filterCommands("");
  input.focus();
  renderPalette();
}

function closeCommandPalette() {
  const palette = $("command-palette");
  const input = $("palette-input");
  if (!palette) return;

  palette.hidden = true;
  shellState.commandPaletteOpen = false;
  rootEl.classList.remove("palette-open");
  input.value = "";
}

function filterCommands(query) {
  const q = query.toLowerCase().trim();
  if (!q) {
    paletteFilteredCommands = [...commandPaletteCommands];
  } else {
    paletteFilteredCommands = commandPaletteCommands.filter(cmd =>
      cmd.title.toLowerCase().includes(q) ||
      cmd.description.toLowerCase().includes(q) ||
      (cmd.shortcut && cmd.shortcut.toLowerCase().includes(q))
    );
  }
  paletteSelectedIndex = 0;
  renderPalette();
}

function renderPalette() {
  const sections = $("palette-sections");
  if (!sections) return;

  // Group by section
  const grouped = {};
  for (const cmd of paletteFilteredCommands) {
    if (!grouped[cmd.section]) grouped[cmd.section] = [];
    grouped[cmd.section].push(cmd);
  }

  sections.innerHTML = "";
  for (const [sectionName, cmds] of Object.entries(grouped)) {
    const sectionEl = document.createElement("div");
    sectionEl.className = "palette-section";

    const titleEl = document.createElement("div");
    titleEl.className = "palette-section-title";
    titleEl.textContent = sectionName;
    sectionEl.appendChild(titleEl);

    for (let i = 0; i < cmds.length; i++) {
      const cmd = cmds[i];
      const isSelected = paletteFilteredCommands.indexOf(cmd) === paletteSelectedIndex;

      const itemEl = document.createElement("button");
      itemEl.className = "palette-item" + (isSelected ? " selected" : "");
      itemEl.setAttribute("role", "option");
      itemEl.setAttribute("aria-selected", isSelected);
      itemEl.innerHTML = `
        <span class="icon"><svg viewBox="0 0 16 16"><path d="M4 4h8v8H4z"/></svg></span>
        <span class="label">${cmd.title}</span>
        <span class="description" style="flex:1;color:var(--muted);font-size:11px;margin:0 12px;">${cmd.description}</span>
        ${cmd.shortcut ? `<kbd class="shortcut">${cmd.shortcut}</kbd>` : ""}
      `;
      itemEl.addEventListener("click", () => {
        cmd.action();
        closeCommandPalette();
      });
      itemEl.addEventListener("mouseenter", () => {
        paletteSelectedIndex = paletteFilteredCommands.indexOf(cmd);
        renderPalette();
      });
      sectionEl.appendChild(itemEl);
    }

    sections.appendChild(sectionEl);
  }

  if (paletteFilteredCommands.length === 0) {
    const empty = document.createElement("div");
    empty.className = "palette-section";
    empty.innerHTML = '<div class="palette-section-title">No matches</div><div class="palette-item" style="color:var(--muted);justify-content:center;">No commands found</div>';
    sections.appendChild(empty);
  }
}

/* -------------------- Notifications -------------------- */
function initNotifications() {
  const btn = $("notifications-btn");
  const popover = $("notifications-popover");
  const list = $("notifications-list");
  const clearBtn = $("notif-clear-all");
  const settingsBtn = $("notif-settings");

  if (!btn || !popover) return;

  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const isOpen = popover.hidden;
    closeAllPopovers();
    if (isOpen) {
      popover.hidden = false;
      btn.setAttribute("aria-expanded", "true");
      shellState.notificationsOpen = true;
      renderNotifications();
    } else {
      popover.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      shellState.notificationsOpen = false;
    }
  });

  clearBtn?.addEventListener("click", () => {
    shellState.notifications = [];
    renderNotifications();
    updateNotificationBadge();
    saveShellState();
  });

  settingsBtn?.addEventListener("click", () => {
    openSettings("general");
    closeAllPopovers();
  });

  document.addEventListener("click", (ev) => {
    if (shellState.notificationsOpen && !popover.contains(ev.target) && ev.target !== btn) {
      popover.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      shellState.notificationsOpen = false;
    }
  });
}

function addNotification(notification) {
  shellState.notifications.unshift({
    id: Date.now().toString(),
    timestamp: Date.now(),
    read: false,
    ...notification
  });
  // Keep only last 50
  if (shellState.notifications.length > 50) {
    shellState.notifications = shellState.notifications.slice(0, 50);
  }
  updateNotificationBadge();
  if (shellState.notificationsOpen) renderNotifications();
  saveShellState();
}

function updateNotificationBadge() {
  const badge = $("notification-badge");
  const unreadCount = shellState.notifications.filter(n => !n.read).length;
  if (badge) {
    badge.hidden = unreadCount === 0;
    badge.textContent = unreadCount > 99 ? "99+" : unreadCount;
  }
}

function renderNotifications() {
  const list = $("notifications-list");
  if (!list) return;

  list.innerHTML = "";

  if (shellState.notifications.length === 0) {
    const empty = document.createElement("div");
    empty.className = "notif-empty";
    empty.textContent = "No notifications";
    list.appendChild(empty);
    return;
  }

  for (const notif of shellState.notifications) {
    const item = document.createElement("div");
    item.className = `notif-item${notif.read ? "" : " unread"}`;
    item.innerHTML = `
      <div class="icon">
        <svg viewBox="0 0 16 16">
          <path d="M8 3a3 3 0 0 1 3 3v2h1a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1h1V6a3 3 0 0 1 3-3zM6 12h4"/>
        </svg>
      </div>
      <div class="content">
        <div class="title">${notif.title}</div>
        <div class="meta">${notif.body || ""} · ${formatTime(notif.timestamp)}</div>
      </div>
    `;
    item.addEventListener("click", () => {
      notif.read = true;
      if (notif.action) notif.action();
      renderNotifications();
      updateNotificationBadge();
      saveShellState();
    });
    list.appendChild(item);
  }
}

function formatTime(timestamp) {
  const diff = Date.now() - timestamp;
  if (diff < 60000) return "just now";
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return `${Math.floor(diff / 86400000)}d ago`;
}

/* -------------------- User Menu -------------------- */
function initUserMenu() {
  const btn = $("user-btn");
  const popover = $("user-popover");

  if (!btn || !popover) return;

  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const isOpen = popover.hidden;
    closeAllPopovers();
    if (isOpen) {
      popover.hidden = false;
      btn.setAttribute("aria-expanded", "true");
      shellState.userMenuOpen = true;
    } else {
      popover.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      shellState.userMenuOpen = false;
    }
  });

  // Menu items
  $("user-settings")?.addEventListener("click", () => { openSettings("general"); closeAllPopovers(); });
  $("user-shortcuts")?.addEventListener("click", () => { showShortcuts(); closeAllPopovers(); });
  $("user-plans")?.addEventListener("click", () => { openPlans(); closeAllPopovers(); });
  $("user-docs")?.addEventListener("click", () => { window.open("/docs", "_blank"); closeAllPopovers(); });
  $("user-signout")?.addEventListener("click", () => { signOut(); closeAllPopovers(); });

  document.addEventListener("click", (ev) => {
    if (shellState.userMenuOpen && !popover.contains(ev.target) && ev.target !== btn) {
      popover.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      shellState.userMenuOpen = false;
    }
  });
}

function signOut() {
  // Clear localStorage (except shell state)
  const shellStateSaved = localStorage.getItem("keel_shell_v1");
  localStorage.clear();
  if (shellStateSaved) localStorage.setItem("keel_shell_v1", shellStateSaved);
  sessionStorage.clear();
  location.reload();
}

/* -------------------- Left Rail -------------------- */
function initLeftRail() {
  // New task button
  $("rail-new-task")?.addEventListener("click", handleNewTask);

  // Navigation items
  const navItems = document.querySelectorAll(".rail-nav-item");
  navItems.forEach(item => {
    item.addEventListener("click", () => {
      const section = item.dataset.section;
      handleRailNavigation(section);
      // Update active state
      navItems.forEach(i => i.classList.toggle("on", i === item));
    });
  });

  // Collapse buttons
  $("rail-collapse-nav")?.addEventListener("click", toggleRailSectionNav);
  $("rail-collapse-res")?.addEventListener("click", toggleRailSectionRes);

  // Toggle rail button (in topbar)
  $("tgl-sidebar")?.addEventListener("click", toggleRail);

  // Settings from rail
  document.querySelector('[data-section="settings"]')?.addEventListener("click", () => openSettings("general"));
}

function handleRailNavigation(section) {
  switch (section) {
    case "recents":
      // Already visible in rail - could expand/focus
      break;
    case "projects":
      openSettings("projects");
      break;
    case "agents":
      openSettings("skills"); // Agents are managed in skills
      break;
    case "tasks":
      // Focus context panel tasks tab
      toggleContextPanel(true);
      switchContextTab("tasks");
      break;
    case "library":
      openSettings("plugins");
      break;
    case "routines":
      openSettings("workflows");
      break;
    case "capabilities":
      openCaps();
      break;
    case "settings":
      openSettings("general");
      break;
  }
}

function handleNewTask() {
  // Focus the current surface's composer
  focusComposer();
  setStatus("New task — start typing", "ok");
}

function toggleRail() {
  shellState.railCollapsed = !shellState.railCollapsed;
  rootEl.classList.toggle("rail-collapsed", shellState.railCollapsed);
  saveShellState();
}

function toggleRailSectionNav() {
  const nav = document.getElementById("rail-nav");
  const btn = $("rail-collapse-nav");
  const isExpanded = btn.getAttribute("aria-expanded") === "true";
  btn.setAttribute("aria-expanded", !isExpanded);
  nav.style.display = isExpanded ? "none" : "flex";
}

function toggleRailSectionRes() {
  const nav = document.getElementById("rail-nav-resources");
  const btn = $("rail-collapse-res");
  const isExpanded = btn.getAttribute("aria-expanded") === "true";
  btn.setAttribute("aria-expanded", !isExpanded);
  nav.style.display = isExpanded ? "none" : "flex";
}

/* -------------------- Right Context Panel -------------------- */
function initContextPanel() {
  // Tab switching
  const tabs = document.querySelectorAll(".context-tabs button");
  tabs.forEach(tab => {
    tab.addEventListener("click", () => {
      switchContextTab(tab.dataset.tab);
    });
  });

  // Pin button
  $("context-pin")?.addEventListener("click", () => {
    const btn = $("context-pin");
    const isPinned = btn.classList.toggle("on");
    btn.setAttribute("aria-pressed", isPinned);
    // Pinning keeps panel open even when clicking outside
  });

  // Close button
  $("context-close")?.addEventListener("click", () => {
    toggleContextPanel(false);
  });

  // Files search
  $("ctx-files-search")?.addEventListener("input", (ev) => {
    filterFileTree(ev.target.value);
  });

  // Files refresh
  $("ctx-files-refresh")?.addEventListener("click", loadFileTree);

  // Git refresh
  $("ctx-git-refresh")?.addEventListener("click", loadGitStatus);

  // Git commit
  $("ctx-git-commit")?.addEventListener("click", () => {
    // Open git commit UI
    setStatus("Git commit - not implemented in mirror", "ok");
  });

  // Tasks new
  $("ctx-tasks-new")?.addEventListener("click", () => {
    const title = prompt("New task title:");
    if (title) addContextTask({ title, completed: false });
  });

  // Notes new
  $("ctx-notes-new")?.addEventListener("click", () => {
    const title = prompt("New note title:");
    if (title) addContextNote({ title, body: "" });
  });

  // Output filter
  $("ctx-output-filter")?.addEventListener("change", (ev) => {
    filterOutput(ev.target.value);
  });

  // Output clear
  $("ctx-output-clear")?.addEventListener("click", () => {
    $("ctx-output-content").textContent = "";
  });

  // Load initial data
  loadFileTree();
  loadGitStatus();
  loadContextTasks();
  loadContextNotes();
}

function toggleContextPanel(forceOpen) {
  const isOpen = rootEl.classList.contains("context-open");
  const shouldOpen = forceOpen !== undefined ? forceOpen : !isOpen;

  if (shouldOpen) {
    rootEl.classList.add("context-open");
    shellState.contextOpen = true;
    // Focus the active tab's content
    const activeTab = document.querySelector(".context-tabs button.on");
    if (activeTab) {
      const panelId = `ctx-panel-${activeTab.dataset.tab}`;
      const panel = $(panelId);
      if (panel) panel.querySelector("input, button, select, textarea")?.focus();
    }
  } else {
    // Don't close if pinned
    const pinBtn = $("context-pin");
    if (pinBtn && pinBtn.classList.contains("on")) return;
    rootEl.classList.remove("context-open");
    shellState.contextOpen = false;
  }
}

function switchContextTab(tabId) {
  // Update tabs
  document.querySelectorAll(".context-tabs button").forEach(btn => {
    btn.classList.toggle("on", btn.dataset.tab === tabId);
    btn.setAttribute("aria-selected", btn.dataset.tab === tabId);
  });

  // Update panels
  document.querySelectorAll(".context-tab-panel").forEach(panel => {
    panel.classList.toggle("on", panel.id === `ctx-panel-${tabId}`);
  });

  shellState.activeContextTab = tabId;

  // Load data for tab if needed
  switch (tabId) {
    case "files":
      loadFileTree();
      break;
    case "git":
      loadGitStatus();
      break;
    case "tasks":
      loadContextTasks();
      break;
    case "notes":
      loadContextNotes();
      break;
    case "output":
      // Output is loaded dynamically
      break;
  }
}

function loadFileTree() {
  const tree = $("ctx-files-tree");
  if (!tree) return;

  // Mock file tree for mirror
  const mockTree = [
    { name: "src", type: "folder", children: [
      { name: "keel", type: "folder", children: [
        { name: "fleet", type: "folder", children: [] },
        { name: "providers", type: "folder", children: [] },
        { name: "release", type: "folder", children: [] },
      ]},
      { name: "main.py", type: "file" },
    ]},
    { name: "site", type: "folder", children: [
      { name: "ui", type: "folder", children: [
        { name: "app.js", type: "file" },
        { name: "style.css", type: "file" },
      ]},
      { name: "app.html", type: "file" },
    ]},
    { name: "README.md", type: "file" },
    { name: "pyproject.toml", type: "file" },
  ];

  tree.innerHTML = "";
  renderTreeNodes(tree, mockTree);
}

function renderTreeNodes(container, nodes, depth = 0) {
  for (const node of nodes) {
    const item = document.createElement("div");
    item.className = "tree-item" + (node.type === "folder" ? " folder" : " file");
    item.style.paddingLeft = `${8 + depth * 16}px`;

    if (node.type === "folder") {
      item.innerHTML = `
        <button class="tree-toggle" aria-expanded="false"><svg viewBox="0 0 16 16"><path d="M5 6l3 3 3-3"/></svg></button>
        <svg viewBox="0 0 16 16"><path d="M2.5 6.5h11v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM4 4.5h8M5 2.5h6"/></svg>
        <span>${node.name}</span>
      `;
      const toggle = item.querySelector(".tree-toggle");
      const childrenContainer = document.createElement("div");
      childrenContainer.className = "tree-children";
      childrenContainer.hidden = true;
      item.appendChild(childrenContainer);
      toggle.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const isOpen = toggle.getAttribute("aria-expanded") === "true";
        toggle.setAttribute("aria-expanded", !isOpen);
        childrenContainer.hidden = isOpen;
        toggle.querySelector("svg").style.transform = isOpen ? "" : "rotate(90deg)";
        if (!isOpen && childrenContainer.children.length === 0 && node.children) {
          renderTreeNodes(childrenContainer, node.children, depth + 1);
        }
      });
    } else {
      item.innerHTML = `
        <svg viewBox="0 0 16 16"><path d="M3 3.5a1.5 1.5 0 0 1 1.5-1.5h4.2L13 6.3V12.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 3 12.5z"/><path d="M9 2v4.5h4.5"/></svg>
        <span>${node.name}</span>
      `;
      item.addEventListener("click", () => {
        // Open file in editor (not implemented in mirror)
        setStatus(`Opening ${node.name} - not available in mirror`, "ok");
      });
    }
    container.appendChild(item);
  }
}

function filterFileTree(query) {
  const items = document.querySelectorAll(".tree-item");
  const q = query.toLowerCase();
  items.forEach(item => {
    const text = item.textContent.toLowerCase();
    item.style.display = text.includes(q) ? "flex" : "none";
  });
}

function loadGitStatus() {
  const content = $("ctx-git-content");
  if (!content) return;

  // Mock git status
  content.innerHTML = `
    <div class="git-section">
      <div class="git-section-title">Changes</div>
      <div class="git-file">
        <span class="status modified">M</span>
        <span>site/app.html</span>
      </div>
      <div class="git-file">
        <span class="status modified">M</span>
        <span>site/ui/style.css</span>
      </div>
      <div class="git-file">
        <span class="status modified">M</span>
        <span>site/ui/app.js</span>
      </div>
    </div>
    <div class="git-section">
      <div class="git-section-title">Staged</div>
      <div class="git-file">
        <span class="status added">A</span>
        <span>site/ui/new-component.js</span>
      </div>
    </div>
    <div class="git-section">
      <div class="git-section-title">Branch</div>
      <div style="color:var(--muted);font-size:12px;padding:4px 8px;">main (up to date with origin/main)</div>
    </div>
  `;
}

function loadContextTasks() {
  const list = $("ctx-tasks-list");
  if (!list) return;

  // Mock tasks
  const tasks = [
    { id: 1, title: "Implement unified application shell", completed: true },
    { id: 2, title: "Add command palette", completed: true },
    { id: 3, title: "Add context panel", completed: true },
    { id: 4, title: "Test and verify", completed: false },
  ];

  list.innerHTML = "";
  for (const task of tasks) {
    const item = document.createElement("div");
    item.className = "task-item";
    item.innerHTML = `
      <input type="checkbox" class="task-checkbox" ${task.completed ? "checked" : ""}>
      <div class="task-content">
        <div class="task-title">${task.title}</div>
        <div class="task-meta">${task.completed ? "Completed" : "Pending"}</div>
      </div>
    `;
    const checkbox = item.querySelector(".task-checkbox");
    checkbox.addEventListener("change", () => {
      task.completed = checkbox.checked;
      item.querySelector(".task-meta").textContent = task.completed ? "Completed" : "Pending";
      saveShellState();
    });
    list.appendChild(item);
  }
}

function addContextTask(task) {
  // In a real app, this would persist to storage
  loadContextTasks(); // Reload to show new task
  setStatus("Task added", "ok");
}

function loadContextNotes() {
  const list = $("ctx-notes-list");
  if (!list) return;

  // Mock notes
  const notes = [
    { title: "Shell Implementation Notes", body: "- Top bar with project selector, surface switcher\n- Left rail with navigation\n- Right context panel with tabs\n- Command palette\n- Notifications\n- Global status strip" },
    { title: "TODO", body: "- Test on mobile\n- Verify keyboard shortcuts\n- Add more context panel tabs" },
  ];

  list.innerHTML = "";
  for (const note of notes) {
    const item = document.createElement("div");
    item.className = "note-item";
    item.innerHTML = `
      <div class="note-title">${note.title}</div>
      <div class="note-body">${note.body}</div>
    `;
    list.appendChild(item);
  }
}

function addContextNote(note) {
  // In a real app, this would persist to storage
  loadContextNotes(); // Reload to show new note
  setStatus("Note added", "ok");
}

function filterOutput(filter) {
  const content = $("ctx-output-content");
  if (!content) return;
  // In a real app, this would filter the output
  setStatus(`Output filter: ${filter}`, "ok");
}

/* -------------------- Connection Status -------------------- */
function initConnectionStatus() {
  // Simulate connection status for mirror
  const dot = $("conn-dot");
  const text = $("conn-text");

  if (!dot || !text) return;

  // For mirror, we're always "connected" to the browser
  shellState.connectionStatus = "connected";
  updateConnectionStatus();

  // If agent bridge becomes ready, update
  agentProbe().then(ready => {
    if (ready) {
      shellState.connectionStatus = "connected";
    } else {
      shellState.connectionStatus = "disconnected";
    }
    updateConnectionStatus();
  });
}

function updateConnectionStatus() {
  const dot = $("conn-dot");
  const text = $("conn-text");
  if (!dot || !text) return;

  dot.className = "status-dot";
  switch (shellState.connectionStatus) {
    case "connected":
      dot.classList.add("connected");
      text.textContent = "Connected";
      break;
    case "connecting":
      dot.classList.add("connecting");
      text.textContent = "Connecting…";
      break;
    case "disconnected":
      dot.classList.add("disconnected");
      text.textContent = "Disconnected";
      break;
  }
}

/* -------------------- Global Status Strip -------------------- */
function initStatusStrip() {
  // Initialize status strip elements
  updateStatusStrip();
}

function updateStatusStrip() {
  // Update token/turn counts are handled by existing code
  // Update surface indicator
  updateSurfaceIndicator(shellState.surface);
}

function updateSurfaceIndicator(surfaceId) {
  const indicator = $("surface-indicator");
  if (indicator && surfaces[surfaceId]) {
    indicator.textContent = surfaces[surfaceId].name;
  }
}

/* -------------------- Keyboard Shortcuts -------------------- */
function initKeyboardShortcuts() {
  document.addEventListener("keydown", (ev) => {
    // Don't trigger shortcuts when typing in inputs
    if (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA" || ev.target.isContentEditable) {
      // Allow some shortcuts even in inputs
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "k") {
        // Cmd+K for command palette - allow
      } else if (ev.key === "Escape") {
        // Escape to close popovers - allow
        closeAllPopovers();
      }
      return;
    }

    const isMac = navigator.platform.includes("Mac");
    const mod = isMac ? ev.metaKey : ev.ctrlKey;
    const shift = ev.shiftKey;

    // Navigation
    if (mod && ev.key === "b") { ev.preventDefault(); toggleRail(); }
    if (mod && shift && ev.key === "e") { ev.preventDefault(); toggleContextPanel(); }
    if (mod && ev.key === "1") { ev.preventDefault(); focusComposer(); }
    if (mod && ev.key === "2") { ev.preventDefault(); setSurface("cowork"); }
    if (mod && ev.key === "3") { ev.preventDefault(); setSurface("code"); }
    if (mod && ev.key === "4") { ev.preventDefault(); setSurface("duet"); }
    if (mod && ev.key === "5") { ev.preventDefault(); setSurface("fleet"); }

    // Actions
    if (mod && shift && ev.key === "k") { ev.preventDefault(); openQuickAsk(); }
    if (mod && ev.key === "k") { ev.preventDefault(); openCommandPalette(); }
    if (mod && ev.key === ",") { ev.preventDefault(); openSettings("general"); }
    if (mod && ev.key === "/") { ev.preventDefault(); showShortcuts(); }

    // Tools
    if (mod && shift && ev.key === "m") { ev.preventDefault(); openCaps(); }
    if (mod && shift && ev.key === "t") { ev.preventDefault(); openTour(); }
    if (mod && ev.key === ".") { ev.preventDefault(); agentStopRun(); }

    // View
    if (mod && shift && ev.key === "l") { ev.preventDefault(); toggleTheme(); }
    if (mod && shift && ev.key === "z") { ev.preventDefault(); toggleZenMode(); }
  });
}

function closeAllPopovers() {
  // Close project selector
  if (shellState.projectSelectorOpen) {
    const projPopover = $("project-popover");
    const projBtn = $("project-btn");
    if (projPopover) projPopover.hidden = true;
    if (projBtn) projBtn.setAttribute("aria-expanded", "false");
    shellState.projectSelectorOpen = false;
  }
  // Close notifications
  if (shellState.notificationsOpen) {
    const notifPopover = $("notifications-popover");
    const notifBtn = $("notifications-btn");
    if (notifPopover) notifPopover.hidden = true;
    if (notifBtn) notifBtn.setAttribute("aria-expanded", "false");
    shellState.notificationsOpen = false;
  }
  // Close user menu
  if (shellState.userMenuOpen) {
    const userPopover = $("user-popover");
    const userBtn = $("user-btn");
    if (userPopover) userPopover.hidden = true;
    if (userBtn) userBtn.setAttribute("aria-expanded", "false");
    shellState.userMenuOpen = false;
  }
  // Close command palette
  if (shellState.commandPaletteOpen) {
    closeCommandPalette();
  }
  // Close attach menu
  closeAttachMenu();
  // Close footer popovers
  closePops();
}

/* -------------------- Resize Handles -------------------- */
let railResizeState = { dragging: false, startX: 0, startWidth: 0 };
let contextResizeState = { dragging: false, startX: 0, startWidth: 0 };

function initResizeHandles() {
  const railResize = $("rail-resize");
  const contextResize = $("context-resize");

  if (railResize) {
    railResize.addEventListener("mousedown", (ev) => {
      railResizeState.dragging = true;
      railResizeState.startX = ev.clientX;
      railResizeState.startWidth = shellState.railWidth;
      railResize.classList.add("dragging");
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      ev.preventDefault();
    });
  }

  if (contextResize) {
    contextResize.addEventListener("mousedown", (ev) => {
      contextResizeState.dragging = true;
      contextResizeState.startX = ev.clientX;
      contextResizeState.startWidth = shellState.contextWidth;
      contextResize.classList.add("dragging");
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      ev.preventDefault();
    });
  }

  document.addEventListener("mousemove", (ev) => {
    if (railResizeState.dragging) {
      const delta = ev.clientX - railResizeState.startX;
      const newWidth = Math.max(200, Math.min(480, railResizeState.startWidth + delta));
      shellState.railWidth = newWidth;
      document.documentElement.style.setProperty("--rail-width", `${newWidth}px`);
      document.documentElement.style.setProperty("--rail-width-px", `${newWidth}px`);
      // Update CSS variable for canvas left position
      if (!rootEl.classList.contains("rail-collapsed")) {
        document.querySelector(".canvas")?.style.setProperty("left", `${newWidth}px`);
      }
    }

    if (contextResizeState.dragging) {
      const delta = contextResizeState.startX - ev.clientX; // Right panel resizes from right
      const newWidth = Math.max(280, Math.min(600, contextResizeState.startWidth + delta));
      shellState.contextWidth = newWidth;
      document.documentElement.style.setProperty("--context-width", `${newWidth}px`);
      if (rootEl.classList.contains("context-open")) {
        document.querySelector(".canvas")?.style.setProperty("right", `${newWidth}px`);
        document.querySelector(".context-panel")?.style.setProperty("width", `${newWidth}px`);
        document.querySelector(".context-resize")?.style.setProperty("right", `${newWidth}px`);
      }
    }
  });

  document.addEventListener("mouseup", () => {
    if (railResizeState.dragging) {
      railResizeState.dragging = false;
      $("rail-resize")?.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      saveShellState();
    }
    if (contextResizeState.dragging) {
      contextResizeState.dragging = false;
      $("context-resize")?.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      saveShellState();
    }
  });
}

/* -------------------- Helper Functions -------------------- */
function focusComposer() {
  const surface = surfaces[shellState.surface];
  if (surface && prompts[surface.id]) {
    prompts[surface.id].focus();
  }
}

function toggleTheme() {
  const current = document.documentElement.getAttribute("data-theme") || "dark";
  const next = current === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try { localStorage.setItem("keel_theme", next); } catch {}
  setStatus(`Theme: ${next}`, "ok");
}

function toggleZenMode() {
  rootEl.classList.toggle("zen-mode");
  setStatus(rootEl.classList.contains("zen-mode") ? "Zen mode on" : "Zen mode off", "ok");
}

function showShortcuts() {
  // Show keyboard shortcuts modal
  const shortcuts = [
    { keys: "⌘K", action: "Command Palette" },
    { keys: "⌘N", action: "New Task" },
    { keys: "⌘B", action: "Toggle Navigation Rail" },
    { keys: "⌘⇧E", action: "Toggle Context Panel" },
    { keys: "⌘1-5", action: "Switch Surface (1=Cowork, 2=Code, 3=Duet, 4=Fleet)" },
    { keys: "⌘,", action: "Settings" },
    { keys: "⌘/", action: "Keyboard Shortcuts" },
    { keys: "⌘⇧K", action: "Quick Ask" },
    { keys: "⌘⇧M", action: "Capabilities Browser" },
    { keys: "⌘⇧T", action: "Guided Tour" },
    { keys: "⌘.", action: "Stop Current Run" },
    { keys: "⌘⇧L", action: "Toggle Theme" },
    { keys: "⌘⇧Z", action: "Zen Mode" },
    { keys: "Esc", action: "Close Popovers/Dialogs" },
  ];

  let html = '<div style="max-height:60vh;overflow:auto;">';
  for (const s of shortcuts) {
    html += `<div style="display:flex;justify-content:space-between;padding:8px 12px;border-bottom:1px solid var(--edge-dim);"><kbd style="font-family:var(--mono);padding:2px 8px;background:var(--panel-2);border:1px solid var(--edge-dim);border-radius:4px;">${s.keys}</kbd><span style="color:var(--muted);margin-left:16px;">${s.action}</span></div>`;
  }
  html += '</div>';

  // Create a simple modal
  const modal = document.createElement("div");
  modal.className = "quick-overlay";
  modal.style.zIndex = "9500";
  modal.innerHTML = `
    <div class="quick-panel" style="width:min(500px,90vw);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
        <h3 style="margin:0;">Keyboard Shortcuts</h3>
        <button onclick="this.closest('.quick-overlay').remove()" style="background:none;border:none;font-size:24px;cursor:pointer;color:var(--muted);">×</button>
      </div>
      ${html}
    </div>
  `;
  document.body.appendChild(modal);
  modal.hidden = false;

  modal.addEventListener("click", (ev) => {
    if (ev.target === modal) modal.remove();
  });
}

function killAllAgents() {
  const killBtn = $("btn-kill");
  if (killBtn) killBtn.click();
}

/* -------------------- Initialize Shell on Startup -------------------- */
// Add shell initialization to the existing startup sequence
const originalAgentProbe = agentProbe;
agentProbe = async function() {
  const result = await originalAgentProbe();
  // Initialize shell after agent probe
  setTimeout(initShell, 0);
  return result;
};

// Also initialize shell if agentProbe already completed
if (document.readyState === "complete" || document.readyState === "interactive") {
  setTimeout(initShell, 0);
} else {
  document.addEventListener("DOMContentLoaded", () => setTimeout(initShell, 0));
}

// Expose shell functions globally for debugging
window.__keelShell = {
  state: shellState,
  setSurface,
  toggleRail,
  toggleContextPanel,
  openCommandPalette,
  addNotification,
  updateConnectionStatus,
};
