"use strict";

/* Keel Desktop & Keel Code — one PWA, two surfaces, one settings system.
   Both surfaces ride the same local backend (/api/run, NDJSON). Settings and
   provider keys are saved on this machine only (~/.keel/settings.json).
   Works standalone in a browser (clearly labelled demo) or inside Tauri
   against the real keel sidecar (window.__TAURI__). */

const $ = (id) => document.getElementById(id);
const rootEl = document.querySelector(".app");

const threads = { chat: $("thread-chat"), code: $("thread-code") };
const views = { chat: $("view-chat"), code: $("view-code") };
const prompts = { chat: $("prompt-chat"), code: $("prompt-code") };
const sendBtns = { chat: $("btn-send-chat"), code: $("btn-send-code") };

const state = {
  running: false,
  runSurface: null,
  surface: "chat",
  sessionId: null,
  turns: 0,
  tokens: 0,
};
// IDs stay chat/code for persistence.
const surfaceName = { chat: "Keel Chat", code: "Keel Code" };

/* local(Storage)-only helpers used across modules */
const fsToken = () => {
  const p = new URLSearchParams(location.search);
  return p.get("t") || sessionStorage.getItem("keel_token") || "";
};
const fsHeaders = () => ({ "X-Keel-Token": fsToken() });
const jsonHeaders = () => ({ ...fsHeaders(), "Content-Type": "application/json" });
const els = (sel, root = document) => [...root.querySelectorAll(sel)];

/* ============================================================ focus management */
/** Focus trap for modals/dialogs - keeps focus within the element */
function createFocusTrap(element) {
  const focusableSelectors = [
    'button:not([disabled]):not([hidden])',
    '[href]',
    'input:not([disabled]):not([hidden])',
    'select:not([disabled]):not([hidden])',
    'textarea:not([disabled]):not([hidden])',
    '[tabindex]:not([tabindex="-1"]):not([hidden])',
    '[role="button"]:not([disabled]):not([hidden])',
    '[role="tab"]:not([disabled]):not([hidden])',
    '[role="menuitem"]:not([disabled]):not([hidden])',
    '[role="option"]:not([disabled]):not([hidden])',
  ].join(', ');

  let previousActiveElement = null;
  let focusableElements = [];

  function updateFocusableElements() {
    focusableElements = [...element.querySelectorAll(focusableSelectors)]
      .filter(el => el.offsetParent !== null || el === element); // visible elements
  }

  function handleKeydown(event) {
    if (event.key !== 'Tab') return;
    updateFocusableElements();
    if (focusableElements.length === 0) return;

    const firstElement = focusableElements[0];
    const lastElement = focusableElements[focusableElements.length - 1];

    if (event.shiftKey) {
      if (document.activeElement === firstElement) {
        event.preventDefault();
        lastElement.focus();
      }
    } else {
      if (document.activeElement === lastElement) {
        event.preventDefault();
        firstElement.focus();
      }
    }
  }

  function activate() {
    previousActiveElement = document.activeElement;
    updateFocusableElements();
    element.addEventListener('keydown', handleKeydown);
    // Focus the first focusable element
    if (focusableElements.length > 0) {
      focusableElements[0].focus();
    } else {
      element.focus();
    }
    document.addEventListener('focusin', handleFocusIn);
  }

  function handleFocusIn(event) {
    if (!element.contains(event.target)) {
      event.preventDefault();
      updateFocusableElements();
      if (focusableElements.length > 0) {
        focusableElements[0].focus();
      } else {
        element.focus();
      }
    }
  }

  function deactivate() {
    element.removeEventListener('keydown', handleKeydown);
    document.removeEventListener('focusin', handleFocusIn);
    if (previousActiveElement) {
      previousActiveElement.focus();
    }
  }

  return { activate, deactivate };
}

/** Store focus trap instances by element ID */
const focusTraps = new Map();

function openModal(element, triggerElement = null) {
  const id = element.id || element;
  const el = typeof element === 'string' ? document.getElementById(element) : element;
  if (!el) return;

  // Create focus trap if not exists
  if (!focusTraps.has(id)) {
    focusTraps.set(id, createFocusTrap(el));
  }
  const trap = focusTraps.get(id);
  trap.activate();

  // Store trigger element for focus restoration
  if (triggerElement) {
    el.dataset.triggerId = triggerElement.id || '';
  }

  el.hidden = false;
  el.setAttribute('aria-modal', 'true');
}

function closeModal(element) {
  const id = element.id || element;
  const el = typeof element === 'string' ? document.getElementById(element) : element;
  if (!el) return;

  const trap = focusTraps.get(id);
  if (trap) {
    trap.deactivate();
  }

  el.hidden = true;
  el.removeAttribute('aria-modal');
}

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
  if (focus) prompts[name]?.focus();
}
$("seg-chat").addEventListener("click", () => setSurface("chat"));
$("seg-code").addEventListener("click", () => setSurface("code"));
// Arrow key navigation for tabs
const segTabs = ["seg-chat", "seg-code"];
segTabs.forEach((id, index) => {
  const tab = $(id);
  if (tab) {
    tab.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        const nextIndex = (index + 1) % segTabs.length;
        $(segTabs[nextIndex]).focus();
        setSurface(nextIndex === 0 ? "chat" : "code");
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        const prevIndex = (index - 1 + segTabs.length) % segTabs.length;
        $(segTabs[prevIndex]).focus();
        setSurface(prevIndex === 0 ? "chat" : "code");
      } else if (ev.key === "Home") {
        ev.preventDefault();
        $(segTabs[0]).focus();
        setSurface("chat");
      } else if (ev.key === "End") {
        ev.preventDefault();
        $(segTabs[segTabs.length - 1]).focus();
        setSurface("code");
      }
    });
  }
});

/* ===================================================================== local backend */

function mkBridge() {
  if (window.__TAURI__) {
    return {
      live: true,
      send(payload) { return window.__TAURI__.core.invoke("keel_send", payload); },
      listen(event, cb) { return window.__TAURI__.event.listen(event, cb); },
      providers() {
        return window.__TAURI__.core.invoke("keel_providers")
          .then((rows) => rows)
          .catch(() => []);
      },
    };
  }
  if (location.protocol === "http:" || location.protocol === "https:") {
    const params = new URLSearchParams(location.search);
    const token = params.get("t") || sessionStorage.getItem("keel_token") || "";
    if (token) sessionStorage.setItem("keel_token", token);
    const headers = () => ({ "X-Keel-Token": token });
    const trimmedQuery = () => {
      const url = new URL(location.href);
      url.searchParams.delete("t");
      history.replaceState(null, "", url.pathname + url.search);
    };
    return {
      live: true,
      send(payload) {
        return fetch("/api/run", {
          method: "POST",
          headers: { ...headers(), "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }).then(async (resp) => {
          if (!resp.ok || !resp.body) {
            const text = await resp.text().catch(() => "");
            throw new Error(`http ${resp.status} ${text.slice(0, 300)}`);
          }
          trimmedQuery();
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          const surface = state.runSurface;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";
            for (const line of lines) {
              if (!line.trim()) continue;
              try { handleEvent(JSON.parse(line), surface); } catch { /* skip */ }
            }
          }
          if (buffer.trim()) {
            try { handleEvent(JSON.parse(buffer), surface); } catch { /* skip */ }
          }
          return "bridge";
        });
      },
      providers() {
        return fetch("/api/providers", { headers: headers() })
          .then((r) => (r.ok ? r.json() : { providers: [] }))
          .then((doc) => doc.providers || [])
          .catch(() => []);
      },
      listen() { return Promise.resolve(() => {}); },
    };
  }
  return {
    live: false,
    send(payload) {
      const surface = state.runSurface;
      const plan = [
        { type: "system", subtype: "init", session_id: "demo-0001",
          tools: ["read_file", "write_file", "edit_file", "glob", "grep", "run_shell"],
          model: "demo (not a real model)", permissionMode: payload.permission_mode },
        { type: "assistant", message: { content: [
          { type: "tool_use", id: "call_demo1", name: "run_shell",
            input: { command: "echo demo: it ran a shell command", shell: "posix" } } ] } },
        { type: "user", message: { content: [
          { type: "tool_result", tool_use_id: "call_demo1",
            content: "demo output (mock backend — no process was executed)" } ] } },
        { type: "assistant", message: { content: [
          { type: "text", text: "[demo mode] This transcript is generated by a built-in fixture; no model and no keel backend are connected. Start `keel serve` and open the printed URL for the real thing." } ] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1,
          total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 },
          stop_reason: "end_turn", terminal_reason: "completed",
          result: "demo run complete", session_id: "demo-0001" },
      ];
      for (const evt of plan) handleEvent(evt, surface);
      finishRun();
      return Promise.resolve("demo");
    },
    listen() { return Promise.resolve(() => {}); },
    providers() { return Promise.resolve([]); },
  };
}

const bridge = mkBridge();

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
  const id = surface === "chat" ? "hero-chat" : "start-code";
  const target = $(id);
  if (target) target.classList.add("hidden");
}
function showEmptyState(surface) {
  const id = surface === "chat" ? "hero-chat" : "start-code";
  const target = $(id);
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
function renderResult(evt, surface) {
  const u = evt.usage || {};
  state.tokens += (u.input_tokens || 0) + (u.output_tokens || 0);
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
    cell("cost", `$${(evt.total_cost_usd ?? 0).toFixed(4)}`);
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
          window.__keelAnnounce?.(block.text);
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
      if (a11y.settings.spoken_responses) {
        window.__keelSpeak?.("Keel finished the turn.");
      }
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
  const attachNote = pending.length
    ? `\n\n[attachments: ${pending.map((f) => f.name).join(", ")}]`
    : "";
  const outbound = (instructions ? `${instructions}\n\n` : "") + raw;
  appendMessage("user", "you", (body) => { body.textContent = outbound + attachNote; }, active);
  addRecent(raw, active);
  state.runSurface = active;
  attachments[active] = [];
  renderAttachments(active);
  startRun();

  const { uploaded, failed } = pending.length
    ? await uploadAttachmentsList(pending)
    : { uploaded: [], failed: [] };
  if (failed.length) systemNote(`couldn't upload ${failed.length}: ${failed.join(", ")}`, "denied", active);
  const wire = uploaded.length ? outbound + attachmentWireNote(uploaded) : outbound;

  const provider = currentProvider();
  const payload = {
    prompt: wire,
    provider,
    permission_mode,
    accept_risk: acceptRisk(),
    model: pinnedModelFor(provider),
  };
  const maybePromise = bridge.send(payload);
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
$("form-chat").addEventListener("submit", (ev) => { ev.preventDefault(); send("chat"); });
$("form-code").addEventListener("submit", (ev) => { ev.preventDefault(); send("code"); });
prompts.chat.addEventListener("keydown", (ev) => handleEnter(ev, "chat"));
prompts.code.addEventListener("keydown", (ev) => handleEnter(ev, "code"));
/* ================================================================ attachments
   The + (Add) button opens a per-surface attach menu:

   - Keel Chat: upload Documents / Images / Spreadsheets / Code files;
   - Keel Code:    upload ANYTHING - the agent works on what you give it.

   Files are uploaded to the local backend (~/.keel/uploads/) and the agent reads /
   copies / unpacks them with its own tools. .zip files unpack with the
   agent's shell (Expand-Archive on Windows, tar elsewhere). The folder
   picker ("Select folder as workspace") binds the agent's cwd to that
   folder - the agent reads, edits and runs inside it.

   Caps: 8 files, 24 MB per file, 96 MB per send. */
const attachments = { chat: [], code: [] };
const ATTACH_MAX_FILES = 8;
const ATTACH_MAX_FILE = 24 * 1024 * 1024;
const ATTACH_MAX_TOTAL = 96 * 1024 * 1024;
const DESKTOP_ACCEPT = ".pdf,.doc,.docx,.odt,.rtf,.txt,.md,.markdown,.csv,.tsv,.xls,.xlsx,.ods,.png,.jpg,.jpeg,.gif,.webp,.svg,.json,.xml,.yaml,.yml,.toml,.ini,.cfg,.log,.sql,.css,.html,.htm,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.java,.c,.h,.cpp,.cs,.go,.rs,.rb,.php,.sh,.ps1,.bat,.env,.ipynb";
const attachInput = $("attach-file-input");
const attachmentBytes = (list) => list.reduce((sum, f) => sum + f.bytes, 0);
const fmtBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

function renderAttachments(surface) {
  const box = $(`attachments-${surface}`);
  if (!box) return;
  const list = attachments[surface];
  box.textContent = "";
  box.hidden = list.length === 0;
  list.forEach((file, index) => {
    const chip = el("span", { className: "attach-chip", title: `${file.name}${file.type ? " · " + file.type : ""}` });
    const icon = el("svg", { viewBox: "0 0 16 16" });
    icon.innerHTML = '<path d="M3 3.5a1.5 1.5 0 0 1 1.5-1.5h4.2L13 6.3V12.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 3 12.5z"/><path d="M9 2v4.5h4.5"/>';
    chip.appendChild(icon);
    chip.appendChild(el("span", { className: "n", textContent: file.name }));
    chip.appendChild(el("span", { className: "sz", textContent: fmtBytes(file.bytes) }));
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
  systemNote(`skipped ${reasons.length} file(s): ${reasons.slice(0, 3).join("; ")}${reasons.length > 3 ? "; …" : ""}`, "system", surface);
}
function addAttachments(surface, files) {
  const skipped = [];
  let total = attachmentBytes(attachments[surface]);
  for (const file of files) {
    if (attachments[surface].length >= ATTACH_MAX_FILES) { skipped.push(`${file.name} (8-file cap)`); continue; }
    if (file.bytes > ATTACH_MAX_FILE) { skipped.push(`${file.name} (24 MB cap)`); continue; }
    if (total + file.bytes > ATTACH_MAX_TOTAL) { skipped.push(`${file.name} (96 MB per-send cap)`); continue; }
    attachments[surface].push(file);
    total += file.bytes;
  }
  renderAttachments(surface);
  noteSkipped(surface, skipped);
}
async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
async function uploadAttachmentsList(list) {
  const uploaded = [];
  const failed = [];
  for (const item of list) {
    try {
      const contentB64 = await fileToBase64(item.file);
      const r = await fetch("/api/upload", {
        method: "POST", headers: jsonHeaders(),
        body: JSON.stringify({ name: item.name, contentB64 }),
      });
      const doc = await r.json().catch(() => ({}));
      if (!r.ok || !doc.ok) throw new Error(doc.error || `http ${r.status}`);
      uploaded.push({ ...item, path: doc.path });
    } catch (err) {
      failed.push(`${item.name} (${String((err && err.message) || err).slice(0, 80)})`);
    }
  }
  return { uploaded, failed };
}
function attachmentWireNote(uploaded) {
  if (!uploaded.length) return "";
  const lines = uploaded.map((f) => `- ${f.path} (${f.name}, ${fmtBytes(f.bytes)}${f.type.startsWith("image/") ? ", image - the agent has no vision tool" : ""})`);
  return "\n\n[attached files - saved on this machine; read them or unpack them with your tools]\n" + lines.join("\n");
}

function closeAttachMenu() {
  const menu = $("attach-menu");
  if (!menu) return;
  closeModal(menu);
  for (const id of ["attach-chat", "attach-code"]) {
    const btn = $(id);
    btn.classList.remove("on");
    btn.setAttribute("aria-expanded", "false");
  }
}
function openAttachMenu(surface, triggerElement = null) {
  const menu = $("attach-menu");
  const btn = $(surface === "code" ? "attach-code" : "attach-chat");
  const filesItem = $("attach-menu-files");
  filesItem.querySelector(".ctx-label").textContent = surface === "code"
    ? "Attach files (any type)…"
    : "Attach files (docs, images, spreadsheets, code)…";
  $("attach-menu-folder").hidden = surface === "chat";
  const r = btn.getBoundingClientRect();
  openModal(menu, triggerElement || btn);
  const h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.left - 4, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.bottom = `${window.innerHeight - r.top + 8}px`;
  menu.style.top = "";
  btn.classList.add("on");
  btn.setAttribute("aria-expanded", "true");

  // Add keyboard navigation for attach menu
  const handleKeydown = (ev) => {
    const items = [...menu.querySelectorAll('.ctx-item[role="menuitem"]:not([hidden])')];
    const currentIndex = items.findIndex(item => item === document.activeElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const nextIndex = currentIndex < items.length - 1 ? currentIndex + 1 : 0;
      items[nextIndex]?.focus();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const prevIndex = currentIndex > 0 ? currentIndex - 1 : items.length - 1;
      items[prevIndex]?.focus();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      closeAttachMenu();
    }
  };
  menu.addEventListener("keydown", handleKeydown);
  menu.dataset.hasKeydownHandler = "true";
}
function toggleAttachMenu(surface, triggerElement = null) {
  const menu = $("attach-menu");
  const opening = menu.hidden;
  closeAttachMenu();
  if (opening) openAttachMenu(surface, triggerElement);
}
for (const surface of ["chat", "code"]) {
  $(surface === "code" ? "attach-code" : "attach-chat").addEventListener("click", (ev) => {
    ev.stopPropagation();
    toggleAttachMenu(surface, ev.currentTarget);
  });
}
$("attach-menu").addEventListener("click", (ev) => ev.stopPropagation());
document.addEventListener("click", closeAttachMenu);
window.addEventListener("resize", closeAttachMenu);

$("attach-menu-files").addEventListener("click", () => {
  closeAttachMenu();
  attachInput.accept = state.surface === "code" ? "" : DESKTOP_ACCEPT;
  attachInput.click();
});
$("attach-menu-folder").addEventListener("click", (ev) => {
  closeAttachMenu();
  // open the real disk picker - the agent's cwd is bound to what you pick
  openFsPicker(ev.currentTarget);
});
attachInput.addEventListener("change", async () => {
  const surface = state.surface;
  const list = [];
  for (const file of attachInput.files || []) {
    list.push({ name: file.name, bytes: file.size, type: file.type || "", file });
  }
  attachInput.value = "";
  if (list.length) addAttachments(surface, list);
});

/* ================================================================ recents */

const RECENT_KEY = "keel_recents_v1";
const RECENT_CAP = 50;
let recentFilter = "";
let showArchived = false;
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
    const b = el("button", { className: "fly-item", type: "button", role: "menuitem" });
    b.textContent = name;
    if (currentItem.section === name) b.appendChild(el("span", { className: "tag", textContent: "current" }));
    b.addEventListener("click", () => { patchItem(menuItemId, { section: name }); closeRecentsMenu(); });
    container.appendChild(b);
  }
  const fresh = el("button", { className: "fly-item fly-new", type: "button", role: "menuitem" });
  fresh.textContent = "New section…";
  fresh.addEventListener("click", () => {
    const name = window.prompt("New section name:");
    if (name && name.trim()) patchItem(menuItemId, { section: name.trim() });
    closeRecentsMenu();
  });
  container.appendChild(fresh);

  // Add keyboard navigation for flyout menu
  container.addEventListener("keydown", (ev) => {
    const flyItems = [...container.querySelectorAll('.fly-item[role="menuitem"]')];
    const currentIndex = flyItems.findIndex(item => item === document.activeElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const nextIndex = currentIndex < flyItems.length - 1 ? currentIndex + 1 : 0;
      flyItems[nextIndex]?.focus();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const prevIndex = currentIndex > 0 ? currentIndex - 1 : flyItems.length - 1;
      flyItems[prevIndex]?.focus();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      // Focus back to parent menu item
      const parentSub = document.querySelector('.ctx-sub:hover, .ctx-sub:focus-within');
      parentSub?.querySelector('.ctx-item')?.focus();
    }
  });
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
      setSurface(item.surface === "code" ? "code" : "chat");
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
    // Arrow key navigation for menu items
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const items = [...recentsMenu.querySelectorAll('.ctx-item:not([hidden])')];
      const currentIndex = items.findIndex(item => item === document.activeElement);
      let nextIndex;
      if (ev.key === "ArrowDown") {
        nextIndex = currentIndex < items.length - 1 ? currentIndex + 1 : 0;
      } else {
        nextIndex = currentIndex > 0 ? currentIndex - 1 : items.length - 1;
      }
      if (items[nextIndex]) items[nextIndex].focus();
      return;
    }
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
    const b = el("button", { className: "fly-item", type: "button", role: "menuitem" });
    b.textContent = name;
    if (name === current) b.appendChild(el("span", { className: "tag", textContent: "current" }));
    b.addEventListener("click", () => { patchItem(menuItemId, { [kind]: name }); closeRecentsMenu(); });
    container.appendChild(b);
  }
  if (current) {
    const clear = el("button", { className: "fly-item fly-clear", type: "button", role: "menuitem" });
    clear.textContent = clearLabel;
    clear.addEventListener("click", () => { patchItem(menuItemId, { [kind]: undefined }); closeRecentsMenu(); });
    container.appendChild(clear);
  }
  const fresh = el("button", { className: "fly-item fly-new", type: "button", role: "menuitem" });
  fresh.textContent = kind === "project" ? "New project…" : "New group…";
  fresh.addEventListener("click", () => {
    const name = window.prompt(kind === "project" ? "New project name:" : "New group name:");
    if (name && name.trim()) patchItem(menuItemId, { [kind]: name.trim() });
    closeRecentsMenu();
  });
  container.appendChild(fresh);

  // Add keyboard navigation for flyout menu
  container.addEventListener("keydown", (ev) => {
    const flyItems = [...container.querySelectorAll('.fly-item[role="menuitem"]')];
    const currentIndex = flyItems.findIndex(item => item === document.activeElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const nextIndex = currentIndex < flyItems.length - 1 ? currentIndex + 1 : 0;
      flyItems[nextIndex]?.focus();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const prevIndex = currentIndex > 0 ? currentIndex - 1 : flyItems.length - 1;
      flyItems[prevIndex]?.focus();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      // Focus back to parent menu item
      const parentSub = document.querySelector('.ctx-sub:hover, .ctx-sub:focus-within');
      parentSub?.querySelector('.ctx-item')?.focus();
    } else if (ev.key === "Enter" || ev.key === " ") {
      // Let the click handler handle it
    }
  });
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
  const row = el("button", { className: `item${item.pinned ? " pinned" : ""}${item.unread ? " unread" : ""}${item.archived ? " archived" : ""}`, type: "button", title: item.text });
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
    setSurface(item.surface === "code" ? "code" : "chat");
    prompts[state.surface].value = item.text;
    patchItem(item.id, { unread: false });
    prompts[state.surface].focus();
  };
  row.addEventListener("click", launch);
  // No need for keydown handler since button handles Enter/Space natively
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
  for (const item of restAll.filter((i) => !i.section).slice(0, 20)) {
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
$("btn-search-recents").addEventListener("click", () => {
  const next = window.prompt("Filter recents (empty to clear filter):", recentFilter);
  if (next === null) return;
  recentFilter = next.trim().toLowerCase();
  renderRecents();
});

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
function openSettings(pane = "general", triggerElement = null) {
  openModal(settingsPanel, triggerElement);
  showPane(pane);
  refreshProviders();
  if (triggerElement) triggerElement.setAttribute("aria-expanded", "true");
}
const openConfig = openSettings; // legacy alias used by legacy handlers
function closeSettings() {
  closeModal(settingsPanel);
  $("nav-customize").setAttribute("aria-expanded", "false");
  $("model-pill-chat").setAttribute("aria-expanded", "false");
}
$("nav-customize").addEventListener("click", (ev) => openSettings("general", ev.currentTarget));
$("settings-close").addEventListener("click", closeSettings);
$("settings-backdrop").addEventListener("click", closeSettings);
$("model-pill-chat").addEventListener("click", (ev) => openSettings("general", ev.currentTarget));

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

async function fetchJson(url, options) {
  try {
    const r = await fetch(url, options);
    if (!r.ok) return { __status: r.status };
    return await r.json();
  } catch {
    return { __status: 0 };
  }
}

async function loadSettings() {
  const doc = await fetchJson("/api/settings", { headers: fsHeaders() });
  if (doc.__status !== undefined) {
    uiSettings = {};
    providerConfig = { preferred: "auto", models: {} };
    return doc;
  }
  uiSettings = (doc && doc.ui) || {};
  providerConfig = (doc && doc.providerConfig) || { preferred: "auto", models: {} };
  providerConfig.models = providerConfig.models || {};
  return doc;
}

async function saveSettingsPatch(patch) {
  const doc = await fetchJson("/api/settings", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(patch),
  });
  if (doc.__status !== undefined || doc.error) {
    throw new Error(doc.error || `settings save failed (${doc.__status})`);
  }
  uiSettings = doc.ui || uiSettings;
  providerConfig = doc.providerConfig || providerConfig;
  syncModeUI();
  return doc;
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
    instructionsMeta.textContent = "could not save — is the local backend running?";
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
  { name: "openrouter", label: "OpenRouter", tag: "unified gateway", hint: "sk-or-…" },
  { name: "google", label: "Google AI Studio", tag: "gemini", hint: "AIza…" },
  { name: "nvidia", label: "NVIDIA NIM", tag: "build.nvidia.com", hint: "nvapi-…" },
  { name: "anthropic", label: "Anthropic", tag: "opt-in only", hint: "sk-ant-…" },
  { name: "openai-compatible", label: "OpenAI-compatible", tag: "your endpoint", hint: "sk-…" },
];

function providerStatusLine(p) {
  if (!p) return { text: "status unavailable", cls: "" };
  if (!p.configured) return { text: "not linked", cls: "unset" };
  if (p.key_source === "settings.json") {
    return { text: `saved •• ${p.key_hint || "…"}`, cls: "" };
  }
  return { text: "env var set", cls: "" };
}

async function refreshProviders() {
  const list = await fetchJson("/api/providers", { headers: fsHeaders() });
  const rows = Array.isArray(list.providers) ? list.providers : [];
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  const linked = rows.filter((r) => r.configured).length;
  $("rail-configured").textContent = `${linked} linked`;
  $("preferred-select").value = providerConfig.preferred || "auto";
  $("provider-select").value = providerConfig.preferred || "auto";

  const wrap = $("provider-rows");
  wrap.textContent = "";
  for (const def of PROVIDER_DEFS) {
    const info = byName[def.name] || null;
    const st = providerStatusLine(info);
    const pinned = pinnedModelFor(def.name);
    const row = el("div", { className: `provider-row${info && info.configured ? " is-linked" : ""}`, "data-provider": def.name });
    row.innerHTML = `
      <div class="provider-head">
        <span class="provider-name">${def.label}</span>
        <span class="provider-src${st.cls === "unset" ? " unset" : ""}">${st.text}</span>
      </div>
      <div class="provider-model">${info && info.default_model ? `default: ${info.default_model}` : ""}${def.tag ? " · " + def.tag : ""}</div>
      <div class="provider-actions">
        <button class="btn-ghost small save-btn">${info && info.configured && info.key_source === "settings.json" ? "Replace key…" : "Save key…"}</button>
        <button class="btn-ghost small use-btn">Use this provider</button>
        <button class="btn-ghost small models-btn">Models…</button>
        ${info && info.key_source === "settings.json" ? '<button class="btn-ghost small danger remove-btn">Remove saved key</button>' : ""}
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
      if (!confirm(`Forget the saved ${def.label} key on this machine?`)) return;
      const res = await fetchJson("/api/fleet/providers/remove", {
        method: "POST", headers: jsonHeaders(), body: JSON.stringify({ name: def.name }),
      });
      if (res.ok) { await loadSettings(); refreshProviders(); }
    });
    els(".verify-btn", row)[0].addEventListener("click", async () => {
      const key = keyInput.value.trim();
      if (!key) { verifyMsg.textContent = "key is empty"; verifyMsg.className = "hint err"; return; }
      verifyMsg.textContent = "verifying against the provider…";
      verifyMsg.className = "hint";
      const res = await fetchJson("/api/fleet/providers/save", {
        method: "POST", headers: jsonHeaders(), body: JSON.stringify({ name: def.name, key }),
      });
      if (res.ok) {
        verifyMsg.textContent = `saved — ${res.model_count} models reachable`;
        verifyMsg.className = "hint ok";
        keyInput.value = "";
        await loadSettings();
        refreshProviders();
      } else {
        verifyMsg.textContent = res.detail || res.error || "provider rejected the key";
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
      const res = await fetchJson("/api/fleet/providers/catalog", {
        method: "POST", headers: jsonHeaders(), body: JSON.stringify({ name: def.name }),
      });
      if (!res.ok) {
        meta.textContent = res.detail || res.error || "no key configured — save one first";
        meta.className = "hint err";
        return;
      }
      const models = (res.models || []).map((m) => (typeof m === "string" ? m : m.id)).filter(Boolean);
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
  $("stat-turns").textContent = String(state.turns);
  $("stat-tokens").textContent = String(state.tokens);
}
function storageBytes() {
  let total = 0;
  for (const key of Object.keys(localStorage)) total += localStorage.getItem(key)?.length || 0;
  return total;
}
function refreshStorageUsage() {
  const kb = storageBytes() / 1024;
  $("storage-usage").textContent = `localStorage on this machine: ~${kb.toFixed(1)} KB across ${localStorage.length} key(s) — cleared only by you.`;
}
$("clear-recents-pwa").addEventListener("click", () => { saveRecents([]); renderRecents(); refreshStorageUsage(); });
$("clear-visit-prompts").addEventListener("click", () => {
  try { sessionStorage.removeItem("keel_visit_prompts_v1"); } catch {}
  refreshStorageUsage();
});
$("export-settings").addEventListener("click", async () => {
  const doc = await fetchJson("/api/settings/export", { headers: fsHeaders() });
  if (doc.__status !== undefined) return;
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "keel-settings.json";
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
  if (!confirm("Merge this file into ~/.keel/settings.json? A backup (settings.json.bak) is kept.")) return;
  const includeKeys = $("import-include-keys").checked;
  const res = await fetchJson("/api/settings/import", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ doc, include_keys: includeKeys }),
  });
  if (res.ok) {
    note.textContent = includeKeys
      ? "imported — UI, providers and saved keys merged"
      : "imported — UI and provider preferences merged (keys untouched)";
    note.className = "hint ok";
    await loadSettings();
    refreshProviders();
  } else {
    note.textContent = res.error || "import failed";
    note.className = "hint err";
  }
});

/* ---------- Keel Code / Desktop / System / Developer ---------- */

function refreshBridgeStatus() {
  fetchJson("/api/health", { headers: fsHeaders() }).then((doc) => {
    const text = doc.ok ? `online · v${doc.version}` : "unreachable";
    $("keelcode-status").textContent = text;
    $("keeldesktop-status").textContent = text;
  }).catch(() => {
    $("keelcode-status").textContent = "unreachable";
    $("keeldesktop-status").textContent = "unreachable";
  });
}
async function refreshSystem() {
  const health = await fetchJson("/api/health", { headers: fsHeaders() });
  $("sys-version").textContent = health.version ? `v${health.version}` : "unknown";
  $("sys-origin").textContent = `${location.origin} (loopback only)`;
  $("sys-workdir").textContent = workdir || "not set — the local backend's launch folder is used";
}
$("goto-code").addEventListener("click", () => { setSurface("code"); closeSettings(); });
$("goto-desktop").addEventListener("click", () => { setSurface("chat"); closeSettings(); });
$("goto-connectors").addEventListener("click", () => showPane("connectors"));

/* ---------- Skills / Connectors ---------- */

async function loadSkills() {
  if (window.__keelManagementActive) return; // management.js owns this pane
  const wrap = $("skills-list");
  wrap.innerHTML = '<p class="hint">Loading…</p>';
  const doc = await fetchJson("/api/fleet/skills", { headers: fsHeaders() });
  const skills = Array.isArray(doc.skills) ? doc.skills : [];
  wrap.textContent = "";
  if (!skills.length) {
    wrap.innerHTML = '<p class="hint">No skills found on this machine — Keel reads user and bundled skill files at run time.</p>';
    return;
  }
  for (const skill of skills.slice(0, 60)) {
    const item = el("div", { className: "list-item" });
    const head = el("div");
    head.appendChild(el("b", { textContent: skill.name || "unnamed" }));
    if (skill.scope) head.appendChild(el("span", { className: "tag", textContent: skill.scope }));
    item.appendChild(head);
    if (skill.description) {
      item.appendChild(el("p", { textContent: String(skill.description).slice(0, 180) }));
    }
    wrap.appendChild(item);
  }
}
async function loadConnectors() {
  const wrap = $("connectors-list");
  wrap.innerHTML = '<p class="hint">Loading…</p>';
  const doc = await fetchJson("/api/fleet/connectors", { headers: fsHeaders() });
  const connectors = Array.isArray(doc.connectors) ? doc.connectors : [];
  const presets = Array.isArray(doc.presets) ? doc.presets : [];
  const openFleet = $("open-fleet");
  if (fsToken()) openFleet.href = `/fleet?t=${encodeURIComponent(fsToken())}`;
  wrap.textContent = "";
  if (!connectors.length) {
    wrap.innerHTML = `<p class="hint">No connectors configured. ${presets.length} preset(s) available in the fleet console — GitHub, filesystem, memory, sequential-thinking and more.</p>`;
    return;
  }
  for (const c of connectors) {
    const item = el("div", { className: "list-item" });
    const head = el("div");
    head.appendChild(el("b", { textContent: c.name || "unnamed" }));
    item.appendChild(head);
    if (c.command) item.appendChild(el("p", { textContent: String(c.command) }));
    wrap.appendChild(item);
  }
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
function openFsPicker(triggerElement = null) {
  openModal(picker, triggerElement);
  fsError("");
  loadFs(workdir || "");
}
function closeFsPicker() { closeModal(picker); }
async function loadFs(path) {
  fsError("");
  try {
    const q = path ? `?path=${encodeURIComponent(path)}` : "";
    const r = await fetch(`/api/fs/list${q}`, { headers: fsHeaders() });
    if (r.status === 404 || r.status === 405) {
      fsPathEl.textContent = "—";
      fsRootsEl.textContent = "";
      fsListEl.textContent = "";
      fsError("This folder browser needs the updated backend — quit and restart `keel serve`, then reopen this window.");
      return;
    }
    if (!r.ok) { fsError(`local backend refused the listing (http ${r.status}).`); return; }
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
  if (sysWorkdir) sysWorkdir.textContent = workdir || "not set — the local backend's launch folder is used";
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
    closeModal(pops[key]);
    if (chips[key]) {
      chips[key].classList.remove("on");
      chips[key].setAttribute("aria-expanded", "false");
    }
  }
}
function togglePop(key, triggerElement = null) {
  const pop = pops[key];
  if (!pop) return;
  const show = pop.hidden;
  closePops();
  if (!show) return;
  openModal(pop, triggerElement || chips[key]);
  const r = chips[key].getBoundingClientRect();
  const w = pop.offsetWidth;
  pop.style.left = `${Math.max(8, Math.min(r.left - 1, window.innerWidth - w - 8))}px`;
  pop.style.bottom = `${window.innerHeight - r.top + 6}px`;
  pop.style.top = "";
  chips[key].classList.add("on");
  chips[key].setAttribute("aria-expanded", "true");
  if (key === "folder") {
    const search = $("pop-folder-search");
    search.value = "";
    renderPopFolder("");
    search.focus();
  }

  // Add keyboard navigation for popover
  const handleKeydown = (ev) => {
    if (key === "folder") {
      const items = [...pop.querySelectorAll('.pop-row[role="option"]')];
      const currentIndex = items.findIndex(item => item === document.activeElement);
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        const nextIndex = currentIndex < items.length - 1 ? currentIndex + 1 : 0;
        items[nextIndex]?.focus();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        const prevIndex = currentIndex > 0 ? currentIndex - 1 : items.length - 1;
        items[prevIndex]?.focus();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closePops();
      } else if (ev.key === "Enter" || ev.key === " ") {
        // Let the click handler handle it
      }
    } else if (key === "perm" || key === "env") {
      const items = [...pop.querySelectorAll('.pop-item, .pop-sel')];
      const currentIndex = items.findIndex(item => item === document.activeElement);
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        const nextIndex = currentIndex < items.length - 1 ? currentIndex + 1 : 0;
        items[nextIndex]?.focus();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        const prevIndex = currentIndex > 0 ? currentIndex - 1 : items.length - 1;
        items[prevIndex]?.focus();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closePops();
      }
    }
  };
  pop.addEventListener("keydown", handleKeydown);
  pop.dataset.hasKeydownHandler = "true";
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
$("chip-env").addEventListener("click", (ev) => { ev.stopPropagation(); togglePop("env", ev.currentTarget); });
$("chip-folder").addEventListener("click", (ev) => { ev.stopPropagation(); togglePop("folder", ev.currentTarget); });
$("chip-perm").addEventListener("click", (ev) => { ev.stopPropagation(); togglePop("perm", ev.currentTarget); });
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
$("pop-folder-open").addEventListener("click", (ev) => { closePops(); openFsPicker(ev.currentTarget); });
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
  try {
    const r = await fetch("/api/workdir", {
      method: "POST", headers: jsonHeaders(), body: JSON.stringify({ path }),
    });
    const doc = await r.json().catch(() => ({}));
    if (!r.ok) { fsError(doc.error || `local backend refused (http ${r.status}).`); return; }
    recordRecentDir(doc.path);
    setWorkdirUI(doc.path);
    closeFsPicker();
    systemNote(doc.path
      ? `working folder set to ${doc.path} — the agent's tools will run there.`
      : "working folder reset — the agent runs from the local backend's folder.", "system", state.surface);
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
    attachInput.accept = state.surface === "code" ? "" : DESKTOP_ACCEPT;
    closeAttachMenu();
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
const toggleSidebar = () => {
  const hidden = rootEl.classList.toggle("sidebar-hidden");
  const expanded = !hidden;
  $("tgl-menu").setAttribute("aria-expanded", String(expanded));
  $("tgl-sidebar").setAttribute("aria-expanded", String(expanded));
};
$("tgl-menu").addEventListener("click", toggleSidebar);
$("tgl-sidebar").addEventListener("click", toggleSidebar);
$("win-min").addEventListener("click", toggleSidebar);
$("win-restore").addEventListener("click", () => rootEl.classList.toggle("sidebar-hidden"));
$("win-close").addEventListener("click", () => window.close());
$("nav-back").addEventListener("click", () => history.back());
$("nav-forward").addEventListener("click", () => history.forward());
$("folder-chat").addEventListener("click", (ev) => openFsPicker(ev.currentTarget));
document.querySelectorAll(".idea").forEach((btn) =>
  btn.addEventListener("click", () => {
    setSurface("chat");
    prompts.chat.value = btn.dataset.prompt || "";
    prompts.chat.focus();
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
setSurface(localStorage.getItem("keel_surface") === "code" ? "code" : "chat", { focus: false });
if (window.innerWidth <= 900) rootEl.classList.add("sidebar-hidden");
loadSettings().then(() => { refreshProviders(); hydrateGeneral(); refreshUsage(); }).catch(() => {});
fetch("/api/workdir", { headers: fsHeaders() })
  .then((r) => (r.ok ? r.json() : null))
  .then((doc) => { if (doc && doc.path) setWorkdirUI(doc.path); })
  .catch(() => {});

if (!bridge.live) {
  systemNote("demo mode — open the URL printed by `keel serve` for the real backend", "system", state.surface);
} else {
  bridge.listen("keel:event", (message) => {
    const line = typeof message === "string" ? message :
      (message && typeof message.payload === "string" ? message.payload : "");
    try { handleEvent(JSON.parse(line), state.runSurface || state.surface); } catch { /* malformed line */ }
  });
  bridge.listen("keel:done", () => finishRun());
}

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

/* ====================================================================
   C10.1 — Interactive tutorial. Steps and progress come from the real
   cowork.tutorial.* capabilities on the local backend; when the backend is
   unavailable the shipped real step content is shown with browser-only
   progress, and the UI says so instead of claiming success.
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
    target: "#btn-settings", hint: "Open Settings to inspect real local state." },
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
  tour.completed = new Set(tourReadLocal());
  try {
    const doc = await tourInvoke("cowork.tutorial.state", { persist: true });
    tour.backend = true;
    tour.steps = Array.isArray(doc.steps) && doc.steps.length ? doc.steps : TOUR_STEPS_FALLBACK;
    if (Array.isArray(doc.completed)) {
      tour.completed = new Set(doc.completed); tourWriteLocal(doc.completed);
    }
    tour.source = "Progress saved to your local Keel state";
  } catch (err) {
    tour.backend = false;
    tour.steps = TOUR_STEPS_FALLBACK;
    tour.source = err.denied
      ? "Permission denied by the local backend - showing this browser's progress only"
      : "Local backend unavailable - progress is stored in this browser only";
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
  const count = $("tour-step-count");
  if (count) count.textContent = `STEP ${tour.index + 1} OF ${tour.steps.length}`;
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
  const next = $("tour-next");
  if (next) next.textContent = tour.index === tour.steps.length - 1 ? "Finish" : "Next";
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
  tourWriteLocal([...tour.completed]);
  if (tour.backend) {
    tourSetBusy(true, "");
    try { await tourInvoke("cowork.tutorial.complete", { step_id: step.id }); }
    catch (err) {
      tour.backend = false;
      tour.source = err.denied
        ? "Could not save progress (permission denied) - kept in this browser"
        : "Local backend unavailable - kept in this browser";
      const src = $("tour-source"); if (src) src.textContent = tour.source;
    } finally { tourSetBusy(false); }
  }
}
async function tourNext() {
  if (tour.busy) return;
  await tourCompleteCurrent();
  if (tour.index >= tour.steps.length - 1) { closeTour(); return; }
  tour.index += 1; tourRender();
}
function tourBack() {
  if (tour.busy || tour.index === 0) return;
  tour.index -= 1; tourRender();
}
async function tourSkip() {
  if (tour.busy) return;
  tourSetBusy(true, "");
  if (tour.backend) {
    try { await tourInvoke("cowork.tutorial.reset", {}); } catch { /* local only */ }
  }
  tourWriteLocal([]); tour.completed = new Set();
  tourSetBusy(false); closeTour();
}
function openTour(triggerElement = null) {
  const overlay = $("tutorial-overlay"); if (!overlay) return;
  openModal(overlay, triggerElement);
  tourLoad().catch((err) => {
    const status = $("tour-status");
    if (status) { status.hidden = false; status.textContent = "Error: " + err.message; }
  });
}
function closeTour() {
  const overlay = $("tutorial-overlay"); if (overlay) closeModal(overlay);
  els(".tour-highlight").forEach((n) => n.classList.remove("tour-highlight"));
  try { localStorage.setItem(TOUR_SEEN, "1"); } catch { /* private mode */ }
  showFirstTip();
}
$("nav-tutorial")?.addEventListener("click", (ev) => openTour(ev.currentTarget));
$("btn-tutorial")?.addEventListener("click", (ev) => openTour(ev.currentTarget));
$("tour-close")?.addEventListener("click", closeTour);
$("tour-backdrop")?.addEventListener("click", closeTour);
$("tour-next")?.addEventListener("click", tourNext);
$("tour-back")?.addEventListener("click", tourBack);
$("tour-skip")?.addEventListener("click", tourSkip);

const WHATSNEW_FALLBACK = [
  { version: "0.1.1", title: "Local workspace, real modules",
    text: "Notebooks, spec-driven mode, offline doc packs, repository indexing and an honest status page." },
];
async function openWhatsNew(triggerElement = null) {
  const overlay = $("whatsnew-overlay"); if (!overlay) return;
  openModal(overlay, triggerElement);
  let items = WHATSNEW_FALLBACK;
  try {
    const doc = await tourInvoke("cowork.tutorial.whats_new", {});
    if (Array.isArray(doc.items) && doc.items.length) items = doc.items;
  } catch { /* shipped record is still real content */ }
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
  const overlay = $("whatsnew-overlay"); if (overlay) closeModal(overlay);
  if ($("whatsnew-remember")?.checked) {
    try { localStorage.setItem(WHATSNEW_SEEN, "1"); } catch { /* private mode */ }
  }
  showFirstTip();
}
$("whatsnew-close")?.addEventListener("click", closeWhatsNew);
$("whatsnew-backdrop")?.addEventListener("click", closeWhatsNew);
$("whatsnew-ok")?.addEventListener("click", closeWhatsNew);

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
  const text = $("tip-text"); if (text) text.textContent = TOUR_TIPS[0];
  banner.hidden = false;
}
$("tip-dismiss")?.addEventListener("click", () => {
  const banner = $("tip-banner"); if (banner) banner.hidden = true;
  try { localStorage.setItem(TIP_SEEN, "1"); } catch { /* private mode */ }
});
document.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey && ev.shiftKey && String(ev.key).toLowerCase() === "t") {
    ev.preventDefault();
    $("tutorial-overlay")?.hidden ? openTour() : closeTour();
  } else if (ev.key === "Escape" && !$("tutorial-overlay")?.hidden) {
    ev.preventDefault(); closeTour();
  }
});
setTimeout(() => {
  let tourSeen = false, newsSeen = false;
  try { tourSeen = localStorage.getItem(TOUR_SEEN) === "1";
        newsSeen = localStorage.getItem(WHATSNEW_SEEN) === "1"; } catch { /* private mode */ }
  if (!newsSeen) openWhatsNew();
  else if (!tourSeen) openTour();
  else showFirstTip();
}, 600);

/* ====================================================================
   C10.5 — voice control and accessibility. Dictation uses the browser's
   SpeechRecognition with explicit opt-in consent (audio may be handled by
   the browser's service, not Keel). Spoken replies and live-region updates
   are opt-in and persisted through cowork.accessibility.* capabilities.
   ==================================================================== */
const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
const a11y = { settings: { announce_tool_calls: true, live_region: "polite",
                           spoken_responses: false }, backend: false,
               recognition: null, surface: null, text: "", sendOnDone: false };
const VOICE_CONSENT = "keel_voice_consent";

function a11yInvoke(id, params) {
  return fetch("/api/capabilities/invoke", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ id, params, confirm: true }),
  }).then((r) => { if (!r.ok) throw new Error("http " + r.status); return r.json(); })
    .then((d) => d.result);
}
function loadAccessibility() {
  const spoken = $("a11y-spoken"), live = $("a11y-live"), status = $("a11y-status");
  return a11yInvoke("cowork.accessibility.get", {}).then((settings) => {
    a11y.settings = settings; a11y.backend = true;
    if (spoken) spoken.checked = !!settings.spoken_responses;
    if (live) live.value = ["polite", "assertive", "off"].includes(settings.live_region)
      ? settings.live_region : "polite";
    if (status) status.textContent = settings.stored
      ? "Saved in local state." : "Defaults — nothing stored yet.";
    applyLiveRegion();
    return settings;
  }).catch(() => {
    a11y.backend = false;
    if (status) status.textContent = "Local backend unavailable — using this browser's settings.";
    applyLiveRegion();
    return a11y.settings;
  });
}
function applyLiveRegion() {
  const region = $("a11y-live-region");
  if (!region) return;
  const mode = a11y.settings.live_region || "polite";
  region.setAttribute("aria-live", mode === "off" ? "off" : mode);
}
function saveAccessibility(patch) {
  a11y.settings = { ...a11y.settings, ...patch };
  applyLiveRegion();
  if (!a11y.backend) return Promise.resolve(a11y.settings);
  return a11yInvoke("cowork.accessibility.set", { settings: patch })
    .then((s) => { a11y.settings = s; return s; })
    .catch(() => { const st = $("a11y-status");
      if (st) st.textContent = "Saved in this browser only (backend unavailable).";
      return a11y.settings; });
}
$("a11y-spoken")?.addEventListener("change", (ev) =>
  saveAccessibility({ spoken_responses: ev.target.checked }));
$("a11y-live")?.addEventListener("change", (ev) =>
  saveAccessibility({ live_region: ev.target.value }));

function announce(text) {
  if (!text || (a11y.settings.live_region || "polite") === "off") return;
  const region = $("a11y-live-region");
  if (region) region.textContent = String(text).slice(0, 240);
}
function speak(text) {
  if (!a11y.settings.spoken_responses || !("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(String(text).slice(0, 400));
    window.speechSynthesis.speak(utterance);
  } catch { /* speech synthesis unavailable */ }
}
function showVoiceStatus(surface, text) {
  const node = $(`voice-status-${surface}`);
  if (node) { node.hidden = false; node.textContent = text; }
}
function hideVoiceStatus() {
  for (const surface of ["chat", "code"]) {
    const node = $(`voice-status-${surface}`); if (node) node.hidden = true;
    const btn = $(`mic-${surface}`); if (btn) btn.classList.remove("listening");
  }
}
function voiceConsent() {
  try { return localStorage.getItem(VOICE_CONSENT) === "yes"; } catch { return false; }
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
    try { localStorage.setItem(VOICE_CONSENT, "yes"); } catch { /* private mode */ }
  }
  if (a11y.recognition) return;
  const recognition = new SpeechRecognitionCtor();
  recognition.lang = navigator.language || "en-US";
  recognition.continuous = true;
  recognition.interimResults = true;
  a11y.surface = surface; a11y.text = ""; a11y.sendOnDone = Boolean(sendOnDone);
  recognition.onresult = (event) => {
    let finalText = "", interim = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const item = event.results[i];
      if (item.isFinal) finalText += item[0].transcript;
      else interim += item[0].transcript;
    }
    if (finalText) a11y.text += finalText;
    showVoiceStatus(a11y.surface || surface, `Listening… ${(a11y.text + interim).slice(-80)}`);
  };
  recognition.onerror = (event) => {
    hideVoiceStatus();
    systemNote(`dictation error: ${event.error}`, "denied", a11y.surface || surface);
  };
  recognition.onend = () => {
    const target = a11y.surface || surface;
    const text = a11y.text.trim();
    a11y.recognition = null; hideVoiceStatus();
    if (!text) return;
    const input = prompts[target];
    if (input) {
      const prefix = input.value && !input.value.endsWith(" ") ? " " : "";
      input.value = input.value + prefix + text;
      input.focus();
    }
    announce(`Dictated ${text.length} characters into ${target}.`);
    if (a11y.sendOnDone) {
      const form = $(`form-${target}`);
      if (form) form.requestSubmit ? form.requestSubmit()
        : form.dispatchEvent(new Event("submit", { cancelable: true }));
    }
  };
  a11y.recognition = recognition;
  showVoiceStatus(surface, "Listening…");
  $(`mic-${surface}`)?.classList.add("listening");
  try { recognition.start(); }
  catch (err) { a11y.recognition = null; hideVoiceStatus();
    systemNote(`dictation could not start: ${err}`, "denied", surface); }
}
function stopVoice() {
  if (a11y.recognition) {
    try { a11y.recognition.stop(); } catch { /* already stopped */ }
  }
}
for (const surface of ["chat", "code"]) {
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
      if (a11y.recognition) stopVoice(); else startVoice(surface, ev.shiftKey);
    }
  });
}
loadAccessibility();

/* Live-region + spoken-response hooks on the real event path. */
window.__keelAnnounce = (text) => announce(text);
window.__keelSpeak = (text) => speak(text);

/* ====================================================================
   A3.9 — Operator Admin page. Every value comes from `core.admin.overview`,
   which aggregates real local runtime state. Empty/error/denied states are
   rendered explicitly instead of inventing numbers.
   ==================================================================== */
function adminInvoke() {
  return fetch("/api/capabilities/invoke", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ id: "core.admin.overview", params: {}, confirm: true }),
  }).then((r) => r.json().then((d) => ({ ok: r.ok, doc: d })));
}
function adminRow(title, value) {
  const row = el("div", { className: "kv" });
  const b = el("b"); b.textContent = String(value ?? "");
  row.append(el("span", {}, String(title)), b);
  return row;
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
  adminFill("admin-alerts", (data.alerts || []).map((a) =>
    [a.title, `${a.detail} (${a.level})`]));
  const meters = (data.resources?.meters || []).map((m) =>
    [m.feature, `${m.used}/${m.cap} (${m.within ? "within" : "over"})`]);
  const limits = data.resources?.limits || {};
  Object.entries(limits).forEach(([k, v]) =>
    meters.push([`limit: ${k}`, typeof v === "object" ? JSON.stringify(v) : String(v)]));
  adminFill("admin-resources", meters);
  const bg = data.background || {};
  adminFill("admin-background", [["Idle timeout", `${bg.timeout_s ?? "?"}s`],
    ["Suspended", bg.suspended ? "yes" : "no"]]);
  adminFill("admin-flags", Object.entries(data.flags || {}).map(([k, v]) =>
    [k, v && v.enabled ? "enabled" : "disabled"]));
  const audit = data.audit || {};
  adminFill("admin-audit", [["Recorded calls", audit.count ?? 0],
    ...(audit.entries || []).slice(-5).map((e) =>
      [e.capability || e.id || "call", e.ok === false ? "failed" : "ok"])]);
  const health = data.health || {};
  const healthEl = $("admin-health"), emptyEl = $("admin-health-empty");
  const keys = Object.keys(health);
  if (healthEl && keys.length) {
    healthEl.hidden = false; healthEl.textContent = JSON.stringify(health, null, 2);
    if (emptyEl) emptyEl.hidden = true;
  } else if (emptyEl) {
    emptyEl.hidden = false;
    if (healthEl) { healthEl.hidden = true; healthEl.textContent = ""; }
  }
  adminFill("admin-diagnostics", [[
    "Diagnostics bundle", data.diagnostics?.available ? "available" : "not generated"
  ]]);
}
async function loadAdmin() {
  const status = $("admin-status"), loading = $("admin-loading");
  if (status) { status.hidden = true; status.textContent = ""; }
  if (loading) loading.hidden = false;
  const btn = $("admin-refresh"); if (btn) btn.disabled = true;
  try {
    const { ok, doc } = await adminInvoke();
    if (!ok) throw new Error(String(doc.error || "http error"));
    if (!doc.ok) throw new Error(String(doc.error || "capability failed"));
    adminRender(doc.result);
  } catch (err) {
    const denied = String(err.message || "").toLowerCase().includes("denied") ||
      String(err.message || "").includes("403");
    if (status) {
      status.hidden = false;
      status.textContent = denied
        ? "Permission denied — the local backend refused this read."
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
  node.hidden = !message;
  node.textContent = message || "";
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
    const active = doc.result.active;
    const label = $("policy-active");
    if (label) label.textContent = active
      ? `A policy is active and enforced at the permission boundary.`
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
      ? "No local backend on this page — open the installed Keel app to manage policies."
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
